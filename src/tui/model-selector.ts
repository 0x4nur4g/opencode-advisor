// -- TUI model selector --------------------------------------------------
// Live provider/model/variant selector UI backed by TuiState.provider.
// Returns canonical provider/model#variant values but does not claim
// persistence (no safe config write/apply API exists in the plugin).
//
// ponytail: uses api.ui.DialogSelect for the picker flow.
// Headless mode: exports selection helpers for external consumers.

import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { parseOptions } from "../options.js"
import { deriveModelCatalog, findModelInCatalog, validateVariant, buildModelRef } from "./headless.js"
import type { TuiModelSelection, TuiExplicitModelSelection, TuiProviderEntry, TuiModelEntry } from "./types.js"

/**
 * Show the model selector dialog for a specific advisor.
 * This is a multi-step flow: pick provider -> pick model -> pick variant.
 *
 * The result is returned as a canonical ref string, but the caller
 * MUST NOT claim persistence - the TUI plugin API has no safe config
 * write method. The consumer must store the selection externally
 * (e.g., in api.kv for the session, or instruct the user to update
 * their config manually).
 */
export function showModelSelector(
  api: TuiPluginApi,
  options: Record<string, unknown>,
  advisorSlug: string,
  onSelect: (selection: TuiModelSelection) => void,
): void {
  if (!api.state.ready) {
    api.ui.toast({ variant: "warning", message: "Provider catalog not available" })
    return
  }

  let parsedOptions
  try {
    parsedOptions = parseOptions(options)
  } catch {
    api.ui.toast({ variant: "error", message: "Invalid advisor options" })
    return
  }

  const advisor = parsedOptions.advisors.find((a) => a.slug === advisorSlug)
  if (!advisor) {
    api.ui.toast({ variant: "error", message: `Advisor "${advisorSlug}" not found` })
    return
  }

  const catalog = deriveModelCatalog(api.state)

  // Step 1: Pick a provider
  showProviderPicker(api, catalog, (provider) => {
    if (!provider) {
      const selection: TuiModelSelection = { mode: "default", ref: null }
      onSelect(selection)
      api.ui.toast({ variant: "warning", message: `Use the advisor default for ${advisor.name}. Update config manually to persist this change.` })
      return
    }

    // Step 2: Pick a model from that provider
    showModelPicker(api, provider, (model) => {
      // Step 3: Pick a variant (or skip if none)
      const variantCount = model.variants.length
      if (variantCount > 0) {
        showVariantPicker(api, model, (variant) => {
          const selection: TuiModelSelection = {
            mode: "explicit",
            providerID: provider.id,
            modelID: model.id,
            variant: variant?.id,
            ref: buildModelRef({
              providerID: provider.id,
              modelID: model.id,
              variant: variant?.id,
            }),
          }
          onSelect(selection)

          // Warn that persistence is not available
          api.ui.toast({
            variant: "warning",
            title: "Model selected",
            message: `Selected ${selection.ref} for ${advisor.name}. Update your config manually to persist this change.`,
            duration: 8000,
          })
        })
      } else {
        // No variants - skip step 3
        const selection: TuiModelSelection = {
          providerID: provider.id,
          mode: "explicit",
          modelID: model.id,
          ref: `${provider.id}/${model.id}`,
        }
        onSelect(selection)
        api.ui.toast({
          variant: "warning",
          title: "Model selected",
          message: `Selected ${selection.ref} for ${advisor.name}. Update your config manually to persist this change.`,
          duration: 8000,
        })
      }
    })
  })
}

// -- Picker steps --------------------------------------------------------

function showProviderPicker(
  api: TuiPluginApi,
  catalog: TuiProviderEntry[],
  onSelect: (provider: TuiProviderEntry | null) => void,
): void {
  api.ui.dialog.replace(() => {
    return api.ui.DialogSelect({
      title: "Select Provider",
      placeholder: "Search providers...",
      options: [{
        title: "Use advisor default",
        value: null,
        description: "Remove the persona override",
      }, ...catalog.map((p) => ({
        title: p.name,
        value: p,
        description: `${p.models.length} model(s) available`,
      }))],
      onSelect: (option) => {
        onSelect((option.value as TuiProviderEntry | null) ?? null)
      },
    })
  })
}

function showModelPicker(
  api: TuiPluginApi,
  provider: TuiProviderEntry,
  onSelect: (model: TuiModelEntry) => void,
): void {
  api.ui.dialog.replace(() => {
    return api.ui.DialogSelect({
      title: `Select Model - ${provider.name}`,
      placeholder: "Search models...",
      options: provider.models.map((m) => {
        const footerParts: string[] = []
        if (m.contextWindow) footerParts.push(`${(m.contextWindow / 1000).toFixed(0)}K ctx`)
        if (m.variants.length > 0) footerParts.push(`${m.variants.length} variant(s)`)
        return {
          title: m.name,
          value: m,
          description: m.id,
          footer: footerParts.join(" | "),
        }
      }),
      onSelect: (option) => {
        if (option.value) onSelect(option.value as TuiModelEntry)
      },
    })
  })
}

function showVariantPicker(
  api: TuiPluginApi,
  model: TuiModelEntry,
  onSelect: (variant: { id: string; label: string } | undefined) => void,
): void {
  const options = [
    {
      title: "Default variant",
      value: undefined,
      description: "Use the provider's default variant",
    },
    ...model.variants.map((v) => ({
      title: v.label,
      value: v,
      description: `Variant: ${v.id}`,
    })),
  ]

  api.ui.dialog.replace(() => {
    return api.ui.DialogSelect({
      title: `Select Variant - ${model.name}`,
      placeholder: "Select variant...",
      options: options.map((o) => ({
        title: o.title,
        value: o.value,
        description: o.description,
      })),
      onSelect: (option) => {
        onSelect(option.value as { id: string; label: string } | undefined)
      },
    })
  })
}

// -- Headless selection helpers ------------------------------------------

/**
 * Resolve a canonical model ref against the live catalog.
 * Returns the selection with display metadata if resolvable, null otherwise.
 */
export function resolveModelSelection(
  catalog: TuiProviderEntry[],
  ref: string,
): (TuiExplicitModelSelection & { modelName: string; providerName: string }) | null {
  try {
    const parsed = parseOptions({ defaultModel: ref } as Record<string, unknown>)
    const modelRef = parsed.defaultModel
    if (!modelRef) return null

    const model = findModelInCatalog(catalog, modelRef)
    const provider = catalog.find((p) => p.id === modelRef.providerID)

    if (!model || !provider) return null

    if (modelRef.variant && !validateVariant(model, modelRef.variant)) return null

    return {
      providerID: modelRef.providerID,
      mode: "explicit",
      modelID: modelRef.modelID,
      variant: modelRef.variant,
      ref: buildModelRef({
        providerID: modelRef.providerID,
        modelID: modelRef.modelID,
        variant: modelRef.variant,
      }),
      modelName: model.name,
      providerName: provider.name,
    }
  } catch {
    return null
  }
}