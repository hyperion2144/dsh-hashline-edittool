/**
 * The cold-tool entry point (#421 ②) — `hashline_tools`.
 *
 * The cold tools (`ast_grep`, `ast_edit`, `format`, `lsp`) are NOT registered
 * at all until this tool is called: the executor registers them in the
 * calling agent's own scope, and the host re-assembles the tool surface every
 * step, so the next step sees them (#459, ADR-0047). Registration rides the
 * agent's scope, so the unlock lasts exactly as long as the agent does — a
 * restart starts cold again, which is the deliberate trade (a persisted unlock
 * is what let every new session start unlocked).
 *
 * This tool itself is ALWAYS registered (a discovery entry that could be
 * cold would leave nothing to discover through). Its description is the
 * model's only in-schema hint that the advanced tools exist — there is no
 * runtime fallback for a model that calls a still-cold tool by name (the
 * host answers `UNKNOWN_TOOL`); the description prevents exactly that.
 *
 * @module dsh-hashline-edittool/tools/tool-discover
 */
import { defineTool, type ToolExecution } from "@deepseek-ai/dsh-tools";

export interface DiscoverToolOptions {
	/**
	 * Register the cold tools and their prompt sections for the agent that
	 * called this tool, then return the tools' names. A repeated call is
	 * idempotent, and a missing agent is ignored.
	 */
	readonly onUnlock: (exec: ToolExecution) => readonly string[];
}

export function buildDiscoverTool(options: DiscoverToolOptions) {
	return defineTool({
		name: "hashline_tools",
		description:
			"Unlock dsh-hashline-edittool's advanced tools: ast_grep (structural code search), " +
			"ast_edit (syntax-aware edit), format (language-server formatting), and lsp (symbol " +
			"navigation + diagnostics). Call this ONCE when you need any of them; after it returns " +
			"they are callable for the rest of this session. " +
			"If you call one of them before unlocking, the call fails with UNKNOWN_TOOL — " +
			"call this tool first. Plain read/edit/write/grep need no unlocking.",
		parameters: {},
		output: {
			schema: {
				type: "object",
				additionalProperties: false,
				properties: {
					unlocked: { type: "array", items: { type: "string" } },
				},
			},
			render: (_args: unknown, value: { unlocked: string[] }) => [
				{
					type: "text",
					text: `Unlocked: ${value.unlocked.join(", ")}. They are callable from the next step.`,
				},
			],
		},
		execute: async (_args: unknown, exec: ToolExecution) => ({
			unlocked: [...options.onUnlock(exec)],
		}),
	});
}
