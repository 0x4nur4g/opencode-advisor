import type { AdvisorResponse, RuntimePluginContext, Severity } from "./context.js"
import { resolveSessionlessTextGenerator } from "./context.js"
import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import type { GenerateTextModelInput } from "./types.js"

// ── Structured review outcome ────────────────────────────────────────────────

export type ReviewOutcome =
  | { kind: "silence" }
  | { kind: "advise"; severity: Severity; note: string; evidence?: string }
  | { kind: "malformed"; reason: string }
  | { kind: "timeout" }
  | { kind: "aborted" }
  | { kind: "transient"; error: string }
  | { kind: "quota" }
  | { kind: "context_overflow" }
  | { kind: "permanent"; error: string }

// Keep the review call explicitly tool-free because advisor agents may still
// advertise read tools.
const NO_TOOLS_REVIEW_SUFFIX = "\n\nThis is a single-response review. Do not call tools; use only the supplied transcript."

// ── Bounded balanced first-top-level-object extractor ────────────────────────

/**
 * Extract the first top-level JSON object `{...}` from text, respecting
 * string escaping and nesting.  Bounded to maxScan chars — stops scanning
 * past that point.  Returns null when no balanced object is found.
 */
export function extractFirstTopLevelObject(text: string, maxScan = 10000): string | null {
  const start = text.indexOf("{")
  if (start === -1) return null

  let depth = 0
  let inString = false
  let escaped = false
  const end = Math.min(text.length, start + maxScan)

  for (let i = start; i < end; i++) {
    const ch = text[i]
    if (escaped) { escaped = false; continue }
    if (ch === "\\") { escaped = true; continue }
    if (ch === '"') { inString = !inString; continue }
    if (inString) continue
    if (ch === "{") { depth++ }
    else if (ch === "}") {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

// ── Known severities ─────────────────────────────────────────────────────────

const KNOWN_SEVERITIES = new Set<string>(["nit", "concern", "blocker"])

// ── Structured parser ────────────────────────────────────────────────────────

/**
 * Parse model output into a structured outcome.
 *
 * Enforces:
 *  - note 1..600 chars (rejection, not truncation)
 *  - evidence 0..600 chars (rejection, not truncation)
 *  - known severities only
 *  - never reinterprets arbitrary prose
 */
export function parseResponseStructured(text: string): ReviewOutcome {
  const trimmed = text.trim()
  if (!trimmed) return { kind: "malformed", reason: "empty output" }

  let parsed: unknown
  let raw = trimmed

  try {
    parsed = JSON.parse(raw)
  } catch {
    // Single tolerance: extract the first balanced top-level object
    // from a short fence/preamble.
    const extracted = extractFirstTopLevelObject(trimmed)
    if (!extracted) return { kind: "malformed", reason: "no JSON object found" }
    raw = extracted
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { kind: "malformed", reason: "extracted object is not valid JSON" }
    }
  }

  if (typeof parsed !== "object" || parsed === null) {
    return { kind: "malformed", reason: "top-level value is not an object" }
  }

  const obj = parsed as Record<string, unknown>

  // ── action: "silence" ────────────────────────────────────────────────────
  if (obj.action === "silence") {
    // silence accepts no other fields with significance
    return { kind: "silence" }
  }

  // ── action: "advise" ─────────────────────────────────────────────────────
  if (obj.action === "advise") {
    const severity = obj.severity
    if (typeof severity !== "string" || !KNOWN_SEVERITIES.has(severity)) {
      return { kind: "malformed", reason: `unknown severity: ${JSON.stringify(severity)}` }
    }

    const note = obj.note
    if (typeof note !== "string") {
      return { kind: "malformed", reason: "note is not a string" }
    }
    if (note.length < 1) {
      return { kind: "malformed", reason: "note is empty" }
    }
    if (note.length > 600) {
      // Reject, do not truncate
      return { kind: "malformed", reason: `note too long (${note.length} > 600)` }
    }

    let evidence: string | undefined
    if (obj.evidence !== undefined) {
      if (typeof obj.evidence !== "string") {
        return { kind: "malformed", reason: "evidence is not a string" }
      }
      if (obj.evidence.length > 600) {
        // Reject, do not truncate
        return { kind: "malformed", reason: `evidence too long (${obj.evidence.length} > 600)` }
      }
      evidence = obj.evidence
    }

    return { kind: "advise", severity: severity as Severity, note, evidence }
  }

  // ── unknown action ───────────────────────────────────────────────────────
  return { kind: "malformed", reason: `unknown action: ${JSON.stringify(obj.action)}` }
}

// ── Compatibility: classic parseResponse (returns AdvisorResponse | null) ────

/**
 * Classic parser returning AdvisorResponse|null.
 * Maps structured outcomes:
 *  - silence/advise -> AdvisorResponse
 *  - everything else -> null
 */
export function parseResponse(text: string): AdvisorResponse | null {
  const outcome = parseResponseStructured(text)
  if (outcome.kind === "silence") return { action: "silence" }
  if (outcome.kind === "advise") {
    return { action: "advise", severity: outcome.severity, note: outcome.note, evidence: outcome.evidence }
  }
  return null
}

// ── Error classification ─────────────────────────────────────────────────────

const TRANSIENT_PATTERNS = /timeout|timed.?out|econnrefused|econnreset|etimedout|enotfound|dns|network|socket|tls|connection|disconnect|unavailable|busy|overloaded|capacity|temporary|retry|5\d{2}/i
const QUOTA_PATTERNS = /quota|rate.?limit|insufficient.*(?:balance|quota|credit)|exceeded.*(?:quota|limit|rate)|429|too many requests|billing|payment/i
const OVERFLOW_PATTERNS = /context.*(?:length|overflow|too.?long|exceed|limit|window)|token.*(?:limit|exceed|overflow)|input.*(?:too.?long|exceed|limit)|max.*(?:context|token|input)/i
const PERMANENT_PATTERNS = /invalid.*model|unsupported.*(?:model|request|provider)|not.?found.*model|no.?such.*model|model.*not.*(?:found|available|supported)|model\s+unavailable|provider.*not.*(?:found|connected|configured|available)|400|bad request|authentication|unauthorized|forbidden|403|401|permission|access denied/i

export function classifyError(err: unknown): ReviewOutcome {
  const message = err instanceof Error ? err.message : String(err ?? "")
  const name = err instanceof Error ? err.name : ""

  // Timeout from our own AbortController
  if (name === "AbortError" || message.includes("timeout")) {
    return { kind: "timeout" }
  }

  if (QUOTA_PATTERNS.test(message) || QUOTA_PATTERNS.test(name)) {
    return { kind: "quota" }
  }

  if (OVERFLOW_PATTERNS.test(message)) {
    return { kind: "context_overflow" }
  }

  if (PERMANENT_PATTERNS.test(message) || PERMANENT_PATTERNS.test(name)) {
    return { kind: "permanent", error: message }
  }

  // Default: transient
  return { kind: "transient", error: message }
}

// ── Structured runReview ─────────────────────────────────────────────────────

/**
 * Run one advisor generation with timeout/abort, returning structured outcomes.
 *
 * Retry policy:
 *  - transient → retry twice (3 total attempts) with bounded delay
 *  - malformed → no retry (model output problem)
 *  - quota → no retry (won't change)
 *  - permanent → no retry (invalid model, unsupported)
 *  - context_overflow → no retry, return signal for caller to shrink input
 *  - timeout → retry (transient)
 *  - aborted → no retry
 */
export async function runReviewStructured(
  ctx: RuntimePluginContext,
  options: ParsedOptions,
  advisor: ParsedAdvisor,
  sessionID: string | undefined,
  prompt: string,
  timeoutMs: number,
  signal?: AbortSignal,
  modelInput?: GenerateTextModelInput,
): Promise<ReviewOutcome> {
  if (signal?.aborted) return { kind: "aborted" }
  const generateText = resolveSessionlessTextGenerator(ctx)
  const sessionGenerate = ctx.session?.generate
  if (!generateText && (!sessionID || typeof sessionGenerate !== "function")) {
    return { kind: "permanent", error: "missing generation capability for advisor review" }
  }

  const maxAttempts = 3
  // Bounded delay: 500ms, 1000ms, 2000ms for attempts 1, 2, 3
  const delays = [0, 500, 1000]

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) return { kind: "aborted" }

    // Bounded delay between attempts (skip first)
    if (attempt > 0 && delays[attempt]) {
      try {
        await delay(delays[attempt], signal)
      } catch {
        return { kind: "aborted" }
      }
    }

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    let onAbort: (() => void) | null = null
    let onControllerAbort: (() => void) | null = null

    try {
      if (signal) {
        onAbort = () => controller.abort()
        signal.addEventListener("abort", onAbort, { once: true })
        if (signal.aborted) controller.abort()
      }

      const fullPrompt = `${prompt}${NO_TOOLS_REVIEW_SUFFIX}`
      const result = await Promise.race([
        new Promise<never>((_, reject) => {
          onControllerAbort = () => reject(new Error("timeout"))
          controller.signal.addEventListener("abort", onControllerAbort, { once: true })
          if (controller.signal.aborted) onControllerAbort()
        }),
        generateText
          ? generateText(
              {
                prompt: fullPrompt,
                ...(modelInput
                  ? {
                      model: {
                        id: modelInput.id,
                        providerID: modelInput.providerID,
                        ...(modelInput.variant !== undefined ? { variant: modelInput.variant } : {}),
                      },
                    }
                  : {}),
              },
              { signal: controller.signal },
            )
          : sessionGenerate!.call(ctx.session, { sessionID: sessionID!, prompt: fullPrompt }),
      ])

      const text = (result as { text?: string }).text ?? ""
      const outcome = parseResponseStructured(text)

      // Malformed output is never retried — it's a model problem, not a
      // provider problem.
      if (outcome.kind === "malformed") return outcome

      return outcome
    } catch (err) {
      if (signal?.aborted) return { kind: "aborted" }
      const classified = timedOut ? { kind: "timeout" as const } : classifyError(err)

      // Never retry non-transient failures
      if (classified.kind !== "transient" && classified.kind !== "timeout") {
        return classified
      }

      // Transient/timeout: retry unless last attempt or caller aborted
      if (signal?.aborted || attempt === maxAttempts - 1) {
        return classified
      }
      // continue to next attempt
    } finally {
      clearTimeout(timer)
      if (onAbort && signal) signal.removeEventListener("abort", onAbort)
      if (onControllerAbort) controller.signal.removeEventListener("abort", onControllerAbort)
    }
  }

  return { kind: "transient", error: "max retries exhausted" }
}

// ── Compatibility: classic runReview ─────────────────────────────────────────

/**
 * Classic runReview returning AdvisorResponse|null.
 * Wraps runReviewStructured, mapping structured outcomes to the classic contract.
 */
export async function runReview(
  ctx: RuntimePluginContext,
  options: ParsedOptions,
  advisor: ParsedAdvisor,
  sessionID: string,
  prompt: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<AdvisorResponse | null> {
  const outcome = await runReviewStructured(ctx, options, advisor, sessionID, prompt, timeoutMs, signal)
  if (outcome.kind === "silence") return { action: "silence" }
  if (outcome.kind === "advise") {
    return { action: "advise", severity: outcome.severity, note: outcome.note, evidence: outcome.evidence }
  }
  return null
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException("aborted", "AbortError")); return }
    let timer: ReturnType<typeof setTimeout>
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      reject(new DOMException("aborted", "AbortError"))
    }
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true })
      if (signal.aborted) onAbort()
    }
  })
}
