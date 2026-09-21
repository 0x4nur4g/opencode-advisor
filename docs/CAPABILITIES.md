# Advisor Plugin Capability Matrix

Clear separation of implemented server behavior from host-gated
behavior and root-session limitations. This document is the canonical
reference for what the plugin can and cannot do at each integration layer.

---

## Implemented: Server Plugin (MVP)

The server plugin (`src/index.ts`) is the core runtime. It runs inside the
OpenCode server process and handles all advisor review logic.

| Capability | Status | Notes |
|---|---|---|
| Plugin definition | implemented literal `{ id, setup }` default export | V2 entrypoint; no `Plugin.define` at runtime |
| Hidden deny-all advisor agents | implemented `ctx.agent.transform` | One per persona, `hidden: true`, `permissions: deny-all` |
| Built-in default advisor | implemented omitted `advisors` + `enabled: true` | One built-in "Skeptic" persona bound to `defaultModel`, marked `[builtin]` in `advisor-status`; explicit `advisors` array replaces the default entirely; explicit `[]` registers none |
| Deterministic generation sessions | implemented sha256-based IDs | One per project+persona, root sessions (no parentID) |
| Transient text generation | implemented `ctx.session.generate` | Reviewer inference path |
| Event-driven step review | implemented `ctx.event.subscribe` | Volatile event stream with reconnect |
| Context hook resync | implemented `ctx.session.hook("context")` | Fingerprint-based cursor, transcript isolation |
| Durable synthetic advice | implemented `ctx.session.synthetic` | XML body + description + metadata |
| Severity-aware delivery | implemented explicit `delivery`/`resume` fields + post-only failure retry | nit/concern/blocker matrix with cooldown; advisory posts never rely on the host delivery default; a failed post is attempted once at emission plus at most 3 bounded retries on later session events (4 total post attempts) before abandonment — post-only, no regeneration — and dedupe commits only after successful admission |
| Noise/dedupe suppression | implemented NFKC, FIFO, strict escalation | Code-enforced, not prompt-dependent |
| Hazard quarantine | implemented provenance-aware blocklist | Output-only directives without matching evidence |
| Secret redaction | implemented regex-based | PATs, API keys, JWTs, env vars |
| WATCHDOG.md discovery | implemented broad-to-specific | ~/.config/opencode/, project root -> session dir |
| Multi-advisor fan-out | implemented parallel with semaphore | Configurable maxParallel |
| Failure/backpressure | implemented retry, drop, halt | 3-attempt retry, 3-cycle halt |
| Health state machine | implemented disabled->ready->running->halted | Quota classification, health notices |
| Estimated usage | implemented char/4 tokens | Labeled as estimates |
| Commands: status/reset | implemented direct callback commands | `advisor-status` and `advisor-reset` read/mutate in-memory runtime state and deliver a notification via `ctx.session.synthetic`; notifications posted `resume:false` (recorded without scheduling execution — zero generation on invocation); zero model generation, no tool call. No model-callable tools |
| Model resolution | implemented precedence: per-advisor > default > no_model | `followPrimary` accepted in config but deferred (skipped as follow_primary). Unresolved model = no_model, not silent fallback. The resolved ref is bound explicitly on the advisor session at creation (create-time `model: { id, providerID, variant? }`) — hosts resolve a session's run model from the session/config default otherwise — and `ctx.session.generate` accepts only sessionID+prompt, so binding must happen at the create boundary |

---

## Host-Gated: Requires Upstream API Changes

These capabilities are documented and proposed in [UPSTREAM.md](./UPSTREAM.md)
but cannot be implemented until the OpenCode V2 plugin API is extended.

| Capability | Gate | Proposal |
|---|---|---|
| Child session lifecycle | `session.create` omits `parentID` | UPSTREAM section 1 |
| Session cleanup | no `session.remove` in plugin API | UPSTREAM section 1 |
| Exact generation usage | `generate` returns text only | UPSTREAM section 2 |
| Generation cost attribution | no cost in generate result | UPSTREAM section 2 |
| Hook name stability | `request` vs `context` divergence | UPSTREAM section 4 |

---

## Root-Session Limitation

The most significant architectural limitation of the current plugin API
is the absence of child session support.

### What this means

- Advisor sessions are created as **root sessions** with deterministic IDs
- They appear in the session list alongside user sessions
- They cannot be cleaned up on plugin dispose (no `session.remove`)
- They cannot be titled or labeled as advisor sessions
- They cannot be linked to their parent primary session

### Why deterministic IDs help

The plugin uses SHA256-based deterministic IDs:
```
ses_advisor_<sha256(directory + workspaceID + pluginID + slug).slice(0, 32)>
```

This prevents unbounded duplication - the same project+persona always
reuses the same session. Without this, every plugin reload would create
a new root session.

### What's needed

Exposing `parentID` in `ctx.session.create` and adding `ctx.session.remove`
would let advisor sessions be children of the primary session, visible
only in context, and cleanly removable. This is the #1 upstream request.

---

## Phase 5: Read-Only Investigation Tools - Disabled

Phase 5 of the implementation plan calls for read-only investigation tools
(`read`, `grep`, `glob`) granted to advisor personas. These are **intentionally
disabled** in the current release.

### Why disabled

1. **No child session lifecycle.** Advisor sessions are roots. Granting tools
   to a root session that cannot be cleaned up, inspected, or linked to its
   parent creates an unmanageable security surface.

2. **No verified permission-exception behavior.** The agent's deny-all rules and
   context-hook tool deletion form the current security boundary. The behavior
   of narrow allow exceptions has not been verified end-to-end, so this release
   does not weaken either control.

3. **No managed tool-session lifecycle.** Advisor generations use separate root
   sessions, but the plugin cannot parent, title, inspect, or remove them. Tool
   use should not be enabled on sessions whose lifecycle cannot be managed.

4. **No tool mutability metadata.** Permission rules identify actions and
   resources, but tools do not expose a stable read-only/mutating capability
   classification. Any allowlist would require hand-maintained threat analysis.

### What's needed before enabling

1. **Child session lifecycle** (UPSTREAM section 1) - so advisor sessions can be
   created as children, inspected, and cleaned up.

2. **Verified permission boundaries** - end-to-end tests confirming that
   `permissions: deny-all` + hook tool deletion creates a hermetic tool
   boundary that cannot be bypassed by the model.

3. **Tool session isolation** - a way to grant read-only tools to an advisor
   session without exposing the primary's edit state, snapshots, or
   conflict state.

4. **Threat model** - a separate threat model for mutating tool grants,
   which the spec explicitly requires before any mutating tools are
   considered.

### Current stance

Advisors are **transcript-only reviewers**. They observe completed primary
model steps and emit notes. They have zero tools. This is the safest
default and the only verified-safe configuration. The plugin likewise
registers no model-callable advisor tools: its only controls are the
`advisor-status` and `advisor-reset` administrative commands, which read or
mutate in-memory state and post synthetic notifications without any model
generation.

---

## Deferred (Accepted Config, Not Runtime)

| Capability | Status | Notes |
|---|---|---|
| `followPrimary` | deferred | Parsed and mutually exclusive with `model`; agents skipped with reason `follow_primary` until model-specific session reuse is proven |
| `WATCHDOG.yml` roster | deferred Phase 2 | `src/roster.ts` exists but is not imported by the runtime. Requires `yaml` package when wired. See [WATCHDOG.md](./WATCHDOG.md) |
| WATCHDOG.md `@path` imports | deferred Phase 2 | Discovery walks files; import expansion not applied |

## Version Tracking

- **Plugin version:** 0.1.0
- **Target types:** hand-written ambient `src/types.ts` (zero runtime dependencies; `ctx.model`/`ctx.provider` split, `ctx.catalog` gone). Plugin loading live-verified on opencode v2.0.5 (serve probe, 2026-09-17); agent/context-hook host surfaces not live-verified on every build.
- **Last updated:** 2026-09-21