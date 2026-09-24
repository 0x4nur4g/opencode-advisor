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
| Hidden advisor agents with read-only tool allowlist | implemented `ctx.agent.transform` | One per persona, `hidden: true`, deny-all first + `read`/`glob`/`grep` allows; `websearch`/`webfetch` only with per-advisor `network: true`; mutating tools never allowed. Passive reviews remain tool-free (see Phase 5) |
| Built-in default advisor | implemented omitted `advisors` + `enabled: true` | One built-in "Skeptic" persona bound to `defaultModel`, marked `[builtin]` in `advisor-status`; explicit `advisors` array replaces the default entirely; explicit `[]` registers none |
| Deterministic generation sessions | implemented sha256-based IDs | One per project+persona, root sessions (no parentID) |
| Transient text generation | implemented `ctx.session.generate` | Reviewer inference path; prompt includes an explicit no-tools instruction |
| Event-driven step review | implemented `ctx.event.subscribe` | Volatile event stream with reconnect |
| Context hook resync | implemented `ctx.session.hook("context")` | Fingerprint-based cursor, transcript isolation |
| Durable synthetic advice | implemented `ctx.session.synthetic` | XML body + description + metadata |
| Severity-aware delivery | implemented explicit `delivery`/`resume` fields + post-only failure retry | nit/concern/blocker matrix; cooldown throttles repeated hard interrupts only (never queues or demotes notes); advisory posts never rely on the host delivery default; a failed post is attempted once at emission plus at most 3 bounded retries on later session events (4 total post attempts) before abandonment — post-only, no regeneration — and dedupe commits only after successful admission. Retries preserve the effective delivery/resume actually attempted |
| Attention parity + hard interrupt | implemented (experimental opt-in; single-file host-ordering probe on opencode v2.0.15, 2026-09-24, resolved path only) | Running notes of every severity steer at the next safe provider-turn boundary (a queued note promotes behind pending user turns). Idle nit/concern notes wake the session (`resume:true`; one successor turn); idle blocker wake stays gated by `delivery.wakeOnTerminalBlocker`. Blocker + running + `delivery.hardInterruptBlockers: true` (experimental, default `false`) calls `ctx.session.interrupt` FIRST, then posts the note with `resume:true` — when the call resolves, one successor turn; reverse order parks the note (silent loss). The host documents no AbortSignal/deadline/cancellation guarantee for this RPC: the bare await can hang review processing. Guards: blocker-only + running-only + steered non-user-interrupted row + no active `immuneTurns` cooldown + the interrupt's own `userInterrupted` event ≈ at most one hard interrupt per cooldown window per session. Cooldown arms only after a resolved successful interrupt and throttles repeated hard INTERRUPTS only; user-interrupted (and explicit `wakeOnTerminalBlocker:false`) are the only queue exceptions. Runtime-level attempted/succeeded/failed counters on `getStatus()` |
| Noise/dedupe suppression | implemented NFKC, FIFO, strict escalation | Code-enforced, not prompt-dependent |
| Hazard quarantine | implemented provenance-aware blocklist | Output-only directives without matching evidence |
| Full tool-value visibility + secret-value masking | implemented | bounded (2000-char) tool arguments and results are included in reviewer transcripts (user directive 2026-09-24); `redactSecrets` masks recognized credential values (PATs, API keys, JWTs, env vars, URL userinfo, Basic credentials in curl `-u`/`--user` argv and `Authorization: Basic` headers; Basic header values below 8 characters are not redacted) |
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

## Phase 5: Read-Only Investigation Tools - Implemented (Gated)

Advisors receive **read-only investigation tools** (`read`, `glob`,
`grep`) as agent capabilities. The passive review path does not invoke them;
a tool-capable review loop remains deferred. Network tools
(`websearch`, `webfetch`) are **opt-in per advisor** via `network: true`
(default `false`).

### Capability set

| Capability | Default | Opt-in |
|---|---|---|
| `read`, `glob`, `grep` | allowed | always on |
| `websearch`, `webfetch` | denied | `network: true` |
| `bash`, `edit`, `write`, everything else | denied | never |

Permission rules are deny-all first, then explicit allows (host matching
is last-match-wins, so unmatched tools are dropped from the model's tool
list entirely, not merely denied).

The passive review path does not invoke these tools. It uses
`ctx.session.generate()` with an explicit no-tools instruction. Read-only
permissions are reserved for a future tool-capable review loop.

### Why network tools are opt-in

The advisor reviews untrusted transcript content. With network egress,
injected instructions in reviewed content can steer the unsupervised
advisor to fetch attacker-controlled URLs whose query strings carry
repository context or file secrets it just read — reviewer transcripts
include bounded tool arguments and results (full reviewer visibility,
user directive 2026-09-24), and `redactSecrets` masks recognized
credential shapes before dispatch (API keys, tokens, env-var assignments,
URL userinfo, Basic credentials in `-u`/`--user` argv and
`Authorization: Basic` headers — Basic header values below 8 characters
are not redacted) but arbitrary content is not fully sanitized. Local
read tools cannot
leave the machine; network egress is a side effect. Opting in accepts
this risk; the policy addendum then instructs the advisor to prefer
known documentation domains and to never place file contents or secrets
into search queries or URLs.

### Stance on mutating tools

`bash`/`edit`/`write` stay denied unconditionally: the advisor is an
automated, unsupervised reviewer that fires every review cycle. A
reviewer that mutates state is a second unsupervised actor, not an
advisor. The plugin likewise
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
- **Hard interrupt:** available as an experimental opt-in (`delivery.hardInterruptBlockers`, default `false`). Probe evidence (opencode v2.0.15 single-file host-ordering probe, 2026-09-24) covers the resolved path only: the interrupt resolved in ~10ms in that probe, the plugin continuation survived, and interrupt-FIRST then synthetic `resume:true` wakes the stopped session with the note (one successor turn). The host documents no AbortSignal/deadline/cancellation guarantee for `ctx.session.interrupt`; the current call is a bare await and can hang review processing. No v2.0.16 advisors-v2 acceptance yet.
- **Last updated:** 2026-09-24