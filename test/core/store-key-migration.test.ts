/**
 * ADR-0046: the store key is a fixed-length digest, and a workspace that still
 * has a readable-key directory is moved onto it — whole directory, before
 * `mkdir`, never merged, never deleted. Plus the `workspace.txt` pointer that
 * answers "whose digest is this?".
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

import {
	configDir,
	legacyProjectKey,
	migrateLegacyStoreDir,
	writeWorkspacePointer,
} from "../../src/infra/paths.js";
import { loadHashStore, shutdownHashStore } from "../../src/domain/session/hash-store.js";

const homes: string[] = [];
const restore: Array<() => void> = [];

/** A temporary `DSH_HOME`; returns the plugin base directory under it. */
function withPluginHome(): string {
	const home = mkdtempSync(join(tmpdir(), "hashline-key-"));
	homes.push(home);
	const previous = process.env.DSH_HOME;
	process.env.DSH_HOME = join(home, ".dsh");
	restore.push(() => {
		if (previous === undefined) delete process.env.DSH_HOME;
		else process.env.DSH_HOME = previous;
	});
	return join(home, ".dsh", "plugins", "dsh-hashline-edittool");
}

function legacyDirFor(base: string, cwd: string): string {
	const dir = join(base, legacyProjectKey(resolvePath(cwd)));
	mkdirSync(dir, { recursive: true });
	return dir;
}

function workspace(name: string): string {
	const cwd = mkdtempSync(join(tmpdir(), `hashline-ws-${name}-`));
	homes.push(cwd);
	return cwd;
}

afterEach(() => {
	shutdownHashStore();
	for (const undo of restore.splice(0)) undo();
	for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("migrateLegacyStoreDir", () => {
	it("renames the whole legacy directory, carrying every file over", () => {
		const base = withPluginHome();
		const cwd = workspace("carry");
		const legacy = legacyDirFor(base, cwd);
		for (const name of ["hash-store.sqlite", "hash-store.sqlite-wal", "hash-store.json"]) {
			writeFileSync(join(legacy, name), name);
		}

		migrateLegacyStoreDir(cwd);

		const digest = configDir(cwd);
		expect(existsSync(legacy)).toBe(false);
		for (const name of ["hash-store.sqlite", "hash-store.sqlite-wal", "hash-store.json"]) {
			expect(readFileSync(join(digest, name), "utf8")).toBe(name);
		}
	});

	it("is a no-op when the digest directory already holds a database", () => {
		const base = withPluginHome();
		const cwd = workspace("exists");
		const legacy = legacyDirFor(base, cwd);
		writeFileSync(join(legacy, "hash-store.json"), "old");
		const digest = configDir(cwd);
		mkdirSync(digest, { recursive: true });
		writeFileSync(join(digest, "hash-store.sqlite"), "new");

		migrateLegacyStoreDir(cwd);

		expect(readFileSync(join(digest, "hash-store.sqlite"), "utf8")).toBe("new");
		expect(readFileSync(join(legacy, "hash-store.json"), "utf8")).toBe("old");
	});

	it("warns with both paths and moves nothing when the rename fails", () => {
		const base = withPluginHome();
		const cwd = workspace("busy");
		const legacy = legacyDirFor(base, cwd);
		writeFileSync(join(legacy, "hash-store.json"), "old");
		// A non-empty destination makes the rename fail on every platform
		// (POSIX: ENOTEMPTY, Windows: EPERM) without holding the file open.
		const digest = configDir(cwd);
		mkdirSync(digest, { recursive: true });
		writeFileSync(join(digest, "workspace.txt"), "someone else");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		migrateLegacyStoreDir(cwd);

		expect(warn).toHaveBeenCalledTimes(1);
		const message = String(warn.mock.calls[0]?.[0] ?? "");
		expect(message).toContain(legacy);
		expect(message).toContain(digest);
		expect(readFileSync(join(legacy, "hash-store.json"), "utf8")).toBe("old");
	});

	it("does nothing at all when there is no legacy directory", () => {
		withPluginHome();
		const cwd = workspace("fresh");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		migrateLegacyStoreDir(cwd);

		expect(warn).not.toHaveBeenCalled();
		expect(existsSync(configDir(cwd))).toBe(false);
	});

	it("runs on store open, before the store directory is created", async () => {
		const base = withPluginHome();
		const cwd = workspace("open");
		const legacy = legacyDirFor(base, cwd);
		writeFileSync(join(legacy, "carried.txt"), "carried");

		await loadHashStore(cwd);

		expect(existsSync(legacy)).toBe(false);
		expect(existsSync(join(configDir(cwd), "hash-store.sqlite"))).toBe(true);
		expect(readFileSync(join(configDir(cwd), "carried.txt"), "utf8")).toBe("carried");
	});

	it("gives every workspace a directory of the same length, however deep its path", () => {
		withPluginHome();
		const shallow = configDir(workspace("shallow"));
		const deep = configDir(
			join(workspace("deep"), ...Array.from({ length: 12 }, (_, i) => `目录-${i}`)),
		);
		expect(deep).toHaveLength(shallow.length);
		expect(join(deep, "hash-store.sqlite-wal").length).toBeLessThan(260 - 30);
	});
});

describe("workspace.txt", () => {
	it("records the resolved workspace path, with no newline", async () => {
		withPluginHome();
		const cwd = workspace("pointer");

		await loadHashStore(cwd);

		const pointer = join(configDir(cwd), "workspace.txt");
		expect(readFileSync(pointer, "utf8")).toBe(realpathSync(cwd));
	});

	it("resolves a symlinked workspace to its target", async () => {
		withPluginHome();
		const cwd = workspace("link-target");
		const link = join(workspace("link-holder"), "link");
		try {
			symlinkSync(cwd, link, process.platform === "win32" ? "junction" : "dir");
		} catch {
			return; // no permission to create links here
		}

		await loadHashStore(link);

		expect(readFileSync(join(configDir(link), "workspace.txt"), "utf8")).toBe(
			realpathSync(cwd),
		);
	});

	it("rewrites only when the recorded path differs", async () => {
		withPluginHome();
		const cwd = workspace("rewrite");
		const dir = configDir(cwd);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "workspace.txt"), "/somewhere/else");

		await writeWorkspacePointer(dir, cwd);

		expect(readFileSync(join(dir, "workspace.txt"), "utf8")).toBe(realpathSync(cwd));
	});
});
