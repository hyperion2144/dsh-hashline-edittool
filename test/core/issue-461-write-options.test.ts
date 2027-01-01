/**
 * #461 regression: DSH 0.4.1-alpha.1 changed `FileSystem.writeText`'s third
 * argument from an optional bare `FsWriteIntent` to a required `FsWriteOptions`
 * object (`{ createMode, expected? }`). The plugin's bridge must pass the new
 * shape or every write fails with FS_INVALID_ARGUMENT.
 * @module dsh-hashline-edittool/issue-461-write-options.test
 */

import { describe, expect, it, vi, beforeAll, afterAll } from "vitest";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath, isAbsolute } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { ctxFsIO } from "../../src/infra/fs-bridge.js";
import { FsSandboxController } from "../../src/infra/sandbox.js";
import { buildWriteShadowTool } from "../../src/tools/tool-write-shadow.js";
import { useNumberedRows } from "../support/fixtures.js";

useNumberedRows();

/** The exact 0.4.1-alpha.1 validator behavior, copied from the installed host. */
function requireWriteOptions(display: string, options: unknown) {
  const invalid = () =>
    Object.assign(new Error(`cannot write "${display}": set createMode to an integer from 0o000 through 0o777 and put the write guard in options.expected`), {
      code: "FS_INVALID_ARGUMENT",
    });
  if (typeof options !== "object" || options === null || !("createMode" in options)) throw invalid();
  if (Object.keys(options).some((key) => key !== "createMode" && key !== "expected")) throw invalid();
  const { createMode } = options as { createMode: unknown };
  if (typeof createMode !== "number" || !Number.isInteger(createMode) || createMode < 0 || createMode > 0o777) {
    throw invalid();
  }
  const guard = "expected" in options ? (options as { expected?: unknown }).expected : undefined;
  if (guard === undefined) return { createMode };
  if (typeof guard !== "object" || guard === null || !("kind" in guard)) throw invalid();
  const g = guard as { kind?: unknown; version?: unknown };
  if (g.kind === "createIfAbsent" && Object.keys(guard).length === 1) {
    return { createMode, expected: { kind: "createIfAbsent" } };
  }
  if (g.kind === "replaceIfVersion" && typeof g.version === "string" && Object.keys(guard).length === 2) {
    return { createMode, expected: { kind: "replaceIfVersion", version: g.version } };
  }
  throw invalid();
}

function makeBridgeFixture(waterfallResult: unknown) {
  const received: unknown[] = [];
  const fs = {
    resolve: vi.fn(async () => ({ targetKey: "tk-1", displayPath: "/abs/file.txt" })),
    processPath: vi.fn(() => "/abs/file.txt"),
    writeText: vi.fn(async (_target: unknown, _content: string, options: unknown) => {
      received.push(options);
      requireWriteOptions("/abs/file.txt", options);
      return { version: "v2", operation: "update", before: "a", after: "b" };
    }),
    stat: vi.fn(async () => ({ version: "v1" })),
  };
  const ctx = {
    waterfall: vi.fn(async () => waterfallResult),
    emit: vi.fn(),
  } as unknown as Context;
  return { io: ctxFsIO(fs as never, ctx), received, fs };
}

function makeDiskFs(root: string) {
  const resolveTarget = (input: string, opts?: { cwd?: string }) => {
    const abs = isAbsolute(input) ? input : resolvePath(opts?.cwd ?? root, input);
    return { targetKey: abs, displayPath: abs };
  };
  const fs = {
    resolve: vi.fn(async (input: string, opts?: { cwd?: string }) => resolveTarget(input, opts)),
    processPath: (target: { displayPath: string }) => target.displayPath,
    readText: vi.fn(async (target: { displayPath: string }) => {
      try {
        return await readFile(target.displayPath, "utf-8");
      } catch (error) {
        if ((error as { code?: string })?.code === "ENOENT") {
          throw Object.assign(new Error("not found"), { code: "FS_NOT_FOUND" });
        }
        throw error;
      }
    }),
    readBytes: vi.fn(async (target: { displayPath: string }) => readFile(target.displayPath)),
    stat: vi.fn(async (target: { displayPath: string }) => {
      try {
        const info = await stat(target.displayPath);
        return { version: `v-${info.size}`, type: info.isFile() ? "file" : "other", size: info.size };
      } catch (error) {
        if ((error as { code?: string })?.code === "ENOENT") return undefined;
        throw error;
      }
    }),
    writeText: vi.fn(async (target: { displayPath: string }, content: string, options: unknown) => {
      const { createMode } = requireWriteOptions(target.displayPath, options);
      let existed = true;
      try {
        await stat(target.displayPath);
      } catch {
        existed = false;
      }
      if (existed) {
        await writeFile(target.displayPath, content, "utf-8");
      } else {
        await writeFile(target.displayPath, content, { encoding: "utf-8", mode: createMode });
      }
      return { operation: existed ? "update" : "create", version: "v-written", before: null, after: content };
    }),
  };
  return fs;
}

function makeExec(cwd: string): (args: unknown) => ToolRunContext {
  return (args: unknown) =>
    ({
      signal: new AbortController().signal,
      agent: { id: "test-session", session: { id: "test-session", header: { cwd } } },
      arguments: args,
    }) as unknown as ToolRunContext;
}

describe("#461 writeText options contract", () => {
  it("passes createMode 0o644 and puts the guard in options.expected", async () => {
    const { io, received } = makeBridgeFixture({ kind: "replaceIfVersion", version: "v1" });
    await expect(io.writeText("/abs/file.txt", "content", undefined, {} as never)).resolves.toBeUndefined();
    expect(received).toEqual([
      { createMode: 0o644, expected: { kind: "replaceIfVersion", version: "v1" } },
    ]);
  });

  it("omits expected on an unconditional write and keeps only createMode 0o644", async () => {
    const { io, received } = makeBridgeFixture(undefined);
    await expect(io.writeText("/abs/file.txt", "content")).resolves.toBeUndefined();
    expect(received).toEqual([{ createMode: 0o644 }]);
    expect(Object.keys(received[0] as object)).toEqual(["createMode"]);
  });

  describe("write tool over the new-contract backend", () => {
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), "hashline-461-"));
    });
    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("creates a file end-to-end through ctxFsIO when the host enforces FsWriteOptions", async () => {
      const hostFs = makeDiskFs(dir);
      const ctx = {
        waterfall: vi.fn(async () => undefined),
        emit: vi.fn(),
      } as unknown as Context;
      const io = ctxFsIO(hostFs as never, ctx);
      const sandbox = new FsSandboxController({ fs: { sandboxMode: undefined }, get: () => undefined } as never);
      const tool = buildWriteShadowTool(io, sandbox);
      const result = (await tool.execute({ file_path: "created.txt", content: "hello\n" }, makeExec(dir)({}))) as { operation: string; after: string };
      expect(result.operation).toBe("create");
      expect(result.after).toBe("hello\n");
      expect(await readFile(join(dir, "created.txt"), "utf-8")).toBe("hello\n");
      expect(hostFs.writeText).toHaveBeenCalledWith(
        expect.objectContaining({ displayPath: join(dir, "created.txt") }),
        "hello\n",
        { createMode: 0o644 },
        expect.anything(),
        undefined,
      );
    });

    it.skipIf(process.platform === "win32")("overwrites an existing file and preserves its permission bits", async () => {
      const hostFs = makeDiskFs(dir);
      const ctx = {
        waterfall: vi.fn(async () => undefined),
        emit: vi.fn(),
      } as unknown as Context;
      const io = ctxFsIO(hostFs as never, ctx);
      const sandbox = new FsSandboxController({ fs: { sandboxMode: undefined }, get: () => undefined } as never);
      const tool = buildWriteShadowTool(io, sandbox);
      const file = join(dir, "existing.txt");
      await writeFile(file, "old\n", "utf-8");
      await chmod(file, 0o600);
      const result = (await tool.execute({ file_path: "existing.txt", content: "new\n" }, makeExec(dir)({}))) as { operation: string; after: string };
      expect(result.operation).toBe("update");
      expect(await readFile(file, "utf-8")).toBe("new\n");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(hostFs.writeText).toHaveBeenCalledWith(
        expect.objectContaining({ displayPath: file }),
        "new\n",
        { createMode: 0o644 },
        expect.anything(),
        undefined,
      );
    });
  });
});
