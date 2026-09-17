import { describe, it, expect } from "bun:test"
import { parseResponse } from "../src/review.js"
import { parseOptions } from "../src/options.js"
import { buildReviewerPrompt } from "../src/prompt.js"

describe("parseResponse", () => {
  it("parses silence", () => {
    expect(parseResponse('{"action":"silence"}')).toEqual({ action: "silence" })
  })

  it("parses advice", () => {
    const result = parseResponse('{"action":"advise","severity":"concern","note":"narrow the catch"}')
    expect(result).toEqual({ action: "advise", severity: "concern", note: "narrow the catch" })
  })

  it("parses advice with evidence", () => {
    const result = parseResponse('{"action":"advise","severity":"blocker","note":"wrong","evidence":"line 5"}')
    expect(result).toEqual({ action: "advise", severity: "blocker", note: "wrong", evidence: "line 5" })
  })

  it("tolerates fenced JSON", () => {
    const result = parseResponse('```json\n{"action":"silence"}\n```')
    expect(result).toEqual({ action: "silence" })
  })

  it("tolerates preamble before JSON", () => {
    const result = parseResponse('Here is my review:\n{"action":"silence"}')
    expect(result).toEqual({ action: "silence" })
  })

  it("rejects malformed JSON", () => {
    expect(parseResponse("not json at all")).toBeNull()
  })

  it("rejects unknown severity", () => {
    expect(parseResponse('{"action":"advise","severity":"critical","note":"x"}')).toBeNull()
  })

  it("rejects empty note", () => {
    expect(parseResponse('{"action":"advise","severity":"concern","note":""}')).toBeNull()
  })

  it("rejects overlong note", () => {
    expect(parseResponse(`{"action":"advise","severity":"concern","note":"${"x".repeat(601)}"}`)).toBeNull()
  })

  it("rejects unknown action", () => {
    expect(parseResponse('{"action":"unknown"}')).toBeNull()
  })

  it("handles empty text", () => {
    expect(parseResponse("")).toBeNull()
    expect(parseResponse("   ")).toBeNull()
  })
})

describe("buildReviewerPrompt secret redaction (A4b)", () => {
  it("redacts secrets in watchdog guidance before provider dispatch", () => {
    const opts = parseOptions({ enabled: true, advisors: [{ name: "Skeptic" }] })
    const advisor = opts.advisors[0]
    const RAW = "sk-GUIDEFAKEKEY1234567890abcdef"
    const guidance = `<review-attention source="WATCHDOG.md">\napi key: ${RAW}\n</review-attention>`
    const prompt = buildReviewerPrompt(opts, advisor, guidance, [], "transcript", "terminal")
    expect(prompt).toContain("[REDACTED]")
    expect(prompt).not.toContain(RAW)
    // XML structure intact.
    expect(prompt).toContain('<review-attention source="WATCHDOG.md">')
    expect(prompt).toContain("</review-attention>")
    expect(prompt).toContain("<advisor-policy>")
    expect(prompt).toContain("</advisor-policy>")
  })
})
