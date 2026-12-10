/**
 * dsh-hashline-edittool — hash-anchored read/edit/undo_last_edit/grep for
 * DeepSeek Harness — a dsh port of the hashline editor.
 *
 * Cordis host-plane plugin (mounted by the bundle's cordis.patch.yml). The
 * tools sit on TWO layers: the agent's own scope layer and the plugin's.
 *
 * - The tools that shadow a same-named built-in (`read`, `write`, `edit`,
 *   `grep`) go on the AGENT's own scope layer — the agent's nearer layer
 *   wins over the preset's (nearest layer wins in dsh's tool registry),
 *   and it is the only layer that can shadow a built-in at all. They
 *   unwind automatically when the agent is disposed.
 * - `lsp` and `apply_patch` join them on the agent's layer UNCONDITIONALLY
 *   (#418): the probe-decided placement (#398 / ADR-0032) relied on a
 *   per-process ownership check that cannot survive a restart, and the
 *   restart-resume path put both tools on the agent layer anyway — a
 *   layer whose fresh names do not reach the first turn's schema in a
 *   deployment whose preset declares no same-named built-in. The agent's
 *   own layer is the layer this install fills synchronously, so it is
 *   the layer these two live on, shadowing or not.
 * - The tools that shadow NOTHING (`ast_grep`, `ast_edit`, `undo_last_edit`,
 *   `format`, `delete`, `rename`) are registered ONCE on the plugin's own
 *   layer at plugin load, the way every other dsh plugin registers its
 *   tools. Every agent inherits them: they do not wait for an agent to
 *   exist, and they do not vanish when one ends (#398).
 *
 * The `agent/created` listener (dsh ≥ 0.1.6; the pre-rename name
 * `agent/session-start` is still registered for older harnesses) returns only
 * after the agent-scoped half is installed: the host holds a resumed
 * session's queued input until every listener has returned, so an early
 * return hands the model a half-installed tool surface on the first turn.
 *
 * The guidance sections — the cross-tool anchor discipline plus one per
 * tool — come only from the compiled defaults (#447 review: the per-preset
 * document layer was removed; the plugin no longer reads or writes
 * guidance files).
 * @module dsh-hashline-edittool
 */

import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import { ctxFsIO } from "./infra/fs-bridge.js";
import { FsSandboxController } from "./infra/sandbox.js";
import { registerReadTool } from "./tools/tool-read.js";
import { registerEditTool } from "./tools/tool-edit.js";
import { registerApplyPatchTool } from "./tools/tool-apply-patch.js";
import {
	HashlineSettingsSchema,
	installHashlineSettings,
	isApplyPatchEnabled,
	formatConfiguredServers,
	lspConfiguredServers,
	lspIdleTimeoutMs,
} from "./config.js";
import { registerUndoTool } from "./tools/tool-undo.js";
import { registerGrepTool } from "./tools/tool-grep.js";
import { registerAstGrepTool } from "./tools/tool-ast-grep.js";
import { registerLspTool } from "./tools/tool-lsp.js";
import { registerAstEditTool } from "./tools/tool-ast-edit.js";
import { registerWriteShadow } from "./tools/tool-write-shadow.js";
import { registerFormatTool } from "./tools/tool-format.js";
import { registerDeleteTool } from "./tools/tool-delete.js";
import { registerRenameTool } from "./tools/tool-rename.js";
import { buildDiscoverTool } from "./tools/tool-discover.js";
import type { ToolDefinition, ToolExecution } from "@deepseek-ai/dsh-tools";
import { buildAstGrepTool } from "./tools/tool-ast-grep.js";
import { buildAstEditTool } from "./tools/tool-ast-edit.js";
import { buildFormatTool } from "./tools/tool-format.js";
import { buildLspTool } from "./tools/tool-lsp.js";
import { COLD_TOOLS, coldSectionName, type ColdTool } from "./tools/cold-tools.js";
import { onEditSurfaceRebuild } from "./domain/edit/edit-rebuild.js";
import { LspManager, getLspManager, setLspManager } from "./lsp/manager.js";
import { subprocessTransport } from "./lsp/transport.js";
import { registerLspProvider } from "./lsp/provider.js";
import { serverArgv } from "./lsp/discovery.js";
import { agentCwd } from "./domain/session/live-cwd.js";
import { registerGrammarRoutes } from "./ast/install-route.js";
import { registerLspRoutes } from "./lsp/status-route.js";

/** How long to wait for a web server before giving up on the routes. */
const ROUTE_WAIT_MS = 15_000;

import { GUIDANCE_SECTIONS, type SectionOverride } from "./guidance.js";
import { configDir } from "./infra/paths.js";

/** Cordis plugin name used by loader diagnostics. */
export const name = "dsh-hashline-edittool";

/**
 * Services the plugin's per-agent install touches: `tools` and `systemPrompt`
 * for the shadow registrations, `fs` for the IO bridge. Cordis refuses
 * property access to an undeclared service ("cannot get property X without
 * inject"), so these MUST be listed or every agent install fails at
 * session-start.
 */
// No `settings` inject anymore: dsh 0.1.7 hands settings to `apply` as the
// plugin's own Config (every field volatile), and the document-updated
// signal rides the string-keyed event bus — no service property access left.
export const inject = ["tools", "systemPrompt", "fs"];

/** The plugin's configuration schema — the 0.1.7 settings entry surface. */
export const Config = HashlineSettingsSchema;

/** One per-agent registration bundle, disposed with the agent. */
interface AgentTools {
	dispose(): void;
}

/** The compiled sections, in default-order sequence — the only guidance source. */
export function compiledDefaultSections(): SectionOverride[] {
	return GUIDANCE_SECTIONS.map((section) => ({
		name: section.name,
		order: section.defaultOrder,
		text: section.renderDefault(),
	}));
}


/**
 * Resolve the agent scope's `systemPrompt` service (dsh ≥ 0.1.6 moved it from
 * a Context property to a scoped service — #134's follow-on). A missing
 * service degrades to a warn-and-no-op stub so losing prompt sections can
 * never fail the tool install: the tools are the contract, the sections are
 * guidance.
 */
function resolveAgentSystemPrompt(rootCtx: Context, agent: Agent): {
	section(section: SectionOverride): () => void;
} {
	const service = agent.ctx.get("systemPrompt") as
		| { section(section: SectionOverride): () => void }
		| undefined;
	if (service) return service;
	rootCtx.logger.warn(
		`dsh-hashline-edittool: systemPrompt service unavailable on agent ${agent.id}; prompt sections skipped`,
	);
	return {
		section: () => () => undefined,
	};
}

/**
 * The guidance sections for one agent: the compiled defaults, always.
 * The per-preset document layer was removed (#447 review) — the plugin no
 * longer reads or writes guidance files, so there is nothing to resolve.
 */
function resolveAgentSections(): SectionOverride[] {
	return compiledDefaultSections();
}

/**
 * Install the tools that must SHADOW the preset's built-ins on the agent's
 * own scope layer, and resolve once they are all in place.
 *
 * The host holds a resumed session's queued input until every `agent/created`
 * listener has returned (`packages/core/agent/README.md:207`), so this
 * promise is what keeps the first turn of a resumed session from seeing a
 * half-installed tool surface (#398).
 */
function installAgentTools(rootCtx: Context, agent: Agent): Promise<void> {
	let markDone!: () => void;
	let markFailed!: (error: unknown) => void;
	const ready = new Promise<void>((resolve, reject) => {
		markDone = () => resolve();
		markFailed = (error: unknown) => reject(error);
	});
	try {
		agent.ctx.effect(async () => {
			try {
				return await installAgentScopedTools(rootCtx, agent);
			} catch (error) {
				// The listener must learn the failure: the host releases a
				// resumed session's queued input the moment this listener
				// returns, so a half-installed surface would otherwise reach
				// the model unannounced.
				markFailed(error);
				return () => undefined;
			} finally {
				markDone();
			}
		});
	} catch (error) {
		// `ctx.effect` throws when the agent's scope is already gone. The
		// listener still has to RETURN — one that never settles holds the
		// host's queued input forever.
		markFailed(error);
	}
	return ready;
}

/**
 * The agent-scoped half: every tool that lives on the agent's own layer —
 * the four shadowing tools, plus `lsp` / `apply_patch` (#418) — plus the
 * compiled guidance sections.
 *
 * The tool registrations happen before the first await, so the tool
 * surface is complete the moment the agent exists.
 */
async function installAgentScopedTools(rootCtx: Context, agent: Agent): Promise<() => void> {
	// `fs` is host-plane: use the plugin's own context (covered by
	// inject) rather than the agent's scoped one, whose fiber chain does
	// not declare it. The session's LIVE working directory reaches the bridge
	// per call, asked of the host (see domain/session/live-cwd.ts).
	const io = ctxFsIO(rootCtx.fs as FileSystem, rootCtx);
	const sandbox = new FsSandboxController(rootCtx);

	// The edit surface (tool schema + its guidance section) depends on
	// `hashline.require_line_content`: when the flag flips, dispose and
	// re-register so the model's NEXT step sees the new parameter set
	// (tools are re-assembled per step — not session-snapshotted).
	let editDispose: (() => void) | undefined;
	let editSectionDispose: (() => void) | undefined;
	let reinstall: Promise<void> = Promise.resolve();
	const systemPrompt = resolveAgentSystemPrompt(rootCtx, agent);
	const installEditTool = (): void => {
		editDispose = registerEditTool(rootCtx, agent.ctx, io, sandbox);
	};
	const installEditSection = async (): Promise<void> => {
		// Re-resolve per install so a rebuilt surface picks up fresh
		// flag-aware default text.
		const sections = resolveAgentSections();
		for (const section of sections) {
			if (section.name !== "tool:edit") continue;
			editSectionDispose = systemPrompt.section(section);
		}
	};

	// The patch surface follows `apply_patch.enabled` and nothing else: off
	// removes BOTH the tool and its guidance section, and a hot flip
	// reinstalls them without restarting the session (map #401).
	let applyPatchDispose: (() => void) | undefined;
	let applyPatchSectionDispose: (() => void) | undefined;
	const installApplyPatch = (): void => {
		applyPatchDispose?.();
		applyPatchDispose = undefined;
		// The agent's own layer, unconditionally (#418): the probe-decided
		// placement fell back to the plugin layer exactly when no preset
		// built-in existed — and the restart-resume path then placed the tool
		// on the agent layer anyway, whose fresh names miss a first turn that
		// no preset declaration occupies. The agent's own layer is the layer
		// THIS install fills synchronously before the host releases the
		// queued input, so it is the only placement this plugin controls
		// end to end. Off means OFF for this agent: no tool, no guidance
		// section. The cross-agent plugin-layer disposer bookkeeping is gone
		// with the probe.
		if (!isApplyPatchEnabled()) return;
		applyPatchDispose = registerApplyPatchTool(rootCtx, agent.ctx, io, sandbox).dispose;
	};
	const installApplyPatchSection = async (): Promise<void> => {
		applyPatchSectionDispose?.();
		applyPatchSectionDispose = undefined;
		if (!isApplyPatchEnabled()) return;
		const sections = resolveAgentSections();
		for (const section of sections) {
			if (section.name !== "tool:apply_patch") continue;
			applyPatchSectionDispose = systemPrompt.section(section);
		}
	};

	const disposers: Array<() => void> = [];
	// The READ surface is registered ONCE and never rebuilt.
	//
	// It used to be gated like the edit surface, because its parameter set
	// followed `ast.enabled`: the AST sentences and the AST parameters appeared
	// together, so the model never read about a parameter it could not pass.
	// The parameters are gone — structure moved to `ast_grep` / `lsp`, whose
	// surfaces do not vary — so there is nothing left for a rebuild to react
	// to, and machinery for a change that cannot happen is its own kind of lie.
	installEditTool();
	installApplyPatch();
	disposers.push(registerReadTool(rootCtx, agent.ctx, io));
	disposers.push(registerGrepTool(rootCtx, agent.ctx, io));
	// The semantic half. omp's rule, and now ours: symbol-aware work goes to a
	// language server whenever one can be had, because it follows shadowing and
	// cross-file usage that a syntax tree cannot.
	// `lsp` is one of the COLD TOOLS since #421 ②: registered here, then
	// disposed unless the session has discovered it through `hashline_tools`
	// (the gate below is fail-open; #418's first-turn guarantee is the #398
	// listener contract — this install completes before queued input is
	// released — NOT a probe).
	// #53: the write tool is fully shadowed — it owns the auto-read preview
	// (formerly a post-execute hook) AND the write card's structured rows.
	disposers.push(registerWriteShadow(rootCtx, agent.ctx, io, sandbox));
	// #459 / ADR-0047: the four cold tools (ast_grep / ast_edit / format / lsp)
	// are NOT registered at agent creation. The resident `hashline_tools` entry
	// registers them — each tool AND its prompt section — into the CALLING
	// agent's own scope, which is the only admission path this host still
	// offers: `register` takes no condition option any more, and scoped
	// registries resolve per agent scope. The host re-assembles the tool
	// surface every step, so the step after the call sees them.
	//
	// The unlock lives in THIS closure, so it lasts exactly as long as the
	// agent it was installed for. That is deliberate: a persisted unlock is
	// what let every fresh session start unlocked (#459), and the gate exists
	// so a NEW session does not pay for these schemas at all.
	const coldDisposers: Array<() => void> = [];
	let coldUnlocked = false;
	const coldSections = resolveAgentSections();
	const coldBuilders: Record<ColdTool, () => ToolDefinition> = {
		ast_grep: () => buildAstGrepTool(io),
		ast_edit: () => buildAstEditTool(io, sandbox),
		format: () => buildFormatTool(io, sandbox),
		lsp: () => buildLspTool(io),
	};
	const unlockColdToolsFor = (exec: ToolExecution): readonly string[] => {
		const target = exec.agent;
		if (target === undefined) return [];
		if (coldUnlocked) return [...COLD_TOOLS];
		const prompt = resolveAgentSystemPrompt(rootCtx, target);
		// Collected locally and merged only on success: a register that throws
		// halfway must leave neither a half-installed surface nor an "unlocked"
		// flag, or the retry would double-register whatever landed first.
		const added: Array<() => void> = [];
		try {
			for (const tool of COLD_TOOLS) {
				added.push(target.ctx.tools.register(coldBuilders[tool]()));
				const sectionName = coldSectionName(tool);
				const section = coldSections.find((entry) => entry.name === sectionName);
				if (section !== undefined) added.push(prompt.section(section));
			}
		} catch (error) {
			for (const dispose of added.reverse()) dispose();
			throw error;
		}
		coldDisposers.push(...added);
		coldUnlocked = true;
		return [...COLD_TOOLS];
	};
	agent.ctx.tools.register(buildDiscoverTool({ onUnlock: unlockColdToolsFor }));

	const offRebuild = onEditSurfaceRebuild(() => {
		// Serialize rebuilds; a failure must not unwind the agent install.
		reinstall = reinstall.then(async () => {
			try {
				editDispose?.();
				editSectionDispose?.();
				installEditTool();
				await installEditSection();
				// The patch surface follows its own switch, so a rebuild for the
				// edit flag must leave it alone — but a flip of EITHER flag must
				// reach both, and the registry has one rebuild path.
				installApplyPatch();
				await installApplyPatchSection();
			} catch (error) {
				rootCtx.logger.warn(
					`dsh-hashline-edittool: edit surface rebuild failed for agent ${agent.id}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		});
	});
	disposers.push(offRebuild);

	// Shadow the preset's built-in tool guidance with the hashline
	// contract. Same section names on the agent's own layer win over the
	// preset's; text and order come from the compiled defaults.
	const sections = resolveAgentSections();
	for (const section of sections) {
		if (section.name === "tool:edit") {
			editSectionDispose = systemPrompt.section(section);
			continue;
		}
		if (section.name === "tool:apply_patch") continue; // installed with its switch
		// The cold tools' sections follow their TOOLS (#459): registering them
		// here would put four tool manuals in front of a session that has none
		// of the tools, which is the token cost the gate exists to avoid.
		if (COLD_TOOLS.some((tool) => coldSectionName(tool) === section.name)) continue;
		disposers.push(systemPrompt.section(section));
	}
	// The patch section follows `apply_patch.enabled`, so it is installed by the
	// same routine a hot flip runs — never by the loop above.
	await installApplyPatchSection();

	return () => {
		applyPatchDispose?.();
		applyPatchSectionDispose?.();
		editDispose?.();
		editSectionDispose?.();
		// Unlock disposers come before the loop: they are what the loop's
		// registrations would otherwise double-dispose if a cold tool's section
		// were ever also in `disposers`.
		for (const dispose of coldDisposers.splice(0)) dispose();
		for (const dispose of disposers) dispose();
	};
}

/**
 * The tools that shadow NOTHING are registered ONCE, on the plugin's own
 * context — the way every other dsh plugin registers its tools (`tool-goal`,
 * `dsh-mnemon`, ...). They need no agent context: their file access and
 * sandbox policy are host-plane products, and the session's live working
 * directory is asked of the host per call (#398).
 */
function installPluginTools(rootCtx: Context): void {
	const io = ctxFsIO(rootCtx.fs as FileSystem, rootCtx);
	const sandbox = new FsSandboxController(rootCtx);
	// Each register function takes the context whose tool layer receives the
	// registration — the plugin's own context puts them on the plugin layer,
	// which every agent inherits.
	registerUndoTool(rootCtx, rootCtx, io, sandbox);
	registerDeleteTool(rootCtx, rootCtx, io, sandbox);
	registerRenameTool(rootCtx, rootCtx, io, sandbox);
}

/**
 * Mount the bundle: initialize the store, then install tools per agent.
 *
 * `config` is the loader-resolved Config (0.1.7): every field arrives as a
 * volatile live reference, unwrapped at use time by `resolveSettings`.
 */
export function apply(rootCtx: Context, config?: unknown): void {
	// Hashline settings (separator / output_format / context_lines /
	// require_line_content / ast / lsp): applied once here and re-applied on
	// every `settings/document-updated` — the refs are read live each time.
	installHashlineSettings(rootCtx, config);

	// The tools that shadow nothing are registered once, here — on the
	// plugin layer, which every agent inherits. Registering them per agent
	// made a resumed session's first turn miss them entirely (#398).
	installPluginTools(rootCtx);

	installGrammarRoutes(rootCtx);

	// The language-server client. `subprocess` and `lsp` are both consumed
	// OPTIONALLY — neither is declared in `inject`, because declaring them
	// would stop this plugin loading at all in a deployment that has neither
	// (which is the default: the official LSP packages are not installed).
	installLspIntegration(rootCtx);

	// The per-workspace stores are opened lazily on the first tool call in
	// each workspace (there is no shared store to prune at boot anymore);
	// hashing is synchronous and dependency-free, so no warm-up is needed.

	// The per-preset guidance document layer is gone (#447 review): the
	// sections come only from the compiled defaults. Old files are left on
	// disk (they may hold user edits) and are no longer read.
	rootCtx.logger.info(
		`dsh-hashline-edittool: guidance docs are no longer read; remove ${configDir()}/<preset>/ for a clean tree`,
	);
	// dsh 0.1.6 renamed the agent-start event `agent/session-start` →
	// `agent/created` (#134). Register BOTH names: whichever the running
	// harness emits wins, the other is a silent no-op (unknown events are
	// accepted and never fired). The WeakSet makes double arrival idempotent.
	const registered = new WeakSet<Agent>();
	const onAgentStart = async ({ agent }: { agent: Agent }): Promise<void> => {
		if (registered.has(agent)) return;
		registered.add(agent);
		// #450 / ADR-0043: the manager holds NO agent reference. The slot root
		// is a per-call argument resolved from the session's live working
		// directory at the call site, so a disposed subagent can never be
		// consulted — and archiving one cannot kill the host.
		try {
			await installAgentTools(rootCtx, agent);
		} catch (error) {
			rootCtx.logger.warn(
				`dsh-hashline-edittool: failed to install tools for agent ${agent.id}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
	const onAgentLifecycle = rootCtx.on.bind(rootCtx) as (
		event: string,
		handler: (payload: { agent: Agent }) => void | Promise<void>,
	) => unknown;
	onAgentLifecycle("agent/created", onAgentStart);
	onAgentLifecycle("agent/session-start", onAgentStart);
}

/**
 * Wire the language-server client into the platform's optional services.
 *
 * Everything here is guarded: no `subprocess` means no sessions can be spawned
 * (the heuristic backend still works), and no `lsp` means there is nothing to
 * register a provider on. Neither absence is an error — they are the default
 * deployment (ADR-0008 D2/D3).
 */
/**
 * Register the grammar routes once a web server exists.
 *
 * NOT a single `get("webServer")` at apply time: `apply()` runs before the web
 * server is mounted, so that lookup found nothing and the routes never appeared.
 * The symptom was a 404 from the router for `/api/hashline/grammars` — which
 * proved the request REACHED the API layer and simply found no such route, i.e.
 * registration never happened rather than being blocked.
 *
 * Retried rather than declared in `inject`, for the same reason `subprocess` and
 * `lsp` are not: a headless deployment has no web server at all, and declaring
 * one would stop this plugin loading entirely in those profiles.
 *
 * @param rootCtx - the plugin's root context.
 */
/**
 * Register every plugin-owned route once a web server exists.
 *
 * Both route sets share this one retry: they wait for the same service, and two
 * waiters would be two opportunities to disagree about when it arrived.
 *
 * @param rootCtx - the plugin's root context.
 */
function installGrammarRoutes(rootCtx: Context): void {
	const get = (name: string): unknown => (rootCtx as unknown as { get(key: string): unknown }).get(name);
	const registerAll = (): number => {
		const webServer = get("webServer");
		// The install ACTION needs a process to run, so the LSP routes get the same
		// seam the servers themselves are spawned through. Absent in a deployment
		// without one, and the install route then declines rather than throwing —
		// reading status must not depend on being able to change the machine.
		const subprocess = get("subprocess") as { spawn?: unknown } | undefined;
		const spawn =
			typeof subprocess?.spawn === "function"
				? (subprocess.spawn.bind(subprocess) as Parameters<typeof registerLspRoutes>[1])
				: undefined;
		return registerGrammarRoutes(webServer).length + registerLspRoutes(webServer, spawn).length;
	};
	const startedAt = Date.now();
	if (registerAll() > 0) return;
	const attempt = (): void => {
		if (registerAll() > 0) return;
		if (Date.now() - startedAt > ROUTE_WAIT_MS) {
			// Headless is the expected case, so this is a note rather than a
			// warning: there is simply no HTTP carrier to register against.
			rootCtx.logger.warn(
				`dsh-hashline-edittool: no web server appeared within ${ROUTE_WAIT_MS}ms — plugin routes not registered (expected in a headless profile).`,
			);
			return;
		}
		setTimeout(attempt, 100);
	};
	setTimeout(attempt, 100);
}

/**
 * #427 review: `apply()` is NOT idempotent by itself — a settings write can
 * re-run it. A second run that built a fresh manager and re-registered the
 * teardown effect left the singleton pointing at an instance a LATER scope
 * teardown would dispose, and every LSP call then failed until the session
 * restarted. So the second and every later run REUSES the live singleton:
 * one manager, one teardown effect, registered exactly once.
 */
let lspIntegrationInstalled = false;

function installLspIntegration(rootCtx: Context): void {
	if (lspIntegrationInstalled) return;
	const get = (name: string): unknown => (rootCtx as unknown as { get(key: string): unknown }).get(name);

	const manager = new LspManager({
		spawn: (server, cwd) => {
			const subprocess = get("subprocess") as
				| {
						spawn(spec: {
							argv: readonly string[];
							cwd: string;
							stdio: { stdin: "pipe"; stdout: "pipe"; stderr: "pipe" };
							graceMs: number;
						}): unknown;
					}
				| undefined;
			if (subprocess === undefined || typeof subprocess.spawn !== "function") {
				throw new Error("The subprocess seam is not available, so no language server can be started.");
			}
			// Raw pipes: the seam's own documentation names LSP as a consumer of
			// exactly this shape, and it owns the process-tree teardown.
			const handle = subprocess.spawn({
				argv: serverArgv(server),
				cwd,
				stdio: { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
				graceMs: 2_000,
			});
			return { transport: subprocessTransport(handle as never) };
		},
		// #450: `projectRoot` is NOT a constructor option any more — discovery's
		// project-local `node_modules/.bin` search follows the CALLING directory
		// (a worktree must find its own bins, not the parent checkout's).
		//
		// Servers the user NAMED, as discovery's `configured` origin. Grouped by
		// command because that is the shape discovery wants: two languages served
		// by the same binary are one entry with two languages, not two entries
		// that would each spawn their own process.
		//
		// Read at CALL time rather than captured here, so a setting changed while
		// the plugin is loaded takes effect on the next discovery instead of
		// needing a restart. A named command is NOT checked for existence: that is
		// a fact the status surface reports, and refusing it here would make a typo
		// invisible at exactly the place that could show it.
		configured: configuredServers(),
		// The FORMATTING secondary servers (ADR-0038): a FUNCTION, read at each
		// format-slot start, so a settings change reaches the next start without
		// a restart.
		formatConfigured: formatServerEntries,
		// Read at CALL time, like `configured`: the window comes from a setting
		// the user can change while the plugin is loaded, and the change must take
		// effect without a restart.
		idleTimeoutMs: () => lspIdleTimeoutMs(),
		onFailure: (languageId, message) => {
			rootCtx.logger.warn(`dsh-hashline-edittool: language server for ${languageId} did not start: ${message}`);
		},
	});
	setLspManager(manager);

	// Registering makes US the implementation the official `lsp` tool uses, so
	// the same server process serves both (ADR-0008 D2).
	// #450: the host already hands the provider the CALLING workspace root —
	// it used to be discarded, which was harmless while one slot served every
	// directory and is a wrong-server bug now that slots are keyed by root.
	const dispose = registerLspProvider(get("lsp"), (languageId, _filePath, workspaceRoot) =>
		manager.readySessionFor(workspaceRoot, languageId),
	);

	try {
		rootCtx.effect(() => () => {
			void manager.dispose();
			dispose?.();
		});
	} catch {
		// No effect scope (older host): the sessions still shut down at exit.
	}
	lspIntegrationInstalled = true;
}

export type { AgentTools };

/**
 * The user's named servers, in the shape discovery wants.
 *
 * Grouped by command: two languages served by one binary become ONE entry with
 * two languages, because two entries would spawn two processes for one server.
 *
 * @returns configured entries, or an empty array when none are named.
 */
function configuredServers(): Array<{ command: string; languages: string[] }> {
	const byCommand = new Map<string, string[]>();
	for (const [language, command] of lspConfiguredServers()) {
		const bucket = byCommand.get(command);
		if (bucket === undefined) byCommand.set(command, [language]);
		else bucket.push(language);
	}
	return [...byCommand].map(([command, languages]) => ({ command, languages }));
}

/**
 * The user's named FORMATTING secondary servers (ADR-0038), in the shape
 * discovery wants — grouped by command like `configuredServers`, because two
 * languages served by one formatter binary are one entry, not two processes.
 *
 * @returns configured entries, or an empty array when none are named.
 */
function formatServerEntries(): Array<{ command: string; languages: string[] }> {
	const byCommand = new Map<string, string[]>();
	for (const [language, command] of formatConfiguredServers()) {
		const bucket = byCommand.get(command);
		if (bucket === undefined) byCommand.set(command, [language]);
		else bucket.push(language);
	}
	return [...byCommand].map(([command, languages]) => ({ command, languages }));
}
