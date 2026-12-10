---
# AGENTS.md — dsh-hashline-edittool
# Level 0 progressive-loading entry point. Keep this file short: project
# identity, critical rules, minimal orientation, verification, navigation.
# Detailed knowledge lives in docs/ and is reached through the map below.
#
# l0_domains lets an agent decide which domain is relevant WITHOUT opening it.
# One line per domain. Domains without durable knowledge are omitted.
l0_domains:
  decisions: "ADRs 0001–0047: anchor lifecycle, error conversion, sparse + bounded anchors, alignment, the `lines` line array, streaming segmented responses, read windows (anchor cursors + the one-sentence tail), partial-failure visibility, argv-length budgets for subprocesses, the binary-tolerant search read (`grep` searches what `read`/`edit` refuse, and does not serve it), fidelity classification (a lossless refusal is served and editable; a lossy read is refused by `edit`), the grep search engine (one `rg --json` invocation walks the path with ripgrep own ignore rules; the plugin keeps the anchors, the budget and the spill, and there is no second engine), the grep hit counts (the parsed output IS the count — no second counting pass; every section ends with its own count line and `truncatedBy` names the cut), the format tool, the unified diff presentation (file header, hunk header with scope name, `~` marks stale anchors; the row shape `<+|-><anchor>:<content>` is unchanged), LSP failed-slot retry (bounded backoff + `status`/`warm`), the toolview takeover priority (`-2`; equal key + equal priority throws, so the lowest value in the shared shadow band renders), the delete tool (host unlink with a rebuilt sandbox fence, four-family path purge, and a close-time VACUUM), the rename tool (host rename with a two-sided fence, two observations, and a four-family path migration that never rewrites anchors), the write preview modes (`write.preview`: full | diff | confirmation; diff reuses the unified-diff renderer, confirmation serves nothing), the host-text key wire contract (stable keys + params over the wire, resolved by the client's `t()`; platform fallback titles stay English), and the read-window truncation flag (`truncated` is set only where a continuation is minted — not the same as ending early), and the LSP diagnostic freshness contract (a late report speaks about the file's NEWEST write, or about nothing), and the live working directory (a tool call resolves its paths against the session's LIVE cwd — asked of the host's `workingDirectory` service, never the frozen session header), and the tool registration layers (a tool that must shadow a built-in stays on the agent's own layer; one that shadows nothing is registered once on the plugin layer; the agent/created listener returns only after the install completes), and the LSP navigation operations (definition, references, implementation and hover at a cursor, with only `symbol` named and every hit served as a row on its own file; capability is checked before the request, and a non-UTF-16 position encoding is refused at the handshake), and the line space (ripgrep's `\n` model: CRLF folds, a bare CR is a character, and no tool translates between two spaces), and the grep pipeline bounds (one invocation, a 20 MB raw-output ceiling, a 2000-byte row preview, a 250-hit inline cap, loud failure, and an anchor store addressed by a streaming sha256 file identity), and the `apply_patch` change-set tool (a separate tool from `edit` because the two failure models conflict — the whole patch is preflighted and refused together, then applied in order and stopped without rollback; grammar A′ = file sections (`file` / `new` / `move` / `remove`) with anchor hunks (`replace` / `insert` / `delete`), every content line `+`-prefixed and the old text never copied; default-on, registered on the agent layer unconditionally (#418 amends ADR-0032; measured limit: a fresh agent-layer name misses the resume-instant turn — no preset placeholder to replace — and lands in the schema from the per-step re-assembly on), and the formatting secondary slot (ADR-0038 decision C: one language may run a second, formatter-only server named under `format.servers.<id>`; only formatting routes to it, every other caller keeps the primary slot, and no setting is byte-for-byte today; decision A is the recorded fallback), and the LSP diagnostic identity (a diagnostic re-push of the same file+range+message+source+code is suppressed to one summary line — only NEW findings become rows, #429/ADR-0039), and the single-source deepening (the disk write transaction is the one entry point; mirror bookkeeping failure no longer reports written files as failed, #435/ADR-0040), and the format-pass anchor inheritance (ADR-0041: a formatter's output advances the persisted anchor state through the same hunk-aware edit transform — one anchor family per file, the persisted store; whole-file pure assignment serves transient previews only, #442), and the prompt-surface layering (ADR-0042: a tool's schema description states its purpose plus at most one contract sentence, the per-field schema descriptions carry the mechanical reference, and the injected sections carry the behavioral discipline — intro plus ≤5 bullets each, with a cross-tool `anchors` section as the anchor discipline's single home and one section per tool; every section registers on the agent layer, the #413 default-branch loss fixed and pinned, #447), and the op authority (ADR-0044: `op` is the only authority over which fields an `edit` item reads — a known field belonging to a different op is IGNORED and named in `warnings`, never refused; a MISSING required field is still `[E_BAD_SHAPE]`, and unknown keys stay refused, #452), and the program-not-shim rule (ADR-0045: a spawned command is named by its PROGRAM, never by one of its shims — a bare `npm` goes through `cmd.exe` and cmd's PATHEXT picks `npm.exe` or `npm.cmd`, so Scoop/nvm/Chocolatey installs work; the catalog's answer and the spawn's argv read one constant, #453), and the hashed store key (ADR-0046: the store directory is named by the SHA-256 of the resolved workspace path, base36, a constant 54 characters however deep the workspace and however long `DSH_HOME` — no truncation, no case fold — with `workspace.txt` beside it recording the same resolved path, a legacy readable-key directory renamed over whole before the store directory is created, an empty working directory meaning \"no workspace\" rather than the current one, and an unopenable store answering `[E_STORE_OPEN]` with the path, its length and the Windows budget), and the on-demand cold tools (ADR-0047: `ast_grep` / `ast_edit` / `format` / `lsp` are not registered at agent creation at all — the resident `hashline_tools` entry registers each tool and its prompt section into the CALLING agent's own scope through `exec.agent`, idempotently and per agent, and the step re-assembly picks them up; the unlock lives in memory only, so a restart starts cold again, and the persisted discovery state is gone, #459)"
  workflows: "Release & publish procedure — tag-first, npm publish gated on the tag"
  agents: "Issue tracker, triage labels, and domain-doc conventions for the engineering skills"
  reference: "The anchor contract, tool surface, settings, error codes, DSH support (README)"
  history: "Superseded specs and research records, kept because they explain the current shape"
---

# dsh-hashline-edittool

A [DeepSeek Harness](https://github.com/deepseek-ai) (`dsh`) plugin that replaces
the built-in `read` / `edit` / `write` / `grep` tools with **hash-anchored**
versions and adds `delete`, `rename`, `undo_last_edit`, `ast_grep`, `ast_edit` and `lsp` on top. It
ships as one npm package: host plugin + web card plugin + prompt sections,
mounted by a single bundle patch.

## Critical rules

1. **Verify before you commit.** `npm run typecheck` and `npm test` must pass at
   the repo root, and `npm run typecheck -w client` + `npm test -w client` for
   the companion client package. CI runs the same set on Ubuntu (Node 22 + 24),
   Windows (Node 22), and the client workspace — a POSIX-only run cannot see the
   Windows path/home assumptions.
2. **PR first for code; docs go straight to `main`.** A code change lands via a
   branch + PR against `main`, with `Closes #NN` (or `Part of #NN`) at the
   **end** of the body. A **documentation-only** change (`.md`) is pushed
   directly to `main` — no branch, no PR. See
   [`.agents/skills/git-std.md`](.agents/skills/git-std.md).
3. **Releasing is tag-first and tag-gated** — never `npm publish` before the tag
   exists, and never publish without an explicit instruction to release. Full
   procedure: [`docs/workflows/release.md`](docs/workflows/release.md).
4. **Keep the two READMEs in sync.** [`README.md`](README.md) and
   [`README.zh.md`](README.zh.md) are mirrors; a user-visible change lands in
   both. `CHANGELOG.md` entries are written in Chinese under `[Unreleased]` —
   one line per change saying what it is, plus the issue ref. The GitHub Release
   body is copied from that section verbatim, so root causes, test lists, file
   paths and CI numbers belong in the ADR, the PR body or the ticket instead.
5. **Host SDK packages stay out of `dependencies`.** `@deepseek-ai/*` belongs in
   `devDependencies` (types/test) or `peerDependencies` — currently only
   `@deepseek-ai/schemastery`.
6. **Never delete a superseded document.** Mark it in place
   (`> Status: Superseded by <path>`) and leave it as the historical record;
   never leave it reading as current.

## Orientation

```text
src/        host plugin: tools/ → domain/ → render/ + contract/ → hashline/ + infra/,
            plus lsp/, ast/, guidance/          (dependencies point one way)
client/     web card plugin (npm workspace): renders every card from
            presentationMeta — the model text and the UI never parse each other
test/       vitest suite (test/core)
scripts/    release, changelog, build, diagnostics, schema verification
docs/       adr/ · workflows/ · agents/ · research/ · specs
```

The anchor contract, tool table, settings, error codes and DSH version support
are owned by [`README.md`](README.md); the domain vocabulary is owned by
[`CONTEXT.md`](CONTEXT.md). Do not restate them here.

## Memory navigation

```text
AGENTS.md (you are here, L0)
    ↓
docs/adr/                          ← decisions: why the contract is shaped this way
docs/workflows/release.md          ← the release & publish procedure
docs/agents/                       ← issue tracker · triage labels · domain-doc conventions
docs/research/                     ← measurements and investigations behind the decisions
README.md                          ← the authoritative reference for the current contract
CONTEXT.md                         ← glossary: anchor, served, inheritance, exclusivity, …
CHANGELOG.md                       ← what shipped, version by version
```

Read an ADR before changing the area it governs; if your change contradicts one,
surface it rather than silently overriding it. Knowledge changes to this memory
layer are logged in [`docs/CHANGELOG-MEMORY.md`](docs/CHANGELOG-MEMORY.md).

## Agent & skill conventions

- **Issues and specs** live as GitHub Issues on `hyperion2144/dsh-hashline-edittool`
  and are read/written with the `gh` CLI — [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md).
- **Triage labels** keep the five canonical names — [`docs/agents/triage-labels.md`](docs/agents/triage-labels.md).
- **Domain docs** are single-context: one root `CONTEXT.md` plus `docs/adr/` —
  [`docs/agents/domain.md`](docs/agents/domain.md).
