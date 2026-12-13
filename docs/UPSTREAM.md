# Upstream API Proposals

Implementation-ready proposals for OpenCode V2 plugin API improvements
needed for full advisor functionality. Each proposal includes the current
gap, the concrete API change, and the impact on the advisor plugin.

Status: **mixed** — sections 1 and 3 shipped (v2.4.2+ / v2.0.x); section 2 remains proposed for exact usage and cost; section 4 remains proposed.

---

## 1. Child Session Lifecycle — Shipped (v2.4.2+)

**Shipped reality:** `ctx.session.create` now accepts `parentID` and `title`, and `ctx.session.remove` is exposed on the plugin session context (verified on `opencode v2.4.2`). `src/runtime.ts` passes `parentID` + `title` (with legacy fallback) and calls `ctx.session.remove` on `session.deleted`.

**Historical gap (v2.0.x):** Plugin context `session.create` omitted `parentID` and `title`.
Advisor sessions are created as root sessions, cluttering the session list
and preventing cleanup. Internal V2 session service already supports
`parentID`, `title`, remove, list, message, and context.

**Proposed API:**

```ts
// Plugin context additions
ctx.session.create({
  id?: string,
  agent?: string,
  model?: Model.Ref,
  location?: { directory: string; workspaceID?: string },
  parentID?: string,    // NEW: link to parent session
  title?: string,       // NEW: display name
})

ctx.session.remove({ sessionID: string })           // NEW
ctx.session.context({ sessionID: string })           // NEW
ctx.session.message({ sessionID: string, messageID: string })  // NEW
```

**Impact on advisor plugin:**
- Advisor sessions appear as children of the primary session
- `remove()` enables cleanup on plugin dispose or session delete
- `context()` enables reliable resync of advisor transcript
- `message()` enables optional child-work inspection
- Removes root clutter: deterministic IDs prevent duplication, but visible
  root sessions are confusing to users

**Implementation note:** The internal `SessionService` at
`packages/core/src/session/` already has `create`, `remove`, `get`,
and `messages`. The plugin host subset at
`packages/core/src/plugin/host.ts` omits these. Exposing them through
the plugin context is a host-side change only.

---

## 2. Exact Generation Usage and Cost

**Current gap:** Both the legacy `ctx.session.generate()` and sessionless
`ctx.experimental.generate.text()` paths return `{ text: string }` only.
Neither returns token usage or cost, so the advisor plugin estimates usage from
character counts (4 chars/token) and labels all numbers as estimates.

**Proposed API:**

```ts
interface GenerateResult {
  text: string
  usage: TokenUsage       // NEW
  cost?: MoneyUSD         // NEW
  model: Model.Ref        // NEW
}

interface TokenUsage {
  inputTokens: number
  outputTokens: number
  cacheCreationTokens?: number
  cacheReadTokens?: number
}

interface MoneyUSD {
  amount: number   // in USD, e.g., 0.001234
}

ctx.session.generate({ sessionID, prompt }): Promise<GenerateResult>
ctx.experimental.generate.text({ prompt, model }, { signal }): Promise<GenerateResult>
```

**Impact on advisor plugin:**
- Replaces estimated token counts with exact usage
- Enables accurate per-review cost tracking
- Enables cost-conscious model selection (e.g., prefer cheaper model for
  nit-level reviews)
- Removes the "estimated" label from all metrics
- Enables attribution of usage to the owning primary session

**Implementation note:** The transient generation path at
`packages/core/src/session/generate-node.ts` already has access to
provider response metadata including usage. The return type needs to be
widened to include this data.

---

## 3. Direct Command Callbacks — Shipped

**Shipped reality:** the command transform already accepts direct callback
commands, and the advisor plugin uses that form for its two administrative
controls:

```ts
ctx.command.transform((draft) => {
  draft.add({
    name: "advisor-status",
    description: "Show advisor status: active advisors, models, health, queue depth",
    execute: async (context) => {
      // read in-memory runtime state for context.sessionID
      // then deliver a deterministic notification (no model turn):
      await ctx.session.synthetic({ sessionID, text, description: "advisor-status", resume: false })
    },
  })
})
```

`advisor-status` and `advisor-reset` read or mutate in-memory runtime state
synchronously, then post a bounded, deterministic notification via
`ctx.session.synthetic`. They never call `session.generate`, never create
sessions, and never post instruction text. Reviews themselves stay fully
passive: session hooks observe context, updates drain at thresholds, and
advisory notes arrive as synthetic messages. The commands are administrative
controls, not a review trigger. Passive reviews use tool-free
`ctx.session.generate` with an explicit no-tools instruction.

**Superseded proposal (2026-07-24 era):** earlier planning assumed command
transforms were static prompt templates, that a slash command could not return
live data without an LLM, and that the plugin therefore had to expose an
`advisor_status` tool costing a model turn to call. It proposed a
`commands.update` mutator whose handler *returns* content, plus a
`command.hook("execute")` event surface. Both are superseded: the callback
command form above is already shipped, and command `execute` return values are
not a documented output channel, so the plugin delivers output through
synthetic messages instead.

**Impact on advisor plugin (shipped):**
- Status and reset answer instantly from in-memory state, with no model cost
- The command surface is the only control path; passive reviews do not invoke tools
- Proposed `commands.update`, return-content, and `command.hook("execute")`
  surfaces are not needed and are not part of the plan

**Implementation note:** see `src/commands.ts` for the shipped registration.

**Non-generating delivery:** command invocations run only the plugin callback —
no host-side prompt or wake is issued by the command path. `ctx.session.synthetic`
schedules session execution unless `resume: false` is passed, so all command
notifications post `resume: false` (the same pattern the host TUI uses for its
own non-generating notes). The earlier observation of an "extra agent run" after
a command invocation is attributable to default-resume synthetic acks waking the
session, not to the command path.

---

## 4. Stable Hook Naming

**Current gap:** The V2 plugin guide calls the mutable pre-dispatch hook
`request`. The validated target exposes and invokes the mutable hook as
`context`. The naming divergence between documentation and the validated
host contract creates confusion and fragility.

**Proposed resolution:**

Align docs, types, and runtime on a single canonical name. Recommend
`context` (matching the installed package) and deprecate `request`
in the docs.

**Impact on advisor plugin:**
- Removes the need for a hook-name adapter
- Eliminates the risk of compilation failure on API change
- Simplifies onboarding for new plugin authors

**Implementation note:** The divergence is in the plugin guide docs at
`v2.opencode.ai/docs/build/plugins`. The package types are authoritative.
Update the docs to match the package.

---

## 5. Legacy Root-Session Limitation Summary

These proposals are ordered by impact on the advisor plugin:

| # | Proposal | Impact | Complexity |
|---|----------|--------|------------|
| 1 | Child session lifecycle | High on legacy session-backed hosts - removes root clutter, enables cleanup | Low (host-side only) |
| 2 | Exact generation usage | High - removes estimates, enables cost tracking | Low (widen return type) |
| 3 | Direct command callbacks | Shipped — status/reset run without an LLM | Low (callback form already available) |
| 4 | Stable hook naming | Low - cleanup, already works | Low (docs only) |

---

## Runtime compatibility notes (plugin-side, no host change needed)

- Session-event payload fields may arrive wrapped under `event.data`; the
  runtime normalizes that shape and the legacy top-level shape into a single
  payload view (`data` fields win per key; the top-level `type` is preserved).
- `ctx.session.synthetic` delivery is never left to the host default: advisory
  posts pass an explicit `delivery` (`queue` = FIFO promotion at the end of the
  next drain — one head promotes when the drain would otherwise end, so a
  queued advisory lands in the transcript and outbound model context of the
  successor turn, after pending user turns; `steer` = promote at the next safe
  provider-turn boundary) plus an independent `resume` wake policy from the
  severity/state matrix. A failed post is retried post-only on later session
  events (one attempt at emission plus at most 3 bounded retries — 4 total
  post attempts — before abandonment) and emission dedupe commits only after
  the post is admitted.
- On OpenCode v2.5.1+, the plugin uses `ctx.experimental.generate.text`,
  passes the configured model and optional variant per call, forwards an
  `AbortSignal`, and creates no advisor sessions or advisor database rows.
  Since the host sends no system message, the reviewer prompt marks review data
  blocks as untrusted data. Older hosts use `ctx.session.generate`, which
  accepts only `sessionID` + `prompt`, so the configured model is bound at
  advisor-session creation instead.

---

## Version Tracking

- **Target:** OpenCode V2 (the plugin uses ambient local types; zero runtime package dependencies)
- **Validated against:** commit `0374d292327961f5afcbf9cea22a4a7ddc0345f9` (2026-07-24)
- **Last updated:** 2026-12-13
