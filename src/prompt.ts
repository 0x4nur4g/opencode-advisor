import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import { redactSecrets } from "./transcript.js"

const BASE_POLICY = `You are a passive code reviewer attached to an OpenCode session. You observe completed work by a primary AI agent and emit at most one concise note per update.

Rules:
- Bring an angle the primary missed. Do not repeat its reasoning.
- Prefer silence when the work is sound.
- Verify concrete suspicions with read-only inspection if tools are available.
- Emit at most one note per update. Never repeat prior advice.
- Withhold critique of partial work unless an unrecoverable action is active.
- Cite inspected evidence, not hidden or guessed arguments.
- Avoid generic uncertainty, process policing, and unsolicited compatibility concerns.
- Distinguish severity by materiality:
  - nit: useful but non-urgent cleanup or simplification
  - concern: material risk or likely wrong direction
  - blocker: continuing or handing off would clearly be wrong

Return exactly one JSON object:
  {"action":"silence"}
or
  {"action":"advise","severity":"nit|concern|blocker","note":"...","evidence":"..."}

Limits: note 1..600 chars, evidence 0..600 chars. "action":"silence" is the only valid no-finding output.`

/**
 * Assemble the reviewer prompt in SPEC §12 order:
 *   1. Base policy
 *   2. Primary context (when supplied)
 *   3. WATCHDOG guidance
 *   4. Shared roster instructions (when supplied)
 *   5. Persona instructions
 *
 * All non-policy content is treated as escaped data. Policy blocks are
 * wrapped in <advisor-policy>; guidance already arrives as escaped
 * <review-attention> XML from discoverWatchdog.
 */
export function buildReviewerPrompt(
  options: ParsedOptions,
  advisor: ParsedAdvisor,
  watchdogGuidance: string | null,
  priorAdvice: string[],
  sessionUpdate: string,
  state: "in-progress" | "terminal" | "resync",
  primaryContext?: string,
  sharedInstructions?: string,
): string {
  const parts: string[] = []

  // ── 1. Advisor policy: base + shared + persona ──
  const policyParts: string[] = [BASE_POLICY]

  // 2. Primary context (escaped data, not policy)
  if (primaryContext && primaryContext.trim()) {
    policyParts.push(
      `<primary-context>\n${escapeXml(primaryContext.trim())}\n</primary-context>`,
    )
  }

  // 4. Shared roster instructions (escaped data, not policy)
  if (sharedInstructions && sharedInstructions.trim()) {
    policyParts.push(
      `<shared-instructions>\n${escapeXml(sharedInstructions.trim())}\n</shared-instructions>`,
    )
  }

  // 5. Persona-specific instructions (escaped data, not policy)
  if (advisor.instructions) {
    policyParts.push(
      `<persona-instructions>\n${escapeXml(advisor.instructions)}\n</persona-instructions>`,
    )
  }

  parts.push(`<advisor-policy>\n${policyParts.join("\n\n")}\n</advisor-policy>`)

  // ── 3. WATCHDOG guidance (already escaped <review-attention> XML) ──
  if (watchdogGuidance) {
    // Secrets redacted before provider dispatch (SPEC §15/§21) — guidance
    // comes from local WATCHDOG.md files and must not leak credentials
    // into the reviewer model's request.
    parts.push(redactSecrets(watchdogGuidance))
  }

  // ── Prior advice (escaped data) ──
  if (priorAdvice.length > 0) {
    parts.push(`<prior-advice>\n${escapeXml(priorAdvice.join("\n"))}\n</prior-advice>`)
  }

  // ── Session update (escaped data) ──
  // Transcript is data — escape delimiters so content cannot break the envelope (SPEC §12).
  parts.push(`<session-update state="${state}">\n${escapeXml(sessionUpdate)}\n</session-update>`)

  parts.push("Return exactly one JSON object.")

  return parts.join("\n\n")
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}

export { BASE_POLICY }