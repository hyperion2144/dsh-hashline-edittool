/**
 * #459 / ADR-0047 — the cold tools register ON DEMAND, not at agent creation.
 *
 * The four advanced tools (`ast_grep`, `ast_edit`, `format`, `lsp`) are absent
 * from a fresh agent's surface entirely. Calling the resident `hashline_tools`
 * entry registers them — each tool and its prompt section — into the CALLING
 * agent's own scope, so the next step sees them.
 *
 * What this file pins, in order of what actually broke:
 *   - nothing is registered at creation (the old gate admitted everything
 *     because the host no longer reads a registration condition);
 *   - a stale discovery file cannot bring the tools back (its read path
 *     answered "unlocked" for a session that had never unlocked);
 *   - the unlock belongs to ONE agent (two agents in one process never share);
 *   - disposing the agent releases what the unlock added.
 *
 * @module dsh-hashline-edittool/cold-tool-gate
 */
import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { apply } from "../../src/index.js";
import { withTempDir, withHome } from "../support/fixtures.js";

const COLD = ["ast_grep", "ast_edit", "format", "lsp"];
const COLD_SECTIONS = COLD.map((tool) => `tool:${tool}`);

type Exec = (args: unknown, exec: { agent: unknown }) => unknown;
type Def = { name: string; execute?: Exec };

function makeRootCtx() {
	const calls: Array<{ event: string; handler: (p: { agent: unknown }) => void | Promise<void> }> = [];
	const pluginRegistrations: Def[] = [];
	const rootCtx = {
		get: (_name: string) => undefined,
		on: (event: string, handler: (p: { agent: unknown }) => void | Promise<void>) => {
			calls.push({ event, handler });
		},
		logger: { warn: () => undefined, info: () => undefined, error: () => undefined, debug: () => undefined },
		tools: {
			register: (def: Def) => {
				pluginRegistrations.push(def);
				return () => undefined;
			},
		},
		fs: { sandboxMode: undefined },
	};
	return { rootCtx: rootCtx as never, calls, pluginRegistrations };
}

/**
 * One fake agent: it records tools and prompt sections registered in ITS
 * scope, keeps every `ctx.effect` body so the test can await the install, and
 * records what each disposer released.
 */
function makeAgent(id: string) {
	const tools: Def[] = [];
	const sections: string[] = [];
	const released: string[] = [];
	const effects: Array<Promise<unknown>> = [];
	const agent = {
		id,
		ctx: {
			get: (name: string) =>
				name === "systemPrompt"
					? {
						section: (section: { name: string }) => {
							sections.push(section.name);
							return () => {
								released.push(section.name);
							};
						},
					}
					: undefined,
			tools: {
				register: (def: Def) => {
					tools.push(def);
					return () => {
						released.push(def.name);
						// A disposer really does remove the registration, so a test
						// asking "what is registered now?" gets the honest answer.
						const at = tools.indexOf(def);
						if (at >= 0) tools.splice(at, 1);
					};
				},
			},
			effect: (fn: () => unknown) => {
				effects.push(Promise.resolve(fn()));
				return () => undefined;
			},
		},
	};
	return { agent, tools, sections, released, effects };
}

const names = (defs: Def[]): string[] => defs.map((def) => def.name);
const coldToolsOf = (defs: Def[]): string[] => COLD.filter((tool) => names(defs).includes(tool));
const coldSectionsOf = (sections: string[]): string[] =>
	COLD_SECTIONS.filter((section) => sections.includes(section));
const entryTool = (defs: Def[]): Def | undefined =>
	defs.find((def) => def.name === "hashline_tools");

/** withTempDir + withHome, swallowing withTempDir's known teardown race. */
async function withTempHome(prefix: string, run: (cwd: string) => Promise<void>): Promise<void> {
	let dir = "";
	try {
		await withTempDir(prefix, async (cwd) => {
			dir = cwd;
			const restore = withHome(cwd);
			try {
				await run(cwd);
			} finally {
				restore();
			}
		});
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === "ENOTEMPTY" && dir !== "") {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
			return;
		}
		throw error;
	}
}

/** Boot the plugin and hand back the `agent/created` handler. */
function boot(): {
	create: (id: string) => Promise<{
		agent: ReturnType<typeof makeAgent>;
		dispose: () => void;
	}>;
} {
	const { rootCtx, calls } = makeRootCtx();
	apply(rootCtx);
	const created = calls.find((call) => call.event === "agent/created")!;
	return {
		async create(id: string) {
			const made = makeAgent(id);
			await created.handler({ agent: made.agent });
			const install = await made.effects[0]!;
			return { agent: made, dispose: install as () => void };
		},
	};
}

describe("#459 — the cold tools register on demand", () => {
	it("a fresh agent gets the entry tool and NONE of the cold tools", async () => {
		await withTempHome("cold-default-", async (dir) => {
			const restore = withHome(dir);
			try {
				const { create } = boot();
				const { agent } = await create("agent-1");

				expect(names(agent.tools)).toContain("hashline_tools");
				expect(coldToolsOf(agent.tools)).toEqual([]);
				// their prompt sections wait for the tools they document
				expect(coldSectionsOf(agent.sections)).toEqual([]);
				// the resident surfaces are untouched by the gate
				expect(names(agent.tools)).toEqual(
					expect.arrayContaining(["read", "grep", "edit", "write"]),
				);
			} finally {
				restore();
			}
		});
	});

	it("calling the entry registers the four tools AND their sections", async () => {
		await withTempHome("cold-unlock-", async (dir) => {
			const restore = withHome(dir);
			try {
				const { create } = boot();
				const { agent } = await create("agent-1");
				const entry = entryTool(agent.tools)!;

				const value = (await entry.execute!({}, { agent: agent.agent })) as {
					unlocked: string[];
				};

				expect(value.unlocked).toEqual(COLD);
				expect(coldToolsOf(agent.tools)).toEqual(COLD);
				expect(coldSectionsOf(agent.sections)).toEqual(COLD_SECTIONS);
			} finally {
				restore();
			}
		});
	});

	it("a second call is idempotent — no duplicate registrations", async () => {
		await withTempHome("cold-idempotent-", async (dir) => {
			const restore = withHome(dir);
			try {
				const { create } = boot();
				const { agent } = await create("agent-1");
				const entry = entryTool(agent.tools)!;
				const before = agent.tools.length;

				await entry.execute!({}, { agent: agent.agent });
				await entry.execute!({}, { agent: agent.agent });

				expect(agent.tools.length).toBe(before + COLD.length);
			} finally {
				restore();
			}
		});
	});

	it("the unlock belongs to ONE agent: a second agent stays cold", async () => {
		await withTempHome("cold-isolation-", async (dir) => {
			const restore = withHome(dir);
			try {
				const { create } = boot();
				const first = await create("agent-1");
				const second = await create("agent-2");

				const entry = entryTool(first.agent.tools)!;
				await entry.execute!({}, { agent: first.agent.agent });

				expect(coldToolsOf(first.agent.tools)).toEqual(COLD);
				expect(coldToolsOf(second.agent.tools)).toEqual([]);
				expect(coldSectionsOf(second.agent.sections)).toEqual([]);
			} finally {
				restore();
			}
		});
	});

	it("a stale discovery file from the old layout changes nothing (#459)", async () => {
		await withTempHome("cold-stale-state-", async (dir) => {
			const restore = withHome(dir);
			try {
				// The pre-#459 layout: a state file that unlocked OTHER sessions.
				const configDir = join(dir, ".dsh", "plugins", "dsh-hashline-edittool");
				mkdirSync(configDir, { recursive: true });
				writeFileSync(
					join(configDir, "discovered-tools.json"),
					JSON.stringify({ "some-other-session": COLD }),
				);

				const { create } = boot();
				const { agent } = await create("never-seen-before");

				expect(coldToolsOf(agent.tools)).toEqual([]);
				expect(coldSectionsOf(agent.sections)).toEqual([]);
			} finally {
				restore();
			}
		});
	});

	it("a half-failed unlock unwinds itself, and the retry registers cleanly", async () => {
		await withTempHome("cold-failure-", async (dir) => {
			const restore = withHome(dir);
			try {
				const { create } = boot();
				const { agent } = await create("agent-1");
				const entry = entryTool(agent.tools)!;
				const realRegister = agent.agent.ctx.tools.register;
				let calls = 0;
				agent.agent.ctx.tools.register = (def: Def) => {
					calls += 1;
					// The third registration fails: the first two must be unwound,
					// and the flag must stay CLEAR so a retry can try again.
					if (calls === 3) throw new Error("tool name already offered");
					return realRegister(def);
				};

				await expect(
					Promise.resolve(entry.execute!({}, { agent: agent.agent })),
				).rejects.toThrow(/already offered/);
				expect(agent.released).toEqual(expect.arrayContaining(COLD.slice(0, 2)));
				expect(coldToolsOf(agent.tools)).toEqual([]);

				agent.agent.ctx.tools.register = realRegister;
				const value = (await entry.execute!({}, { agent: agent.agent })) as {
					unlocked: string[];
				};
				expect(value.unlocked).toEqual(COLD);
				expect(coldToolsOf(agent.tools)).toEqual(COLD);
			} finally {
				restore();
			}
		});
	});

	it("disposing the agent releases everything the unlock added", async () => {
		await withTempHome("cold-dispose-", async (dir) => {
			const restore = withHome(dir);
			try {
				const { create } = boot();
				const { agent, dispose } = await create("agent-1");
				const entry = entryTool(agent.tools)!;
				await entry.execute!({}, { agent: agent.agent });

				dispose();

				for (const tool of COLD) expect(agent.released).toContain(tool);
				for (const section of COLD_SECTIONS) expect(agent.released).toContain(section);
			} finally {
				restore();
			}
		});
	});
});
