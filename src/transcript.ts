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

// ── Fingerprinting ────────────────────────────────────────────────────────

export function fingerprintMessages(messages: unknown[]): string[] {
  const result: string[] = []
  for (let i = 0; i < messages.length; i++) {
    try {
      const m = messages[i]
      if (m == null || typeof m !== "object") {
        result.push(`empty:${i}`)
        continue
      }
      const obj = m as Record<string, unknown>
      const id = typeof obj.id === "string" ? obj.id : ""
      const role = typeof obj.role === "string" ? obj.role : ""
      const content = typeof obj.content === "string"
        ? obj.content
        : typeof obj.text === "string"
          ? obj.text
          : JSON.stringify(obj.content ?? obj.text ?? "")
      result.push(
        createHash("sha256").update(`${id}:${role}:${content}`).digest("hex").slice(0, 16),
      )
    } catch {
      // Exception-safe: fingerprint individual message failures as distinguishable
      // but recoverable. One malformed message shouldn't break the entire prefix.
      result.push(`err:${i}`)
    }
  }
  return result
}

export function prefixMatches(prev: string[], curr: string[]): boolean {
  if (prev.length > curr.length) return false
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== curr[i]) return false
  }
  return true
}

// ── Bounding helpers ──────────────────────────────────────────────────────

/**
 * Bound text to maxChars, including the truncation marker. Always returns a
 * string ≤ maxChars. Uses the "…" marker so the bound is a hard invariant.
 */
export function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = "..."
  if (maxChars <= marker.length) return marker.slice(0, maxChars)
  return text.slice(0, maxChars - marker.length) + marker
}

// ── Content classifiers ───────────────────────────────────────────────────

/** Heuristic: base64-encoded binary payloads (no readable text structure). */
export function isBinaryLike(text: string): boolean {
  if (text.length < 200) return false
  // Long runs of base64 characters with minimal whitespace/punctuation
  const base64ish = text.replace(/[A-Za-z0-9+/= \t\r\n]+/g, "")
  return base64ish.length < text.length * 0.05
}

/** Heuristic: provider-state blobs, signatures, opaque internal metadata. */
export function isProviderStateLike(text: string): boolean {
  if (text.length < 40) return false
  // Common provider-state patterns: hex-encoded binary blobs, JWT-like
  // tokens that are internal (not user-visible), base64url-encoded state.
  if (/^[0-9a-fA-F]{64,}$/.test(text.trim())) return true
  if (/^[A-Za-z0-9_-]{43,}={0,2}$/.test(text.trim())) return true
  return false
}

// ── Secret redaction ──────────────────────────────────────────────────────

export function redactSecrets(text: string): string {
  let result = text
  // GitHub PATs
  result = result.replace(/(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{36,}/g, "[REDACTED]")
  // Stripe-like keys
  result = result.replace(/(?:sk|pk|rk)_(?:test_|live_)?[a-zA-Z0-9]{20,}/g, "[REDACTED]")
  // Google API keys
  result = result.replace(/AIza[a-zA-Z0-9_-]{35}/g, "[REDACTED]")
  // JWTs (three base64url segments)
  result = result.replace(/eyJ[a-zA-Z0-9_-]*\.eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*/g, "[REDACTED]")
  // Authorization: Bearer <token> headers
  result = result.replace(/(?:authorization|auth)\s*[:=]\s*(?:bearer\s+)?[A-Za-z0-9+/=_-]{20,}/gi, "[REDACTED]")
  // Authorization: Basic <base64> headers — complete value redacted. Lower floor
  // than Bearer: base64(user:pass) is typically 8-24 chars; degenerate <8-char
  // values are left as-is (documented limitation).
  result = result.replace(/((?:authorization|auth)\s*[:=]\s*basic\s+)[A-Za-z0-9+/=_-]{8,}/gi, "$1[REDACTED]")
  // Basic credentials in argv form (curl -u / --user user:pass), incl. quoted,
  // JSON-escaped, and JSON-array split renderings. Keep flag + username for
  // review context; redact only the password.
  result = result.replace(/((?:-u|--user)(?:\s+|=|",\s*"))(\\?["']?)([^"'\s:,\\]{0,64}):([^"'\s\\,"]{1,128})/gi, "$1$2$3:[REDACTED]")
  // x-api-key / api-key headers
  result = result.replace(/(?:x-api-key|api[_-]?key)\s*[:=]\s*[A-Za-z0-9+/=_-]{12,}/gi, "[REDACTED]")
  // Env variable assignments with secret-like values
  result = result.replace(/(?:export\s+)?(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|AUTH|CREDENTIALS?)\s*[:=]\s*[^\s"']{12,}/gi, "[REDACTED]")
  // Generic token-like: long alphanumeric strings that look like secrets
  // (avoid false positives on hashes / file paths — only standalone tokens)
  result = result.replace(/(?:token|secret|apikey)\s*[:=]\s*[A-Za-z0-9+/=_-]{20,}/gi, "[REDACTED]")
  // Common env var patterns: KEY=value where value is a hex string
  result = result.replace(/([A-Z_][A-Z0-9_]*_(?:KEY|SECRET|TOKEN|PASS))\s*=\s*[^\s]{8,}/gi, "[REDACTED]")
  // PEM private keys — whole block, any key type (RSA/EC/OPENSSH/...).
  // Requires PRIVATE KEY, so PUBLIC KEY blocks are left untouched.
  result = result.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED]")
  // GitHub fine-grained PATs (github_pat_ prefix).
  result = result.replace(/\bgithub_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED]")
  // OpenAI/Anthropic keys (sk-... including sk-ant-...). The \b guard keeps
  // hyphenated words like "task-1234567890123456789012345" out.
  result = result.replace(/\bsk-[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
  // AWS access key IDs (AKIA + 16 uppercase alphanumerics).
  result = result.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]")
  // Slack tokens (xoxb/xoxp/xoxa/xoxr/xoxs prefixes).
  result = result.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED]")
  // Cookie header values (whole value after "cookie:" / "set-cookie:").
  result = result.replace(/((?:set-)?cookie\s*:\s*)[^\r\n]+/gi, "$1[REDACTED]")
  // URL userinfo (scheme://user:pass@) — credentials replaced, URL kept.
  result = result.replace(/(\b[a-z][a-z0-9+.-]{1,10}:\/\/)([^\/\s@:]{1,64}):([^\/\s@]{1,128})@/gi, "$1[REDACTED]@")
  return result
}

// ── Control characters ────────────────────────────────────────────────────

export function stripControlChars(text: string): string {
  return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
}

// ── Advisory detection ────────────────────────────────────────────────────

export function isAdvisoryMessage(text: string): boolean {
  return text.includes("<advisory ") || text.includes('source="opencode.advisors"')
}

// ── Noise detection ───────────────────────────────────────────────────────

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

// ── StepBuffer transcript rendering (event-driven) ────────────────────────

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
      parts.push(`[Reasoning] ${boundText(reasoning, 2000)}`)
    }
  }

  for (const text of buffer.text) {
    if (text.trim()) {
      parts.push(`[Assistant] ${boundText(text, 8000)}`)
    }
  }

  for (const [, tool] of buffer.tools) {
    const status = tool.failed ? "FAILED" : "OK"
    parts.push(`[Tool: ${tool.name} (${status})]`)
    // Full reviewer visibility (user directive 2026-09-24): bounded tool
    // argument and output values travel with the step. The dispatch path
    // wraps the rendered transcript in redactSecrets so recognized
    // credential values are masked; advisory self-exclusion stays upstream.
    if (tool.input) parts.push(`  Input: ${boundText(tool.input, 2000)}`)
    if (tool.result !== undefined) parts.push(`  Result: ${tool.result.trim() ? boundText(tool.result, 2000) : "(no output)"}`)
  }

  const result = parts.join("\n")
  // Hard final bound: truncation marker is included in the limit.
  const marker = "[...truncated...]"
  if (result.length > maxChars) {
    if (maxChars <= marker.length) return marker.slice(0, maxChars)
    return result.slice(0, maxChars - marker.length) + marker
  }
  return result
}

// ── Canonical transcript rendering (from raw messages) ────────────────────

/**
 * Renders a bounded canonical transcript from raw context-hook messages.
 * Extracts user/assistant text and nested parts safely, preserves reasoning,
 * tool intent, and results. Excludes advisory envelopes, provider-state blobs,
 * signatures, binary/base64 content, and bounds every stage.
 */
export function renderCanonicalTranscript(
  messages: unknown[],
  maxChars: number,
  agent: string,
  model: { id: string; providerID: string; variant?: string },
): string {
  const parts: string[] = []
  parts.push(`Agent: ${agent}`)
  parts.push(`Model: ${model.providerID}/${model.id}${model.variant ? "#" + model.variant : ""}`)
  parts.push("")

  // Track remaining budget for fair allocation across messages.
  let remaining = maxChars - parts.join("\n").length - 50 // reserve for final join

  for (let i = 0; i < messages.length && remaining > 0; i++) {
    const m = messages[i]
    if (m == null || typeof m !== "object") continue

    const msg = m as Record<string, unknown>
    const role = typeof msg.role === "string" ? msg.role : ""
    const text = typeof msg.text === "string" ? msg.text : ""
    const content = typeof msg.content === "string" ? msg.content : ""

    // Skip advisory messages (exclude plugin advisories).
    if (isAdvisoryMessage(text) || isAdvisoryMessage(content)) continue

    // Skip binary/provider-state content.
    if (isBinaryLike(text) || isBinaryLike(content)) continue
    if (isProviderStateLike(text) || isProviderStateLike(content)) continue

    const sanitized = redactSecrets(stripControlChars(text || content))

    if (role === "user") {
      if (sanitized.trim()) {
        const chunk = `[User] ${boundText(sanitized, Math.min(remaining, 4000))}`
        parts.push(chunk)
        remaining -= chunk.length + 1
      }
    } else if (role === "assistant") {
      // Extract reasoning if available.
      const reasoning = extractReasoning(msg)
      for (const r of reasoning) {
        if (r.trim()) {
          const chunk = `[Reasoning] ${boundText(redactSecrets(stripControlChars(r)), Math.min(remaining, 2000))}`
          parts.push(chunk)
          remaining -= chunk.length + 1
        }
      }

      // Assistant text.
      if (sanitized.trim()) {
        const chunk = `[Assistant] ${boundText(sanitized, Math.min(remaining, 8000))}`
        parts.push(chunk)
        remaining -= chunk.length + 1
      }

      // Tool calls (nested parts).
      const toolCalls = extractToolCalls(msg)
      for (const tc of toolCalls) {
        const name = tc.name || "unknown"
        const inputStr = tc.input ? boundText(redactSecrets(stripControlChars(tc.input)), Math.min(remaining, 2000)) : ""
        const resultStr = tc.result ? boundText(redactSecrets(stripControlChars(tc.result)), Math.min(remaining, 4000)) : ""
        const status = tc.failed ? "FAILED" : "OK"
        const header = `[Tool: ${name} (${status})]`
        parts.push(header)
        remaining -= header.length + 1
        if (inputStr) {
          parts.push(`  Input: ${inputStr}`)
          remaining -= inputStr.length + 10
        }
        if (resultStr) {
          parts.push(`  Result: ${resultStr}`)
          remaining -= resultStr.length + 11
        }
      }
    }

    // Hard stop: if we've exhausted the budget, don't process more messages.
    if (remaining <= 0) break
  }

  const result = parts.join("\n")
  const marker = "[...truncated...]"
  if (result.length > maxChars) {
    if (maxChars <= marker.length) return marker.slice(0, maxChars)
    return result.slice(0, maxChars - marker.length) + marker
  }
  return result
}

// ── Internal extraction helpers ───────────────────────────────────────────

interface RawToolCall {
  name: string
  input: string
  result: string
  failed: boolean
}

function extractReasoning(msg: Record<string, unknown>): string[] {
  const results: string[] = []

  // reasoning array (OpenCode V2 format)
  const reasoning = msg.reasoning
  if (Array.isArray(reasoning)) {
    for (const r of reasoning) {
      if (r == null) continue
      if (typeof r === "string") {
        results.push(r)
      } else if (typeof r === "object") {
        const obj = r as Record<string, unknown>
        if (typeof obj.text === "string") results.push(obj.text)
      }
    }
  }

  // thinking / chain-of-thought
  const thinking = msg.thinking
  if (typeof thinking === "string" && thinking.trim()) {
    results.push(thinking)
  }

  return results
}

function extractToolCalls(msg: Record<string, unknown>): RawToolCall[] {
  const results: RawToolCall[] = []

  // toolCalls array (OpenCode V2 format: { name, input, id })
  const toolCalls = msg.toolCalls
  if (Array.isArray(toolCalls)) {
    for (const tc of toolCalls) {
      if (tc == null || typeof tc !== "object") continue
      const obj = tc as Record<string, unknown>
      const name = typeof obj.name === "string" ? obj.name : "unknown"
      let input = ""
      if (typeof obj.input === "string") {
        input = obj.input
      } else if (obj.input != null) {
        try { input = JSON.stringify(obj.input) } catch { input = String(obj.input) }
      }
      results.push({ name, input, result: "", failed: false })
    }
  }

  // toolResults (matched by callID)
  const toolResults = msg.toolResults
  if (Array.isArray(toolResults)) {
    for (const tr of toolResults) {
      if (tr == null || typeof tr !== "object") continue
      const obj = tr as Record<string, unknown>
      const callID = typeof obj.callID === "string" ? obj.callID : ""
      const failed = obj.error != null
      let result = ""
      if (typeof obj.content === "string") {
        result = obj.content
      } else if (Array.isArray(obj.content)) {
        // Content blocks: [{ type: "text", text: "..." }, ...]
        const texts: string[] = []
        for (const block of obj.content as unknown[]) {
          if (block == null || typeof block !== "object") continue
          const b = block as Record<string, unknown>
          if (typeof b.text === "string") texts.push(b.text)
        }
        result = texts.join("\n")
      } else if (obj.content != null) {
        try { result = JSON.stringify(obj.content) } catch { result = String(obj.content) }
      }

      // Match to existing tool call by callID, or create a new entry.
      const existing = results.find((tc) => tc.name === callID || tc.name === "")
      if (existing) {
        existing.result = result
        existing.failed = failed
      } else {
        results.push({ name: callID || "unknown", input: "", result, failed })
      }
    }
  }

  // Filter out binary/provider-state results.
  return results.filter((tc) => {
    if (isBinaryLike(tc.result)) return false
    if (isProviderStateLike(tc.result)) return false
    return true
  })
}