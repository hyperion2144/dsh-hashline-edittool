/**
 * The cold tools — the ones an agent does not start with (#421 ②, reworked by
 * #459 / ADR-0047).
 *
 * The names live here, not in the discovery entry, so the entry stays a
 * generic "call me to register the rest" tool and the LIST stays one exported
 * constant that the installer, the unlock path and the tests all read. The
 * prompt section a cold tool owns is derived from its name (`tool:<name>`),
 * never spelled out twice.
 *
 * @module dsh-hashline-edittool/tools/cold-tools
 */

/** The tools that stay unregistered until `hashline_tools` is called. */
export const COLD_TOOLS = ["ast_grep", "ast_edit", "format", "lsp"] as const;

export type ColdTool = (typeof COLD_TOOLS)[number];

/**
 * The prompt section one cold tool owns. Same derivation the host uses for a
 * tool that declares `guidance` without a section name, so a future switch to
 * `ToolDefinition.guidance` would not need this function to change meaning.
 *
 * @param tool - the cold tool's name.
 */
export function coldSectionName(tool: ColdTool): string {
	return `tool:${tool}`;
}
