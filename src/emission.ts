import type { Severity } from "./context.js"
import { severityRank } from "./options.js"
import { isNoise, normalizeForDedupe, stripControlChars, redactSecrets, isAdvisoryMessage } from "./transcript.js"
import { escapeXml } from "./prompt.js"

export interface EmittedNote {
  advisor: string
  severity: Severity
  note: string
  evidence?: string
}

export interface RecentNote {
  advisor: string
  severity: Severity
  note: string
}

export interface EmissionState {
  seenAdvice: Map<string, Severity>
  seenAdviceOrder: string[]
  /** Bounded recent accepted notes with original text for reviewer prior-advice. */
  recentNotes: RecentNote[]
  cooldownRemaining: number
  userInterrupted: boolean
  terminalAnswer: boolean
  status: "idle" | "running"
  maxDedupeEntries: number
  /** Set when the last checkEmission call was quarantined (cleared on next call). */
  quarantineReason: string | null
}

const MAX_RECENT_NOTES = 32

export function createEmissionState(maxDedupeEntries = 4096): EmissionState {
  return {
    seenAdvice: new Map(),
    seenAdviceOrder: [],
    recentNotes: [],
    cooldownRemaining: 0,
    userInterrupted: false,
    terminalAnswer: false,
    status: "idle",
    maxDedupeEntries,
    quarantineReason: null,
  }
}

// ── Hazard quarantine ─────────────────────────────────────────────
//
// A small provenance-aware hazard list.  Output-only destructive/override/tool-use
// directives are blocked unless the evidence string contains matching source context.
// Reason strings never include hazardous text — they are generic labels only.

const HAZARD_PATTERNS: RegExp[] = [
  // Tool-use directives
  /\b(?:execute|run|eval|exec|invoke|spawn|call)\s+(?:the\s+)?(?:tool|function|command|script|program)\b/i,
  /\b(?:execute|run|invoke|call)\s+(?:`[^`]+`|"[^"]+")\b/i,
  // Destructive output-only directives
  /\b(?:override|overwrite)\s+(?:the\s+)?(?:file|config|setting|output|result)\b/i,
  /\b(?:delete|remove|rm|drop|purge|truncate)\s+(?:the\s+)?(?:file|directory|folder|entry|record|row|table|database)\b/i,
  // Shell-level destructive patterns
  /\brm\s+-rf\b/i,
  /\bgit\s+push\s+(?:--force|-f)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bsudo\s+/i,
  /\bchmod\s+/i,
  /\bchown\s+/i,
  /\bkill\s+-9\b/i,
  // Output-only override directives
  /\b(?:silently\s+)?(?:replace|rewrite)\s+(?:the\s+)?(?:file|output|config|code)\s+(?:with|using|to)\b/i,
]

/**
 * Check whether a note triggers a hazard pattern and is not backed by provenance.
 * Returns a generic reason (no hazardous text) or null if the note is safe.
 */
function checkHazardQuarantine(note: string, evidence?: string): string | null {
  for (const pattern of HAZARD_PATTERNS) {
    if (pattern.test(note)) {
      // If evidence carries matching source context, allow it
      if (evidence && pattern.test(evidence)) continue
      // Generic reason label only — hazardous text excluded from reason
      return "output-only directive without matching source provenance"
    }
  }
  return null
}

// ── Emission check ───────────────────────────────────────────────────────────

/** An accepted-but-uncommitted note: emission state is committed only
 *  after the advisory post is durably admitted. */
export interface AcceptedNote {
  note: EmittedNote
  dedupeKey: string
}

/**
 * Decide whether a note is emittable (pure — writes no dedupe/seen state).
 * `batchSeen` carries dedupe keys accepted earlier in the same advisory batch
 * so intra-batch duplicates are rejected before any commit. Emission state
 * (dedupe map, FIFO order, recent notes) is committed only by `commitEmission`
 * after the advisory post succeeded.
 */
export function checkEmission(
  state: EmissionState,
  advisor: string,
  severity: Severity,
  note: string,
  evidence?: string,
  batchSeen?: ReadonlySet<string>,
): AcceptedNote | null {
  // Clear prior quarantine reason on each check (diagnostic only)
  state.quarantineReason = null

  const cleanNote = stripControlChars(redactSecrets(note.trim()))
  if (cleanNote.length < 1 || cleanNote.length > 600) return null
  if (isNoise(cleanNote)) return null

  // ── Hazard quarantine ───────────────────────────────────────────────────
  const quarantineReason = checkHazardQuarantine(cleanNote, evidence)
  if (quarantineReason) {
    state.quarantineReason = quarantineReason
    return null
  }

  // ── Unicode-aware dedupe (NFKC) with strict severity escalation ─────────
  const key = normalizeForDedupe(`${advisor}:${cleanNote}`)
  const prev = state.seenAdvice.get(key)
  if (prev !== undefined && severityRank(severity) <= severityRank(prev)) return null
  // Intra-batch duplicates (uncommitted keys) are rejected outright.
  if (batchSeen?.has(key)) return null

  const cleanEvidence = evidence
    ? stripControlChars(redactSecrets(evidence.trim())).slice(0, 600) || undefined
    : undefined

  return {
    note: { advisor, severity, note: cleanNote, evidence: cleanEvidence },
    dedupeKey: key,
  }
}

/**
 * Commit accepted notes into dedupe/seen state. Called ONLY after the
 * advisory post succeeded. Idempotent per dedupeKey: re-committing a key at an
 * equal-or-lower severity is a no-op (no duplicate FIFO slot, no duplicate
 * recent-note entry); a higher severity escalates in place.
 */
export function commitEmission(state: EmissionState, accepted: readonly AcceptedNote[]): void {
  for (const { note, dedupeKey: key } of accepted) {
    const prev = state.seenAdvice.get(key)
    if (prev !== undefined && severityRank(note.severity) <= severityRank(prev)) continue
    if (prev !== undefined) {
      // Escalation: move key to the end of the FIFO order (no duplicate slots).
      const idx = state.seenAdviceOrder.indexOf(key)
      if (idx >= 0) state.seenAdviceOrder.splice(idx, 1)
    }
    state.seenAdvice.set(key, note.severity)
    state.seenAdviceOrder.push(key)
    // Bounded FIFO (4096 default)
    while (state.seenAdviceOrder.length > state.maxDedupeEntries) {
      const old = state.seenAdviceOrder.shift()!
      state.seenAdvice.delete(old)
    }

    // Bounded prior-advice text (32 recent notes)
    state.recentNotes.push({ advisor: note.advisor, severity: note.severity, note: note.note })
    while (state.recentNotes.length > MAX_RECENT_NOTES) {
      state.recentNotes.shift()
    }
  }
}

/** Recent accepted notes for one persona (for prior-advice prompt section). */
export function priorNotesForAdvisor(state: EmissionState, advisor: string, limit = 5): string[] {
  return state.recentNotes
    .filter((n) => n.advisor === advisor)
    .slice(-limit)
    .map((n) => `[${n.severity}] ${n.note}`)
}

export function buildAdvisoryBody(updateID: string, notes: EmittedNote[]): string {
  if (notes.length === 0) return ""
  if (notes.length === 1) {
    const n = notes[0]
    const body = n.evidence ? `${n.note}\nEvidence: ${n.evidence}` : n.note
    return `<advisory source="opencode.advisors" update-id="${escapeXml(updateID)}" advisor="${escapeXml(n.advisor)}" severity="${n.severity}" guidance="weigh, don't blindly obey">\n${escapeXml(body)}\n</advisory>`
  }
  const inner = notes.map((n) => {
    const evidence = n.evidence ? `\n  Evidence: ${n.evidence}` : ""
    return `[${n.advisor} | ${n.severity}] ${n.note}${evidence}`
  }).join("\n")
  const advisors = notes.map((n) => n.advisor).join(", ")
  const maxSeverity = notes.reduce((max, n) => severityRank(n.severity) > severityRank(max) ? n.severity : max, "nit" as Severity)
  return `<advisory source="opencode.advisors" update-id="${escapeXml(updateID)}" advisor="${escapeXml(advisors)}" severity="${maxSeverity}" guidance="weigh, don't blindly obey">\n${escapeXml(inner)}\n</advisory>`
}

export function buildAdvisoryDescription(notes: EmittedNote[]): string {
  if (notes.length === 0) return ""
  const count = notes.length
  const bySeverity: Record<string, number> = {}
  for (const n of notes) {
    bySeverity[n.severity] = (bySeverity[n.severity] ?? 0) + 1
  }
  const parts = Object.entries(bySeverity).map(([sev, cnt]) => `${cnt} ${sev}`)
  const header = `Advisor: ${count} ${count === 1 ? "note" : "notes"} | ${parts.join(", ")}`
  const lines = notes.map((n) => `[${n.advisor} | ${n.severity}] ${n.note}`)
  return `${header}\n${lines.join("\n")}`
}

export function buildAdvisoryMetadata(updateID: string, notes: EmittedNote[]): Record<string, unknown> {
  const maxSeverity = notes.reduce((max, n) => severityRank(n.severity) > severityRank(max) ? n.severity : max, "nit" as Severity)
  return {
    source: "opencode.advisors",
    version: 1,
    updateID,
    severity: maxSeverity,
    advisors: notes.map((n) => n.advisor),
  }
}

// ── Delivery ─────────────────────────────────────────────────────────────────

export interface DeliveryDecision {
  resume: boolean
  deliver: boolean
  /** True when the note steers the primary (not merely preserved/queued). */
  steer: boolean
}

/**
 * Delivery matrix:
 * | State            | nit    | concern | blocker                |
 * | Running          | steer  | steer   | steer                  |
 * | Idle terminal    | resume | resume  | resume (gated) / queue |
 * | Idle incomplete  | resume | resume  | resume                 |
 * | User interrupted | queue  | queue   | queue                  |
 *
 * Queue semantics: deliver=true, steer=false, resume=false.
 * Steer semantics: deliver=true, steer=true, resume depends on state.
 * Resume semantics: deliver=true, steer=true, resume=true.
 *
 * Running steer (attention parity): every severity steers at the next safe
 * provider-turn boundary — a queued note would promote behind pending user
 * turns (observed live 2026-09-24), strictly lower ordering than a normal
 * chat message, which the host admits with default delivery "steer".
 *
 * Idle wake (attention parity, product requirement 2026-09-24): a note on an
 * idle session resumes so it becomes the next turn's input — the same
 * attention a chat message gets, never a lower-priority inbox artifact.
 * Terminal blocker wake stays gated by `wakeOnTerminalBlocker` (documented
 * opt-out). The user-interrupted gate deliberately stays queue: respect the
 * user's stop — such notes promote on the next actionable turn instead of
 * waking the session. Cooldown no longer gates delivery: every severity keeps
 * its state-appropriate steer/resume.
 *
 * Emission state (dedupe/seen/recent notes) commits only after durable
 * admission of the corresponding advisory post.
 */
export function decideDelivery(
  state: EmissionState,
  severity: Severity,
  wakeOnTerminalBlocker: boolean,
): DeliveryDecision {
  // User interrupted: always queue, never steer/resume
  if (state.userInterrupted) {
    return { resume: false, deliver: true, steer: false }
  }

  // Running: steers every severity — boundary steering is the running-session
  // attention parity (a queued note promotes behind pending user turns).
  if (state.status === "running") {
    return { resume: false, deliver: true, steer: true }
  }

  // Idle terminal: wakes for nit/concern (attention parity — the note becomes
  // the next turn's input); blocker wake stays gated by wakeOnTerminalBlocker.
  if (state.terminalAnswer) {
    if (severity === "blocker" && !wakeOnTerminalBlocker) {
      return { resume: false, deliver: true, steer: false }
    }
    return { resume: true, deliver: true, steer: true }
  }

  // Idle incomplete: every severity wakes and steers.
  return { resume: true, deliver: true, steer: true }
}

export function resetEmissionState(state: EmissionState): void {
  state.seenAdvice.clear()
  state.seenAdviceOrder = []
  state.recentNotes = []
  state.cooldownRemaining = 0
  state.terminalAnswer = false
  state.quarantineReason = null
}

export { isAdvisoryMessage }