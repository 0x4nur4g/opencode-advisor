import { createHash } from "node:crypto"

export interface ToolCall {
  name: string
  input?: string
  result?: string
  failed?: boolean
}

export interface StepBuffer {
  assistantMessageID: string
  text: string[]
  reasoning: string[]
  tools: Map<string, ToolCall>
  state: "in-progress" | "terminal" | "failed"
}

export interface ReviewUpdate {
  sessionID: string
  assistantMessageID: string
  transcript: string
  state: "in-progress" | "terminal" | "resync"
  agent: string
  model: { id: string; providerID: string; variant?: string }
}

export function fingerprintMessages(messages: unknown[]): string[] {
  return messages.map((m) => {
    const obj = m as Record<string, unknown>
    const id = typeof obj.id === "string" ? obj.id : ""
    const role = typeof obj.role === "string" ? obj.role : ""
    const content = JSON.stringify(obj.content ?? obj.text ?? "")
    return createHash("sha256").update(`${id}:${role}:${content}`).digest("hex").slice(0, 16)
  })
}

export function prefixMatches(prev: string[], curr: string[]): boolean {
  if (prev.length > curr.length) return false
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== curr[i]) return false
  }
  return true
}

export function renderTranscript(
  buffer: StepBuffer,
  maxChars: number,
  agent: string,
  model: { id: string; providerID: string; variant?: string },
): string {
  const parts: string[] = []
  parts.push(`Agent: ${agent}`)
  parts.push(`Model: ${model.providerID}/${model.id}${model.variant ? "#" + model.variant : ""}`)
  parts.push("")

  for (const reasoning of buffer.reasoning) {
    if (reasoning.trim()) {
      parts.push(`[Reasoning] ${truncate(reasoning, 2000)}`)
    }
  }

  for (const text of buffer.text) {
    if (text.trim()) {
      parts.push(`[Assistant] ${truncate(text, 8000)}`)
    }
  }

  for (const [, tool] of buffer.tools) {
    const inputStr = tool.input ? truncate(tool.input, 2000) : ""
    const resultStr = tool.result ? truncate(tool.result, 4000) : ""
    const status = tool.failed ? "FAILED" : "OK"
    parts.push(`[Tool: ${tool.name} (${status})]`)
    if (inputStr) parts.push(`  Input: ${inputStr}`)
    if (resultStr) parts.push(`  Result: ${resultStr}`)
  }

  const result = parts.join("\n")
  if (result.length > maxChars) {
    return result.slice(0, maxChars) + "\n[...truncated...]"
  }
  return result
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max) + "..."
}

const NOISE_PHRASES = new Set([
  "lgtm", "looks good to me", "done", "stop", "nothing to add",
  "no issues", "no comment", "ok", "good", "fine", "approved",
  "looks good", "nothing", "n/a", "na",
])

export function isNoise(text: string): boolean {
  const normalized = text.toLowerCase().trim().replace(/[.!?,]+$/g, "").trim()
  return NOISE_PHRASES.has(normalized) || normalized.length < 3
}

export function normalizeForDedupe(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

export function redactSecrets(text: string): string {
  return text
    .replace(/(?:sk|pk|rk)_[a-zA-Z0-9]{20,}/g, "[REDACTED]")
    .replace(/(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{36,}/g, "[REDACTED]")
    .replace(/AIza[a-zA-Z0-9_-]{35}/g, "[REDACTED]")
    .replace(/eyJ[a-zA-Z0-9_-]*\.eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*/g, "[REDACTED]")
}

export function stripControlChars(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
}

export function isAdvisoryMessage(text: string): boolean {
  return text.includes("<advisory ") || text.includes('source="opencode.advisors"')
}
