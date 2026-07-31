// -- TUI headless helpers -------------------------------------------------
// Pure functions that derive advisor state, health, and model metadata
// from synchronized TuiState. No JSX dependency - usable by any consumer.

import type { TuiState, TuiPluginApi } from "@opencode-ai/plugin/tui"
import type { ParsedOptions, ParsedModelRef } from "../options.js"
import { resolveEffectiveModel, parseModelRef } from "../options.js"
import type {
  TuiAdvisorState,
  TuiHealthBadge,
  AdvisorHealthSummary,
  TuiProviderEntry,
  TuiModelEntry,
  TuiVariantEntry,
  TuiExplicitModelSelection,
  TuiCapabilityResult,
} from "./types.js"
import { buildCapabilityResult } from "./types.js"

// Re-export capability result builder
export { buildCapabilityResult }
export type { TuiCapabilityResult }

// -- Advisor state derivation --------------------------------------------

/**
 * Derive advisor states from parsed options and live TuiState.
 * Resolves model labels, provider names, and resolvability against the
 * live provider catalog.
 */
export function deriveAdvisorStates(
  options: ParsedOptions,
  state: TuiState,
): TuiAdvisorState[] {
  const providers = state.provider
  const providerMap = new Map<string, string>() // providerID -> display name
  for (const p of providers) {
    providerMap.set(p.id, p.name ?? p.id)
  }

  const modelMap = new Map<string, { name: string; providerID: string; variants: Set<string> }>()
  for (const p of providers) {
    for (const [modelID, model] of Object.entries(p.models ?? {})) {
      modelMap.set(`${p.id}/${modelID}`, {
        name: model.name ?? modelID,
        providerID: p.id,
        variants: new Set(Object.keys(model.variants ?? {})),
      })
    }
  }

  return options.advisors.map((advisor) => {
    const effective = resolveEffectiveModel(advisor, options.defaultModel)
    const modelLabel = modelLabelFromRef(effective.ref, modelMap)
    const providerID = effective.ref?.providerID ?? ""
    const providerLabel = providerMap.get(providerID) ?? providerID
    const modelInfo = effective.ref ? modelMap.get(`${effective.ref.providerID}/${effective.ref.modelID}`) : undefined
    const modelResolvable = Boolean(
      effective.ref &&
      modelInfo &&
      (!effective.ref.variant || modelInfo.variants.has(effective.ref.variant)),
    )
    const active = advisor.enabled && modelResolvable

    return {
      name: advisor.name,
      slug: advisor.slug,
      enabled: advisor.enabled,
      effectiveModel: effective,
      modelLabel,
      providerLabel,
      providerID,
      modelResolvable,
      active,
    }
  })
}

// -- Availability badge derivation ---------------------------------------------

/**
 * Derive a compact availability badge from advisor states.
 * Summarizes configured-model availability and optional server health.
 * ponytail: purely derived from state - no server-plugin health machine needed.
 */
export function deriveHealthBadge(
  advisors: TuiAdvisorState[],
  serverHealth?: Map<string, "ready" | "running" | "retrying" | "quota_exhausted" | "halted" | "disabled">,
): TuiHealthBadge {
  const enabled = advisors.filter((a) => a.enabled)
  const active = enabled.filter((a) => a.active)

  const perAdvisor: TuiHealthBadge["advisors"] = enabled.map((a) => {
    const serverState = serverHealth?.get(a.slug)
    let health: AdvisorHealthSummary
    if (!a.active) {
      health = a.modelResolvable ? "disabled" : "no-model"
    } else if (serverState === "quota_exhausted" || serverState === "retrying") {
      health = "paused"
    } else if (serverState === "halted") {
      health = "failed"
    } else if (serverState === "disabled") {
      health = "disabled"
    } else {
      health = "active"
    }
    return { name: a.name, slug: a.slug, health }
  })

  let summary: AdvisorHealthSummary
  if (enabled.length === 0) {
    summary = "disabled"
  } else if (active.length === 0) {
    summary = "no-model"
  } else if (perAdvisor.some((a) => a.health === "failed")) {
    summary = "failed"
  } else if (perAdvisor.some((a) => a.health === "paused")) {
    summary = "paused"
  } else {
    summary = "active"
  }

  return {
    summary,
    activeCount: active.length,
    totalCount: enabled.length,
    advisors: perAdvisor,
  }
}

// -- Model catalog derivation --------------------------------------------

/**
 * Derive the provider/model/variant catalog from TuiState.
 * Returns structured entries suitable for a picker UI.
 */
export function deriveModelCatalog(state: TuiState): TuiProviderEntry[] {
  const providers = state.provider
  return providers.map((p) => ({
    id: p.id,
    name: p.name ?? p.id,
    models: Object.entries(p.models ?? {}).map(([modelID, model]) => {
      const variantEntries = model.variants
        ? Object.entries(model.variants).map(([variantID, variantObj]) => ({
            id: variantID,
            label: typeof (variantObj as Record<string, unknown>)?.name === "string" ? String((variantObj as Record<string, unknown>).name) : variantID,
          }))
        : []
      return {
        id: modelID,
        name: model.name ?? modelID,
        variants: variantEntries,
        contextWindow: model.limit?.context,
        pricing: model.cost
          ? { input: String(model.cost.input), output: String(model.cost.output) }
          : undefined,
      }
    }),
  }))
}

// -- Model selection helpers ---------------------------------------------

/**
 * Build a canonical ref string from a selection.
 */
export function buildModelRef(selection: Pick<TuiExplicitModelSelection, "providerID" | "modelID" | "variant">): string {
  if (selection.variant) {
    return `${selection.providerID}/${selection.modelID}#${selection.variant}`
  }
  return `${selection.providerID}/${selection.modelID}`
}

/**
 * Parse a canonical ref string into a TuiModelSelection.
 */
export function parseSelectionFromRef(ref: string): TuiExplicitModelSelection | null {
  try {
    const parsed = parseModelRef(ref)
    if (!parsed) return null
    return {
      mode: "explicit",
      providerID: parsed.providerID,
      modelID: parsed.modelID,
      variant: parsed.variant,
      ref: buildModelRef({
        providerID: parsed.providerID,
        modelID: parsed.modelID,
        variant: parsed.variant,
      }),
    }
  } catch {
    return null
  }
}

/**
 * Find a model entry in the catalog for a given ref.
 */
export function findModelInCatalog(
  catalog: TuiProviderEntry[],
  ref: ParsedModelRef,
): TuiModelEntry | undefined {
  const provider = catalog.find((p) => p.id === ref.providerID)
  if (!provider) return undefined
  return provider.models.find((m) => m.id === ref.modelID)
}

/**
 * Validate a variant exists on a model entry.
 */
export function validateVariant(
  model: TuiModelEntry,
  variant?: string,
): boolean {
  if (!variant) return true // no variant spec means use default
  return model.variants.some((v) => v.id === variant)
}

// -- Internal helpers ----------------------------------------------------

function modelLabelFromRef(
  ref: ParsedModelRef | undefined,
  modelMap: Map<string, { name: string; providerID: string; variants: Set<string> }>,
): string {
  if (!ref) return "Not configured"
  const key = `${ref.providerID}/${ref.modelID}`
  const info = modelMap.get(key)
  const base = info?.name ?? ref.modelID
  if (ref.variant) return `${base} #${ref.variant}`
  return base
}

// -- Capability gate -----------------------------------------------------

/**
 * Check whether the TUI companion can operate with the given API.
 * Returns a structured capability result. The headless module always
 * returns the full capability matrix; the TUI plugin uses this to
 * decide what to register.
 */
export function checkCapabilities(api: TuiPluginApi): TuiCapabilityResult {
  const result = buildCapabilityResult()
  result.tuiAvailable = Boolean(api.state && api.lifecycle && api.ui)
  result.status.registered = typeof api.keymap?.registerLayer === "function"
  result.status.derivable = Boolean(api.state)
  result.health.slotAvailable = typeof api.slots?.register === "function"
  result.modelSelector.catalogAvailable = Boolean(api.state)
  result.modelSelector.dialogAvailable = typeof api.ui?.DialogSelect === "function"

  return result
}