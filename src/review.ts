import type { AdvisorResponse, RuntimePluginContext } from "./context.js"
import type { ParsedAdvisor, ParsedOptions } from "./options.js"

export async function runReview(
  ctx: RuntimePluginContext,
  options: ParsedOptions,
  advisor: ParsedAdvisor,
  sessionID: string,
  prompt: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<AdvisorResponse | null> {
  if (signal?.aborted) return null

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let onAbort: (() => void) | null = null

  try {
    if (signal) {
      onAbort = () => controller.abort()
      signal.addEventListener("abort", onAbort, { once: true })
    }

    const result = await Promise.race([
      ctx.session.generate({ sessionID, prompt }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("timeout")))
      }),
    ])

    const text = (result as { text?: string }).text ?? ""
    return parseResponse(text)
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    if (onAbort && signal) signal.removeEventListener("abort", onAbort)
  }
}

export function parseResponse(text: string): AdvisorResponse | null {
  const trimmed = text.trim()
  if (!trimmed) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/)
    if (!match) return null
    try {
      parsed = JSON.parse(match[0])
    } catch {
      return null
    }
  }

  if (typeof parsed !== "object" || parsed === null) return null
  const obj = parsed as Record<string, unknown>

  if (obj.action === "silence") return { action: "silence" }

  if (obj.action === "advise") {
    const severity = obj.severity
    const note = obj.note
    if (typeof severity !== "string" || !["nit", "concern", "blocker"].includes(severity)) return null
    if (typeof note !== "string" || note.length < 1 || note.length > 600) return null
    const evidence = typeof obj.evidence === "string" ? obj.evidence.slice(0, 600) : undefined
    return { action: "advise", severity: severity as "nit" | "concern" | "blocker", note, evidence }
  }

  return null
}
