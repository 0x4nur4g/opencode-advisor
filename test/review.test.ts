import { describe, it, expect } from "bun:test"
import { parseResponse, runReview } from "../src/review.js"
import { parseOptions } from "../src/options.js"
import { buildReviewerPrompt } from "../src/prompt.js"
import type { RuntimePluginContext } from "../src/context.js"
import { SKEPTIC_INSTRUCTIONS, BUILTIN_PERSONAS } from "../src/prompts.js"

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

describe("runReview generation path", () => {
  it("makes the legacy session fallback explicitly tool-free", async () => {
    const options = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    const advisor = options.advisors[0]
    let prompt = ""
    const context = {
      session: {
        generate: async (input: { prompt: string }) => {
          prompt = input.prompt
          return { text: '{"action":"silence"}' }
        },
      },
    } as unknown as RuntimePluginContext

    const result = await runReview(context, options, advisor, "ses_x", "review prompt", 30000)

    expect(result).toEqual({ action: "silence" })
    expect(prompt).toContain("Do not call tools")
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

describe("built-in Skeptic default prompt (src/prompts.ts)", () => {
  it("stays silent on nits/cleanup and scrutinizes final/ship claims, retaining core checks", () => {
    expect(SKEPTIC_INSTRUCTIONS).toContain("Stay silent on nits")
    expect(SKEPTIC_INSTRUCTIONS).toContain("minor style, wording, or cleanup")
    expect(SKEPTIC_INSTRUCTIONS).toContain("at least a concern")
    expect(SKEPTIC_INSTRUCTIONS).toContain("Scrutinize final and ship claims")
    expect(SKEPTIC_INSTRUCTIONS).toContain("tests, builds, checks, deploys, or fixes passed or are complete")
    // Core Skeptic checks retained.
    expect(SKEPTIC_INSTRUCTIONS).toContain("broken contracts")
    expect(SKEPTIC_INSTRUCTIONS).toContain("security or secret exposure")
    expect(SKEPTIC_INSTRUCTIONS).toContain("silent data loss")
    expect(SKEPTIC_INSTRUCTIONS).toContain("unhandled failure paths")
    expect(SKEPTIC_INSTRUCTIONS).toContain("normal incremental tool use")
    expect(SKEPTIC_INSTRUCTIONS).toContain("truncated previews")
  })

  it("BUILTIN_PERSONAS.skeptic is SKEPTIC_INSTRUCTIONS", () => {
    expect(BUILTIN_PERSONAS.skeptic).toBe(SKEPTIC_INSTRUCTIONS)
  })

  it("buildReviewerPrompt embeds the built-in Skeptic instructions in <persona-instructions>", () => {
    const opts = parseOptions({ enabled: true })
    const advisor = opts.advisors[0]
    expect(advisor.slug).toBe("skeptic")
    const prompt = buildReviewerPrompt(opts, advisor, null, [], "transcript", "terminal")
    expect(prompt).toContain(`<persona-instructions>\n${SKEPTIC_INSTRUCTIONS}\n</persona-instructions>`)
  })
})
