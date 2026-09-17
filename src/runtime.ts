import { createHash } from "node:crypto"
import type { RuntimePluginContext, Severity } from "./context.js"
import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import { deterministicSessionID, advisorAgentID } from "./options.js"
import type { StepBuffer, ReviewUpdate } from "./transcript.js"
import { fingerprintMessages, prefixMatches, renderTranscript, isAdvisoryMessage, redactSecrets } from "./transcript.js"
import { createEmissionState, checkEmission, buildAdvisoryBody, buildAdvisoryDescription, buildAdvisoryMetadata, decideDelivery, shouldArmCooldown, resetEmissionState, priorNotesForAdvisor } from "./emission.js"
import type { EmissionState, EmittedNote } from "./emission.js"
import { runReview } from "./review.js"
import { buildReviewerPrompt, BASE_POLICY } from "./prompt.js"
import { discoverWatchdog } from "./guidance.js"
// ── Constants ──

/** Default bound for host RPCs invoked from the synchronous-feeling hook path. */
export const HOOK_RPC_TIMEOUT_MS = 5000

/** Max time to wait for sync backlog drain in the context hook (SPEC §11.3). */
const SYNC_BACKLOG_MAX_WAIT_MS = 30_000

/** Max synthetic ledger entries retained per primary. */
const MAX_SYNTHETIC_LEDGER = 64

/** Max reconnect attempts before giving up on event stream. */
const MAX_RECONNECT_ATTEMPTS = 5

/** Base reconnect delay in ms (doubles each attempt). */
const RECONNECT_BASE_DELAY_MS = 500

/** Max reconnect delay in ms. */
const RECONNECT_MAX_DELAY_MS = 16_000

// ── Hard interruption stance (SPEC §8.1 / §28.5) ──

/**
 * Hard interruption (calling `session.interrupt` to cancel an in-flight primary
 * tool) is **intentionally unsupported** in this release. The spec safety gate
 * (§8.1) defers it until user-vs-plugin interruption can be distinguished
 * reliably. Synthetic steer redirects a later boundary without cancelling
 * in-flight work. `hardInterruptBlockers` is accepted in config but ignored
 * at runtime.
 */

// ── Helpers ──

/**
 * Race a promise against a timeout and an optional abort signal. Resolves to
 * the value on success, or `undefined` on timeout/abort/rejection. Never throws,
 * never hangs — used on the primary dispatch path where a hung host RPC would
 * freeze the whole session (SPEC §7 pre-dispatch context hook).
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

// ── Coalescing (SPEC §11.1) ──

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

// ── AdvisorRuntime ──

export class AdvisorRuntime {
  private ctx: RuntimePluginContext
  private options: ParsedOptions
  private primaries = new Map<string, PrimaryRuntime>()
  private advisorSessions = new Set<string>()
  private eventIterator: AsyncIterator<unknown> | null = null
  private stopped = false
  private abortSignal: AbortSignal | null = null
  private rpcTimeoutMs: number

  // ── Global generation semaphore (SPEC §11.1) ──
  private globalSemaphore: GlobalSemaphore

  // ── Per-advisor health & metrics (SPEC §18 / §20) ──
  private advisorHealth = new Map<string, AdvisorHealth>()
  private advisorMetrics = new Map<string, AdvisorMetrics>()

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

  // ── Context hook (SPEC §10.5) ──

  async onContext(event: {
    sessionID: string
    agent: string
    model: { id: string; providerID: string; variant?: string }
    system: unknown[]
    messages: unknown[]
    tools: Record<string, unknown>
  }): Promise<void> {
    // The pre-dispatch context hook must never throw into the host (SPEC §10.5)
    // — including malformed host events — so the entire body is contained from
    // the first event field read, before any internal logic runs.
    try {
      const advisorID = this.isAdvisorSession(event.sessionID)
      if (advisorID) {
        // Request isolation: fixed policy system part, no tools, no prior advisories (SPEC §10.3).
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

      // Capture primary agent/model snapshots from context hook (SPEC §10.5).
      runtime.primaryAgent = event.agent
      runtime.primaryModel = event.model

      // The pre-dispatch context hook must never block the primary turn on a
      // host RPC or an internal error — a hung session.get here would freeze
      // all input (SPEC §7). Location init and queue drain run detached.
      const fingerprint = fingerprintMessages(event.messages)
      if (runtime.lastFingerprint.length > 0) {
        if (!prefixMatches(runtime.lastFingerprint, fingerprint)) {
          // Transcript shrink/change: clear stale queued deltas and reviewer memory (SPEC §10.5)
          this.invalidateEpochLocked(runtime)
          runtime.stepBuffers.clear()
          runtime.pending = []
          resetEmissionState(runtime.emission)
          runtime.desynced = true
        }
      }
      runtime.lastFingerprint = fingerprint

      void this.ensureLocationAndDrain(runtime)

      // Sync backlog: if configured, wait for pending reviews when lag crosses threshold (SPEC §11.3).
      if (this.options.review.syncBacklog !== "off" && runtime.pending.length > 0) {
        const threshold = this.options.review.syncBacklog as number
        if (runtime.pending.length >= threshold) {
          await this.drainSyncBacklog(runtime, event)
        }
      }
    } catch {
      // Never let the hook throw into the host (SPEC §10.5).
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

  // ── Event stream consumer (SPEC §10.5) ──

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
      // Reconnect loop with bounded exponential backoff (SPEC §10.5)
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

    const sessionID = event.sessionID as string
    if (!sessionID || this.isAdvisorSession(sessionID)) return

    const rt = this.primaries.get(sessionID)
    if (!rt) return

    // Skip events for plugin-owned sessions (SPEC §8.1)
    if (rt.pluginOwned) return

    switch (type) {
      case "session.execution.started":
        this.onExecutionStarted(rt, sessionID)
        break
      case "session.execution.succeeded":
      case "session.execution.failed":
        this.onExecutionEnded(rt, sessionID)
        break
      case "session.execution.interrupted": {
        const reason = event.reason as string
        if (reason === "user") {
          this.onUserInterrupt(rt)
        }
        break
      }
      case "session.step.started": {
        const assistantMessageID = event.assistantMessageID as string
        if (assistantMessageID) this.onStepStarted(rt, assistantMessageID)
        break
      }
      case "session.step.ended":
      case "session.step.failed": {
        const assistantMessageID = event.assistantMessageID as string
        if (assistantMessageID) this.onStepEnded(rt, sessionID, assistantMessageID, type === "session.step.failed")
        break
      }
      case "session.text.ended": {
        const assistantMessageID = event.assistantMessageID as string
        const text = event.text as string
        if (assistantMessageID) this.onTextEnded(rt, assistantMessageID, text)
        break
      }
      case "session.reasoning.ended": {
        const assistantMessageID = event.assistantMessageID as string
        const text = event.text as string
        if (assistantMessageID) this.onReasoningEnded(rt, assistantMessageID, text)
        break
      }
      case "session.tool.called": {
        const assistantMessageID = event.assistantMessageID as string
        const callID = event.callID as string
        const name = event.name as string
        const input = event.input as Record<string, unknown>
        if (assistantMessageID && callID) this.onToolCalled(rt, assistantMessageID, callID, name, input)
        break
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const assistantMessageID = event.assistantMessageID as string
        const callID = event.callID as string
        if (assistantMessageID && callID) this.onToolResult(rt, assistantMessageID, callID, type === "session.tool.failed", event)
        break
      }
      case "session.compaction.ended":
      case "session.revert.committed":
        this.onHistoryRewrite(rt)
        break
      case "session.deleted":
        this.primaries.delete(sessionID)
        break
      case "session.status": {
        // Track status transitions
        const status = event.status as string
        if (status === "idle" || status === "completed") {
          rt.emission.status = "idle"
        }
        break
      }
    }
  }

  // ── Location (SPEC §10.5) ──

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

    // After stream disconnect/history rewrite, next review is labeled resync (SPEC §10.5).
    const state: ReviewUpdate["state"] = rt.desynced
      ? "resync"
      : rt.emission.status === "running"
        ? "in-progress"
        : "terminal"
    if (rt.desynced) rt.desynced = false

    const update: ReviewUpdate = {
      sessionID,
      assistantMessageID,
      // Secrets are redacted before dispatch to the reviewer (SPEC §15 / §21).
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

  private onToolCalled(rt: PrimaryRuntime, assistantMessageID: string, callID: string, name: string, input: Record<string, unknown>): void {
    let buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) {
      buffer = { assistantMessageID, text: [], reasoning: [], tools: new Map(), state: "in-progress" }
      rt.stepBuffers.set(assistantMessageID, buffer)
    }
    buffer.tools.set(callID, { name, input: JSON.stringify(input).slice(0, 2000) })
  }

  private onToolResult(rt: PrimaryRuntime, assistantMessageID: string, callID: string, failed: boolean, event: Record<string, unknown>): void {
    const buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) return
    const tool = buffer.tools.get(callID)
    if (!tool) return
    tool.failed = failed
    if (failed) {
      const error = event.error as Record<string, unknown> | undefined
      tool.result = error ? JSON.stringify(error).slice(0, 2000) : "Error"
    } else {
      const content = event.content as unknown[] | undefined
      if (content && content.length > 0) {
        const first = content[0] as Record<string, unknown>
        tool.result = (typeof first.text === "string" ? first.text : JSON.stringify(first)).slice(0, 4000)
      }
    }
  }

  private onHistoryRewrite(rt: PrimaryRuntime): void {
    rt.stepBuffers.clear()
    rt.pending = []
    rt.lastReviewedAssistantIDs.clear()
    this.invalidateEpochLocked(rt)
    resetEmissionState(rt.emission)
  }

  // ── Epoch management (SPEC §10.5) ──

  private invalidateEpochLocked(rt: PrimaryRuntime): void {
    rt.epoch++
  }

  // ── Queue processing ──

  private async processQueue(rt: PrimaryRuntime): Promise<void> {
    if (rt.processing) return
    // Location gate (SPEC §10.5): advisor sessions are created against the
    // primary's resolved directory, so nothing may dispatch to session.create
    // before session.get has settled. Pending updates stay queued (already
    // redacted) until ensureLocationAndDrain retries on the next dispatch.
    if (!rt.locationInitialized) return
    rt.processing = true

    const startEpoch = rt.epoch

    try {
      while (rt.pending.length > 0) {
        // Epoch check: if the epoch changed while we were processing, stale work is invalid (SPEC §4.1)
        if (rt.epoch !== startEpoch) break

        // Coalesce pending updates (SPEC §11.1)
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

    const sessionIDs = await this.getOrCreateAdvisorSessions(rt)
    const signal = this.abortSignal

    const runAdvisor = async (advisor: ParsedAdvisor): Promise<EmittedNote | null> => {
      const sessionID = sessionIDs.get(advisor.slug)
      if (!sessionID) return null

      // No generation without a fixed model. followPrimary is deferred (SPEC §8.3).
      const effectiveModel = advisor.model
        ?? this.options.defaultModel
        ?? undefined
      if (!effectiveModel || advisor.followPrimary) {
        return null
      }

      const health = this.advisorHealth.get(advisor.slug)
      const metrics = this.advisorMetrics.get(advisor.slug)
      if (health?.state === "halted" || health?.state === "disabled") return null

      // Acquire global semaphore slot (SPEC §11.1)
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
        const response = await runReview(
          this.ctx,
          this.options,
          advisor,
          sessionID,
          prompt,
          this.options.review.timeoutMs,
          signal ?? undefined,
        )
        const latency = performance.now() - startTime

        if (metrics) recordLatency(metrics, latency)

        if (!response) {
          if (metrics) recordSilence(metrics)
          if (health) recordSuccess(health)
          return null
        }

        if (response.action !== "advise") {
          if (metrics) recordSilence(metrics)
          if (health) recordSuccess(health)
          return null
        }

        const result = checkEmission(rt.emission, advisor.name, response.severity, response.note, response.evidence)
        if (!result) {
          if (metrics) recordSuppressed(metrics)
          if (health) recordSuccess(health)
          return null
        }

        if (metrics) {
          const deliveryRoute = `${batch.state}:${result.severity}`
          recordAccepted(metrics, result.note.length + (result.evidence?.length ?? 0), result.severity, deliveryRoute)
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
    const notes: EmittedNote[] = []
    const fanOutStart = performance.now()

    for (let i = 0; i < activeAdvisors.length; i += this.options.review.maxParallel) {
      const batchAdvisors = activeAdvisors.slice(i, i + this.options.review.maxParallel)
      const results = await Promise.all(batchAdvisors.map(runAdvisor))
      for (const r of results) {
        if (r) notes.push(r)
      }
    }

    if (notes.length === 0) return

    // Build advisory and deliver
    const updateID = `adv_${createHash("sha256").update(batch.assistantMessageIDs.join(":") + Date.now()).digest("hex").slice(0, 12)}`
    const body = buildAdvisoryBody(updateID, notes)
    const description = buildAdvisoryDescription(notes)
    const metadata = buildAdvisoryMetadata(updateID, notes)

    const maxSeverity = notes.reduce((max, n) => {
      const ranks: Record<Severity, number> = { nit: 0, concern: 1, blocker: 2 }
      return ranks[n.severity] > ranks[max] ? n.severity : max
    }, "nit" as Severity)

    const decision = decideDelivery(rt.emission, maxSeverity, this.options.delivery.wakeOnTerminalBlocker)

    // Preserved/queued notes do not arm cooldown (SPEC §16).
    if (shouldArmCooldown(decision)) {
      rt.emission.cooldownRemaining = this.options.delivery.immuneTurns
    }

    // Record synthetic in ledger (SPEC §16)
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

    try {
      await this.ctx.session.synthetic({
        sessionID: batch.sessionID,
        text: body,
        description,
        metadata,
        resume: decision.resume,
      })
    } catch {
      // Delivery failure is non-fatal — primary continues
    }

    // Emit health notice on transition to quota_exhausted or halted (SPEC §18)
    this.emitHealthNoticesIfNeeded(batch.sessionID)
  }

  // ── Sync backlog drain (SPEC §11.3) ──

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

      // If results arrived, append advisory to current mutable messages (SPEC §11.3)
      // The synthetic was already persisted by processQueue; we just need to
      // make it visible in the current context. The hook's event.messages is
      // mutable, but we don't need to append synthetics here — they're already
      // in the session via synthetic() and will be picked up on the next turn.
    } finally {
      rt.processing = false
    }
  }

  // ── Health notices (SPEC §18) ──

  private async emitHealthNoticesIfNeeded(sessionID: string): Promise<void> {
    for (const advisor of this.options.advisors) {
      if (!advisor.enabled) continue
      const health = this.advisorHealth.get(advisor.slug)
      if (!health) continue
      if (health.healthNoticeEmitted) continue

      if (health.state === "quota_exhausted" || health.state === "halted") {
        health.healthNoticeEmitted = true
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
          // Non-fatal
        }
      }
    }
  }

  // ── Advisor session management (SPEC §10.2) ──

  private async getOrCreateAdvisorSessions(rt: PrimaryRuntime): Promise<Map<string, string>> {
    if (rt.advisorSessionsCreated) return rt.advisorSessionIDs

    let allReady = true
    for (const advisor of this.options.advisors) {
      if (!advisor.enabled) continue
      if (rt.advisorSessionIDs.has(advisor.slug)) continue
      // No fixed model (followPrimary deferred / no_model): skip session create
      if (advisor.followPrimary || (!advisor.model && !this.options.defaultModel)) continue

      const id = deterministicSessionID(rt.sessionDir, rt.workspaceID, "opencode.advisors", advisor.slug)

      // Mark as plugin-owned before creation (SPEC §10.2)
      // This prevents the session from triggering self-review
      this.advisorSessions.add(id)

      let ready = false
      // Bound both RPCs so a hung host can't pin the queue's processing flag
      // forever. On timeout, leave ready=false so a later review retries.
      const created = await boundedCall(
        this.ctx.session.create({
          id,
          agent: advisorAgentID(advisor.slug),
          location: { directory: rt.sessionDir },
        }) as Promise<unknown>,
        this.rpcTimeoutMs,
        this.abortSignal,
      )
      if (created !== undefined) {
        ready = true
      } else {
        // Create failed or timed out — distinguish "already exists" from a
        // real failure. Only a confirmed existing session is acceptable;
        // otherwise leave ready=false so a later review can retry.
        const existing = await boundedCall(
          this.ctx.session.get({ sessionID: id }) as Promise<unknown>,
          this.rpcTimeoutMs,
          this.abortSignal,
        )
        if (existing) ready = true
      }

      if (ready) {
        rt.advisorSessionIDs.set(advisor.slug, id)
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
    this.advisorHealth.clear()
    this.advisorMetrics.clear()
    // Drain waiters
    while (this.globalSemaphore.waiters.length > 0) {
      const w = this.globalSemaphore.waiters.shift()
      if (w) w()
    }
  }

  // ── Status reporting (SPEC §19.1 / §19.3) ──

  getStatus(sessionID?: string): unknown {
    if (sessionID) {
      const rt = this.primaries.get(sessionID)
      if (!rt) return { status: "no-session" }
      return {
        sessionID,
        status: rt.emission.status,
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
      primaries: Array.from(this.primaries.keys()),
      globalSemaphore: {
        running: this.globalSemaphore.running,
        maxParallel: this.globalSemaphore.maxParallel,
        waiters: this.globalSemaphore.waiters.length,
      },
      advisors: this.options.advisors.map((a) => ({
        name: a.name,
        slug: a.slug,
        enabled: a.enabled,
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

  // ── Bounded dump (SPEC §19.3) ──

  getDump(sessionID: string): string {
    const rt = this.primaries.get(sessionID)
    if (!rt) return "no-session"

    const dump: AdvisorDump = {
      sessionID: rt.sessionID,
      status: rt.emission.status,
      pending: rt.pending.length,
      desynced: rt.desynced,
      cooldown: rt.emission.cooldownRemaining,
      interrupted: rt.emission.userInterrupted,
      terminalAnswer: rt.emission.terminalAnswer,
      epoch: rt.epoch,
      advisors: this.options.advisors.map((a) => {
        const m = this.advisorMetrics.get(a.slug)
        const modelStr = a.model
          ? `${a.model.providerID}/${a.model.modelID}${a.model.variant ? "#" + a.model.variant : ""}`
          : this.options.defaultModel
            ? `${this.options.defaultModel.providerID}/${this.options.defaultModel.modelID}${this.options.defaultModel.variant ? "#" + this.options.defaultModel.variant : ""}`
            : "no_model"
        return {
          name: a.name,
          slug: a.slug,
          enabled: a.enabled,
          model: modelStr,
          health: this.advisorHealth.get(a.slug)?.state ?? "disabled",
          metrics: {
            requests: m?.requests ?? 0,
            accepted: m?.acceptedNotes ?? 0,
            suppressed: m?.suppressedNotes ?? 0,
            dropped: m?.droppedUpdates ?? 0,
            estimatedTokens: (m?.estimatedInputTokens ?? 0) + (m?.estimatedOutputTokens ?? 0),
          },
        }
      }),
      recentSynthetics: rt.syntheticLedger.slice(-10).map((s) => ({
        updateID: s.updateID,
        advisors: s.notes.map((n) => `${n.advisor}:${n.severity}`),
        timestamp: s.timestamp,
      })),
    }

    return formatDump(dump)
  }

  // ── Tool-accessible commands (SPEC §19.1) ──

  async reviewNow(sessionID: string): Promise<string> {
    const rt = this.primaries.get(sessionID)
    if (!rt) return "no-session"
    if (rt.pending.length === 0) return "no-pending"
    await this.processQueue(rt)
    return "triggered"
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
   * Hard interruption is intentionally unsupported per the spec safety gate
   * (§8.1 / §28.5). `hardInterruptBlockers` is accepted in config but ignored
   * at runtime. Synthetic steer redirects a later boundary without cancelling
   * an in-flight tool. This method exists only to document the stance.
   */
  isHardInterruptSupported(): boolean {
    return false
  }
}

// --- consolidated from runtime-types.ts (2026-09-17, coupling fix) ---

// ── Health state machine (SPEC §18) ──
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

// ── Metrics (SPEC §20) ──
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

// ── Per-primary runtime (SPEC §10.4) ──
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
  /** Synthetic ledger for self-review filtering (SPEC §16). */
  syntheticLedger: SyntheticLedgerEntry[]
  /** Primary agent/model snapshots from context hook. */
  primaryAgent: string
  primaryModel: { id: string; providerID: string; variant?: string }
  /** Plugin-owned marker: true when this session is owned by the plugin. */
  pluginOwned: boolean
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

// ── Bounded dump format ──
export interface AdvisorDump {
  sessionID: string
  status: string
  pending: number
  desynced: boolean
  cooldown: number
  interrupted: boolean
  terminalAnswer: boolean
  epoch: number
  advisors: {
    name: string
    slug: string
    enabled: boolean
    model: string
    health: HealthState
    metrics: {
      requests: number
      accepted: number
      suppressed: number
      dropped: number
      estimatedTokens: number
    }
  }[]
  recentSynthetics: { updateID: string; advisors: string[]; timestamp: number }[]
}

// --- consolidated from metrics.ts (2026-09-17, coupling fix) ---

// ── Token estimation (SPEC §20: estimates, never exact) ──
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

// ── Health transitions (SPEC §18) ──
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

// ── Bounded dump formatting (SPEC §19.3) ──
export function formatDump(dump: AdvisorDump): string {
  const lines: string[] = []
  lines.push(`Session: ${dump.sessionID}`)
  lines.push(`Status: ${dump.status} | Epoch: ${dump.epoch}`)
  lines.push(`Pending: ${dump.pending} | Desynced: ${dump.desynced} | Cooldown: ${dump.cooldown}`)
  lines.push(`Interrupted: ${dump.interrupted} | Terminal: ${dump.terminalAnswer}`)
  lines.push("")
  lines.push("Advisors:")
  for (const a of dump.advisors) {
    lines.push(`  ${a.name} (${a.slug}) - ${a.health} | Model: ${a.model}`)
    lines.push(`    Requests: ${a.metrics.requests} | Accepted: ${a.metrics.accepted} | Suppressed: ${a.metrics.suppressed} | Dropped: ${a.metrics.dropped}`)
    lines.push(`    Est. tokens: ${a.metrics.estimatedTokens}`)
  }
  if (dump.recentSynthetics.length > 0) {
    lines.push("")
    lines.push(`Recent synthetics (last ${dump.recentSynthetics.length}):`)
    for (const s of dump.recentSynthetics) {
      lines.push(`  ${s.updateID} by ${s.advisors.join(", ")} at ${new Date(s.timestamp).toISOString()}`)
    }
  }
  return lines.join("\n")
}