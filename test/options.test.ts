import { describe, it, expect } from "bun:test"
import { parseOptions, parseModelRef, slugify } from "../src/options.js"
import { advisorPermissionRules } from "../src/agents.js"
import { SKEPTIC_INSTRUCTIONS } from "../src/prompts.js"

describe("parseOptions", () => {
  it("returns disabled when explicitly disabled", () => {
    const opts = parseOptions({ enabled: false })
    expect(opts.enabled).toBe(false)
    expect(opts.advisors).toEqual([])
  })

  it("enables with enabled: true", () => {
    const opts = parseOptions({ enabled: true, defaultModel: "anthropic/claude-sonnet-4-5#medium" })
    expect(opts.enabled).toBe(true)
  })

  it("parses defaultModel", () => {
    const opts = parseOptions({ enabled: true, defaultModel: "anthropic/claude-sonnet-4-5#medium" })
    expect(opts.defaultModel).toEqual({ providerID: "anthropic", modelID: "claude-sonnet-4-5", variant: "medium" })
  })

  it("parses advisor with default model", () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    expect(opts.advisors).toHaveLength(1)
    expect(opts.advisors[0].slug).toBe("skeptic")
    expect(opts.advisors[0].model).toBeUndefined()
  })

  it("parses advisor with explicit model", () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Verifier", model: "openai/gpt-5-mini#high" }],
    })
    expect(opts.advisors[0].model).toEqual({ providerID: "openai", modelID: "gpt-5-mini", variant: "high" })
  })

  it("rejects model and followPrimary together", () => {
    expect(() =>
      parseOptions({
        enabled: true,
        advisors: [{ name: "X", model: "openai/gpt-5-mini", followPrimary: true }],
      }),
    ).toThrow("mutually exclusive")
  })

  it("rejects duplicate slugs", () => {
    expect(() =>
      parseOptions({
        enabled: true,
        advisors: [{ name: "Skeptic" }, { name: "skeptic!" }],
      }),
    ).toThrow("Duplicate")
  })

  it("rejects empty name", () => {
    expect(() =>
      parseOptions({ enabled: true, advisors: [{ name: "" }] }),
    ).toThrow("non-empty")
  })

  it("rejects unknown keys", () => {
    expect(() => parseOptions({ enabled: true, bogus: true })).toThrow("Unknown key")
  })

  it("rejects invalid defaultModel", () => {
    expect(() => parseOptions({ enabled: true, defaultModel: "not-a-valid-ref" })).toThrow(/missing provider\/model separator/)
  })

  it("applies defaults to review options", () => {
    const opts = parseOptions({ enabled: true })
    expect(opts.review.mode).toBe("async")
    expect(opts.review.maxParallel).toBe(3)
    expect(opts.review.timeoutMs).toBe(30000)
    expect(opts.review.maxInputChars).toBe(30000)
    expect(opts.review.syncBacklog).toBe("off")
  })

  it("applies defaults to delivery options", () => {
    const opts = parseOptions({ enabled: true })
    expect(opts.delivery.immuneTurns).toBe(3)
    expect(opts.delivery.wakeOnTerminalBlocker).toBe(true)
    expect(opts.delivery.hardInterruptBlockers).toBe(false)
    expect(opts.delivery.minSeverity).toBe("concern")
  })

  it("parses delivery.hardInterruptBlockers explicit true opt-in", () => {
    const opts = parseOptions({ enabled: true, delivery: { hardInterruptBlockers: true } })
    expect(opts.delivery.hardInterruptBlockers).toBe(true)
  })

  it("parses delivery.hardInterruptBlockers explicit false opt-out", () => {
    const opts = parseOptions({ enabled: true, delivery: { hardInterruptBlockers: false } })
    expect(opts.delivery.hardInterruptBlockers).toBe(false)
  })

  it("rejects non-boolean delivery.hardInterruptBlockers", () => {
    expect(() =>
      parseOptions({ enabled: true, delivery: { hardInterruptBlockers: "yes" as unknown as boolean } }),
    ).toThrow(/hardInterruptBlockers/)
  })

  it("accepts each delivery.minSeverity value", () => {
    for (const v of ["nit", "concern", "blocker"] as const) {
      const opts = parseOptions({ enabled: true, delivery: { minSeverity: v } })
      expect(opts.delivery.minSeverity).toBe(v)
    }
  })

  it("strictly rejects invalid delivery.minSeverity with path-specific error", () => {
    for (const v of ["critical", "CONCERN", "", 1, null, true] as unknown[]) {
      expect(() =>
        parseOptions({ enabled: true, delivery: { minSeverity: v as never } }),
      ).toThrow(/options\.delivery\.minSeverity must be "nit", "concern", or "blocker"/)
    }
  })

  it("parses per-advisor minSeverity (omitted -> undefined)", () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [
        { name: "A" },
        { name: "B", minSeverity: "nit" },
        { name: "C", minSeverity: "blocker" },
      ],
    })
    expect(opts.advisors[0].minSeverity).toBeUndefined()
    expect(opts.advisors[1].minSeverity).toBe("nit")
    expect(opts.advisors[2].minSeverity).toBe("blocker")
  })

  it("strictly rejects invalid advisors[].minSeverity with path-specific error", () => {
    for (const v of ["critical", "CONCERN", "", 1, null, true] as unknown[]) {
      expect(() =>
        parseOptions({ enabled: true, advisors: [{ name: "A", minSeverity: v as never }] }),
      ).toThrow(/options\.advisors\[0\]\.minSeverity must be "nit", "concern", or "blocker"/)
    }
  })

  it("rejects maxParallel outside 1..8", () => {
    expect(() => parseOptions({ enabled: true, review: { maxParallel: 100 } })).toThrow(/maxParallel must be 1\.\.8/)
    expect(() => parseOptions({ enabled: true, review: { maxParallel: 0 } })).toThrow(/maxParallel must be 1\.\.8/)
  })

  it("empty roster is valid", () => {
    const opts = parseOptions({ enabled: true, advisors: [] })
    expect(opts.advisors).toEqual([])
  })

  it("parses per-advisor network flag with strict bool validation", () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [
        { name: "Researcher", network: true },
        { name: "Skeptic" },
      ],
    })
    expect(opts.advisors[0].network).toBe(true)
    expect(opts.advisors[1].network).toBe(false)
    expect(() =>
      parseOptions({
        enabled: true,
        advisors: [{ name: "Bad", network: "yes" as unknown as boolean }],
      }),
    ).toThrow(/network/)
  })

  it("advisorPermissionRules orders deny-all first and allows read tools by default", () => {
    const rules = advisorPermissionRules(false)
    expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    expect(rules.filter((r) => r.effect === "allow").map((r) => r.action)).toEqual(["read", "glob", "grep"])
    const networked = advisorPermissionRules(true)
    expect(networked.filter((r) => r.effect === "allow").map((r) => r.action)).toEqual([
      "read",
      "glob",
      "grep",
      "websearch",
      "webfetch",
    ])
  })

  it("registers the built-in Skeptic when advisors is omitted and enabled", () => {
    const opts = parseOptions({ enabled: true, defaultModel: "anthropic/claude-sonnet-4-5#medium" })
    expect(opts.advisors).toHaveLength(1)
    const a = opts.advisors[0]
    expect(a.name).toBe("Skeptic")
    expect(a.slug).toBe("skeptic")
    expect(a.builtin).toBe(true)
    expect(a.enabled).toBe(true)
    expect(a.model).toBeUndefined()
    expect(typeof a.instructions).toBe("string")
    expect(a.instructions).toBe(SKEPTIC_INSTRUCTIONS)
  })

  it("does not register the built-in advisor when the plugin is disabled", () => {
    const opts = parseOptions({ enabled: false })
    expect(opts.advisors).toEqual([])
  })

  it("explicit advisors replace the built-in default entirely", () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Mirror", instructions: "Reflect the work" }],
    })
    expect(opts.advisors).toHaveLength(1)
    expect(opts.advisors[0].name).toBe("Mirror")
    expect(opts.advisors[0].builtin).toBeUndefined()
  })

  it("explicit empty advisors array opts out of the built-in default", () => {
    const opts = parseOptions({ enabled: true, advisors: [] })
    expect(opts.advisors).toEqual([])
  })
})

describe("parseModelRef", () => {
  it("parses provider/model#variant", () => {
    expect(parseModelRef("anthropic/claude-sonnet-4-5#medium")).toEqual({
      providerID: "anthropic",
      modelID: "claude-sonnet-4-5",
      variant: "medium",
    })
  })

  it("parses without variant", () => {
    expect(parseModelRef("openai/gpt-5-mini")).toEqual({
      providerID: "openai",
      modelID: "gpt-5-mini",
      variant: undefined,
    })
  })

  it("throws for missing slash", () => {
    expect(() => parseModelRef("invalid")).toThrow(/missing provider\/model separator/)
  })
})

describe("slugify", () => {
  it("normalizes names", () => {
    expect(slugify("Skeptic")).toBe("skeptic")
    expect(slugify("Code Reviewer")).toBe("code-reviewer")
    expect(slugify("  Multi  Word  ")).toBe("multi-word")
  })
})
