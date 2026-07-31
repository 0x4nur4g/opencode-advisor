# Upstream API Proposals

Implementation-ready proposals for OpenCode V2 plugin API improvements
needed for full advisor functionality. Each proposal includes the current
gap, the concrete API change, and the impact on the advisor plugin.

Status: **proposed** - targeting OpenCode V2 post-beta.

---

## 1. Child Session Lifecycle

**Current gap:** Plugin context `session.create` omits `parentID` and `title`.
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

**Current gap:** `ctx.session.generate()` returns `{ text: string }` only.
No token usage, cost, or model attribution. The advisor plugin must estimate
usage from character counts (4 chars/token) and label all numbers as estimates.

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

## 3. Direct Command Callbacks

**Current gap:** V2 command transforms are static prompt templates.
`/advisor status` cannot return live data without invoking an LLM.
The advisor plugin must expose tools (`advisor_status`) that cost a
model turn to call.

**Proposed API:**

```ts
// Command registration with direct execution
ctx.command.transform((commands) => {
  commands.update("advisor-status", (cmd) => {
    cmd.description = "Show advisor status"
    cmd.slash = { name: "advisor-status" }
    // NEW: direct handler that returns output without LLM invocation
    cmd.execute = async (input: { sessionID: string }) => {
      return {
        content: [{ type: "text", text: formatStatus(input.sessionID) }],
      }
    }
  })
})

// Or: add a separate command.execute hook
ctx.command.hook("execute", (event) => {
  if (event.command === "advisor-status") {
    event.handled = true
    event.output = formatStatus(event.sessionID)
  }
})
```

**Impact on advisor plugin:**
- `/advisor status` returns live data instantly
- `/advisor on|off` toggles enablement without a model call
- `/advisor dump` shows bounded updates without LLM invocation
- `/advisor configure` opens the roster editor directly
- Removes the need for tool-based workarounds (`advisor_status` tool)
- Reduces cost and latency for control commands

**Implementation note:** The command system at
`packages/core/src/command/` already supports `execute` handlers
internally. The plugin transform just needs to expose the field.

---

## 4. Custom Message Rendering Slot

**Current gap:** No per-message renderer slot exists in the TUI plugin API.
Advisor advice is rendered as standard synthetic Notice cards, not as
distinct severity-aware transcript cards like OMP's.

**Proposed API:**

```ts
// TUI plugin slot for custom message rendering
type TuiHostSlotMap = {
  // ... existing slots ...
  session_message: {
    session_id: string
    message_id: string
    message: Message
    parts: Part[]
    metadata?: Record<string, unknown>
  }
}

// Plugin registers a renderer keyed by synthetic metadata or message type
api.slots.register({
  name: "session_message",
  mode: "replace",  // replace default rendering for matching messages
  render: (props) => {
    if (props.metadata?.source === "opencode.advisors") {
      return <AdvisorCard message={props.message} metadata={props.metadata} />
    }
    return null  // fall through to default renderer
  },
})
```

**Impact on advisor plugin:**
- Distinct severity-aware transcript card with color, rail, and persona attribution
- Collapse after N notes (like OMP)
- Native rendering instead of XML-in-Notice
- Better visual distinction from user/assistant messages
- Retains model visibility (the XML body is still in the model context)

**Implementation note:** The TUI renderer at
`packages/tui/src/routes/session/index.tsx` renders messages individually.
Adding a slot at the message level would allow plugins to override
rendering for specific message types.

---

## 5. Stable Hook Naming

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

## 6. Config Write/Apply API

**Current gap:** No safe config write API exists in the TUI plugin context.
The model selector can return canonical values but cannot persist them.
Users must manually edit their config file.

**Proposed API:**

```ts
// TUI plugin API: in-memory config overlay for the session
api.tuiConfig.setPluginOption(key: string, value: unknown): void
api.tuiConfig.getPluginOption(key: string): unknown
api.tuiConfig.save(): Promise<void>  // persist to config file

// Or: server plugin API for config mutation
ctx.plugin.setOption(key: string, value: unknown): void
ctx.plugin.save(): Promise<void>
```

**Impact on advisor plugin:**
- Model selector can persist selections
- `/advisor configure` can save changes
- Enable/disable toggles can persist
- Removes the "update your config manually" toast

**Security consideration:** Config mutation must be scoped to the
plugin's own options namespace. The plugin must not be able to modify
other plugins' config or core settings.

---

## 7. Root-Session Limitation Summary

These proposals are ordered by impact on the advisor plugin:

| # | Proposal | Impact | Complexity |
|---|----------|--------|------------|
| 1 | Child session lifecycle | High - removes root clutter, enables cleanup | Low (host-side only) |
| 2 | Exact generation usage | High - removes estimates, enables cost tracking | Low (widen return type) |
| 3 | Direct command callbacks | High - instant control commands | Medium (expose execute field) |
| 4 | Custom message rendering | Medium - better UX, same behavior | Medium (new slot type) |
| 5 | Stable hook naming | Low - cleanup, already works | Low (docs only) |
| 6 | Config write API | Medium - enables persistence | Medium (scoped mutation) |

---

## Version Tracking

- **Target:** OpenCode V2, package `@opencode-ai/plugin` >= 1.18.4
- **Validated against:** commit `0374d292327961f5afcbf9cea22a4a7ddc0345f9` (2026-07-24)
- **Last updated:** 2026-07-30