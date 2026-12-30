import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import { redactSecrets } from "./transcript.js"

import { BASE_POLICY, NETWORK_ADDENDUM } from "./prompts.js"

export { BASE_POLICY, NETWORK_ADDENDUM }

/**
 * System policy for a single advisor. Network tools are opt-in per advisor:
 * the default policy is BASE_POLICY untouched.
 */
export function advisorSystemPolicy(network: boolean): string {
  return network ? BASE_POLICY + "\n\n" + NETWORK_ADDENDUM : BASE_POLICY
}

/**
 * Assemble the reviewer prompt in this order:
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

  // 2. Primary context (escaped data, not policy)
  if (primaryContext && primaryContext.trim()) {
    parts.push(
      `<primary-context>\n${escapeXml(primaryContext.trim())}\n</primary-context>`,
    )
  }

  // ── 3. WATCHDOG guidance (already escaped <review-attention> XML) ──
  if (watchdogGuidance) {
    // Secrets redacted before provider dispatch — guidance
    // comes from local WATCHDOG.md files and must not leak credentials
    // into the reviewer model's request.
    parts.push(redactSecrets(watchdogGuidance))
  }

  // ── Prior advice (escaped data) ──
  if (priorAdvice.length > 0) {
    parts.push(`<prior-advice>\n${escapeXml(priorAdvice.join("\n"))}\n</prior-advice>`)
  }

  // ── Session update (escaped data) ──
  // Transcript is data — escape delimiters so content cannot break the envelope.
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
