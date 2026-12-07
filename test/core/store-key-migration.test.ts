/**
 * ADR-0046: the store key is a fixed-length digest, and a workspace that still
 * has a readable-key directory is moved onto it — whole directory, before the
 * store directory is created, never merged, never deleted. Plus the
 * `workspace.txt` pointer that answers "whose key is this?".
 *
 * The round-trip case is the one #456's acceptance turns on: a REAL store with
 * served rows is moved and read back, not just a directory of files that
 * happen to be named like one.
 *
 * @module dsh-hashline-edittool/store-key-migration.test
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
	configDir,
	hashStorePath,
	legacyProjectKey,
	migrateLegacyStoreDir,
	writeWorkspacePointer,
} from "../../src/infra/paths.js";
import { loadHashStore, shutdownHashStore } from "../../src/domain/session/hash-store.js";

const created: string[] = [];

/** A fresh workspace directory; removed after the test. */
function workspace(prefix: string): string {
	const cwd = mkdtempSync(join(tmpdir(), `hashline-ws-${prefix}-`));
	created.push(cwd);
	return cwd;
}

/** The directory the pre-digest layout would have used for `cwd`. */
function legacyDirFor(cwd: string): string {
	const dir = join(configDir(), legacyProjectKey(resolvePath(cwd)));
	mkdirSync(dir, { recursive: true });
	return dir;
}

afterEach(() => {
	shutdownHashStore();
	vi.restoreAllMocks();
	for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("migrateLegacyStoreDir", () => {
	it("renames the whole legacy directory, carrying every file over", () => {
		const cwd = workspace("carry");
		const legacy = legacyDirFor(cwd);
		const names = ["hash-store.sqlite", "hash-store.sqlite-wal", "hash-store.json"];
		for (const name of names) writeFileSync(join(legacy, name), name);

		migrateLegacyStoreDir(cwd);

		const digest = configDir(cwd);
		expect(existsSync(legacy)).toBe(false);
		for (const name of names) {
			expect(readFileSync(join(digest, name), "utf8")).toBe(name);
		}
	});

	it("is a no-op when the digest directory already holds a database", () => {
		const cwd = workspace("exists");
		const legacy = legacyDirFor(cwd);
		writeFileSync(join(legacy, "hash-store.json"), "old");
		const digest = configDir(cwd);
		mkdirSync(digest, { recursive: true });
		writeFileSync(join(digest, "hash-store.sqlite"), "new");

		migrateLegacyStoreDir(cwd);

		// The two stores are deliberately never merged.
		expect(readFileSync(join(digest, "hash-store.sqlite"), "utf8")).toBe("new");
		expect(readFileSync(join(legacy, "hash-store.json"), "utf8")).toBe("old");
	});

	it("warns with both paths and moves nothing when the rename cannot happen", () => {
		const cwd = workspace("busy");
		const legacy = legacyDirFor(cwd);
		writeFileSync(join(legacy, "hash-store.json"), "old");
		// A NON-EMPTY destination fails the rename on both platforms (POSIX:
		// ENOTEMPTY, Windows: EPERM). An empty one would succeed on POSIX, which
		// is why this test seeds a file rather than an empty directory.
		const digest = configDir(cwd);
		mkdirSync(digest, { recursive: true });
		writeFileSync(join(digest, "workspace.txt"), "someone else");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => { });

		migrateLegacyStoreDir(cwd);

		expect(warn).toHaveBeenCalledTimes(1);
		const message = String(warn.mock.calls[0]?.[0] ?? "");
		expect(message).toContain(legacy);
		expect(message).toContain(digest);
		expect(readFileSync(join(legacy, "hash-store.json"), "utf8")).toBe("old");
	});

	it("does nothing at all when there is no legacy directory", () => {
		const cwd = workspace("fresh");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => { });

		migrateLegacyStoreDir(cwd);

		expect(warn).not.toHaveBeenCalled();
		expect(existsSync(configDir(cwd))).toBe(false);
	});

	it("runs on store open, before the store directory is created", async () => {
		const cwd = workspace("open");
		const legacy = legacyDirFor(cwd);
		writeFileSync(join(legacy, "carried.txt"), "carried");

		await loadHashStore(cwd);

		expect(existsSync(legacy)).toBe(false);
		expect(existsSync(join(configDir(cwd), "hash-store.sqlite"))).toBe(true);
		expect(readFileSync(join(configDir(cwd), "carried.txt"), "utf8")).toBe("carried");
	});

	it("carries a real database with its served rows (#456 acceptance)", async () => {
		const cwd = workspace("rows");
		// Build the store under today's key, write one served row, then put the
		// whole directory where the OLD layout would have kept it.
		const store = await loadHashStore(cwd);
		store.upsertServed("sess", "/p.ts", [["AAA", ""]]);
		shutdownHashStore();
		const digest = configDir(cwd);
		const legacy = join(configDir(), legacyProjectKey(resolvePath(cwd)));
		renameSync(digest, legacy);

		await loadHashStore(cwd);

		expect(existsSync(legacy)).toBe(false);
		const db = new DatabaseSync(hashStorePath(cwd), { readOnly: true });
		try {
			const count = db.prepare("SELECT COUNT(*) AS c FROM served").get() as {
				c: number;
			};
			expect(count.c).toBeGreaterThan(0);
		} finally {
			db.close();
		}
	});

	it("gives every workspace a directory of the same length", () => {
		const shallow = configDir(workspace("shallow"));
		const deep = configDir(join(workspace("deep"), "a", "b", "c", "d", "e"));
		expect(deep).toHaveLength(shallow.length);
	});
});

describe("workspace.txt", () => {
	it("records the same string the key hashes, never a realpath", async () => {
		const cwd = workspace("pointer");

		await loadHashStore(cwd);

		const pointer = readFileSync(join(configDir(cwd), "workspace.txt"), "utf8");
		expect(pointer).toBe(resolvePath(cwd));
		// A pointer that named a DIFFERENT spelling would send a reader to a
		// directory that is not this one; the round trip has to land back here.
		expect(configDir(pointer)).toBe(configDir(cwd));
	});

	it("rewrites only when the recorded path differs", async () => {
		const cwd = workspace("rewrite");
		const dir = configDir(cwd);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "workspace.txt"), "/somewhere/else");

		await writeWorkspacePointer(dir, cwd);

		expect(readFileSync(join(dir, "workspace.txt"), "utf8")).toBe(resolvePath(cwd));
	});
});
