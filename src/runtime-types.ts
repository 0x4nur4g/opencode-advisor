import type { Severity } from "./context.js"
import type { EmissionState } from "./emission.js"
import type { StepBuffer, ReviewUpdate } from "./transcript.js"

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