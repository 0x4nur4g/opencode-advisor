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

export interface EmissionState {
  seenAdvice: Map<string, Severity>
  seenAdviceOrder: string[]
  cooldownRemaining: number
  userInterrupted: boolean
  terminalAnswer: boolean
  status: "idle" | "running"
  maxDedupeEntries: number
}

export function createEmissionState(maxDedupeEntries = 4096): EmissionState {
  return {
    seenAdvice: new Map(),
    seenAdviceOrder: [],
    cooldownRemaining: 0,
    userInterrupted: false,
    terminalAnswer: false,
    status: "idle",
    maxDedupeEntries,
  }
}

export function checkEmission(
  state: EmissionState,
  advisor: string,
  severity: Severity,
  note: string,
): EmittedNote | null {
  const cleanNote = stripControlChars(redactSecrets(note.trim()))
  if (cleanNote.length < 1 || cleanNote.length > 600) return null
  if (isNoise(cleanNote)) return null

  const key = normalizeForDedupe(`${advisor}:${cleanNote}`)
  const prev = state.seenAdvice.get(key)
  if (prev !== undefined) {
    if (severityRank(severity) <= severityRank(prev)) return null
  }
  state.seenAdvice.set(key, severity)
  state.seenAdviceOrder.push(key)
  while (state.seenAdviceOrder.length > state.maxDedupeEntries) {
    const old = state.seenAdviceOrder.shift()!
    state.seenAdvice.delete(old)
  }

  return { advisor, severity, note: cleanNote }
}

export function buildAdvisoryBody(updateID: string, notes: EmittedNote[]): string {
  if (notes.length === 0) return ""
  if (notes.length === 1) {
    const n = notes[0]
    const evidence = n.evidence ? `\nEvidence: ${n.evidence}` : ""
    return `<advisory source="opencode.advisors" update-id="${escapeXml(updateID)}" advisor="${escapeXml(n.advisor)}" severity="${n.severity}" guidance="weigh, don't blindly obey">\n${escapeXml(n.note)}${evidence ? escapeXml(evidence) : ""}\n</advisory>`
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

export interface DeliveryDecision {
  resume: boolean
  deliver: boolean
}

export function decideDelivery(
  state: EmissionState,
  severity: Severity,
  wakeOnTerminalBlocker: boolean,
): DeliveryDecision {
  if (state.userInterrupted) {
    return { resume: false, deliver: true }
  }

  if (state.cooldownRemaining > 0) {
    return { resume: false, deliver: true }
  }

  if (state.status === "running") {
    return { resume: false, deliver: true }
  }

  if (state.terminalAnswer) {
    if (severity === "blocker" && wakeOnTerminalBlocker) {
      return { resume: true, deliver: true }
    }
    return { resume: false, deliver: true }
  }

  if (severity === "nit") {
    return { resume: false, deliver: true }
  }

  return { resume: true, deliver: true }
}

export function shouldArmCooldown(state: EmissionState, severity: Severity, immuneTurns: number): boolean {
  if (state.userInterrupted || state.cooldownRemaining > 0) return false
  return severity === "concern" || severity === "blocker"
}

export function resetEmissionState(state: EmissionState): void {
  state.seenAdvice.clear()
  state.seenAdviceOrder = []
  state.cooldownRemaining = 0
  state.terminalAnswer = false
}

export { isAdvisoryMessage }
