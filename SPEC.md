# OpenCode V2 Advisor Plugin Specification

Status: proposed

Target: OpenCode V2 beta, validated against `@opencode-ai/plugin` 1.18.4 and OpenCode commit `0374d292327961f5afcbf9cea22a4a7ddc0345f9` (2026-07-24)

Reference behavior: OMP 17.1.1 at commit `69307261c332a78dc41d5a3e14f5af8edc8a3f51` (2026-07-24)

This specifies a native OpenCode V2 plugin inspired by OMP's advisor/watchdog feature. It is not a mechanical port of this repository's V1 `advisors.mjs`. V2 has a different plugin contract, session model, event stream, command system, and UI extension surface.

## 1. Executive Summary

The plugin attaches one or more passive reviewer personas to an OpenCode session. Each reviewer observes completed primary-agent model steps, independently checks for mistakes or drift, and emits at most one concise note:

| Severity | Meaning | Default delivery |
|---|---|---|
| `nit` | Useful but non-urgent cleanup or simplification | Queue for the next model boundary; never wake an idle session |
| `concern` | Material risk or likely wrong direction | Steer a running session; preserve after a terminal answer |
| `blocker` | Continuing or handing off would clearly be wrong | Steer a running session; may wake an idle terminal session |

`aside` is accepted only as a deprecated migration alias for `nit`. OMP's website and this repository's V1 config use `aside`, while current OMP source uses `nit`.

Recommended V2 architecture:

1. Promise-style V2 plugin exported with `Plugin.define`.
2. Hidden, deny-all advisor agents registered through `ctx.agent.transform`.
3. One deterministic advisor generation session per project and persona.
4. `ctx.session.generate` for transient reviewer inference.
5. `ctx.event.subscribe()` for step boundaries and durable turn details.
6. `ctx.session.hook("context")` for transcript resynchronization and advisor request isolation.
7. `ctx.session.synthetic` for visible, durable, model-visible advice.
8. Per-primary-session queues, cursors, dedupe history, cooldowns, and health state.
9. Plugin options plus optional advisor-only project guidance.

The default is passive. Advisors do not edit, execute, approve, or restart a user's stopped run.

## 2. Goals

- Catch correctness, requirement, security, verification, and design mistakes while work is in progress.
- Give the primary model a genuinely independent review angle and model context.
- Keep notes terse, evidence-based, non-repetitive, and visible to user and model.
- Support multiple specialized reviewers without creating a collaborating swarm.
- Keep primary progress independent of advisor health by default.
- Preserve user control when a session is interrupted or complete.
- Make model, persona, severity, delivery, and backpressure explicit.
- Use verified OpenCode V2 APIs without importing V1 assumptions.
- Degrade safely when a provider, event stream, model, or plugin capability fails.

## 3. Non-Goals

- Advisors are not executors, peers, approvers, or autonomous fixers.
- Advisors do not coordinate with one another.
- The first release grants no workspace tools.
- The first release does not promise byte-for-byte OMP UI parity.
- The first release does not block every primary request on review.
- The plugin never silently switches the primary agent or model.
- The plugin does not call V1 hooks through compatibility shims.
- Estimated usage is never presented as exact usage.

## 4. OMP Behavior Inventory

OMP's current feature is much richer than "ask another model after the answer."

### 4.1 Runtime and Lifecycle

- An optional second model is attached to a primary session.
- Runtime enablement requires both an enabled session/config state and a resolvable advisor model role or per-persona model. Current `/advisor on|off` controls are session-scoped; `--advisor` is a process-local headless override.
- It receives incremental transcript updates after primary turns.
- It owns a separate agent, context, model, transcript, usage, and failure state.
- Multiple advisors can independently review the same deltas.
- Subagent advisors are opt-in.
- Enabling mid-session seeds the cursor at the current tail instead of replaying old work.
- Compaction, session switch, branch/fork replacement, and transcript rewrites reset private context and cursor state.
- Epoch counters invalidate stale asynchronous work after reset/disposal.

### 4.2 Transcript Input

OMP's reviewer receives:

- Only the suffix not previously reviewed.
- User text and assistant output.
- Assistant thinking when available.
- Tool intent, calls, and results.
- Selected primary constraint/plan context.
- An "in progress" marker when more primary steps follow.

It excludes prior advisor messages to prevent recursive self-review. Repeated injected plan/reference context collapses to an unchanged marker. Secret obfuscation runs before reviewer dispatch.

### 4.3 Prompt Contract

The current OMP prompt tells the reviewer to:

- Bring an angle the primary missed rather than repeat its reasoning.
- Prefer silence when work is sound.
- Verify concrete suspicions with a small number of read-only calls.
- Emit at most one note per update.
- Never repeat prior advice.
- Withhold critique of partial work unless an unrecoverable action is active.
- Cite inspected evidence rather than hidden or guessed arguments.
- Avoid generic uncertainty, process policing, and unsolicited compatibility concerns.
- Distinguish `nit`, `concern`, and `blocker` by materiality.

OMP assembles reviewer context in this order: built-in advisor policy, primary project context, discovered `WATCHDOG.md` blocks, shared roster instructions, then persona-specific instructions. Persona text extends rather than replaces the safety baseline.

### 4.4 Tools and Isolation

OMP's default investigative tools are `read`, `grep`, and `glob`, built against a distinct tool session. The reviewer does not share the primary agent's snapshots, seen-line state, conflicts, edit state, or summaries.

Current OMP can broaden a persona's grant through `WATCHDOG.yml`, including mutating tools. That broad grant bypasses the primary approval wrapper and is explicitly dangerous. This V2 plugin intentionally starts with transcript-only review. A later read-only investigation mode requires clean child-session lifecycle and verified permission behavior.

### 4.5 Advice Delivery

OMP makes advice model-visible with an escaped wrapper:

```text
<advisory severity="concern" guidance="weigh, don't blindly obey">
The concrete note.
</advisory>
```

- `nit` is non-interrupting.
- `concern` and `blocker` normally steer a live run.
- A late concern after a terminal answer is preserved rather than waking a duplicate final turn.
- A late blocker may wake the primary because completion is unsafe.
- User interruption suppresses advisor auto-resume.
- Plan mode and clients that defer agent-initiated turns preserve would-be steers.
- An immune-turn cooldown downgrades later concerns/blockers for a configured number of turns.

### 4.6 Noise and Safety

OMP enforces prompt rules in code:

- Normalize case, Unicode, punctuation, and whitespace before dedupe.
- Suppress empty/content-free notes such as `lgtm`, `done`, `stop`, and `nothing to add`.
- Accept at most one note per update.
- Keep bounded session-level dedupe history.
- Permit true severity escalation while rejecting equal/lower repeats.
- Quarantine unavailable-tool requests and certain output-only destructive directives.

### 4.7 Backpressure and Failure

- Updates queue and coalesce in the background.
- `syncBacklog` can pause the primary at lag thresholds `1`, `3`, or `5`, capped at 30 seconds.
- Primary work is immediately released while the advisor fails.
- Failed reviews retry from clean state.
- Three consecutive failures drop bounded backlog rather than stall the session.
- Repeated failure cycles or permanent errors halt until reset.
- Quota exhaustion pauses instead of retrying rapidly.
- Context overflow gets a clean bounded retry before only that oversized batch is dropped.

### 4.8 Guidance, Roster, and Persistence

- `WATCHDOG.md` contains reviewer-only attention guidance.
- `WATCHDOG.yml` defines named advisors, models, tool grants, enabled state, shared instructions, and persona instructions.
- Guidance loads broad-to-specific and supports `@path` imports.
- Live reviewer context is in memory.
- Final reviewer turns append to advisor-specific JSONL artifacts.
- Usage/cost is attributable to the owning session.
- Reviewer artifacts are inspectable but not addressable peers.

### 4.9 Headless and Print Mode

OMP can enable review for one print-mode process with `--advisor`. Concerns/blockers may steer while the primary prompt is live. After the primary settles, late notes are preserved without starting hidden primary turns. Normal print-mode shutdown allows a long final-review drain; error exits use a shorter bounded drain and report abandoned reviews. The V2 plugin needs equivalent cleanup deadlines for non-interactive clients, but must not keep the shared OpenCode service alive indefinitely.

## 5. OMP UX Study

### 5.1 Discovery and Controls

OMP exposes:

```text
/advisor
/advisor on
/advisor off
/advisor status
/advisor dump [raw]
/advisor configure
```

Autocomplete shows whether review is off, configured without a model, active on one model, or active with multiple personas.

### 5.2 Ambient State

A compact `++` badge beside the primary model summarizes roster health by color: running, quota-exhausted, failed, or paused/no-model.

### 5.3 Advice Card

The official capture shows a distinct inline card after the relevant edit:

```text
Advisor  1 note
| <nit> If you implement the requested catch-all, update the comment too...
```

The card has a distinct label, heavy rail, severity tint/badge, optional persona attribution, and collapse after three notes. The primary visibly reads it and course-corrects. Advice is not only an ephemeral user notification.

### 5.4 Status View

OMP reports model/provider, state per advisor, message counts, context usage/window, token/cost totals, and provider quota where available.

### 5.5 Configuration View

`/advisor configure` is a two-pane editor for project/user scope, roster, add/delete, enablement, model/thinking level, tool grants, shared/persona instructions, usage preview, and save/apply state.

OpenCode V2 cannot reproduce all of this from the documented server plugin API. This spec splits native server-plugin MVP from optional TUI/upstream work.

## 6. Existing V1 Plugin: Prior Art, Not Porting Base

Useful V1 product decisions include parallel personas, bounded transcript, synthetic notes, loop avoidance, provider timeout, model aliases, and per-persona enablement.

V1-only implementation assumptions include:

- `message.updated` completion events.
- `command.execute.before` interception.
- `session.messages` through plugin client.
- Exposed `session.create({ parentID })`.
- Per-call prompt model, agent, system, and tools.
- `promptAsync({ noReply: true })`.
- `client.tui.showToast`.
- Throwing a sentinel to abort command dispatch.

The comment in `advisors.mjs` saying V2 only needs a wrapper and config-key rename is incorrect for the V2 API studied here.

## 7. OpenCode V2 Capability Matrix

| Capability | V2 status | Consequence |
|---|---|---|
| Define plugin | `Plugin.define` | Native V2 entrypoint |
| Hidden read-only agents | `ctx.agent.transform` | One agent per persona |
| Persona model | Agent model/session creation | Never switch primary |
| Transient text generation | `ctx.session.generate` | Reviewer inference path |
| Full pre-dispatch context | Shipped as `ctx.session.hook("context")` | Resync and isolation |
| Step/execution events | Volatile `ctx.event.subscribe()` | Build timely turn buffers |
| Durable advice | `ctx.session.synthetic` | XML body plus description |
| Queue versus steer | Synthetic `delivery` | Severity mapping |
| Preserve idle session | Synthetic `resume: false` | Late nit/concern |
| Wake blocker | Synthetic `resume: true` | Optional terminal blocker |
| True child advisor session | Core supports; plugin API omits | Root-session clutter |
| Title/delete advisor session | Core supports; plugin subset omits | Deterministic reuse |
| Direct message/context read | Public API has; plugin context omits | Hook/event resync |
| Exact generation usage | Generate returns text only | Estimate and label |
| Direct command callback | Static command transforms only | Config-first MVP |
| Native custom message card | Not exposed by server plugin API | Synthetic Notice fallback |
| Server-plugin toast | Not exposed | Logs plus sparse health notice |
| TUI plugin API | In source, absent from V2 docs index | Experimental companion only |

### 7.1 Hook Naming Risk

The V2 plugin guide calls the mutable pre-dispatch hook `request`. The validated 1.18.4 package source/types expose the same fields under `context`, and normal requests plus `session.generate` invoke `context`.

Implementation must target the installed package types, hide registration behind one adapter, fail compilation on API change, and smoke-test the actual release. Do not "try both names" unless two concrete releases must be supported.

## 8. Proposed Product Behavior

### 8.1 Defaults

- Disabled unless `enabled: true`.
- One `default` persona only when explicitly configured.
- No tools.
- Async review; no primary blocking.
- Review each completed primary model step.
- Skip empty, failed, aborted, synthetic-only, and plugin-owned sessions.
- One note per persona/update.
- Coalesce persona results for the same update into one synthetic message.
- Never auto-resume after user interruption.
- Never hard-interrupt a running tool in the first release.

### 8.2 Configuration

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-advisors-v2",
      "options": {
        "enabled": true,
        "defaultModel": "anthropic/claude-sonnet-4-5#medium",
        "review": {
          "mode": "async",
          "maxParallel": 3,
          "timeoutMs": 30000,
          "maxInputChars": 30000,
          "syncBacklog": "off"
        },
        "delivery": {
          "immuneTurns": 3,
          "wakeOnTerminalBlocker": true,
          "hardInterruptBlockers": false
        },
        "guidance": {
          "discoverWatchdog": true,
          "ompPaths": false
        },
        "advisors": [
          {
            "name": "Skeptic",
            "enabled": true,
            "instructions": "Challenge assumptions and identify concrete correctness gaps."
          },
          {
            "name": "Verifier",
            "enabled": true,
            "model": "openai/gpt-5-mini#high",
            "instructions": "Focus on whether acceptance criteria were actually exercised."
          }
        ]
      }
    }
  ]
}
```

```ts
interface AdvisorPluginOptions {
  defaultModel?: string
  enabled?: boolean
  advisors?: AdvisorOptions[]
  review?: {
    mode?: "async" | "sync"
    maxParallel?: number
    timeoutMs?: number
    maxInputChars?: number
    syncBacklog?: "off" | 1 | 3 | 5
  }
  delivery?: {
    immuneTurns?: number
    wakeOnTerminalBlocker?: boolean
    hardInterruptBlockers?: boolean
  }
  guidance?: {
    discoverWatchdog?: boolean
    ompPaths?: boolean
  }
  logging?: {
    level?: "error" | "warn" | "info" | "debug"
    retainUpdates?: number
  }
}

interface AdvisorOptions {
  name: string
  enabled?: boolean
  model?: string
  followPrimary?: boolean
  instructions?: string
}
```

Validation:

- Unknown keys fail setup with a path-specific error.
- Names are non-empty and unique by normalized slug.
- Every effective advisor model resolves through the catalog before runnable state.
- `model` and `followPrimary: true` are mutually exclusive.
- A persona without either uses `defaultModel`; no configured source means `no_model`, never an arbitrary fallback.
- `maxParallel` is `1..8`.
- `timeoutMs` is `1000..120000`.
- `immuneTurns` is `0..20`.
- Empty roster is valid and means no runtime.
- `aside` normalizes to `nit` only in explicit migration input.

### 8.3 Advisor Model Selector

Model selection is a first-class advisor control, not merely a free-form config field. The selector must expose the effective model, its source, provider, and variant so users can understand which model reviews each turn and where to change it.

#### Selector Summary

Each roster row and advisor detail view shows:

```text
Skeptic
Model: Claude Sonnet 4.5
Provider: Anthropic
Variant: medium
Source: advisor default
```

Selecting `Model` opens an OpenCode-style model browser with search, provider tabs, available/configured models, model variants, the current selection, and an explicit `Use advisor default` action. Show context-window and price metadata when the catalog provides them. Never hardcode a provider list.

#### Selection Modes

| Mode | Behavior | MVP |
|---|---|---|
| Advisor default | Uses plugin-wide `defaultModel` | Yes |
| Explicit model | Pins `provider/model#variant` for one persona | Yes |
| Follow primary | Tracks the primary session model | Later, explicit opt-in |
| Auto-select | Resolves from declared capability/cost criteria | Later |

`Follow primary` is never the implicit default. Independent model choice is part of the advisor value: a reviewer with a different model/provider failure profile is more likely to catch what the primary missed. A user may still opt into primary following when cost, cache affinity, or provider policy matters more than independence.

Do not implement V1-style `cheapest` or `strongest` aliases with model-name regular expressions. Those labels can resolve unpredictably as catalogs change. A future auto mode must use actual catalog metadata and display the resolved model before activation.

#### Precedence and Provenance

Effective model precedence is:

```text
followPrimary: true
    > per-advisor model
    > plugin defaultModel
    > no_model
```

Configuration validation rejects simultaneous `followPrimary: true` and `model`. No source silently falls back to the primary model, first catalog entry, or OpenCode default. An unresolved explicit override remains visible as an error rather than falling through to a different model.

The UI always displays provenance:

```text
Model: GPT-5 Mini #high
Source: project persona override

Model: Claude Sonnet 4.5 #medium
Source: advisor default

Model: Not configured
Status: Cannot start
```

This avoids the role-versus-roster ambiguity seen in OMP: a global advisor role supplies a default, while a persona-level model overrides only that persona. OpenCode should call these sources `advisor default` and `persona override` rather than presenting two apparently equivalent model settings.

#### Configuration Shape

```jsonc
{
  "defaultModel": "anthropic/claude-sonnet-4-5#medium",
  "advisors": [
    {
      "name": "Skeptic"
    },
    {
      "name": "Verifier",
      "model": "openai/gpt-5-mini#high"
    },
    {
      "name": "Same-provider reviewer",
      "followPrimary": true
    }
  ]
}
```

`Skeptic` uses `defaultModel`, `Verifier` has an explicit override, and the third persona deliberately follows the primary.

#### Runtime Application

For default and explicit modes:

1. Parse `provider/model#variant` into a V2 `Model.Ref`.
2. Resolve it through `ctx.catalog.model.get` and validate the variant.
3. Assign the resolved ref to the hidden persona agent.
4. Create the deterministic advisor session without a session-level model.
5. On config change, replay the agent transform and call `ctx.agent.reload()`.
6. Subsequent `session.generate` calls resolve the updated agent model without recreating the advisor session.

`followPrimary` cannot use one fixed advisor-agent model. Before each review, resolve the primary session model from the captured step/context and route generation through a deterministic model-specific advisor agent/session. Keep this mode out of the MVP until model-specific session reuse and cleanup are proven.

The server-only plugin reads model strings from JSONC options. The optional TUI companion uses the live model catalog for interactive selection and writes the same canonical config values; it does not maintain a second model-setting store.

#### Model Changes During Work

A changed explicit/default model applies to new review generations after successful catalog validation and agent reload. In-flight generations finish on the model they started with and remain attributed to that model. Do not abort them merely because selection changed. Status should show both `active model` and `pending next model` during the short transition when observable.

#### MVP and Later Work

The server MVP includes plugin-wide default, per-persona override, canonical JSONC values, provenance in status output, and hard unresolved-model errors. The optional TUI companion MVP adds the provider/model/variant picker when phase four begins.

Later work includes session-only temporary overrides, follow-primary mode, ordered fallback chains, estimated per-review cost, and recommendation badges such as `fast`, `balanced`, or `deep` derived from catalog metadata.

## 9. Guidance Discovery

MVP reviewer-only Markdown discovery:

1. `~/.config/opencode/WATCHDOG.md`
2. `WATCHDOG.md` and `.opencode/WATCHDOG.md` from project root toward session location

Files concatenate broad-to-specific and are wrapped as escaped reviewer attention data, never primary instructions:

```xml
<review-attention source="relative/path/WATCHDOG.md">
escaped file content
</review-attention>
```

MVP omits `@path` imports and YAML roster parsing. Those are phase two. `guidance.ompPaths: true` additionally reads OMP paths for teams deliberately sharing policy; it is off by default to avoid activating another tool's private config.

## 10. Runtime Architecture

```text
Plugin setup
  -> validate options
  -> transform advisor agents
  -> register context hook
  -> start event consumer
  -> create advisor-session registry
  -> create per-primary runtime registry

Primary runtime
  -> transcript synchronizer
  -> step buffers
  -> bounded review queue
  -> advisor fan-out
  -> response parser
  -> emission guard
  -> delivery resolver
  -> health/estimated usage
```

### 10.1 Hidden Advisor Agents

```ts
await ctx.agent.transform((agents) => {
  agents.update(`advisor/${slug}`, (agent) => {
    agent.description = `Passive reviewer: ${name}`
    agent.mode = "all"
    agent.hidden = true
    agent.model = modelRef
    agent.system = BASE_ADVISOR_PROMPT
    agent.permissions = [{ action: "*", resource: "*", effect: "deny" }]
  })
})
```

`hidden` is presentation, not security. Deny-all permissions and request-hook tool deletion are both required. `mode: all` permits direct generation sessions.

### 10.2 Deterministic Generation Sessions

One deterministic ID per project and persona:

```text
ses_advisor_<sha256(location.directory + "\\0" + (location.workspaceID ?? "") + "\\0" + pluginID + "\\0" + slug).slice(0, 32)>
```

Create with advisor agent and project location, omitting session-level model. Model selection follows the live agent definition, so reload can change model without unavailable `switchModel`.

Call `ctx.session.generate({ sessionID, prompt })`. Generation is transient, so plugin code owns bounded reviewer memory.

Known limitation: exposed plugin `create` omits `parentID` and `title`, so advisor sessions are roots. Deterministic IDs prevent unbounded duplication for unchanged names. Upstream exposure is the correct fix, not internal casts.

### 10.3 Request Isolation

```ts
await ctx.session.hook("context", (event) => {
  const advisor = advisorSessions.get(event.sessionID)
  if (!advisor) return resyncPrimary(event)

  event.system = [advisor.systemPart]
  event.messages = sanitizeAdvisorMessages(event.messages)
  event.tools = {}
})
```

Advisor IDs never enqueue reviews.

### 10.4 Primary Runtime State

```ts
interface PrimaryRuntime {
  lastContextFingerprint: string[]
  lastReviewedAssistantIDs: Set<string>
  stepBuffers: Map<string, StepBuffer>
  pending: ReviewUpdate[]
  seenAdvice: Map<string, SeverityRank>
  seenAdviceOrder: string[]
  cooldownRemaining: number
  userInterrupted: boolean
  status: "idle" | "running" | "retry"
  terminalAnswer: boolean
  desynced: boolean
}
```

### 10.5 Transcript Synchronization

Event stream is volatile and cannot be sole truth. Use events for timely steps and context-hook snapshots for resync.
The primary context-hook path must stay local, bounded, and exception-safe. It performs fingerprint/resync work only; it never awaits network review in async mode. An uncaught V2 runtime-hook failure fails the intercepted model operation.

On primary context hook:

1. Hash canonical message IDs/content.
2. Compare previous prefix with current list.
3. Retain cursor when prefix matches.
4. On shrink/change, clear stale queued deltas and reviewer memory.
5. Remove this plugin's synthetic advisories.
6. Do not review the first user prompt alone.

Session location discovery (`ctx.session.get`) is detached from the hook: it runs in the background, bounded by a short timeout, and never blocks the hook's return. On timeout it retries on the next dispatch; on rejection it falls back to `process.cwd()`. Consequence: a review whose step ends before the first `session.get` resolves briefly uses the cwd fallback for advisor-session identity and watchdog discovery. This is acceptable — the first turn rarely produces a reviewable terminal step, and the next dispatch reattempts with the correct location.

On stream disconnect/overflow:

1. Mark runtimes desynced.
2. Reconnect with bounded exponential backoff.
3. Do not invent missing details.
4. Rebuild a bounded snapshot at next context hook.
5. Label next input `resync`, not strict delta.

### 10.6 Step Buffering

Consume:

- `session.execution.started|succeeded|failed|interrupted`
- `session.step.started|ended|failed`
- `session.text.ended`
- `session.reasoning.ended`
- `session.tool.called|success|failed`
- `session.status`
- `session.compaction.ended`
- `session.revert.committed`
- `session.deleted`

Each `assistantMessageID` has a buffer finalized by `session.step.ended`. `tool-calls` means in-progress. Terminal finish means terminal. Failed/interrupted steps are context but should not produce restated known errors.

The V2 runner waits for all tool fibers owned by the step before publishing `session.step.ended`. Finalization therefore needs no debounce or arbitrary post-tool delay; any late event after the terminal boundary is treated as a desync bug and recovered from the next context snapshot.

Compaction, committed revert, history rewrite, and deletion clear stale work.

## 11. Review Scheduling

### 11.1 Queue Rules

- One queue and one active fan-out per primary session.
- New steps arriving during fan-out remain pending.
- Coalesce pending steps up to `maxInputChars`.
- Never merge across a history rewrite.
- Never block event consumption.
- Global generation concurrency is bounded by `maxParallel`.

### 11.2 Async Mode

1. Primary step ends.
2. Update queues.
3. Primary continues.
4. Personas run in parallel.
5. Results deliver when ready.

If primary still runs, delivery reaches a later boundary. If idle, terminal policy applies.

### 11.3 Sync Mode

V2 has no dedicated post-step advisor gate. Approximate OMP `syncBacklog` by awaiting review in the next primary context hook when lag crosses threshold.

- Wait at most 30 seconds.
- Do not wait while reviewers fail/pause.
- Abort wait with primary request.
- If result arrives, append it to current mutable messages and persist one synthetic with `resume: false`.
- On timeout, dispatch and deliver later.

Async ships first because hook latency is user-visible and API is beta.

## 12. Reviewer Input

Each transient generation is self-contained:

```text
<advisor-policy>
base policy, watchdog guidance, persona instructions
</advisor-policy>

<prior-advice>
bounded accepted recent notes for this persona
</prior-advice>

<session-update state="in-progress|terminal|resync">
bounded canonical transcript
</session-update>

Return exactly one JSON object.
```

Include relevant user text, reasoning when available, assistant text, tool name/sanitized input/result, primary agent/model, and reviewer guidance.

Exclude plugin advisories, binary/base64 data, provider-state blobs, signatures, oversized output beyond bounded preview, detected secrets, and unrelated old turns. Treat transcript/guidance blocks as data and escape delimiters.

## 13. Reviewer Output Contract

Silence:

```json
{"action":"silence"}
```

Advice:

```json
{
  "action": "advise",
  "severity": "concern",
  "note": "JSON.parse is inside the broad catch, so malformed configuration now silently becomes empty; narrow the catch to the read.",
  "evidence": "The update shows JSON.parse inside the new try block."
}
```

```ts
type AdvisorResponse =
  | { action: "silence" }
  | {
      action: "advise"
      severity: "nit" | "concern" | "blocker"
      note: string
      evidence?: string
    }
```

Parser:

1. Trim and parse exact JSON.
2. As one tolerance, extract the first top-level object from a short fence/preamble.
3. Validate fields and limits.
4. Reject malformed, empty, overlong, or unknown-severity output.
5. Never reinterpret arbitrary prose as concern.

Limits: note `1..600` chars; evidence `0..600`; one accepted note per persona/update. `action: silence` is the only valid no-finding output.

## 14. Emission Guard

Normalization:

1. Unicode NFKC.
2. Lowercase.
3. Non-alphanumeric runs to one space.
4. Collapse whitespace.
5. Trim.

Suppress empty notes, fixed content-free phrases, equal/lower duplicate severity, and second note from same persona/update. Allow only strict escalation:

```text
nit -> concern -> blocker
```

Keep FIFO 4096 normalized entries per primary session. Clear on history rewrite, committed revert, explicit reset, or deletion.

## 15. Output Safety

- Escape XML in note/persona.
- Strip control characters except newline/tab.
- Never turn output into system context.
- Include `guidance="weigh, don't blindly obey"`.
- Never execute note text or map it to permission approval.
- Include prior notes only in bounded reviewer memory.
- Redact secrets before generation.
- Reject output-only destructive/override directives absent from source context.
- Log quarantine reason without injecting hazardous text.

Use a small provenance-aware hazard list, not a general classifier.

## 16. Delivery

Model-visible body:

```text
<advisory source="opencode.advisors" update-id="adv_..." advisor="Skeptic" severity="concern" guidance="weigh, don't blindly obey">
The concrete note.
</advisory>
```

Multiple results for one update become one synthetic message.

Attach durable metadata for clients and diagnostics:

```json
{
  "source": "opencode.advisors",
  "version": 1,
  "updateID": "adv_...",
  "severity": "blocker",
  "advisors": ["Skeptic", "Verifier"]
}
```

Current V2 `toLLMMessages` keeps synthetic text but drops synthetic metadata before the request hook. Self-review filtering therefore must use the durable synthetic event/message ledger plus the exact `<advisory ...>` envelope. It must not rely on request-message metadata alone.

V2 native TUI renders synthetic `description` as a Notice. Use:

```text
Advisor: 2 notes | 1 blocker
[Skeptic | concern] Narrow the catch to the read operation.
[Verifier | blocker] The malformed-input case was not exercised.
```

| State | `nit` | `concern` | `blocker` |
|---|---|---|---|
| Running | queue, no resume | steer, no resume | steer, no resume |
| Idle terminal | queue, no resume | queue, no resume | steer, optional resume |
| Idle incomplete | queue, no resume | steer, resume | steer, resume |
| User interrupted | queue, no resume | queue, no resume | queue, no resume |
| Cooldown | queue, no resume | queue, no resume | queue, no resume |

Do not call `session.interrupt` in normal operation. Synthetic steer redirects a later boundary without cancelling an in-flight tool. Keep `hardInterruptBlockers` experimental until user/plugin interruption can be distinguished reliably.

After an actual concern/blocker steer, set cooldown to `immuneTurns`. Decrement on completed primary steps. Preserved/queued notes do not arm cooldown.

## 17. User Interruption

Set `userInterrupted` on `session.execution.interrupted` reason `user`.

While set:

- No result resumes the session.
- In-flight reviews may finish but deliver queue/no-resume.
- New real user input/execution clears the latch.
- Plugin synthetic input does not clear it.

This prevents Escape followed by surprise advisor restart.

## 18. Failure and Backpressure

```text
disabled -> ready -> running -> ready
                      -> retrying
                      -> quota_exhausted
                      -> halted
```

- Bound generation with timeout/abort.
- Retry transient failure twice after first attempt.
- Carry no failed reviewer state forward.
- Never gate primary while retrying/failing.
- Three consecutive failed updates drop that advisor backlog and mark degraded.
- Three drop cycles without success halt until reload/reset.
- Invalid model/unsupported request are permanent.
- Quota/rate limit pauses without rapid retry.
- One persona's failure does not discard others' notes.
- Infrastructure errors never enter primary model context.

No server-plugin toast exists. Emit one compact synthetic health notice only on transition to quota-exhausted/halted, `resume: false`. Repeated failures remain logs/status.

## 19. Runtime Controls

### 19.1 Server-Only MVP

V2 command transforms are prompt templates, not direct callbacks. MVP is configuration-first.

Expose optional plugin tools:

- `advisor_status`
- `advisor_review_now`
- `advisor_reset`

Do not expose enable/disable mutation unless explicitly granted. Optional `/advisor-status`, `/advisor-review`, and `/advisor-reset` templates can instruct the primary to call one tool, but cost a model turn and are not equivalent to OMP UX.

### 19.2 Optional TUI Companion

OpenCode source contains an undocumented V2 TUI plugin context with keymap/slash commands, routes, slots, client, and synchronized session data. Treat it as experimental.

A separate companion may provide direct commands, status page, roster editor, prompt-right health badge, and local model/health details. It cannot currently replace one synthetic transcript renderer because no documented per-message slot exists. Exact OMP cards need an upstream renderer slot/message type.

### 19.3 Desired UX

- Instant `/advisor on|off` without model call.
- `/advisor status` with persona/model/health/queue/estimated usage.
- `/advisor dump` with bounded updates and accepted notes.
- `/advisor configure` project/user roster editor.
- Compact health badge.
- Distinct severity-aware transcript card.

## 20. Usage and Observability

`session.generate` returns text, not usage. Track and label estimates:

- Requests and silent reviews.
- Accepted, suppressed, malformed, quarantined notes.
- Input/output characters and estimated tokens.
- Fan-out latency.
- Timeouts, retries, pauses, halts.
- Queue depth and dropped updates.
- Delivery route.
- Persona model.

If catalog pricing exists, show `estimatedCost`, never combine it with exact primary cost. Retain bounded diagnostics. Full transcript logging requires explicit debug opt-in.

## 21. Security and Privacy

- Cross-provider advisor means transcript data reaches another provider.
- Config/status must show provider/model clearly.
- Redact secrets before dispatch.
- Never send binaries.
- Bound transcript/tool output.
- Deny all advisor permissions and delete request tools.
- Treat hidden as presentation only.
- Do not load OMP paths without opt-in.
- Do not log full prompts by default.
- Do not inject infrastructure errors.
- No mutating advisor tools in initial package.

## 22. Recommended Upstream API Improvements

### 22.1 Child Session Lifecycle

Internal V2 session service already supports `parentID`, `title`, remove, list, message, and context; plugin context exposes a smaller subset.

Requested:

```ts
ctx.session.create({ parentID, title, agent, model, location })
ctx.session.remove({ sessionID })
ctx.session.context({ sessionID })
ctx.session.message({ sessionID, messageID })
```

This removes root clutter, permits cleanup, enables reliable resync, and allows optional child-work inspection.

### 22.2 Generation Usage

```ts
ctx.session.generate(...) -> {
  text: string
  usage: TokenUsage
  cost?: MoneyUSD
  model: Model.Ref
}
```

### 22.3 Direct Commands

Add direct execute/handled output so control commands do not invoke an LLM.

### 22.4 Message Rendering

Add a TUI renderer keyed by synthetic metadata or message type so plugins can render durable model-visible messages natively.

### 22.5 Stable Hook Name

Align docs, types, and runtime on `request` versus `context`.

## 23. Minimal Implementation Layout

```text
src/
  index.ts          setup and cleanup
  options.ts        validation/defaults
  agents.ts         hidden-agent transform
  runtime.ts        queue/state machine
  transcript.ts     events, resync, rendering
  review.ts         fan-out, timeout, parser
  emission.ts       dedupe, noise, delivery
  guidance.ts       WATCHDOG.md discovery
  prompt.ts         reviewer policy/contract
  tools.ts          status/review/reset
test/
  options.test.ts
  transcript.test.ts
  review.test.ts
  emission.test.ts
  delivery.test.ts
  integration.test.ts
```

Use Node stdlib for hashing, paths, and files. Keep state in these modules; do not add service abstractions until reuse exists.

## 24. V2 Skeleton

```ts
import { Plugin } from "@opencode-ai/plugin/v2"

export default Plugin.define({
  id: "opencode.advisors",
  async setup(ctx) {
    const options = parseOptions(ctx.options)
    const controller = new AbortController()
    const runtime = createRuntime(ctx, options, controller.signal)

    await registerAdvisorAgents(ctx, options)
    await ctx.session.hook("context", (event) => runtime.onContext(event))
    await registerAdvisorTools(ctx, runtime)

    const events = runtime.consumeEvents(ctx.event.subscribe())

    return async () => {
      controller.abort()
      await runtime.stopEvents() // Calls return() on the retained event iterator.
      await events
      await runtime.dispose()
    }
  },
})
```

Event subscription runs in background; setup never awaits an infinite stream.
The consumer retains the async iterator. Cleanup calls `iterator.return()` through `stopEvents()` because the current Promise plugin `subscribe()` method accepts no abort signal.

## 25. Implementation Phases

### Phase 0: API Spike

- Compile against exact target package.
- Verify `context` hook.
- Verify hidden agent/model.
- Verify deterministic session.
- Verify transient generation.
- Verify synthetic queue/steer/resume in running, idle, interrupted states.
- Record synthetic description rendering in TUI, web, desktop.

Exit only when every MVP API has executable evidence.

### Phase 1: Single-Advisor MVP

- One model/persona.
- Plugin-wide `defaultModel` and per-persona override resolution.
- Catalog and variant validation with explicit `no_model` state.
- Deny-all hidden agent.
- Deterministic generation session.
- Event-driven step review and hook resync.
- JSON contract.
- Noise/dedupe.
- Synthetic delivery.
- Timeout/failure isolation.
- Unit and end-to-end tests.

### Phase 2: Multi-Advisor and Policy

- Parallel roster and health.
- Coalescing.
- Severity escalation/cooldown.
- Terminal concern/blocker split.
- User-interrupt latch.
- WATCHDOG.md.
- Estimated usage.

### Phase 3: Controls and Diagnostics

- Status/review/reset tools.
- Optional prompt-template commands.
- Bounded dump.
- Quota classification.
- Backlog controls.
- Output quarantine.

### Phase 4: UX and Upstream

- Optional TUI companion after API stabilization.
- Native provider/model/variant selector backed by the live catalog.
- Effective-model provenance and unresolved-model states in the roster.
- Status/config pages.
- Child-session lifecycle proposal.
- Exact generation usage.
- Direct command handler.
- Message renderer slot.

### Phase 5: Optional Investigation Tools

Read-only tools only after child sessions and permission behavior are verified. Mutating grants require separate threat model and explicit opt-in.

## 26. Test Plan

### Options

Defaults, unknown keys, model resolution, duplicate slugs, bounds, empty roster, migration alias.

Model tests cover advisor-default inheritance, persona override, follow-primary conflict, unresolved explicit model, variant validation, provenance labels, and model change during in-flight review.

### Transcript

Text, reasoning, tools, bounded output, multi-step marker, synthetic exclusion, prefix append, compaction/revert rewrite, stream resync, secret redaction, XML escaping.

### Reviewer

Silence, valid advice, fenced JSON tolerance, malformed JSON, severity validation, length bounds, timeout, retry, quota, permanent halt, partial persona failure.

### Emission

Case/punctuation dedupe, noise filter, one note/update, strict escalation, FIFO eviction, reset, hazard quarantine.

### Delivery

Running nit/concern/blocker, terminal concern preserve, terminal blocker optional wake, incomplete idle resume, user interrupt suppression, cooldown only after steer, no recursion.

### Lifecycle

Reload cleanup, event abort, deterministic reuse, agent-model reload, session deletion, concurrent primary sessions, bounded persona concurrency, slow advisor not blocking async primary.

### UX

Visible synthetic description in all clients, full body in model context, no duplicate final response, attributable blocker wake, one health notice per transition, documented root-session limitation.

## 27. Acceptance Criteria

- Plugin loads through `plugins` and appears in `/api/plugin`.
- Advisor does not alter primary selected model/agent.
- Effective advisor model follows the documented precedence and displays its source.
- An unresolved explicit model produces `no_model` instead of a silent fallback.
- Advisor generation has zero tools.
- Completed step yields at most one note per persona.
- Silence yields no message.
- Accepted advice is visible and model-visible.
- Output cannot break wrapper.
- Duplicate/noise suppression is enforced in code.
- Late concern does not wake duplicate final turn.
- User interruption cannot be undone by late review.
- Failed/slow provider cannot indefinitely block primary.
- Advisor sessions never review themselves.
- Reload stops consumers and in-flight work.
- Estimates are labeled.
- OMP parity gaps are documented.

## 28. Recommended Decisions

1. Ship transcript-only first; tools add lifecycle, permission, and injection risk.
2. Default to one reviewer; every persona adds latency/cost.
3. Default async; sync inherits reviewer latency/failure.
4. Preserve late concerns, wake late blockers.
5. Never hard-interrupt by default.
6. Use deterministic sessions with agent-owned model selection.
7. Make root-session clutter an explicit beta limitation and seek upstream API.
8. Keep TUI companion optional until documented.

## 29. Alternatives Rejected

- On-demand reviewer subagent: primary must remember to ask.
- Generate from primary session: no independent model override.
- Temporarily mutate global default model: races concurrent sessions.
- Call providers directly: duplicates credentials/routing/compatibility.
- New session per review: unbounded clutter without delete.
- Parse arbitrary prose: ambiguous silence/severity.
- Toast-only: ephemeral, unavailable to server plugin, invisible to primary.
- Hidden system injection: invisible to user and too authoritative.
- Rename V1 hooks: V2 contracts are materially different.

## 30. Primary Sources

OMP:

- Product and demo: <https://omp.sh/>
- Capture: <https://omp.sh/clips/advisor.mp4>
- Docs: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/docs/advisor-watchdog.md>
- Runtime: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/packages/coding-agent/src/advisor/runtime.ts>
- Delivery: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/packages/coding-agent/src/advisor/advise-tool.ts>
- Emission guard: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/packages/coding-agent/src/advisor/emission-guard.ts>
- Prompt: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/packages/coding-agent/src/prompts/advisor/system.md>
- Roster: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/packages/coding-agent/src/advisor/config.ts>
- Session advisor host and prompt assembly: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/packages/coding-agent/src/session/session-advisors.ts>
- Multi-advisor design discussion: <https://github.com/can1357/oh-my-pi/issues/3877>
- Card renderer: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/packages/coding-agent/src/modes/components/advisor-message.ts>
- Commands: <https://github.com/can1357/oh-my-pi/blob/69307261c332a78dc41d5a3e14f5af8edc8a3f51/packages/coding-agent/src/slash-commands/builtin-registry.ts>

OpenCode V2:

- Plugin guide: <https://v2.opencode.ai/docs/build/plugins>
- Agents: <https://v2.opencode.ai/docs/agents>
- Commands: <https://v2.opencode.ai/docs/commands>
- Synthetic API: <https://v2.opencode.ai/docs/api/session/v2-session-synthetic>
- Event API: <https://v2.opencode.ai/docs/api/event/v2-event-subscribe>
- Promise plugin session type: <https://github.com/anomalyco/opencode/blob/0374d292327961f5afcbf9cea22a4a7ddc0345f9/packages/plugin/src/v2/promise/session.ts>
- Promise adapter: <https://github.com/anomalyco/opencode/blob/0374d292327961f5afcbf9cea22a4a7ddc0345f9/packages/core/src/plugin/promise.ts>
- Plugin host subset: <https://github.com/anomalyco/opencode/blob/0374d292327961f5afcbf9cea22a4a7ddc0345f9/packages/core/src/plugin/host.ts>
- Transient generation: <https://github.com/anomalyco/opencode/blob/0374d292327961f5afcbf9cea22a4a7ddc0345f9/packages/core/src/session/generate-node.ts>
- Session protocol: <https://github.com/anomalyco/opencode/blob/0374d292327961f5afcbf9cea22a4a7ddc0345f9/packages/protocol/src/groups/session.ts>
- Session events: <https://github.com/anomalyco/opencode/blob/0374d292327961f5afcbf9cea22a4a7ddc0345f9/packages/schema/src/session-event.ts>
- Synthetic Notice renderer: <https://github.com/anomalyco/opencode/blob/0374d292327961f5afcbf9cea22a4a7ddc0345f9/packages/tui/src/routes/session/index.tsx>
- Undocumented TUI plugin context: <https://github.com/anomalyco/opencode/blob/0374d292327961f5afcbf9cea22a4a7ddc0345f9/packages/plugin/src/v2/tui/context.ts>

The V2 plugin API is beta. Pinning sources to a release and commit lets implementation distinguish upstream API changes from plugin regressions.
