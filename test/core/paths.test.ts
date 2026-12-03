import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname, resolve as resolvePath } from "node:path";
import { defaultDshHome } from "@deepseek-ai/dsh-home-paths";
import {
	configDir,
	hashStorePath,
	hashStoreDir,
	legacyProjectKey,
	projectKey,
} from "../../src/infra/paths.js";

describe("configDir", () => {
	it("returns the store dir under the default DSH home when DSH_HOME is unset", () => {
		const previousDsh = process.env.DSH_HOME;
		delete process.env.DSH_HOME;
		try {
			expect(configDir()).toBe(
				join(defaultDshHome(), "plugins", "dsh-hashline-edittool"),
			);
		} finally {
			if (previousDsh === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = previousDsh;
		}
	});

	it("uses DSH_HOME when set", () => {
		const previousDsh = process.env.DSH_HOME;
		// A platform-LEGAL absolute root. The old "/custom/dsh" is drive-relative
		// on Windows (a leading separator with no drive), so resolving it gained the
		// current drive and the expectation — built with the platform's own join —
		// no longer matched. A temp path is absolute on every platform.
		process.env.DSH_HOME = join(tmpdir(), "dsh-custom-home");
		try {
			expect(configDir()).toBe(join(process.env.DSH_HOME, "plugins", "dsh-hashline-edittool"));
		} finally {
			if (previousDsh === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = previousDsh;
		}
	});

	it("ignores an empty DSH_HOME", () => {
		const previousDsh = process.env.DSH_HOME;
		process.env.DSH_HOME = "   ";
		try {
			expect(configDir()).toBe(
				join(defaultDshHome(), "plugins", "dsh-hashline-edittool"),
			);
		} finally {
			if (previousDsh === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = previousDsh;
		}
	});

	it("keys the store by the digest of the workspace under the plugin base", () => {
		const previousDsh = process.env.DSH_HOME;
		process.env.DSH_HOME = join(tmpdir(), "dsh-home");
		try {
			const base = configDir();
			const withCwd = configDir("/home/user/my-project");
			expect(dirname(withCwd)).toBe(base);
			expect(withCwd).not.toBe(base);
			expect(configDir("/home/user/other-project")).not.toBe(withCwd);
		} finally {
			if (previousDsh === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = previousDsh;
		}
	});
});

describe("projectKey", () => {
	it("is a fixed-width base36 digest of the resolved path", () => {
		const key = projectKey("/home/user/my-project");
		expect(key).toMatch(/^--[0-9a-z]{50}--$/);
		expect(key).toBe(projectKey("/home/user/my-project"));
		expect(projectKey("/home/user/other-project")).not.toBe(key);
	});

	it("keeps the key 54 characters wide however deep the workspace is", () => {
		const deep = resolvePath("/", ...Array.from({ length: 60 }, (_, i) => `segment-${i}`));
		expect(projectKey(deep)).toHaveLength(54);
		expect(projectKey("/")).toHaveLength(54);
	});

	it("hashes the resolved path, not the argument as written", () => {
		expect(projectKey("a/../b")).toBe(projectKey(resolvePath("b")));
	});

	it("preserves case: two spellings are two keys, never one merged store", () => {
		expect(projectKey("/home/User/project")).not.toBe(projectKey("/home/user/project"));
	});

	it("pins the ADR-0046 formula: base36 of all 256 digest bits, 50 digits", () => {
		// Restated from the ADR rather than from the implementation: the digest of
		// the resolved path as UTF-8, in base36, left-padded to 50. A hex or
		// truncated encoding, a case fold, or a missing resolve all show up here.
		const spec = (cwd: string): string => {
			const hex = createHash("sha256").update(resolvePath(cwd), "utf8").digest("hex");
			return `--${BigInt(`0x${hex}`).toString(36).padStart(50, "0")}--`;
		};
		for (const cwd of ["/home/user/my-project", ".", "relative/dir", "C:\\tmp\\x"]) {
			expect(projectKey(cwd)).toBe(spec(cwd));
		}
	});
});

describe("legacyProjectKey", () => {
	// The frozen pre-hash encoder: only the directory migration reads it, so its
	// output must not drift. These goldens are what the old layout wrote on disk.
	it("pins the readable key the legacy layout used (golden)", () => {
		expect(legacyProjectKey("/home/user/my-project")).toBe(
			"--home-user-my-project--",
		);
		expect(legacyProjectKey("C:\\Users\\me\\项目")).toBe("--C-Users-me-~9879~76EE--");
	});

	it("is bounded at 255 characters even for a deep, escaped path", () => {
		const deep = resolvePath("/", ...Array.from({ length: 40 }, (_, i) => `项目${i}`));
		expect(legacyProjectKey(deep).length).toBeLessThanOrEqual(255);
	});
});

describe("hashStorePath", () => {
	it("returns the hash store file path", () => {
		const path = hashStorePath();
		expect(path).toBe(join(configDir(), "hash-store.sqlite"));
	});
});

describe("hashStoreDir", () => {
	it("returns the directory of the hash store path", () => {
		const dir = hashStoreDir();
		expect(dir).toBe(dirname(hashStorePath()));
	});
});
