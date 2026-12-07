import { homedir } from "node:os";
import {
	isAbsolute,
	resolve as resolvePath,
	join,
	dirname,
	parse,
	sep,
} from "node:path";
import { createHash } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { lstat, readFile, readlink, writeFile } from "node:fs/promises";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { errCode } from "./utils.js";

/**
 * On-disk home for dsh-hashline-edittool state. All stores live under the
 * shared DeepSeek Harness home
 * (`$DSH_HOME/plugins/dsh-hashline-edittool`,
 * default `~/.dsh/plugins/dsh-hashline-edittool`),
 * keyed by a fixed-length digest of the workspace path (ADR-0046).
 * A caller without a workspace (tests, previews, startup) writes directly
 * under the plugin base directory.
 */

/** Base36 digits of the key digest — `36^49 < 2^256 <= 36^50`, the shortest
 *  fixed width that holds all 256 bits (ADR-0046 D1). */
const KEY_DIGITS = 50;

/**
 * The store key: a pure function of the workspace path. SHA-256 over the
 * resolved path as UTF-8, base36, left-padded to a constant width — never
 * case folded, never truncated (ADR-0046 D1).
 *
 * The key only names a directory. It is never parsed back into a path and
 * has no second consumer, so its length must not follow the user's directory
 * name: the readable encoding of a 70-character CJK workspace produced a
 * 277-character database path and a 281-character `-wal` path, past Windows'
 * 259-character limit, where `node:sqlite` could not create the file at all
 * (#456). Which workspace a directory belongs to is answered by the adjacent
 * `workspace.txt`.
 *
 * @param cwd - the session's project directory; never empty.
 */
export function projectKey(cwd: string): string {
	if (cwd.length === 0) throw new Error("cannot encode an empty project path");
	const digest = createHash("sha256").update(resolvePath(cwd), "utf8").digest();
	const value = BigInt(`0x${digest.toString("hex")}`);
	return `--${value.toString(36).padStart(KEY_DIGITS, "0")}--`;
}

/**
 * The pre-hash key encoder, frozen at its last shipped form: separators
 * become `-` (runs collapsed), `[A-Za-z0-9._-]` stay literal, every other
 * code unit becomes `~XXXX`, and the result is truncated to 251 characters.
 *
 * Read ONLY by {@link migrateLegacyStoreDir} and its golden test. It is not
 * a fallback: the live layout is the digest, and a key produced here is only
 * ever a directory to move out of (ADR-0046 D2).
 *
 * @param cwd - the workspace root as the old layout received it.
 */
export function legacyProjectKey(cwd: string): string {
	if (cwd.length === 0) throw new Error("cannot encode an empty project path");
	let readable = "";
	let separatorRun = false;
	for (let i = 0; i < cwd.length; i++) {
		const code = cwd.charCodeAt(i);
		const ch = String.fromCharCode(code);
		if (ch === "/" || ch === "\\" || ch === ":") {
			if (!separatorRun) readable += "-";
			separatorRun = true;
		} else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
			readable += ch;
			separatorRun = false;
		} else {
			readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
			separatorRun = false;
		}
	}
	return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}

/** The plugin's own base directory inside `$DSH_HOME`. */
function pluginBaseDir(): string {
	return join(resolveDshHome(), "plugins", "dsh-hashline-edittool");
}

/**
 * The store directory for a workspace, or the plugin base directory when
 * there is none (the shared-home fallback).
 *
 * An empty string means "no workspace", not "the current directory"
 * (ADR-0046 D4). `""` used to resolve to `process.cwd()` silently, which
 * made a stray empty string look like a working workspace; it is accepted
 * here as the same thing as `undefined` so that no such string can turn a
 * whole workspace's tools into a key-encoding error.
 *
 * @param cwd - the workspace root, or undefined for the shared-home fallback.
 */
export function configDir(cwd?: string): string {
	const base = pluginBaseDir();
	return cwd !== undefined && cwd.length > 0 ? join(base, projectKey(cwd)) : base;
}

/**
 * Move a workspace's whole store directory from the legacy readable key to
 * the digest key, so undo, served rows, anchors and meta carry over
 * invisibly.
 *
 * Runs BEFORE the store directory is created: on Windows a rename onto an
 * existing directory fails, and on POSIX it succeeds only while the
 * destination is empty. A destination that already holds a database wins —
 * the two stores are deliberately never merged (ADR-0046 D2).
 *
 * A destination directory that exists WITHOUT a database is the one shape
 * the rename cannot handle on Windows (an earlier open created the directory
 * and then failed): it warns and leaves the old store for a later attempt.
 *
 * Any failure only warns, naming both paths; nothing is deleted.
 *
 * @param cwd - the workspace root whose store is about to be opened.
 */
export function migrateLegacyStoreDir(cwd: string): void {
	if (cwd.length === 0) return;
	const resolved = resolvePath(cwd);
	const digestDir = join(pluginBaseDir(), projectKey(resolved));
	if (existsSync(join(digestDir, "hash-store.sqlite"))) return;
	const legacyDir = join(pluginBaseDir(), legacyProjectKey(resolved));
	if (legacyDir === digestDir || !existsSync(legacyDir)) return;
	try {
		renameSync(legacyDir, digestDir);
	} catch (error) {
		console.warn(
			`dsh-hashline-edittool: could not migrate the workspace store ` +
			`${legacyDir} -> ${digestDir}; the old store stays where it is ` +
			`and this workspace starts a fresh one: ${String(error)}`,
		);
	}
}

/**
 * Leave the workspace's absolute path beside its digest-named store, which
 * is the only way to tell which project a key belongs to (ADR-0046 D3).
 *
 * The recorded string is the SAME one the key hashes — the lexically
 * resolved path, never a `realpath`. Resolving symlinks here would make a
 * directory's pointer name a path whose key is a different directory: a
 * session given the 8.3 short spelling on Windows hashes the short form,
 * while `realpath` answers with the long form (ADR-0046 D3).
 *
 * Rewritten only when the recorded path differs.
 *
 * @param dir - the store directory.
 * @param cwd - the workspace root it belongs to.
 */
export async function writeWorkspacePointer(
	dir: string,
	cwd: string,
): Promise<void> {
	if (cwd.length === 0) return;
	const absolute = resolvePath(cwd);
	const pointer = join(dir, "workspace.txt");
	const existing = await readFile(pointer, "utf8").catch(() => undefined);
	if (existing === absolute) return;
	await writeFile(pointer, absolute, "utf8");
}

/**
 * Where an npm-installed language server lives.
 *
 * DELIBERATELY NOT per-project and NOT the user's global prefix. A server is a
 * toolchain, not a project artifact, so installing it once should serve every
 * workspace; and writing into the user's global `npm -g` tree from a settings
 * card would be this plugin editing an environment it does not own.
 *
 * The npm prefix is a real one: `npm install --prefix <here>` produces
 * `<here>/node_modules/.bin/<command>`, and discovery looks there.
 *
 * @returns the absolute path of the plugin's own server prefix.
 */
export function lspServersDir(): string {
	return join(configDir(), "servers");
}

export function hashStorePath(cwd?: string): string {
	return join(configDir(cwd), "hash-store.sqlite");
}

export function legacyHashStorePath(cwd?: string): string {
	return join(configDir(cwd), "hash-store.json");
}

export function hashStoreDir(cwd?: string): string {
	return dirname(hashStorePath(cwd));
}

function homeBase(): string {
	const envHome = process.env.HOME;
	return envHome && envHome.length > 0 ? envHome : homedir();
}

function expand(filePath: string): string {
	const home = homeBase();
	if (filePath === "~") return home;
	if (filePath.startsWith("~/")) return home + filePath.slice(1);
	return filePath;
}

export function toCwd(filePath: string, cwd: string): string {
	const expanded = expand(filePath);
	return isAbsolute(expanded) ? expanded : resolvePath(cwd, expanded);
}

/**
 * Canonicalize a path, resolving every symlink component to its target
 * (loop-guarded, ELOOP on cycles). Non-existent final components resolve
 * lexically — the canonical form of a not-yet-created file. The hashline
 * tools key their state by canonical absolute paths, so the same file reached
 * through different symlink spellings lands on the same store rows.
 * @param path - the path to canonicalize (absolute or relative).
 */
export async function resolveTarget(path: string): Promise<string> {
	const absolutePath = resolvePath(path);
	const { root } = parse(absolutePath);
	const parts = absolutePath
		.slice(root.length)
		.split(sep)
		.filter((part) => part.length > 0);
	const visitedSymlinks = new Set<string>();

	async function resParts(
		currentPath: string,
		remainingParts: string[],
	): Promise<string> {
		if (remainingParts.length === 0) {
			return currentPath;
		}

		const [nextPart, ...tail] = remainingParts;
		const candidatePath = join(currentPath, nextPart);

		try {
			const candidateStats = await lstat(candidatePath);
			if (!candidateStats.isSymbolicLink()) {
				return resParts(candidatePath, tail);
			}

			if (visitedSymlinks.has(candidatePath)) {
				const error = new Error(
					`Too many symbolic links while resolving ${path}`,
				) as NodeJS.ErrnoException;
				error.code = "ELOOP";
				throw error;
			}
			visitedSymlinks.add(candidatePath);

			const linkTargetPath = resolvePath(
				dirname(candidatePath),
				await readlink(candidatePath),
			);
			const targetParts = linkTargetPath
				.slice(parse(linkTargetPath).root.length)
				.split(sep)
				.filter((part) => part.length > 0);
			return resParts(parse(linkTargetPath).root, [
				...targetParts,
				...tail,
			]);
		} catch (error: unknown) {
			if (errCode(error) === "ENOENT") {
				return join(candidatePath, ...tail);
			}
			throw error;
		}
	}

	return resParts(root, parts);
}
