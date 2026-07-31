import { describe, it, expect } from "bun:test"
import { parseOptions, resolveEffectiveModel } from "../src/options.js"
import {
  deriveAdvisorStates,
  deriveHealthBadge,
  buildModelRef,
  parseSelectionFromRef,
  findModelInCatalog,
  validateVariant,
  buildCapabilityResult,
} from "../src/tui/headless.js"
import type { TuiState } from "@opencode-ai/plugin/tui"

function mockState(ready = true): TuiState {
  return {
    ready,
    provider: [
      {
        id: "anthropic",
        name: "Anthropic",
        models: {
          "claude-sonnet-4-5": {
            name: "Claude Sonnet 4.5",
            variants: { medium: {}, high: {} },
          },
        },
      },
    ],
  } as unknown as TuiState
}

describe("TUI headless helpers", () => {
  it("deriveAdvisorStates resolves catalog models", () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }, { name: "Off", enabled: false }],
    })
    const states = deriveAdvisorStates(opts, mockState())
    expect(states).toHaveLength(2)
    expect(states[0].active).toBe(true)
    expect(states[0].modelResolvable).toBe(true)
    expect(states[0].effectiveModel.provenance).toBe("advisor-default")
    expect(states[1].active).toBe(false)
  })

  it("deriveAdvisorStates marks followPrimary as no-model/unresolvable", () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Mirror", followPrimary: true }],
    })
    const states = deriveAdvisorStates(opts, mockState())
    expect(states[0].effectiveModel.provenance).toBe("follow-primary")
    expect(states[0].modelResolvable).toBe(false)
    expect(states[0].active).toBe(false)
  })

  it("deriveHealthBadge summarizes availability", () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }, { name: "Broken", model: "missing/model" }],
    })
    // missing/model will parse but not resolve in catalog
    const states = deriveAdvisorStates(opts, mockState())
    const badge = deriveHealthBadge(states)
    expect(badge.totalCount).toBe(2)
    expect(badge.activeCount).toBe(1)
    expect(badge.summary).toBe("active") // at least one active; failed not set without server health
  })

  it("buildModelRef and parseSelectionFromRef round-trip", () => {
    const ref = buildModelRef({ providerID: "anthropic", modelID: "claude-sonnet-4-5", variant: "medium" })
    expect(ref).toBe("anthropic/claude-sonnet-4-5#medium")
    const sel = parseSelectionFromRef(ref)
    expect(sel).toEqual({
      mode: "explicit",
      providerID: "anthropic",
      modelID: "claude-sonnet-4-5",
      variant: "medium",
      ref,
    })
  })

  it("findModelInCatalog and validateVariant", () => {
    const found = findModelInCatalog(
      [
        {
          id: "anthropic",
          name: "Anthropic",
          models: [
            {
              id: "claude-sonnet-4-5",
              name: "Claude Sonnet 4.5",
              variants: [
                { id: "medium", name: "medium" },
                { id: "high", name: "high" },
              ],
            },
          ],
        },
      ] as any,
      { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
    )
    expect(found?.id).toBe("claude-sonnet-4-5")
    expect(validateVariant(found!, "medium")).toBe(true)
    expect(validateVariant(found!, "nope")).toBe(false)
  })

  it("buildCapabilityResult defaults", () => {
    const result = buildCapabilityResult()
    expect(result.tuiAvailable).toBe(true)
    expect(result.modelSelector.canPersist).toBe(false)
    expect(result.transcript.slotAvailable).toBe(false)
  })

  it("resolveEffectiveModel precedence", () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [
        { name: "A", model: "openai/gpt-5-mini" },
        { name: "B" },
        { name: "C", followPrimary: true },
      ],
    })
    expect(resolveEffectiveModel(opts.advisors[0], opts.defaultModel).provenance).toBe("persona-override")
    expect(resolveEffectiveModel(opts.advisors[1], opts.defaultModel).provenance).toBe("advisor-default")
    expect(resolveEffectiveModel(opts.advisors[2], opts.defaultModel).provenance).toBe("follow-primary")
  })
})
