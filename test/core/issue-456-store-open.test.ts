/**
 * #456: two properties the deep-CJK-workspace report turns on.
 *
 *   1. The key is a constant width, so every workspace's database path stays
 *      inside Windows' default 259-character budget however deep the workspace
 *      is — the old readable encoding followed the user's directory name and
 *      crossed it.
 *   2. A store that cannot be opened names itself: path, length, budget and
 *      what to do. The raw `node:sqlite` error said only `unable to open
 *      database file`, which is what made the report unactionable.
 *
 * @module dsh-hashline-edittool/issue-456-store-open.test
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	hashStorePath,
	legacyProjectKey,
	projectKey,
} from "../../src/infra/paths.js";
import { loadHashStore, shutdownHashStore } from "../../src/domain/session/hash-store.js";
import {
	withWorkspace,
	workspaceCwd,
} from "../../src/domain/session/session-view.js";

/** The report's workspace: 70 characters, 34 non-ASCII code units, 9 separators. */
const REPORTED_WORKSPACE =
	"D:\\dev\\projects\\项目示例资料\\项目示例资料\\2024示例项目库\\_2026_科研示例\\设备示例\\pH计\\QA校准流程示例文档";
/** The report's plugin base directory: 49 characters. */
const REPORTED_BASE = "C:\\Users\\alice\\.dsh\\plugins\\dsh-hashline-edittool";

const created: string[] = [];

function workspace(prefix: string): string {
	const cwd = mkdtempSync(join(tmpdir(), `hashline-456-${prefix}-`));
	created.push(cwd);
	return cwd;
}

afterEach(() => {
	shutdownHashStore();
	for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("#456 the store path budget", () => {
	it("keeps the database and its -wal inside 259 characters for the reported shape", () => {
		expect(REPORTED_WORKSPACE).toHaveLength(70);
		expect(REPORTED_BASE).toHaveLength(49);
		const key = projectKey(REPORTED_WORKSPACE);
		expect(key).toHaveLength(54);

		const dbPath = `${REPORTED_BASE}\\${key}\\hash-store.sqlite`;
		// 49 base + 54 key + 17 file name + 2 separators.
		expect(dbPath).toHaveLength(122);
		// The `-wal` sidecar SQLite derives is part of the real budget.
		expect(dbPath.length + 4).toBeLessThanOrEqual(259);
	});

	it("shows the readable key the old layout used would have crossed it", () => {
		// On the reporter's Windows box the workspace path resolved to itself, so
		// the old key was the escaped path; resolving on THIS host would prepend
		// its own cwd, and what is being pinned is the old layout's arithmetic.
		const legacyKey = legacyProjectKey(REPORTED_WORKSPACE);
		expect(legacyKey.length).toBeGreaterThan(187);
		const legacyDb = `${REPORTED_BASE}\\${legacyKey}\\hash-store.sqlite`;
		expect(legacyDb.length + 4).toBeGreaterThan(259);
	});

	it("holds for any workspace depth because only the key has a byte cost", () => {
		const short = `C:\\w\\${projectKey("C:\\w")}\\hash-store.sqlite`;
		const deep = `C:\\w\\${projectKey(`C:\\w\\${"目录\\".repeat(200)}`)}\\hash-store.sqlite`;
		expect(deep).toHaveLength(short.length);
	});
});

describe("#456 an unopenable store names itself", () => {
	it("answers [E_STORE_OPEN] with the path, its length, the budget and the fix", async () => {
		const cwd = workspace("unopenable");
		const dbPath = hashStorePath(cwd);
		// A directory where the database file belongs: `node:sqlite` answers
		// `unable to open database file` / SQLITE_CANTOPEN, the same shape an
		// over-long Windows path produces.
		mkdirSync(dbPath, { recursive: true });

		let message = "";
		await loadHashStore(cwd).catch((error: unknown) => {
			message = error instanceof Error ? error.message : String(error);
		});

		expect(message).toContain("[E_STORE_OPEN]");
		expect(message).toContain(dbPath);
		expect(message).toContain(`${dbPath.length} characters`);
		expect(message).toContain("259");
		expect(message).toContain("Shorten the workspace path");
	});
});

describe("#456 no workspace is not the current directory", () => {
	it("runs the body outside any scope for undefined and for the empty string", async () => {
		await withWorkspace(undefined, async () => {
			expect(workspaceCwd()).toBeUndefined();
		});
		await withWorkspace("", async () => {
			expect(workspaceCwd()).toBeUndefined();
		});
	});

	it("falls back to the shared-home store instead of keying by process.cwd()", () => {
		expect(hashStorePath("")).toBe(hashStorePath());
		expect(hashStorePath("")).not.toBe(hashStorePath(process.cwd()));
	});
});
