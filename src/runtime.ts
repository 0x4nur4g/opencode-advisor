import { createHash } from "node:crypto"
import type { RuntimePluginContext, Severity } from "./context.js"
import { resolveSessionlessTextGenerator } from "./context.js"
import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import { deterministicSessionID, advisorAgentID, parseModelRef, severityRank } from "./options.js"
import type { GenerateTextModelInput } from "./types.js"
import type { StepBuffer, ReviewUpdate } from "./transcript.js"
import { fingerprintMessages, prefixMatches, renderTranscript, isAdvisoryMessage, redactSecrets } from "./transcript.js"
import { createEmissionState, checkEmission, commitEmission, buildAdvisoryBody, buildAdvisoryDescription, buildAdvisoryMetadata, decideDelivery, resetEmissionState, priorNotesForAdvisor } from "./emission.js"
import type { EmissionState, EmittedNote, AcceptedNote } from "./emission.js"
import { runReviewStructured } from "./review.js"
import type { ReviewOutcome } from "./review.js"
import { buildReviewerPrompt, BASE_POLICY } from "./prompt.js"
import { discoverWatchdog } from "./guidance.js"
// ── Constants ──

/** Default bound for host RPCs invoked from the synchronous-feeling hook path. */
export const HOOK_RPC_TIMEOUT_MS = 5000

/** Max time to wait for sync backlog drain in the context hook. */
const SYNC_BACKLOG_MAX_WAIT_MS = 30_000

/** Max synthetic ledger entries retained per primary. */
const MAX_SYNTHETIC_LEDGER = 64

/** Max failed advisory deliveries retained for post-only retry per primary. */
const MAX_PENDING_DELIVERIES = 8

/** Max post attempts per failed advisory delivery before abandonment. */
const MAX_DELIVERY_ATTEMPTS = 3

/** Max reconnect attempts before giving up on event stream. */
const MAX_RECONNECT_ATTEMPTS = 5

/** Base reconnect delay in ms (doubles each attempt). */
const RECONNECT_BASE_DELAY_MS = 500

/** Max reconnect delay in ms. */
const RECONNECT_MAX_DELAY_MS = 16_000

// ── Hard interruption stance ──

/**
 * Hard interruption (calling `session.interrupt`) is implemented and
 * probe-verified on opencode v2.0.15 (2026-09-24; probe scratch
 * /tmp/opencode/cmd-hardi-probe-20260924/): the interrupt resolved in 10-12ms
 * in all three probe variants and the calling plugin continuation survived in
 * all three. The wake comes from `resume: true` on the note post, NOT from the
 * posting order: variant C (note posted first, then an interrupt carrying
 * resume) also woke the stopped session with exactly ONE successor turn
 * seeded with the note as the next user input, same as the shipped order
 * (variant B: interrupt FIRST, then note with `resume: true`). Variant A
 * (wake-less note with `resume: false`, then a bare interrupt) parked the note
 * inbox-only for the whole 24s probe window; production evidence shows
 * terminated sessions hold such wake-less notes inbox-only for 15+ minutes
 * until a future drain. We ship interrupt-first + `resume: true` because,
 * when the interrupt call resolves, it yields exactly one successor turn
 * seeded with the note in every observed variant (the probe covers the
 * resolved path only, not a safety guarantee); a wake-less note followed by
 * an interrupt parks until a future drain (silent loss while the session stays
 * terminated). The `session.execution.interrupted` event with reason "user" is
 * probe-OBSERVED; the plugin-side `userInterrupted` reaction is
 * code+test-verified, not probe-observed.
 *
 * Guards: blocker-only, steer-only (never the user-interrupted row),
 * running-only, `hardInterruptBlockers` explicit opt-in (default false), and
 * no active interrupt cooldown. The interrupt call is a bare await with NO
 * deadline or cancellation guarantee from the host: a hung `session.interrupt`
 * can pin review processing indefinitely; we deliberately do not wrap it in
 * `boundedCall` (a client-side timeout could cancel a later successor turn).
 * Cooldown arms only after a resolved successful interrupt and throttles
 * repeated hard interrupts only — notes of every severity keep their normal
 * steer/resume delivery during cooldown. Repeat suppression after an interrupt
 * also comes from the interrupt's `session.execution.interrupted` (reason
 * "user", per the probe observation above) which sets `userInterrupted` and
 * suppresses further steers until the next execution start. Net ceiling: at
 * most one interrupt per cooldown window per session from this path.
 */

// ── Helpers ──

/**
 * Race a promise against a timeout and an optional abort signal. Resolves to
 * the value on success, or `undefined` on timeout/abort/rejection. Never throws,
 * never hangs — used on the primary dispatch path where a hung host RPC would
 * freeze the whole session (pre-dispatch context hook).
 */
async function boundedCall<T>(
  promise: Promise<T>,
  timeoutMs: number = HOOK_RPC_TIMEOUT_MS,
  signal?: AbortSignal | null,
): Promise<T | undefined> {
  if (signal?.aborted) return undefined
  let timer: NodeJS.Timeout | undefined
  let settle: (() => void) | null = null
  const timeout = new Promise<undefined>((resolve) => {
    settle = () => resolve(undefined)
    timer = setTimeout(() => resolve(undefined), timeoutMs)
  })
  let onAbort: (() => void) | null = null
  if (signal && settle) {
    const fire = settle
    onAbort = fire
    signal.addEventListener("abort", onAbort, { once: true })
  }
  try {
    return await Promise.race([
      promise.then(
        (v) => v,
        () => undefined,
      ),
      timeout,
    ]) as T | undefined
  } finally {
    clearTimeout(timer)
    if (onAbort && signal) signal.removeEventListener("abort", onAbort)
  }
}

// ── Coalescing ───

/**
 * Coalesce pending ReviewUpdates into fewer batches, bounded by maxInputChars.
 * Never merge across a resync boundary.
 */
function coalescePending(updates: ReviewUpdate[], maxInputChars: number): CoalescedUpdate[] {
  if (updates.length === 0) return []
  const coalesced: CoalescedUpdate[] = []
  let current: CoalescedUpdate | null = null
  let currentLen = 0

  for (const u of updates) {
    // Never merge across resync or across different states
    if (current && current.state !== u.state) {
      coalesced.push(current)
      current = null
      currentLen = 0
    }
    // Resync updates are always standalone
    if (u.state === "resync") {
      if (current) { coalesced.push(current); current = null; currentLen = 0 }
      coalesced.push({
        assistantMessageIDs: [u.assistantMessageID],
        transcript: u.transcript,
        state: u.state,
        sessionID: u.sessionID,
        agent: u.agent,
        model: u.model,
      })
      continue
    }

    if (!current) {
      current = {
        assistantMessageIDs: [u.assistantMessageID],
        transcript: u.transcript,
        state: u.state,
        sessionID: u.sessionID,
        agent: u.agent,
        model: u.model,
      }
      currentLen = u.transcript.length
    } else {
      const combinedLen = currentLen + u.transcript.length + 1 // +1 for newline
      if (combinedLen <= maxInputChars) {
        current.assistantMessageIDs.push(u.assistantMessageID)
        current.transcript = current.transcript + "\n\n---\n\n" + u.transcript
        currentLen = combinedLen
      } else {
        coalesced.push(current)
        current = {
          assistantMessageIDs: [u.assistantMessageID],
          transcript: u.transcript,
          state: u.state,
          sessionID: u.sessionID,
          agent: u.agent,
          model: u.model,
        }
        currentLen = u.transcript.length
      }
    }
  }
  if (current) coalesced.push(current)
  return coalesced
}

/** Normalize a session event to a single payload view. Current hosts wrap
 *  the payload fields under `event.data`; legacy hosts expose them
 *  top-level. `data` fields win per-key, top-level fields fill gaps, and
 *  the top-level `type` is always preserved. Version-independent. */
function normalizeSessionEvent(event: Record<string, unknown>): Record<string, unknown> {
  const data = event.data
  if (data === undefined || data === null || typeof data !== "object") return event
  const merged: Record<string, unknown> = { ...event }
  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (key === "type") continue
    merged[key] = value
  }
  return merged
}

// ── AdvisorRuntime ──

export class AdvisorRuntime {
  private ctx: RuntimePluginContext
  private options: ParsedOptions
  private primaries = new Map<string, PrimaryRuntime>()
  private advisorSessions = new Set<string>()
  private advisorOwners = new Map<string, string>()
  private eventIterator: AsyncIterator<unknown> | null = null
  private stopped = false
  private abortSignal: AbortSignal | null = null
  private rpcTimeoutMs: number

  // ── Global generation semaphore ──
  private globalSemaphore: GlobalSemaphore

  // ── Per-advisor health & metrics ──
  private advisorHealth = new Map<string, AdvisorHealth>()
  private advisorMetrics = new Map<string, AdvisorMetrics>()

  // ── Runtime-level hard-interrupt metrics ──
  /** Counters for the blocker hard-interrupt path (attempted/succeeded/failed). */
  private hardInterruptMetrics = { attempted: 0, succeeded: 0, failed: 0 }

  // ── Reconnect state ──
  private reconnectAttempt = 0

  constructor(ctx: RuntimePluginContext, options: ParsedOptions, abortSignal?: AbortSignal, rpcTimeoutMs?: number) {
    this.ctx = ctx
    this.options = options
    this.abortSignal = abortSignal ?? null
    this.rpcTimeoutMs = rpcTimeoutMs ?? HOOK_RPC_TIMEOUT_MS
    this.globalSemaphore = createGlobalSemaphore(options.review.maxParallel)

    // Initialize health & metrics for each advisor
    for (const advisor of options.advisors) {
      this.advisorHealth.set(advisor.slug, createAdvisorHealth())
      const modelStr = advisor.model
        ? `${advisor.model.providerID}/${advisor.model.modelID}${advisor.model.variant ? "#" + advisor.model.variant : ""}`
        : options.defaultModel
          ? `${options.defaultModel.providerID}/${options.defaultModel.modelID}${options.defaultModel.variant ? "#" + options.defaultModel.variant : ""}`
          : "no_model"
      this.advisorMetrics.set(advisor.slug, createAdvisorMetrics(modelStr))
    }
  }

  // ── Context hook ───

  async onContext(event: {
    sessionID: string
    agent: string
    model: { id: string; providerID: string; variant?: string }
    system: unknown[]
    messages: unknown[]
    tools: Record<string, unknown>
  }): Promise<void> {
    // The pre-dispatch context hook must never throw into the host
    // — including malformed host events — so the entire body is contained from
    // the first event field read, before any internal logic runs.
    try {
      const advisorID = this.isAdvisorSession(event.sessionID)
      if (advisorID) {
        // Request isolation: fixed policy system part, no tools, no prior advisories.
        // Fail closed: compute the filtered array BEFORE assigning any field,
        // so a malformed/non-array `messages` cannot leave `system` mutated
        // while `messages`/`tools` keep host values.
        const filtered = Array.isArray(event.messages)
          ? event.messages.filter((m) => {
              const obj = m as Record<string, unknown>
              const text = typeof obj.text === "string" ? obj.text : ""
              return !isAdvisoryMessage(text)
            })
          : []
        event.system = [BASE_POLICY]
        event.messages = filtered
        event.tools = {}
        return
      }

      const runtime = this.getPrimary(event.sessionID)
      if (!runtime) return

      // Capture primary agent/model snapshots from context hook.
      runtime.primaryAgent = event.agent
      runtime.primaryModel = event.model

      // The pre-dispatch context hook must never block the primary turn on a
      // host RPC or an internal error — a hung session.get here would freeze
      // all input. Location init and queue drain run detached.
      const fingerprint = fingerprintMessages(event.messages)
      if (runtime.lastFingerprint.length > 0) {
        if (!prefixMatches(runtime.lastFingerprint, fingerprint)) {
          // Transcript shrink/change: clear stale queued deltas and reviewer memory
          this.invalidateEpochLocked(runtime)
          runtime.stepBuffers.clear()
          runtime.pending = []
          resetEmissionState(runtime.emission)
          runtime.desynced = true
        }
      }
      runtime.lastFingerprint = fingerprint

      void this.ensureLocationAndDrain(runtime)

      // Sync backlog: if configured, wait for pending reviews when lag crosses threshold.
      if (this.options.review.syncBacklog !== "off" && runtime.pending.length > 0) {
        const threshold = this.options.review.syncBacklog as number
        if (runtime.pending.length >= threshold) {
          await this.drainSyncBacklog(runtime, event)
        }
      }
    } catch {
      // Never let the hook throw into the host.
    }
  }

  /**
   * Detached from the context hook: discover the session location (bounded,
   * retryable on timeout, cwd fallback on rejection) then drain any pending
   * reviews. Never throws; never blocks the pre-dispatch hook.
   */
  private async ensureLocationAndDrain(rt: PrimaryRuntime): Promise<void> {
    try {
      await this.ensureSessionLocation(rt)
      if (rt.pending.length > 0 && !rt.processing) {
        void this.processQueue(rt)
      }
    } catch {
      // Swallow — detached path must not surface as an unhandled rejection.
    }
  }

  // ── Event stream consumer ───

  async consumeEvents(stream: AsyncIterable<unknown>, signal?: AbortSignal): Promise<void> {
    const iterator = stream[Symbol.asyncIterator]()
    this.eventIterator = iterator
    const effectiveSignal = signal ?? this.abortSignal
    try {
      while (true) {
        const result = await iterator.next()
        if (result.done) break
        if (this.stopped) break
        if (effectiveSignal?.aborted) break
        this.handleEvent(result.value as Record<string, unknown>)
        // Reset reconnect counter on successful iteration
        this.reconnectAttempt = 0
      }
    } catch {
      // Stream disconnect: mark runtimes desynced, attempt reconnect with bounded backoff
      for (const rt of this.primaries.values()) {
        rt.desynced = true
      }
      // Reconnect loop with bounded exponential backoff
      if (!this.stopped && !effectiveSignal?.aborted && this.reconnectAttempt < MAX_RECONNECT_ATTEMPTS) {
        this.reconnectAttempt++
        const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** (this.reconnectAttempt - 1), RECONNECT_MAX_DELAY_MS)
        await new Promise((resolve) => setTimeout(resolve, delay))
        // Re-subscribe and consume
        try {
          await this.consumeEvents(this.ctx.event.subscribe(), effectiveSignal ?? undefined)
        } catch {
          // Double-fault: give up, rely on context hook resync
        }
      }
    } finally {
      this.eventIterator = null
    }
  }

  // ── Event routing ──

  private handleEvent(event: Record<string, unknown>): void {
    const type = event.type as string
    if (!type || !type.startsWith("session.")) return

    const payload = normalizeSessionEvent(event)

    const sessionID = payload.sessionID as string
    if (!sessionID || this.isAdvisorSession(sessionID)) return

    const rt = this.primaries.get(sessionID)
    if (!rt) return

    // Skip events for plugin-owned sessions
    if (rt.pluginOwned) return

    this.retryPendingDeliveries(rt)

    switch (type) {
      case "session.execution.started":
        this.onExecutionStarted(rt, sessionID)
        break
      case "session.execution.succeeded":
      case "session.execution.failed":
        this.onExecutionEnded(rt, sessionID)
        break
      case "session.execution.interrupted": {
        const reason = payload.reason as string
        if (reason === "user") {
          this.onUserInterrupt(rt)
        }
        break
      }
      case "session.step.started": {
        const assistantMessageID = payload.assistantMessageID as string
        if (assistantMessageID) this.onStepStarted(rt, assistantMessageID)
        break
      }
      case "session.step.ended":
      case "session.step.failed": {
        const assistantMessageID = payload.assistantMessageID as string
        if (assistantMessageID) this.onStepEnded(rt, sessionID, assistantMessageID, type === "session.step.failed")
        break
      }
      case "session.text.ended": {
        const assistantMessageID = payload.assistantMessageID as string
        const text = payload.text as string
        if (assistantMessageID) this.onTextEnded(rt, assistantMessageID, text)
        break
      }
      case "session.reasoning.ended": {
        const assistantMessageID = payload.assistantMessageID as string
        const text = payload.text as string
        if (assistantMessageID) this.onReasoningEnded(rt, assistantMessageID, text)
        break
      }
      case "session.tool.input.started": {
        const assistantMessageID = payload.assistantMessageID as string
        // v2.0.15 keys tool events by `id`; `callID` is kept only as a
        // fallback expression for builds that use the older field name.
        const toolID = (payload.id ?? payload.callID) as string
        const name = payload.name as string
        if (assistantMessageID && toolID) this.onToolInputStarted(rt, assistantMessageID, toolID, name)
        break
      }
      case "session.tool.called": {
        const assistantMessageID = payload.assistantMessageID as string
        const toolID = (payload.id ?? payload.callID) as string
        const name = payload.name as string
        const input = payload.input as Record<string, unknown>
        if (assistantMessageID && toolID) this.onToolCalled(rt, assistantMessageID, toolID, name, input)
        break
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const assistantMessageID = payload.assistantMessageID as string
        const toolID = (payload.id ?? payload.callID) as string
        // Full reviewer visibility (user directive 2026-09-24): bounded result
        // content travels with the outcome; redactSecrets masks credential
        // values before dispatch (see onStepEnded).
        const content = payload.content
        if (assistantMessageID && toolID) this.onToolResult(rt, assistantMessageID, toolID, type === "session.tool.failed", content)
        break
      }
      case "session.compaction.ended":
      case "session.revert.committed":
        this.onHistoryRewrite(rt)
        break
      case "session.deleted":
        this.onPrimaryDeleted(sessionID)
        break
      case "session.status": {
        // Track status transitions
        const status = payload.status as string
        if (status === "idle" || status === "completed") {
          rt.emission.status = "idle"
        }
        break
      }
    }
  }

  // ── Location ───

  private async ensureSessionLocation(rt: PrimaryRuntime): Promise<void> {
    if (rt.locationInitialized) return

    // Bound the host RPC so a hung session.get can never freeze the primary
    // dispatch path. On timeout we leave locationInitialized=false so the next
    // dispatch retries (a slow-but-alive host should not permanently pin the
    // wrong cwd); on explicit rejection we fall back to cwd and stop retrying.
    let rejected = false
    const info = await boundedCall(
      this.ctx.session.get({ sessionID: rt.sessionID }).catch(() => {
        rejected = true
        return undefined
      }),
      this.rpcTimeoutMs,
      this.abortSignal,
    )
    if (info === undefined) {
      if (rejected) {
        // Explicit rejection → deterministic cwd fallback, no retry loop.
        rt.locationInitialized = true
      }
      // Timeout or abort — retry next dispatch.
      return
    }
    try {
      const location = (info as Record<string, unknown>)?.location as Record<string, unknown> | undefined
      if (location && typeof (location as Record<string, unknown>).directory === "string") {
        const loc = location as { directory: string; projectRoot?: string; workspaceID?: string }
        rt.sessionDir = loc.directory
        rt.projectRoot = loc.projectRoot ?? loc.directory
        if (typeof loc.workspaceID === "string" && loc.workspaceID) {
          rt.workspaceID = loc.workspaceID
        }
      }
      rt.locationInitialized = true
    } catch {
      // Malformed shape — fall back to cwd and stop retrying.
      rt.locationInitialized = true
    }
  }

  // ── Event handlers ──

  private onExecutionStarted(rt: PrimaryRuntime, _sessionID: string): void {
    rt.emission.status = "running"
    rt.emission.terminalAnswer = false
    rt.emission.userInterrupted = false
  }

  private onExecutionEnded(rt: PrimaryRuntime, _sessionID: string): void {
    rt.emission.status = "idle"
    rt.emission.terminalAnswer = true
    if (rt.pending.length > 0 && !rt.processing) {
      void this.processQueue(rt)
    }
  }

  private onUserInterrupt(rt: PrimaryRuntime): void {
    rt.emission.userInterrupted = true
    rt.emission.status = "idle"
  }

  private onStepStarted(rt: PrimaryRuntime, assistantMessageID: string): void {
    if (!rt.stepBuffers.has(assistantMessageID)) {
      rt.stepBuffers.set(assistantMessageID, {
        assistantMessageID,
        text: [],
        reasoning: [],
        tools: new Map(),
        state: "in-progress",
      })
    }
  }

  private onStepEnded(rt: PrimaryRuntime, sessionID: string, assistantMessageID: string, failed: boolean): void {
    const buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) return
    buffer.state = failed ? "failed" : "terminal"
    rt.stepBuffers.delete(assistantMessageID)

    if (rt.emission.cooldownRemaining > 0) {
      rt.emission.cooldownRemaining--
    }

    // Track reviewed IDs for cursor management
    rt.lastReviewedAssistantIDs.add(assistantMessageID)

    if (failed) return

    const hasContent = buffer.text.length > 0 || buffer.tools.size > 0 || buffer.reasoning.length > 0
    if (!hasContent) return

    // After stream disconnect/history rewrite, next review is labeled resync.
    // Tool-only steps with no assistant prose are intermediate mid-turn steps
    // even if emission.status has not yet observed execution.started.
    const toolOnlyStep = buffer.tools.size > 0 && buffer.text.length === 0
    const state: ReviewUpdate["state"] = rt.desynced
      ? "resync"
      : rt.emission.status === "running" || toolOnlyStep
        ? "in-progress"
        : "terminal"
    if (rt.desynced) rt.desynced = false

    const update: ReviewUpdate = {
      sessionID,
      assistantMessageID,
      // Secrets are redacted before dispatch to the reviewer.
      transcript: redactSecrets(renderTranscript(buffer, this.options.review.maxInputChars, rt.primaryAgent, rt.primaryModel)),
      state,
      agent: rt.primaryAgent,
      model: rt.primaryModel,
    }
    rt.pending.push(update)

    if (!rt.processing) {
      void this.processQueue(rt)
    }
  }

  private onTextEnded(rt: PrimaryRuntime, assistantMessageID: string, text: string): void {
    let buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) {
      buffer = { assistantMessageID, text: [], reasoning: [], tools: new Map(), state: "in-progress" }
      rt.stepBuffers.set(assistantMessageID, buffer)
    }
    if (!isAdvisoryMessage(text)) {
      buffer.text.push(text)
    }
  }

  private onReasoningEnded(rt: PrimaryRuntime, assistantMessageID: string, text: string): void {
    let buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) {
      buffer = { assistantMessageID, text: [], reasoning: [], tools: new Map(), state: "in-progress" }
      rt.stepBuffers.set(assistantMessageID, buffer)
    }
    buffer.reasoning.push(text)
  }

  /** v2.0.15 sends the tool name only on `session.tool.input.started`; the
   *  entry is upserted by tool id so `called`/`success`/`failed` merge onto it. */
  private onToolInputStarted(rt: PrimaryRuntime, assistantMessageID: string, toolID: string, name: string): void {
    let buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) {
      buffer = { assistantMessageID, text: [], reasoning: [], tools: new Map(), state: "in-progress" }
      rt.stepBuffers.set(assistantMessageID, buffer)
    }
    const existing = buffer.tools.get(toolID)
    if (existing) {
      if (typeof name === "string" && name.length > 0) existing.name = name
    } else {
      buffer.tools.set(toolID, { name: typeof name === "string" && name.length > 0 ? name : "unknown" })
    }
  }

  private onToolCalled(rt: PrimaryRuntime, assistantMessageID: string, toolID: string, name: string, input: Record<string, unknown>): void {
    let buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) {
      buffer = { assistantMessageID, text: [], reasoning: [], tools: new Map(), state: "in-progress" }
      rt.stepBuffers.set(assistantMessageID, buffer)
    }
    const existing = buffer.tools.get(toolID)
    // Name precedence: input.started (already on the entry) > a name on
    // `called` (build-dependent) > honest "unknown". The id→name mapping is
    // per-step and dies with the buffer (step end / history rewrite / reset).
    const resolved = existing?.name ?? (typeof name === "string" && name.length > 0 ? name : "unknown")
    buffer.tools.set(toolID, {
      name: resolved,
      // Defensive: a build that omits `input` on `called` must not crash the
      // event loop (JSON.stringify(undefined) is not a string). Bounded values
      // feed the reviewer transcript; redactSecrets masks recognized credential
      // values before dispatch (user directive 2026-09-24).
      input: input == null ? undefined : JSON.stringify(input).slice(0, 2000),
      // Re-fire preservation: an upsert without `result` must not wipe a
      // stored result (mirrors `failed`).
      result: existing?.result,
      failed: existing?.failed,
    })
  }

  private onToolResult(rt: PrimaryRuntime, assistantMessageID: string, toolID: string, failed: boolean, content?: unknown): void {
    const buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) return
    const tool = buffer.tools.get(toolID)
    if (!tool) return
    tool.failed = failed
    // Full reviewer visibility (user directive 2026-09-24): bounded result
    // content is stored and rendered; redactSecrets masks recognized
    // credential values before dispatch (see onStepEnded). Content decoding
    // mirrors the canonical path (transcript.ts extractToolCalls).
    if (content != null) {
      let result = ""
      if (typeof content === "string") {
        result = content
      } else if (Array.isArray(content)) {
        // Content blocks: [{ type: "text", text: "..." }, ...]
        const texts: string[] = []
        for (const block of content as unknown[]) {
          if (block == null || typeof block !== "object") continue
          const b = block as Record<string, unknown>
          if (typeof b.text === "string") texts.push(b.text)
        }
        result = texts.join("\n")
      } else {
        try { result = JSON.stringify(content) } catch { result = String(content) }
      }
      tool.result = result.slice(0, 2000)
    }
  }

  private onHistoryRewrite(rt: PrimaryRuntime): void {
    rt.stepBuffers.clear()
    rt.pending = []
    rt.lastReviewedAssistantIDs.clear()
    this.invalidateEpochLocked(rt)
    resetEmissionState(rt.emission)
  }

  // ── Epoch management ───

  private invalidateEpochLocked(rt: PrimaryRuntime): void {
    rt.epoch++
    // Stale deliveries must never resurface after a history rewrite/epoch bump.
    rt.pendingDelivery = []
  }

  // ── Pending delivery retry ───

  /**
   * Retry failed advisory deliveries on the next session lifecycle event.
   * Post-only (no generation), FIFO, epoch-guarded, one attempt per event
   * (no busy loop), bounded attempts, never throws into the host.
   */
  private retryPendingDeliveries(rt: PrimaryRuntime): void {
    if (rt.deliveryRetrying || rt.pendingDelivery.length === 0) return
    rt.deliveryRetrying = true
    void (async () => {
      try {
        while (rt.pendingDelivery.length > 0) {
          const entry = rt.pendingDelivery[0]
          if (entry.epoch !== rt.epoch) { rt.pendingDelivery.shift(); continue }
          const decision = decideDelivery(rt.emission, entry.severity, this.options.delivery.wakeOnTerminalBlocker)
          if (!decision.deliver) break
          try {
            await this.ctx.session.synthetic({
              sessionID: entry.sessionID,
              text: entry.body,
              description: entry.description,
              metadata: entry.metadata,
              // Effective values from the original attempt, verbatim: a
              // recomputed decision could park a note that a successful
              // hard interrupt already stopped the session for.
              delivery: entry.deliveryMode,
              resume: entry.resumeFlag,
            })
          } catch {
            if (entry.attempts >= MAX_DELIVERY_ATTEMPTS) {
              rt.pendingDelivery.shift()
              console.warn(`[opencode.advisors] Advisory delivery abandoned after ${entry.attempts} attempts (session ${entry.sessionID.slice(0, 8)})`)
            } else {
              entry.attempts += 1
            }
            return
          }
          rt.pendingDelivery.shift()
          commitEmission(rt.emission, entry.notes)
        }
      } finally {
        rt.deliveryRetrying = false
      }
    })()
  }

  // ── Queue processing ──

  private async processQueue(rt: PrimaryRuntime): Promise<void> {
    if (rt.processing) return
    // Location gate: advisor sessions are created against the
    // primary's resolved directory, so nothing may dispatch to session.create
    // before session.get has settled. Pending updates stay queued (already
    // redacted) until ensureLocationAndDrain retries on the next dispatch.
    if (!rt.locationInitialized) return
    rt.processing = true

    const startEpoch = rt.epoch

    try {
      while (rt.pending.length > 0) {
        // Epoch check: if the epoch changed while we were processing, stale work is invalid
        if (rt.epoch !== startEpoch) break

        // Coalesce pending updates
        const coalesced = coalescePending(rt.pending, this.options.review.maxInputChars)
        if (coalesced.length === 0) break

        // Clear processed updates from pending
        const processedIDs = new Set(coalesced.flatMap((c) => c.assistantMessageIDs))
        rt.pending = rt.pending.filter((u) => !processedIDs.has(u.assistantMessageID))

        for (const batch of coalesced) {
          // Epoch re-check per batch
          if (rt.epoch !== startEpoch) break
          await this.processCoalesced(rt, batch)
        }
      }
    } finally {
      rt.processing = false
      queueMicrotask(() => this.scanPendingPrimaries())
    }
  }

  private scanPendingPrimaries(): void {
    for (const [, other] of this.primaries) {
      if (other.pending.length > 0 && !other.processing) {
        void this.processQueue(other)
        break
      }
    }
  }

  private async processCoalesced(rt: PrimaryRuntime, batch: CoalescedUpdate): Promise<void> {
    const activeAdvisors = this.options.advisors.filter((a) => a.enabled)
    if (activeAdvisors.length === 0) return

    // Ensure watchdog cache is loaded
    if (rt.watchdogCache === undefined) {
      if (this.options.guidance.discoverWatchdog) {
        rt.watchdogCache = await discoverWatchdog(rt.projectRoot, rt.sessionDir, this.options.guidance.ompPaths).catch(() => null)
      } else {
        rt.watchdogCache = null
      }
    }

    const sessionless = this.isSessionless()
    const sessionIDs = sessionless ? undefined : await this.getOrCreateAdvisorSessions(rt)
    const signal = this.abortSignal

    // Dedupe keys accepted earlier in this same batch (uncommitted): reject
    // intra-batch duplicates before any emission state is committed.
    const batchSeen = new Set<string>()

    const runAdvisor = async (advisor: ParsedAdvisor): Promise<AcceptedNote | null> => {
      const sessionID = sessionIDs?.get(advisor.slug)
      if (!sessionless && !sessionID) return null

      // No generation without a fixed model. followPrimary is deferred.
      const modelRef = advisor.model
        ?? this.options.defaultModel
        ?? undefined
      if (!modelRef || advisor.followPrimary) {
        return null
      }
      let modelInput: GenerateTextModelInput | undefined
      if (sessionless) {
        const rawRef = `${modelRef.providerID}/${modelRef.modelID}${modelRef.variant ? `#${modelRef.variant}` : ""}`
        const parsed = parseModelRef(rawRef)
        if (!parsed) return null
        modelInput = parsed.variant
          ? { id: parsed.modelID, providerID: parsed.providerID, variant: parsed.variant }
          : { id: parsed.modelID, providerID: parsed.providerID }
      }

      const health = this.advisorHealth.get(advisor.slug)
      const metrics = this.advisorMetrics.get(advisor.slug)
      if (health?.state === "halted" || health?.state === "disabled") return null

      // Acquire global semaphore slot
      const acquired = await acquireSlot(this.globalSemaphore, signal)
      if (!acquired) return null

      try {
        // Update health state
        if (health && health.state !== "running") {
          transitionHealth(health, "running")
        }

        const priorAdvice = priorNotesForAdvisor(rt.emission, advisor.name)
        const prompt = buildReviewerPrompt(
          this.options,
          advisor,
          rt.watchdogCache ?? null,
          priorAdvice,
          batch.transcript,
          batch.state,
        )

        if (metrics) {
          recordRequest(metrics, prompt.length)
          recordQueueDepth(metrics, rt.pending.length)
        }

        const startTime = performance.now()
        const outcome = sessionless
          ? await runReviewStructured(
              this.ctx,
              this.options,
              advisor,
              undefined,
              prompt,
              this.options.review.timeoutMs,
              signal ?? undefined,
              modelInput,
            )
          : await runReviewStructured(
              this.ctx,
              this.options,
              advisor,
              sessionID!,
              prompt,
              this.options.review.timeoutMs,
              signal ?? undefined,
            )
        const latency = performance.now() - startTime

        if (metrics) recordLatency(metrics, latency)

        if (outcome.kind !== "advise") {
          recordNonAdviseOutcome(advisor.name, outcome, health, metrics)
          return null
        }

        const minSeverity = advisor.minSeverity ?? this.options.delivery.minSeverity
        if (severityRank(outcome.severity) < severityRank(minSeverity)) {
          if (metrics) recordSuppressed(metrics)
          if (health) recordSuccess(health)
          return null
        }

        const result = checkEmission(rt.emission, advisor.name, outcome.severity, outcome.note, outcome.evidence, batchSeen)
        if (!result) {
          if (metrics) recordSuppressed(metrics)
          if (health) recordSuccess(health)
          return null
        }

        if (metrics) {
          const deliveryRoute = `${batch.state}:${result.note.severity}`
          recordAccepted(metrics, result.note.note.length + (result.note.evidence?.length ?? 0), result.note.severity, deliveryRoute)
        }
        if (health) recordSuccess(health)
        return result
      } catch {
        if (health) recordTransientFailure(health)
        if (metrics) recordRetry(metrics)
        return null
      } finally {
        releaseSlot(this.globalSemaphore)
      }
    }

    // Run advisors in parallel batches respecting global semaphore
    const accepted: AcceptedNote[] = []
    const fanOutStart = performance.now()

    for (let i = 0; i < activeAdvisors.length; i += this.options.review.maxParallel) {
      const batchAdvisors = activeAdvisors.slice(i, i + this.options.review.maxParallel)
      const results = await Promise.all(batchAdvisors.map(runAdvisor))
      for (const r of results) {
        if (r) {
          accepted.push(r)
          // Track for intra-batch dedupe (key is uncommitted until post succeeds).
          batchSeen.add(r.dedupeKey)
        }
      }
    }

    // Emit health notices on transition to quota_exhausted or halted even
    // when no advisory notes were accepted in this batch.
    await this.emitHealthNoticesIfNeeded(batch.sessionID)

    if (accepted.length === 0) return

    // Build advisory and deliver
    const notes: EmittedNote[] = accepted.map((a) => a.note)
    const updateID = `adv_${createHash("sha256").update(batch.assistantMessageIDs.join(":") + Date.now()).digest("hex").slice(0, 12)}`
    const body = buildAdvisoryBody(updateID, notes)
    const description = buildAdvisoryDescription(notes)
    const metadata = buildAdvisoryMetadata(updateID, notes)

    const maxSeverity = notes.reduce((max, n) => severityRank(n.severity) > severityRank(max) ? n.severity : max, "nit" as Severity)

    const decision = decideDelivery(rt.emission, maxSeverity, this.options.delivery.wakeOnTerminalBlocker)

    // Cooldown throttles repeated HARD INTERRUPTS only — never steers, resumes,
    // or note delivery. Captured before the interrupt attempt; the arm happens
    // only after a resolved successful interrupt (below).
    const interruptCoolingDown = rt.emission.cooldownRemaining > 0

    // Explicit delivery mode + wake policy from the severity/state matrix;
    // never rely on the host's default delivery behavior.
    if (!decision.deliver) return

    // Hard interrupt (blocker + running + explicit opt-in): interrupt the
    // in-flight turn FIRST, then post the note with `resume: true`. The wake
    // comes from the resume flag, not the order — variant C woke note-first
    // when the interrupt carried resume; interrupt-first + resume is shipped
    // because, when the call resolves, it yields exactly one successor turn
    // seeded with the note in every observed variant (probe-verified on
    // v2.0.15, 2026-09-24). A wake-less note followed by an interrupt parks
    // until a future drain (variant A parked for the whole probe window;
    // production: terminated sessions park 15+ minutes). Guards: blocker-only,
    // steer-only (never the user-interrupted row), running-only, explicit
    // `hardInterruptBlockers` opt-in (default false), and no active interrupt
    // cooldown. The interrupt call is a bare await — the host documents no
    // deadline or cancellation guarantee, so a hung call can pin review
    // processing. Cooldown arms only after a resolved successful interrupt
    // (below) and throttles repeated hard interrupts only; notes of every
    // severity keep their normal steer/resume delivery during cooldown.
    // Repeat suppression: the interrupt's `session.execution.interrupted`
    // (reason "user") sets `userInterrupted` (blocks further steers until the
    // next execution start); the cooldown armed below bounds repeats.
    let effectiveResume = decision.resume
    const deliveryMode: "steer" | "queue" = decision.steer ? "steer" : "queue"
    if (
      decision.steer
      && maxSeverity === "blocker"
      && this.options.delivery.hardInterruptBlockers === true
      && rt.emission.status === "running"
      && !interruptCoolingDown
    ) {
      this.hardInterruptMetrics.attempted++
      try {
        await this.ctx.session.interrupt({ sessionID: batch.sessionID })
        // Resolved: true = preempted, false = idle no-op race — either way
        // the note itself must wake the now-stopped session.
        this.hardInterruptMetrics.succeeded++
        effectiveResume = true
        // Arm cooldown only now, after a resolved interrupt attempt: it
        // bounds repeated hard interrupts, never note delivery.
        rt.emission.cooldownRemaining = this.options.delivery.immuneTurns
      } catch {
        // Interrupt failed: fall through with the original decision. The note
        // still posts; the interrupt itself is never retried.
        this.hardInterruptMetrics.failed++
      }
    }

    try {
      await this.ctx.session.synthetic({
        sessionID: batch.sessionID,
        text: body,
        description,
        metadata,
        delivery: deliveryMode,
        resume: effectiveResume,
      })
    } catch {
      // Delivery failure is non-fatal — primary continues; retain bounded
      // post-only retry state (emission state is NOT committed on failure).
      // The retry re-posts with the EFFECTIVE delivery/resume actually
      // attempted: post-interrupt the session is idle, and a recomputed queue
      // decision would park the note (silent loss after a successful
      // interrupt).
      rt.pendingDelivery.push({
        sessionID: batch.sessionID,
        updateID,
        assistantMessageID: batch.assistantMessageIDs[0],
        body,
        description,
        metadata,
        severity: maxSeverity,
        notes: accepted,
        epoch: rt.epoch,
        attempts: 1,
        deliveryMode,
        resumeFlag: effectiveResume,
      })
      while (rt.pendingDelivery.length > MAX_PENDING_DELIVERIES) rt.pendingDelivery.shift()
      console.warn(`[opencode.advisors] Advisory delivery deferred; retry scheduled (session ${batch.sessionID.slice(0, 8)})`)
      return
    }

    // Success: commit emission state and record the ledger only now.
    commitEmission(rt.emission, accepted)
    rt.syntheticLedger.push({
      updateID,
      sessionID: batch.sessionID,
      assistantMessageID: batch.assistantMessageIDs[0],
      notes: notes.map((n) => ({ advisor: n.advisor, severity: n.severity })),
      timestamp: Date.now(),
    })
    while (rt.syntheticLedger.length > MAX_SYNTHETIC_LEDGER) {
      rt.syntheticLedger.shift()
    }
  }

  // ── Sync backlog drain ───

  private async drainSyncBacklog(
    rt: PrimaryRuntime,
    hookEvent: {
      sessionID: string
      agent: string
      model: { id: string; providerID: string; variant?: string }
      system: unknown[]
      messages: unknown[]
      tools: Record<string, unknown>
    },
  ): Promise<void> {
    if (rt.processing) return // Already draining

    rt.processing = true
    const startEpoch = rt.epoch

    try {
      // Await queue processing with a 30s cap
      const drainPromise = this.processQueue(rt)
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, SYNC_BACKLOG_MAX_WAIT_MS))
      await Promise.race([drainPromise, timeout])

      // Epoch check: abort if state changed during drain
      if (rt.epoch !== startEpoch) return

      // If results arrived, append advisory to current mutable messages
      // The synthetic was already persisted by processQueue; we just need to
      // make it visible in the current context. The hook's event.messages is
      // mutable, but we don't need to append synthetics here — they're already
      // in the session via synthetic() and will be picked up on the next turn.
    } finally {
      rt.processing = false
    }
  }

  // ── Health notices ───

  private async emitHealthNoticesIfNeeded(sessionID: string): Promise<void> {
    for (const advisor of this.options.advisors) {
      if (!advisor.enabled) continue
      const health = this.advisorHealth.get(advisor.slug)
      if (!health) continue
      if (health.healthNoticeEmitted) continue

      if (health.state === "quota_exhausted" || health.state === "halted") {
        try {
          await this.ctx.session.synthetic({
            sessionID,
            text: `<advisory source="opencode.advisors" update-id="health_${advisor.slug}" advisor="${advisor.name}" severity="concern" guidance="weigh, don't blindly obey">
Advisor "${advisor.name}" is ${health.state === "quota_exhausted" ? "paused due to quota exhaustion" : "halted after repeated failures"}. Review will resume on next reset or reload.
</advisory>`,
            description: `Advisor health: ${advisor.name} ${health.state}`,
            resume: false,
          })
        } catch {
          // Post failed — leave healthNoticeEmitted=false so the next
          // transition attempt re-tries naturally.
          continue
        }
        health.healthNoticeEmitted = true
      }
    }
  }

  // ── Advisor session management ───

  private async getOrCreateAdvisorSessions(rt: PrimaryRuntime): Promise<Map<string, string>> {
    if (rt.advisorSessionsCreated) return rt.advisorSessionIDs
    const createSession = this.ctx.session.create
    if (typeof createSession !== "function") return rt.advisorSessionIDs

    let allReady = true
    for (const advisor of this.options.advisors) {
      if (!advisor.enabled) continue
      if (rt.advisorSessionIDs.has(advisor.slug)) continue
      // No fixed model (followPrimary deferred / no_model): skip session create
      if (advisor.followPrimary || (!advisor.model && !this.options.defaultModel)) continue

      const id = deterministicSessionID(rt.sessionDir, rt.workspaceID, "opencode.advisors", advisor.slug)

      // Mark as plugin-owned before creation
      // This prevents the session from triggering self-review
      this.advisorSessions.add(id)

      // Sessions are process-local (a service restart clears them), so the
      // create-time model binding below covers every deployment — there is no
      // need for a switchModel backfill on later reviews.
      let ready = false
      // Effective ref guaranteed non-null by the gate above.
      const modelRef = advisor.model ?? this.options.defaultModel
      // Bound both RPCs so a hung host can't pin the queue's processing flag
      // forever. On timeout, leave ready=false so a later review retries.
      // `session.create` is get-or-create on persisted hosts, so always verify
      // and sync the session's model against current config.
      const modelInput = modelRef === undefined
        ? undefined
        : { id: modelRef.modelID, providerID: modelRef.providerID, variant: modelRef.variant }
      const title = `Advisor: ${advisor.name}`
      let parentMissing = false
      const createdWithParent = await boundedCall(
        Promise.resolve().then(() =>
          createSession.call(this.ctx.session, {
            id,
            parentID: rt.sessionID,
            title,
            agent: advisorAgentID(advisor.slug),
            // Bind the advisor's resolved model explicitly: hosts resolve a
            // session's run model as session.model ?? config default, so without
            // this the advisor session would inherit the primary/default model.
            model: modelInput,
            location: { directory: rt.sessionDir },
          }),
        ).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.includes(rt.sessionID) || msg.includes("parentID")) parentMissing = true
          return undefined
        }) as Promise<unknown>,
        this.rpcTimeoutMs,
        this.abortSignal,
      )
      const created = createdWithParent !== undefined
        ? createdWithParent
        : parentMissing
          ? await boundedCall(
              createSession.call(this.ctx.session, {
                id,
                title,
                agent: advisorAgentID(advisor.slug),
                model: modelInput,
                location: { directory: rt.sessionDir },
              }) as Promise<unknown>,
              this.rpcTimeoutMs,
              this.abortSignal,
            )
          : undefined
      const session = created ?? await boundedCall(
        this.ctx.session.get({ sessionID: id }) as Promise<unknown>,
        this.rpcTimeoutMs,
        this.abortSignal,
      )
      if (session) {
        ready = await syncAdvisorSessionModel(
          this.ctx,
          id,
          session,
          modelRef,
          this.rpcTimeoutMs,
          this.abortSignal,
        )
      }

      if (ready) {
        rt.advisorSessionIDs.set(advisor.slug, id)
        if (!this.advisorOwners.has(id)) {
          this.advisorOwners.set(id, rt.sessionID)
        }
      } else {
        allReady = false
        // Remove from advisorSessions set if creation failed — don't block self-review filtering
        this.advisorSessions.delete(id)
      }
    }

    // Only pin "created" once every enabled advisor has a usable session ID;
    // otherwise leave false so the next review attempts creation again.
    if (allReady) rt.advisorSessionsCreated = true
    return rt.advisorSessionIDs
  }

  // ── Primary deletion & advisor session cleanup ──

  private onPrimaryDeleted(sessionID: string): void {
    const deleted = this.primaries.get(sessionID)
    this.primaries.delete(sessionID)
    if (!deleted) return

    for (const [slug, advID] of deleted.advisorSessionIDs) {
      const wasOwner = this.advisorOwners.get(advID) === sessionID
      let shared = false
      for (const other of this.primaries.values()) {
        if (other.advisorSessionIDs.get(slug) === advID) {
          shared = true
          if (wasOwner) {
            // The deleted primary was the child session's parent, so the host
            // cascade-deletes `advID`; clear the cached binding so surviving
            // primaries recreate and re-attach cleanly on their next review.
            other.advisorSessionIDs.delete(slug)
            other.advisorSessionsCreated = false
          }
        }
      }
      if (wasOwner) {
        this.advisorOwners.delete(advID)
        this.advisorSessions.delete(advID)
      }
      if (!shared) {
        this.advisorSessions.delete(advID)
        this.advisorOwners.delete(advID)
        void this.removeAdvisorSession(advID)
      }
    }
  }

  private async removeAdvisorSession(sessionID: string): Promise<void> {
    if (typeof this.ctx.session.remove !== "function") return
    await boundedCall(
      Promise.resolve().then(() => this.ctx.session.remove!({ sessionID })).catch(() => undefined),
      this.rpcTimeoutMs,
      this.abortSignal,
    )
  }

  // ── Primary runtime lookup ──

  private getPrimary(sessionID: string): PrimaryRuntime | undefined {
    let rt = this.primaries.get(sessionID)
    if (!rt) {
      rt = {
        sessionID,
        epoch: 0,
        lastFingerprint: [],
        lastReviewedAssistantIDs: new Set(),
        stepBuffers: new Map(),
        pending: [],
        emission: createEmissionState(),
        advisorSessionIDs: new Map(),
        advisorSessionsCreated: false,
        desynced: false,
        projectRoot: process.cwd(),
        sessionDir: process.cwd(),
        workspaceID: undefined,
        locationInitialized: false,
        processing: false,
        watchdogCache: undefined,
        syntheticLedger: [],
        primaryAgent: "",
        primaryModel: { id: "", providerID: "" },
        pluginOwned: false,
        pendingDelivery: [],
        deliveryRetrying: false,
      }
      this.primaries.set(sessionID, rt)
    }
    return rt
  }

  private isAdvisorSession(sessionID: string): string | null {
    for (const id of this.advisorSessions) {
      if (id === sessionID) return id
    }
    return null
  }

  // ── Lifecycle ──

  async stopEvents(): Promise<void> {
    this.stopped = true
    if (this.eventIterator) {
      await this.eventIterator.return?.()
    }
  }

  async dispose(): Promise<void> {
    this.primaries.clear()
    this.advisorSessions.clear()
    this.advisorOwners.clear()
    this.advisorHealth.clear()
    this.advisorMetrics.clear()
    // Drain waiters
    while (this.globalSemaphore.waiters.length > 0) {
      const w = this.globalSemaphore.waiters.shift()
      if (w) w()
    }
  }

  // ── Status reporting ───

  getStatus(sessionID?: string): unknown {
    if (sessionID) {
      const rt = this.primaries.get(sessionID)
      if (!rt) return { status: "no-session", reviewMode: this.isSessionless() ? "sessionless" : "session" }
      return {
        sessionID,
        status: rt.emission.status,
        reviewMode: this.isSessionless() ? "sessionless" : "session",
        terminalAnswer: rt.emission.terminalAnswer,
        pending: rt.pending.length,
        desynced: rt.desynced,
        cooldown: rt.emission.cooldownRemaining,
        interrupted: rt.emission.userInterrupted,
        epoch: rt.epoch,
        advisors: this.options.advisors.map((a) => ({
          name: a.name,
          slug: a.slug,
          enabled: a.enabled,
          builtin: a.builtin === true,
          model: a.model
            ? `${a.model.providerID}/${a.model.modelID}${a.model.variant ? "#" + a.model.variant : ""}`
            : this.options.defaultModel
              ? `${this.options.defaultModel.providerID}/${this.options.defaultModel.modelID}${this.options.defaultModel.variant ? "#" + this.options.defaultModel.variant : ""}`
              : "no_model",
          sessionID: rt.advisorSessionIDs.get(a.slug),
          health: this.advisorHealth.get(a.slug)?.state ?? "disabled",
          metrics: this.getAdvisorMetricsSummary(a.slug),
        })),
      }
    }
    return {
      reviewMode: this.isSessionless() ? "sessionless" : "session",
      primaries: Array.from(this.primaries.keys()),
      globalSemaphore: {
        running: this.globalSemaphore.running,
        maxParallel: this.globalSemaphore.maxParallel,
        waiters: this.globalSemaphore.waiters.length,
      },
      // Runtime-level (not per-advisor) hard-interrupt counters.
      hardInterrupt: { ...this.hardInterruptMetrics },
      advisors: this.options.advisors.map((a) => ({
        name: a.name,
        slug: a.slug,
        enabled: a.enabled,
        builtin: a.builtin === true,
        health: this.advisorHealth.get(a.slug)?.state ?? "disabled",
        metrics: this.getAdvisorMetricsSummary(a.slug),
      })),
    }
  }

  private getAdvisorMetricsSummary(slug: string): Record<string, unknown> {
    const m = this.advisorMetrics.get(slug)
    if (!m) return {}
    return {
      requests: m.requests,
      silentReviews: m.silentReviews,
      acceptedNotes: m.acceptedNotes,
      suppressedNotes: m.suppressedNotes,
      malformedOutputs: m.malformedOutputs,
      quarantinedNotes: m.quarantinedNotes,
      estimatedTokens: m.estimatedInputTokens + m.estimatedOutputTokens,
      timeouts: m.timeouts,
      retries: m.retries,
      pauses: m.pauses,
      halts: m.halts,
      droppedUpdates: m.droppedUpdates,
      avgLatencyMs: m.fanOutLatencyMs.length > 0
        ? Math.round(m.fanOutLatencyMs.reduce((a, b) => a + b, 0) / m.fanOutLatencyMs.length)
        : 0,
    }
  }

  reset(sessionID: string): string {
    const rt = this.primaries.get(sessionID)
    if (!rt) return "no-session"
    rt.stepBuffers.clear()
    rt.pending = []
    rt.lastReviewedAssistantIDs.clear()
    rt.syntheticLedger = []
    this.invalidateEpochLocked(rt)
    resetEmissionState(rt.emission)
    return "reset"
  }

  // ── Hard interruption reporting ──

  /**
   * Hard interruption is available (experimental, opt-in via
   * `delivery.hardInterruptBlockers`, default false): blocker + running calls
   * `ctx.session.interrupt` and, when the call resolves, posts the note with
   * `resume: true` (interrupt first, note second — reverse order parks the
   * note). The host documents no deadline or cancellation guarantee for this
   * call, so a hung interrupt can pin review processing; probe evidence
   * (opencode v2.0.15, 2026-09-24) covers the resolved path only, not a safety
   * guarantee. See the stance comment at the top of this file for guards and
   * repeat-suppression semantics.
   */
  isHardInterruptSupported(): boolean {
    return true
  }

  private isSessionless(): boolean {
    return resolveSessionlessTextGenerator(this.ctx) !== undefined
  }
}

// --- consolidated from runtime-types.ts (2026-09-17, coupling fix) ---

// ── Health state machine ───
export type HealthState = "disabled" | "ready" | "running" | "retrying" | "quota_exhausted" | "halted"

export interface AdvisorHealth {
  state: HealthState
  consecutiveFailures: number
  consecutiveDropCycles: number
  totalFailures: number
  totalReviews: number
  lastTransition: number
  healthNoticeEmitted: boolean
}

// ── Metrics ───
export interface AdvisorMetrics {
  requests: number
  silentReviews: number
  acceptedNotes: number
  suppressedNotes: number
  malformedOutputs: number
  quarantinedNotes: number
  inputChars: number
  outputChars: number
  estimatedInputTokens: number
  estimatedOutputTokens: number
  fanOutLatencyMs: number[]
  timeouts: number
  retries: number
  pauses: number
  halts: number
  queueDepth: number[]
  droppedUpdates: number
  deliveryRoutes: Record<string, number>
  personaModel: string
}

// ── Synthetic ledger entry ──
export interface SyntheticLedgerEntry {
  updateID: string
  sessionID: string
  assistantMessageID: string
  notes: { advisor: string; severity: Severity }[]
  timestamp: number
}

// ── Pending delivery (post-only retry) ───
/** Post-only retry state for a failed advisory delivery. No queue entry,
 *  no regeneration — re-posting the already-built advisory body. */
interface PendingDelivery {
  sessionID: string
  updateID: string
  assistantMessageID: string
  body: string
  description: string
  metadata: Record<string, unknown>
  severity: Severity
  notes: AcceptedNote[]
  epoch: number
  attempts: number
  /** Effective delivery mode actually attempted (post-interrupt retries must not recompute). */
  deliveryMode: "steer" | "queue"
  /** Effective resume flag actually attempted. */
  resumeFlag: boolean
}

// ── Per-primary runtime ───
export interface PrimaryRuntime {
  sessionID: string
  epoch: number
  lastFingerprint: string[]
  lastReviewedAssistantIDs: Set<string>
  stepBuffers: Map<string, StepBuffer>
  pending: ReviewUpdate[]
  emission: EmissionState
  advisorSessionIDs: Map<string, string>
  advisorSessionsCreated: boolean
  desynced: boolean
  projectRoot: string
  sessionDir: string
  workspaceID?: string
  locationInitialized: boolean
  processing: boolean
  watchdogCache: string | null | undefined
  /** Synthetic ledger for self-review filtering. */
  syntheticLedger: SyntheticLedgerEntry[]
  /** Primary agent/model snapshots from context hook. */
  primaryAgent: string
  primaryModel: { id: string; providerID: string; variant?: string }
  /** Plugin-owned marker: true when this session is owned by the plugin. */
  pluginOwned: boolean
  /** Failed advisory posts awaiting post-only retry (FIFO, epoch-guarded). */
  pendingDelivery: PendingDelivery[]
  /** Reentrancy guard: one retry sweep per session event. */
  deliveryRetrying: boolean
}

// ── Global generation semaphore ──
export interface GlobalSemaphore {
  running: number
  maxParallel: number
  waiters: Array<() => void>
}

export function createGlobalSemaphore(maxParallel: number): GlobalSemaphore {
  return { running: 0, maxParallel, waiters: [] }
}

export async function acquireSlot(sem: GlobalSemaphore, signal?: AbortSignal | null): Promise<boolean> {
  if (signal?.aborted) return false
  while (sem.running >= sem.maxParallel) {
    if (signal?.aborted) return false
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = sem.waiters.indexOf(resolve)
        if (idx >= 0) sem.waiters.splice(idx, 1)
        reject(new Error("aborted"))
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true })
      const wrapped = () => {
        if (signal) signal.removeEventListener("abort", onAbort)
        resolve()
      }
      sem.waiters.push(wrapped)
    }).catch(() => undefined)
  }
  if (signal?.aborted) return false
  sem.running++
  return true
}

export function releaseSlot(sem: GlobalSemaphore): void {
  sem.running = Math.max(0, sem.running - 1)
  const next = sem.waiters.shift()
  if (next) next()
}

// ── Health factory ──
export function createAdvisorHealth(): AdvisorHealth {
  return {
    state: "ready",
    consecutiveFailures: 0,
    consecutiveDropCycles: 0,
    totalFailures: 0,
    totalReviews: 0,
    lastTransition: Date.now(),
    healthNoticeEmitted: false,
  }
}

// ── Metrics factory ──
export function createAdvisorMetrics(personaModel: string): AdvisorMetrics {
  return {
    requests: 0,
    silentReviews: 0,
    acceptedNotes: 0,
    suppressedNotes: 0,
    malformedOutputs: 0,
    quarantinedNotes: 0,
    inputChars: 0,
    outputChars: 0,
    estimatedInputTokens: 0,
    estimatedOutputTokens: 0,
    fanOutLatencyMs: [],
    timeouts: 0,
    retries: 0,
    pauses: 0,
    halts: 0,
    queueDepth: [],
    droppedUpdates: 0,
    deliveryRoutes: {},
    personaModel,
  }
}

// ── Coalesced update ──
export interface CoalescedUpdate {
  assistantMessageIDs: string[]
  transcript: string
  state: "in-progress" | "terminal" | "resync"
  sessionID: string
  agent: string
  model: { id: string; providerID: string; variant?: string }
}

// --- consolidated from metrics.ts (2026-09-17, coupling fix) ---

// ── Token estimation (estimates, never exact) ──
const CHARS_PER_TOKEN = 4

export function estimateTokens(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

// ── Metrics recording ──
export function recordRequest(metrics: AdvisorMetrics, inputChars: number): void {
  metrics.requests++
  metrics.inputChars += inputChars
  metrics.estimatedInputTokens += estimateTokens(inputChars)
}

export function recordSilence(metrics: AdvisorMetrics): void {
  metrics.silentReviews++
}

export function recordAccepted(metrics: AdvisorMetrics, outputChars: number, severity: Severity, deliveryRoute: string): void {
  metrics.acceptedNotes++
  metrics.outputChars += outputChars
  metrics.estimatedOutputTokens += estimateTokens(outputChars)
  metrics.deliveryRoutes[deliveryRoute] = (metrics.deliveryRoutes[deliveryRoute] ?? 0) + 1
}

export function recordSuppressed(metrics: AdvisorMetrics): void {
  metrics.suppressedNotes++
}

export function recordMalformed(metrics: AdvisorMetrics): void {
  metrics.malformedOutputs++
}

export function recordQuarantined(metrics: AdvisorMetrics): void {
  metrics.quarantinedNotes++
}

export function recordLatency(metrics: AdvisorMetrics, ms: number): void {
  metrics.fanOutLatencyMs.push(ms)
  if (metrics.fanOutLatencyMs.length > 100) {
    metrics.fanOutLatencyMs = metrics.fanOutLatencyMs.slice(-100)
  }
}

export function recordTimeout(metrics: AdvisorMetrics): void {
  metrics.timeouts++
}

export function recordRetry(metrics: AdvisorMetrics): void {
  metrics.retries++
}

export function recordPause(metrics: AdvisorMetrics): void {
  metrics.pauses++
}

export function recordHalt(metrics: AdvisorMetrics): void {
  metrics.halts++
}

export function recordQueueDepth(metrics: AdvisorMetrics, depth: number): void {
  metrics.queueDepth.push(depth)
}

export function recordDropped(metrics: AdvisorMetrics): void {
  metrics.droppedUpdates++
}

// ── Health transitions ───
export function transitionHealth(health: AdvisorHealth, to: AdvisorHealth["state"], now: number = Date.now()): void {
  health.state = to
  health.lastTransition = now
  health.healthNoticeEmitted = false
}

export function recordSuccess(health: AdvisorHealth): void {
  health.consecutiveFailures = 0
  health.consecutiveDropCycles = 0
  health.totalReviews++
  if (health.state === "retrying" || health.state === "quota_exhausted") {
    transitionHealth(health, "running")
  }
}

export function recordTransientFailure(health: AdvisorHealth): void {
  health.consecutiveFailures++
  health.totalFailures++
  if (health.state !== "running" && health.state !== "retrying") return
  transitionHealth(health, "retrying")
}

export function recordDropCycle(health: AdvisorHealth): void {
  health.consecutiveDropCycles++
  if (health.consecutiveDropCycles >= 3) {
    transitionHealth(health, "halted")
  }
}

export function recordQuotaExhausted(health: AdvisorHealth): void {
  transitionHealth(health, "quota_exhausted")
}

export function recordPermanentFailure(health: AdvisorHealth): void {
  transitionHealth(health, "halted")
}

export function shouldDropBacklog(health: AdvisorHealth): boolean {
  return health.consecutiveFailures >= 3
}

export function shouldHalt(health: AdvisorHealth): boolean {
  return health.consecutiveDropCycles >= 3
}

function recordTransientOutcome(
  advisorName: string,
  outcome: Extract<ReviewOutcome, { kind: "timeout" | "transient" | "context_overflow" }>,
  health: AdvisorHealth | undefined,
  metrics: AdvisorMetrics | undefined,
): void {
  if (outcome.kind === "timeout" && metrics) recordTimeout(metrics)
  if (metrics) recordRetry(metrics)
  if (health) {
    recordTransientFailure(health)
    if (shouldDropBacklog(health)) {
      recordDropCycle(health)
      if (shouldHalt(health) && metrics) recordHalt(metrics)
    }
  }
  const detail = outcome.kind === "transient" ? `: ${outcome.error}` : ""
  console.warn(`[opencode.advisors] Advisor "${advisorName}" review failed (${outcome.kind})${detail}`)
}

function recordNonAdviseOutcome(
  advisorName: string,
  outcome: Exclude<ReviewOutcome, { kind: "advise" }>,
  health: AdvisorHealth | undefined,
  metrics: AdvisorMetrics | undefined,
): void {
  if (outcome.kind === "aborted") return
  if (outcome.kind === "silence") {
    if (metrics) recordSilence(metrics)
    if (health) recordSuccess(health)
    return
  }
  if (outcome.kind === "malformed") {
    if (metrics) recordMalformed(metrics)
    console.warn(`[opencode.advisors] Advisor "${advisorName}" returned malformed output: ${outcome.reason}`)
    return
  }
  if (outcome.kind === "quota") {
    if (metrics) recordPause(metrics)
    if (health) recordQuotaExhausted(health)
    console.warn(`[opencode.advisors] Advisor "${advisorName}" paused: quota/rate limit`)
    return
  }
  if (outcome.kind === "permanent") {
    if (metrics) recordHalt(metrics)
    if (health) recordPermanentFailure(health)
    console.warn(`[opencode.advisors] Advisor "${advisorName}" halted: ${outcome.error}`)
    return
  }
  recordTransientOutcome(advisorName, outcome, health, metrics)
}

async function syncAdvisorSessionModel(
  ctx: RuntimePluginContext,
  sessionID: string,
  existing: unknown,
  modelRef: { providerID: string; modelID: string; variant?: string } | undefined,
  rpcTimeoutMs: number,
  abortSignal: AbortSignal | null,
): Promise<boolean> {
  if (!modelRef) return true
  const m = (existing as { model?: { providerID?: string; id?: string; variant?: string } }).model
  const matches = m?.providerID === modelRef.providerID && m?.id === modelRef.modelID && m?.variant === modelRef.variant
  if (matches) return true
  const switchModel = ctx.session.switchModel
  if (typeof switchModel !== "function") return true
  const switched = await boundedCall(
    (
      switchModel.call(ctx.session, {
        sessionID,
        model: { id: modelRef.modelID, providerID: modelRef.providerID, variant: modelRef.variant },
      }) as Promise<unknown>
    ).then(
      () => true,
      () => false,
    ),
    rpcTimeoutMs,
    abortSignal,
  )
  return switched === true
}
