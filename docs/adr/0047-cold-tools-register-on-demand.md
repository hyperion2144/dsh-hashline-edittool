---
title: "ADR-0047: The cold tools register on demand, in the calling agent's scope"
type: decision
status: Accepted
date: 2026-12-10
issue: 459
supersedes: "0037-cold-tool-discovery-gate.md"
---

# ADR-0047: The cold tools register on demand, in the calling agent's scope

## Context

[ADR-0037](0037-cold-tool-discovery-gate.md) kept `ast_grep`, `ast_edit`,
`format` and `lsp` off the wire surface until a session called the resident
`hashline_tools` entry. It rested on two mechanisms, and both stopped holding:

1. **Registration-time admission.** The four tools registered once per agent
   with a second argument, `register(definition, { when })`, which the host
   evaluated on every step. That option was introduced for this shape and later
   removed when scoped tool registries landed: today
   `ToolsService.register(tool: ToolDefinition): () => void` takes one
   parameter. A second argument is silently ignored — not rejected, not warned —
   so every tool registered this way is always admitted. The plugin compiled
   against an older host SDK whose types still declared the option, so
   `typecheck` could not see the divergence either.
2. **A persisted unlock.** The gate read `discovered-tools.json`, and its read
   path answered "unlocked" whenever the file existed but had no entry for the
   asking session — it only answered "locked" when the whole file was absent.
   One session unlocking once therefore unlocked every later session on that
   machine, from its first step.

Either defect alone defeated the gate. Together they made the token saving
invisible in practice while the surface it was protecting stayed on every
request. Measured today: 3,573 tokens for all twelve definitions, of which the
cold four hold 988 — what a fresh session now sends, 2,585.

The host does still offer a mechanism for exactly this shape: `register`
returns the disposer that unregisters the tool and its guidance, registrations
are scoped, the tool surface is re-assembled every step, and
`ToolExecution.agent` identifies the agent a call came from. The MCP client
already loads tools this way — an on-demand loader registers the selected
definitions into the calling agent's own scope and keeps them in memory.

## Decision

**D1 Nothing cold is registered at agent creation.** The installer registers
the resident surface and the `hashline_tools` entry, and stops. A fresh agent's
tool registry contains none of the four cold tools and none of their prompt
sections.

**D2 The entry registers the tools into the CALLING agent's scope.** Its
`execute` reads `exec.agent`, registers each cold tool through that agent's
`ctx.tools.register(...)`, and returns the names. The host re-assembles the
surface every step, so the step after the call sees them. An executor with no
agent (a preview, a test seam) registers nothing and says so.

**D3 A tool and its prompt section move together.** The section is registered
in the same unlock pass and disposed with the tool, so a session never reads a
manual for a tool it does not have. The section name is derived from the tool
name (`tool:<name>`), never spelled out twice.

**D4 The unlock is per-agent and in memory.** It is captured in the
installation closure, so it lasts exactly as long as the agent does, and a
second call is idempotent. A DSH restart, or a new agent, starts cold again and
the model calls `hashline_tools` once more.

This is the deliberate trade, and it is a reversal of ADR-0037's persistence
decision. A persisted unlock is what let every fresh session start unlocked;
the gate exists so that a NEW session does not pay for these schemas at all,
and a session that has to spend one cheap call to opt in still gets the saving.
The entry's description says so instead of promising permanence.

**D5 The persisted state file is gone.** The discovery module is removed, not
kept as a fallback: a fallback path that nothing tests is the defect it was
guarding against. A stale `discovered-tools.json` left on disk is inert — no
code reads it — and there is a test pinning that.

## Consequences

- A fresh session's measured surface drops from 3,573 to 2,585 tokens (the cold
  four's 988). `benchmark/schema-tokens.mjs` now reports BOTH numbers — ALL for
  the definition ceiling the budget gate protects, FRESH for what a session
  actually sends — so the saving is measured rather than asserted.
- The four sections contribute their own reduction: a session that never
  unlocks no longer reads four tool manuals in its system prompt.
- `hashline_tools` becomes load-bearing rather than a formality. Its
  description must stay honest about the cost of not calling it: there is no
  runtime fallback for a call to a cold tool by name — the host answers
  `UNKNOWN_TOOL`.
- A different agent in the same process re-registers its own copy. Residency
  was already per agent under ADR-0037; what changes is that the registration
  itself is now per agent.
- Anything that assumed cross-restart admission (a workflow that spent its
  first turn on `ast_grep` without the entry) now needs the one call. The
  failure is loud and self-describing (`UNKNOWN_TOOL` plus the entry's
  description), not silent.

## Alternatives

- **Keep the persisted flag and register conditionally in the installer.** The
  host no longer offers a per-step admission condition, so the only place left
  to decide is installation time — which cannot know about a call that has not
  happened yet without a second mechanism (the state file) that had already
  failed once.
- **Re-derive the unlock from the hash store.** The store is per workspace and
  opens inside a tool call; agent creation happens outside any workspace scope.
  ADR-0037 rejected this for the same reason, and it remains right.
- **Ship a setting that forces the cold tools resident.** This is the escape
  hatch ADR-0037 recorded for the case where the entry's description proves
  insufficient. It is not needed for the defect being fixed and would restore
  the token cost for everyone who leaves it on, so it stays unbuilt until a
  concrete report asks for it.
- **Use `ToolDefinition.guidance` to bundle tool and section in one
  registration.** That is the host's preferred shape and would replace D3's
  two-call unlock with one. The plugin's pinned SDK does not declare the field
  yet, so this record leaves D3 explicit rather than taking a dependency bump
  inside a bug fix. A future bump can collapse the two calls without changing
  any behaviour this ADR promises.
