import type { ParsedAdvisor, ParsedOptions } from "./options.js"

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

export function buildReviewerPrompt(
  options: ParsedOptions,
  advisor: ParsedAdvisor,
  watchdogGuidance: string | null,
  priorAdvice: string[],
  sessionUpdate: string,
  state: "in-progress" | "terminal" | "resync",
): string {
  const parts: string[] = []

  const policyParts: string[] = [BASE_POLICY]
  if (watchdogGuidance) {
    policyParts.push(watchdogGuidance)
  }
  if (advisor.instructions) {
    policyParts.push(advisor.instructions)
  }

  parts.push(`<advisor-policy>\n${escapeXml(policyParts.join("\n\n"))}\n</advisor-policy>`)

  if (priorAdvice.length > 0) {
    parts.push(`<prior-advice>\n${escapeXml(priorAdvice.join("\n"))}\n</prior-advice>`)
  }

  parts.push(`<session-update state="${state}">\n${sessionUpdate}\n</session-update>`)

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
