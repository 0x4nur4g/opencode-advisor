import { createHash } from "node:crypto"
import type { RuntimePluginContext, Severity } from "./context.js"
import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import { deterministicSessionID, advisorAgentID } from "./options.js"
import type { StepBuffer, ReviewUpdate } from "./transcript.js"
import { fingerprintMessages, prefixMatches, renderTranscript, isAdvisoryMessage } from "./transcript.js"
import { createEmissionState, checkEmission, buildAdvisoryBody, buildAdvisoryDescription, buildAdvisoryMetadata, decideDelivery, shouldArmCooldown, resetEmissionState } from "./emission.js"
import type { EmissionState, EmittedNote } from "./emission.js"
import { runReview } from "./review.js"
import { buildReviewerPrompt } from "./prompt.js"
import { discoverWatchdog } from "./guidance.js"

interface PrimaryRuntime {
  sessionID: string
  lastFingerprint: string[]
  stepBuffers: Map<string, StepBuffer>
  pending: ReviewUpdate[]
  emission: EmissionState
  advisorSessionIDs: Map<string, string>
  advisorSessionsCreated: boolean
  desynced: boolean
  projectRoot: string
  sessionDir: string
  locationInitialized: boolean
  processing: boolean
  watchdogCache: string | null | undefined
}

export class AdvisorRuntime {
  private ctx: RuntimePluginContext
  private options: ParsedOptions
  private primaries = new Map<string, PrimaryRuntime>()
  private advisorSessions = new Set<string>()
  private eventIterator: AsyncIterator<unknown> | null = null
  private stopped = false
  private abortSignal: AbortSignal | null = null

  constructor(ctx: RuntimePluginContext, options: ParsedOptions, abortSignal?: AbortSignal) {
    this.ctx = ctx
    this.options = options
    this.abortSignal = abortSignal ?? null
  }

  async onContext(event: {
    sessionID: string
    agent: string
    model: { id: string; providerID: string; variant?: string }
    system: unknown[]
    messages: unknown[]
    tools: Record<string, unknown>
  }): Promise<void> {
    const advisorID = this.isAdvisorSession(event.sessionID)
    if (advisorID) {
      event.system = []
      event.messages = event.messages.filter((m) => {
        const obj = m as Record<string, unknown>
        const text = typeof obj.text === "string" ? obj.text : ""
        return !isAdvisoryMessage(text)
      })
      event.tools = {}
      return
    }

    const runtime = this.getPrimary(event.sessionID)
    if (!runtime) return

    await this.ensureSessionLocation(runtime)

    const fingerprint = fingerprintMessages(event.messages)
    if (runtime.lastFingerprint.length > 0) {
      if (!prefixMatches(runtime.lastFingerprint, fingerprint)) {
        runtime.stepBuffers.clear()
        runtime.pending = []
        resetEmissionState(runtime.emission)
        runtime.desynced = true
      }
    }
    runtime.lastFingerprint = fingerprint

    if (runtime.pending.length > 0 && !runtime.processing) {
      void this.processQueue(runtime)
    }
  }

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
      }
    } catch {
      for (const rt of this.primaries.values()) {
        rt.desynced = true
      }
    } finally {
      this.eventIterator = null
    }
  }

  private handleEvent(event: Record<string, unknown>): void {
    const type = event.type as string
    if (!type || !type.startsWith("session.")) return

    const sessionID = event.sessionID as string
    if (!sessionID || this.isAdvisorSession(sessionID)) return

    switch (type) {
      case "session.execution.started":
        this.onExecutionStarted(sessionID)
        break
      case "session.execution.succeeded":
      case "session.execution.failed":
        this.onExecutionEnded(sessionID)
        break
      case "session.execution.interrupted": {
        const reason = event.reason as string
        if (reason === "user") {
          this.onUserInterrupt(sessionID)
        }
        break
      }
      case "session.step.started": {
        const assistantMessageID = event.assistantMessageID as string
        if (assistantMessageID) this.onStepStarted(sessionID, assistantMessageID)
        break
      }
      case "session.step.ended":
      case "session.step.failed": {
        const assistantMessageID = event.assistantMessageID as string
        if (assistantMessageID) this.onStepEnded(sessionID, assistantMessageID, type === "session.step.failed")
        break
      }
      case "session.text.ended": {
        const assistantMessageID = event.assistantMessageID as string
        const text = event.text as string
        if (assistantMessageID) this.onTextEnded(sessionID, assistantMessageID, text)
        break
      }
      case "session.reasoning.ended": {
        const assistantMessageID = event.assistantMessageID as string
        const text = event.text as string
        if (assistantMessageID) this.onReasoningEnded(sessionID, assistantMessageID, text)
        break
      }
      case "session.tool.called": {
        const assistantMessageID = event.assistantMessageID as string
        const callID = event.callID as string
        const name = event.name as string
        const input = event.input as Record<string, unknown>
        if (assistantMessageID && callID) this.onToolCalled(sessionID, assistantMessageID, callID, name, input)
        break
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const assistantMessageID = event.assistantMessageID as string
        const callID = event.callID as string
        if (assistantMessageID && callID) this.onToolResult(sessionID, assistantMessageID, callID, type === "session.tool.failed", event)
        break
      }
      case "session.compaction.ended":
      case "session.revert.committed":
        this.onHistoryRewrite(sessionID)
        break
      case "session.deleted":
        this.primaries.delete(sessionID)
        break
    }
  }

  private async ensureSessionLocation(rt: PrimaryRuntime): Promise<void> {
    if (rt.locationInitialized) return
    try {
      const info = await this.ctx.session.get({ sessionID: rt.sessionID }) as Record<string, unknown>
      const location = (info as Record<string, unknown>)?.location as Record<string, unknown> | undefined
      if (location && typeof (location as Record<string, unknown>).directory === "string") {
        const loc = location as { directory: string; projectRoot?: string }
        rt.sessionDir = loc.directory
        rt.projectRoot = loc.projectRoot ?? loc.directory
      }
    } catch {
    } finally {
      rt.locationInitialized = true
    }
  }

  private onExecutionStarted(sessionID: string): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
    rt.emission.status = "running"
    rt.emission.terminalAnswer = false
    rt.emission.userInterrupted = false
  }

  private onExecutionEnded(sessionID: string): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
    rt.emission.status = "idle"
    rt.emission.terminalAnswer = true
    if (rt.pending.length > 0 && !rt.processing) {
      void this.processQueue(rt)
    }
  }

  private onUserInterrupt(sessionID: string): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
    rt.emission.userInterrupted = true
  }

  private onStepStarted(sessionID: string, assistantMessageID: string): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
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

  private onStepEnded(sessionID: string, assistantMessageID: string, failed: boolean): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
    const buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) return
    buffer.state = failed ? "failed" : "terminal"
    rt.stepBuffers.delete(assistantMessageID)

    if (rt.emission.cooldownRemaining > 0) {
      rt.emission.cooldownRemaining--
    }

    if (failed) return

    const hasContent = buffer.text.length > 0 || buffer.tools.size > 0 || buffer.reasoning.length > 0
    if (!hasContent) return

    const update: ReviewUpdate = {
      sessionID,
      assistantMessageID,
      transcript: renderTranscript(buffer, this.options.review.maxInputChars, "", { id: "", providerID: "" }),
      state: rt.emission.status === "running" ? "in-progress" : "terminal",
      agent: "",
      model: { id: "", providerID: "" },
    }
    rt.pending.push(update)

    if (!rt.processing) {
      void this.processQueue(rt)
    }
  }

  private onTextEnded(sessionID: string, assistantMessageID: string, text: string): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
    let buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) {
      buffer = { assistantMessageID, text: [], reasoning: [], tools: new Map(), state: "in-progress" }
      rt.stepBuffers.set(assistantMessageID, buffer)
    }
    if (!isAdvisoryMessage(text)) {
      buffer.text.push(text)
    }
  }

  private onReasoningEnded(sessionID: string, assistantMessageID: string, text: string): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
    let buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) {
      buffer = { assistantMessageID, text: [], reasoning: [], tools: new Map(), state: "in-progress" }
      rt.stepBuffers.set(assistantMessageID, buffer)
    }
    buffer.reasoning.push(text)
  }

  private onToolCalled(sessionID: string, assistantMessageID: string, callID: string, name: string, input: Record<string, unknown>): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
    let buffer = rt.stepBuffers.get(assistantMessageID)
    if (!buffer) {
      buffer = { assistantMessageID, text: [], reasoning: [], tools: new Map(), state: "in-progress" }
      rt.stepBuffers.set(assistantMessageID, buffer)
    }
    buffer.tools.set(callID, { name, input: JSON.stringify(input).slice(0, 2000) })
  }

  private onToolResult(sessionID: string, assistantMessageID: string, callID: string, failed: boolean, event: Record<string, unknown>): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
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

  private onHistoryRewrite(sessionID: string): void {
    const rt = this.getPrimary(sessionID)
    if (!rt) return
    rt.stepBuffers.clear()
    rt.pending = []
    resetEmissionState(rt.emission)
  }

  private async processQueue(rt: PrimaryRuntime): Promise<void> {
    if (rt.processing) return
    rt.processing = true

    try {
      while (rt.pending.length > 0) {
        const update = rt.pending.shift()!
        await this.processUpdate(rt, update)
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

  private async processUpdate(rt: PrimaryRuntime, update: ReviewUpdate): Promise<void> {
    const activeAdvisors = this.options.advisors.filter((a) => a.enabled)
    if (activeAdvisors.length === 0) return

    if (rt.watchdogCache === undefined) {
      rt.watchdogCache = await discoverWatchdog(rt.projectRoot, rt.sessionDir, this.options.guidance.ompPaths).catch(() => null)
    }

    const sessionIDs = await this.getOrCreateAdvisorSessions(rt)

    const maxParallel = this.options.review.maxParallel
    const signal = this.abortSignal

    const runAdvisor = async (advisor: ParsedAdvisor): Promise<EmittedNote | null> => {
      const sessionID = sessionIDs.get(advisor.slug)
      if (!sessionID) return null

      const priorAdvice = rt.emission.seenAdviceOrder.slice(-5)
      const prompt = buildReviewerPrompt(
        this.options,
        advisor,
        rt.watchdogCache ?? null,
        priorAdvice,
        update.transcript,
        update.state,
      )

      const response = await runReview(
        this.ctx,
        this.options,
        advisor,
        sessionID,
        prompt,
        this.options.review.timeoutMs,
        signal ?? undefined,
      )

      if (!response || response.action !== "advise") return null

      const emitted = checkEmission(rt.emission, advisor.name, response.severity, response.note)
      if (!emitted) return null

      if (response.evidence) {
        emitted.evidence = response.evidence
      }
      return emitted
    }

    const notes: EmittedNote[] = []
    for (let i = 0; i < activeAdvisors.length; i += maxParallel) {
      const batch = activeAdvisors.slice(i, i + maxParallel)
      const results = await Promise.all(batch.map(runAdvisor))
      for (const r of results) {
        if (r) notes.push(r)
      }
    }

    if (notes.length === 0) return

    const updateID = `adv_${createHash("sha256").update(update.assistantMessageID + Date.now()).digest("hex").slice(0, 12)}`
    const body = buildAdvisoryBody(updateID, notes)
    const description = buildAdvisoryDescription(notes)
    const metadata = buildAdvisoryMetadata(updateID, notes)

    const maxSeverity = notes.reduce((max, n) => {
      const ranks: Record<Severity, number> = { nit: 0, concern: 1, blocker: 2 }
      return ranks[n.severity] > ranks[max] ? n.severity : max
    }, "nit" as Severity)

    const decision = decideDelivery(rt.emission, maxSeverity, this.options.delivery.wakeOnTerminalBlocker)

    if (shouldArmCooldown(rt.emission, maxSeverity, this.options.delivery.immuneTurns)) {
      rt.emission.cooldownRemaining = this.options.delivery.immuneTurns
    }

    try {
      await this.ctx.session.synthetic({
        sessionID: update.sessionID,
        text: body,
        description,
        metadata,
        resume: decision.resume,
      })
    } catch {
      // Delivery failure is non-fatal — primary continues
    }
  }

  private async getOrCreateAdvisorSessions(rt: PrimaryRuntime): Promise<Map<string, string>> {
    if (rt.advisorSessionsCreated) return rt.advisorSessionIDs

    let allReady = true
    for (const advisor of this.options.advisors) {
      if (!advisor.enabled) continue
      if (rt.advisorSessionIDs.has(advisor.slug)) continue

      const id = deterministicSessionID(rt.sessionDir, undefined, "opencode.advisors", advisor.slug)
      let ready = false
      try {
        await this.ctx.session.create({
          id,
          agent: advisorAgentID(advisor.slug),
          location: { directory: rt.sessionDir },
        })
        ready = true
      } catch {
        // Create failed — distinguish "already exists" from a real failure.
        // Only a confirmed existing session is acceptable; otherwise leave
        // ready=false so a later review can retry.
        try {
          const existing = await this.ctx.session.get({ sessionID: id })
          if (existing) ready = true
        } catch {
          // genuine failure — leave ready = false so a later review can retry
        }
      }

      if (ready) {
        rt.advisorSessionIDs.set(advisor.slug, id)
        this.advisorSessions.add(id)
      } else {
        allReady = false
      }
    }

    // Only pin "created" once every enabled advisor has a usable session ID;
    // otherwise leave false so the next review attempts creation again.
    if (allReady) rt.advisorSessionsCreated = true
    return rt.advisorSessionIDs
  }

  private getPrimary(sessionID: string): PrimaryRuntime | undefined {
    let rt = this.primaries.get(sessionID)
    if (!rt) {
      rt = {
        sessionID,
        lastFingerprint: [],
        stepBuffers: new Map(),
        pending: [],
        emission: createEmissionState(),
        advisorSessionIDs: new Map(),
        advisorSessionsCreated: false,
        desynced: false,
        projectRoot: process.cwd(),
        sessionDir: process.cwd(),
        locationInitialized: false,
        processing: false,
        watchdogCache: undefined,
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

  async stopEvents(): Promise<void> {
    this.stopped = true
    if (this.eventIterator) {
      await this.eventIterator.return?.()
    }
  }

  async dispose(): Promise<void> {
    this.primaries.clear()
    this.advisorSessions.clear()
  }

  getStatus(sessionID?: string): unknown {
    if (sessionID) {
      const rt = this.primaries.get(sessionID)
      if (!rt) return { status: "no-session" }
      return {
        sessionID,
        status: rt.emission.status,
        pending: rt.pending.length,
        desynced: rt.desynced,
        cooldown: rt.emission.cooldownRemaining,
        interrupted: rt.emission.userInterrupted,
        advisors: this.options.advisors.map((a) => ({
          name: a.name,
          slug: a.slug,
          enabled: a.enabled,
          model: a.model ? `${a.model.providerID}/${a.model.modelID}${a.model.variant ? "#" + a.model.variant : ""}` : this.options.defaultModel ? `${this.options.defaultModel.providerID}/${this.options.defaultModel.modelID}${this.options.defaultModel.variant ? "#" + this.options.defaultModel.variant : ""}` : "no_model",
          sessionID: rt.advisorSessionIDs.get(a.slug),
        })),
      }
    }
    return {
      primaries: Array.from(this.primaries.keys()),
      advisors: this.options.advisors.map((a) => ({
        name: a.name,
        enabled: a.enabled,
      })),
    }
  }

  async reviewNow(sessionID: string): Promise<string> {
    const rt = this.getPrimary(sessionID)
    if (!rt) return "no-session"
    if (rt.pending.length === 0) return "no-pending"
    await this.processQueue(rt)
    return "triggered"
  }

  reset(sessionID: string): string {
    const rt = this.getPrimary(sessionID)
    if (!rt) return "no-session"
    rt.stepBuffers.clear()
    rt.pending = []
    resetEmissionState(rt.emission)
    return "reset"
  }
}
