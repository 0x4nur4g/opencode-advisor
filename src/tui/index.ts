// -- TUI companion entry point -------------------------------------------
// Optional TUI companion module for the advisor plugin.
// Registered as a TuiPlugin via @opencode-ai/plugin/tui.
//
// Import: import { tui } from "opencode-advisors-v2/tui"
// Usage: The OpenCode TUI loads this automatically when the plugin
//        is configured and the TUI plugin module is detected.
//
// This module provides:
//  - Direct slash/keymap commands for status/navigation/config
//  - Status page with advisor synthetic notices/health/model data
//  - Compact prompt-right availability indicator
//  - Live provider/model/variant selector UI
//
// Limitations (documented in CAPABILITIES.md):
//  - No custom transcript renderer (no per-message slot exposed)
//  - No config persistence (no safe config write API)
//  - No direct command execution callback (static transforms only)
//  - Root-session limitation (advisor sessions are roots, not children)
//
// ponytail: minimal JSX - delegates to headless helpers for all derivation.

import type { TuiPlugin, TuiPluginApi, TuiPluginMeta } from "@opencode-ai/plugin/tui"
import type { PluginOptions } from "@opencode-ai/plugin"
import { parseOptions } from "../options.js"
import { checkCapabilities } from "./headless.js"
import { registerAdvisorCommands } from "./commands.js"
import { registerAdvisorRoutes } from "./status.js"
import { registerHealthIndicator } from "./health.js"

/**
 * TUI plugin entry point.
 *
 * Called by the OpenCode TUI when the plugin is loaded.
 * Registers keymap commands, routes, and slot-based UI.
 */
const tuiPlugin: TuiPlugin = async (
  api: TuiPluginApi,
  options: PluginOptions | undefined,
  _meta: TuiPluginMeta,
): Promise<void> => {
  const rawOptions = (options ?? {}) as Record<string, unknown>

  // Check what capabilities are available
  const capabilities = checkCapabilities(api)
  if (!capabilities.tuiAvailable) {
    console.warn("[opencode.advisors] TUI companion: TUI API not available, skipping registration")
    return
  }

  // Validate options early - don't register UI for invalid config
  let parsedOptions
  try {
    parsedOptions = parseOptions(rawOptions)
  } catch (err) {
    api.ui.toast({ variant: "error", title: "Advisor configuration error", message: err instanceof Error ? err.message : String(err) })
    return
  }

  // Skip registration if not enabled or no advisors
  if (!parsedOptions.enabled || parsedOptions.advisors.length === 0) {
    return
  }

  const disposers: (() => void)[] = []

  // -- Register keymap commands --
  if (api.keymap) {
    const cmdDispose = registerAdvisorCommands(api, rawOptions)
    disposers.push(cmdDispose)
  }

  // -- Register status/config routes --
  if (api.route) {
    const routeDispose = registerAdvisorRoutes(api, rawOptions)
    disposers.push(routeDispose)
  }

  // -- Register availability indicator slot --
  if (capabilities.health.slotAvailable) {
    const healthDispose = registerHealthIndicator(api, rawOptions)
    disposers.push(healthDispose)
  }

  // -- Cleanup on lifecycle dispose --
  api.lifecycle.onDispose(() => {
    for (const d of disposers) {
      try { d() } catch { /* ignore */ }
    }
  })

  // Log capability summary
  console.log(
    "[opencode.advisors] TUI companion registered: " +
    `commands=${capabilities.status.registered ? "yes" : "no"} ` +
    `routes=${capabilities.status.derivable ? "yes" : "no"} ` +
    `availability=${capabilities.health.slotAvailable ? "yes" : "no"} ` +
    `model-selector=${capabilities.modelSelector.catalogAvailable ? "yes" : "no"} ` +
    `transcript=${capabilities.transcript.slotAvailable ? "yes" : "no(fallback:${capabilities.transcript.fallback})"}`,
  )
}

// -- Exports -------------------------------------------------------------

/** TUI plugin module (conforms to TuiPluginModule). */
export const tui = tuiPlugin

/** Re-export headless helpers for external consumers. */
export {
  deriveAdvisorStates,
  deriveHealthBadge,
  deriveModelCatalog,
  buildModelRef,
  parseSelectionFromRef,
  findModelInCatalog,
  validateVariant,
  checkCapabilities,
  buildCapabilityResult,
} from "./headless.js"

export type {
  TuiAdvisorState,
  TuiHealthBadge,
  AdvisorHealthSummary,
  TuiProviderEntry,
  TuiModelEntry,
  TuiVariantEntry,
  TuiModelSelection,
  TuiExplicitModelSelection,
  TuiDefaultModelSelection,
  TuiCapabilityResult,
} from "./types.js"

export { showModelSelector, resolveModelSelection } from "./model-selector.js"