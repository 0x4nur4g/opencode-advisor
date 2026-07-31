import type { AdvisorMetrics, AdvisorDump } from "./runtime-types.js"
import type { Severity } from "./context.js"
import type { AdvisorHealth } from "./runtime-types.js"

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