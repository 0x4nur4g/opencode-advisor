// -- TUI status routes ---------------------------------------------------
// Status and configuration dialog routes for the advisor companion.
// Renders derived advisor state from synchronized TuiState.
// ponytail: minimal host UI - only what the TUI API requires.

import type { TuiPluginApi, TuiRouteDefinition } from "@opencode-ai/plugin/tui"
import { parseOptions } from "../options.js"
import { deriveAdvisorStates, deriveHealthBadge } from "./headless.js"
import type { TuiAdvisorState } from "./types.js"

/**
 * Register advisor status and config routes.
 * Returns a dispose function.
 */
export function registerAdvisorRoutes(
  api: TuiPluginApi,
  options: Record<string, unknown>,
): () => void {
  const routes: TuiRouteDefinition[] = [
    {
      name: "advisor-status",
      render: () => renderStatusPage(api, options),
    },
    {
      name: "advisor-config",
      render: () => renderConfigPage(api, options),
    },
    {
      name: "advisor-model-select",
      render: () => renderModelSelectPage(api, options),
    },
  ]

  return api.route.register(routes)
}

// -- Status page ---------------------------------------------------------

function renderStatusPage(_api: TuiPluginApi, options: Record<string, unknown>): ReturnType<TuiPluginApi["ui"]["DialogAlert"]> {
  let parsedOptions
  try {
    parsedOptions = parseOptions(options)
  } catch (err) {
    return renderErrorCard(_api, "Advisor configuration error", err instanceof Error ? err.message : String(err))
  }

  if (!_api.state.ready) {
    return renderInfoCard(_api, "Advisor Status", "TUI state is not yet ready. Waiting for synchronization...")
  }

  const advisors = deriveAdvisorStates(parsedOptions, _api.state)
  const badge = deriveHealthBadge(advisors)

  return renderStatusCard(_api, badge, advisors)
}

function renderStatusCard(
  api: TuiPluginApi,
  badge: ReturnType<typeof deriveHealthBadge>,
  advisors: TuiAdvisorState[],
): ReturnType<TuiPluginApi["ui"]["DialogAlert"]> {
  const lines = advisors.slice(0, 20).map((advisor) =>
    `${advisor.name}: ${advisor.active ? "active" : "inactive"} | ${advisor.providerLabel || "no provider"} | ${advisor.modelLabel}`,
  )
  return api.ui.DialogAlert({
    title: `Advisor Status (${badge.activeCount}/${badge.totalCount})`,
    message: lines.length > 0 ? [...lines, ...(advisors.length > 20 ? [`... ${advisors.length - 20} more`] : [])].join("\n") : "No advisors configured.",
  })
}

// -- Config page ---------------------------------------------------------

function renderConfigPage(_api: TuiPluginApi, options: Record<string, unknown>): ReturnType<TuiPluginApi["ui"]["DialogAlert"]> {
  let parsedOptions
  try {
    parsedOptions = parseOptions(options)
  } catch (err) {
    return renderErrorCard(_api, "Advisor configuration error", err instanceof Error ? err.message : String(err))
  }

  const defaultModel = parsedOptions.defaultModel
    ? `${parsedOptions.defaultModel.providerID}/${parsedOptions.defaultModel.modelID}${parsedOptions.defaultModel.variant ? "#" + parsedOptions.defaultModel.variant : ""}`
    : "not set"
  const lines = parsedOptions.advisors.map((advisor) => {
    const model = advisor.model
      ? `${advisor.model.providerID}/${advisor.model.modelID}${advisor.model.variant ? "#" + advisor.model.variant : ""}`
      : advisor.followPrimary ? "Follow primary (unsupported)" : "Advisor default"
    return `${advisor.name}: ${advisor.enabled ? "enabled" : "disabled"} | ${model}`
  })
  return _api.ui.DialogAlert({
    title: "Advisor Configuration",
    message: [`Enabled: ${parsedOptions.enabled}`, `Default model: ${defaultModel}`, ...lines].join("\n"),
  })
}

// -- Model select page ---------------------------------------------------

function renderModelSelectPage(_api: TuiPluginApi, options: Record<string, unknown>): ReturnType<TuiPluginApi["ui"]["DialogAlert"]> {
  let parsedOptions
  try {
    parsedOptions = parseOptions(options)
  } catch (err) {
    return renderErrorCard(_api, "Advisor configuration error", err instanceof Error ? err.message : String(err))
  }

  if (!_api.state.ready) {
    return renderInfoCard(_api, "Model Selector", "TUI state is not yet ready.")
  }

  const advisors = deriveAdvisorStates(parsedOptions, _api.state)
  const providers = _api.state.provider

  return _api.ui.DialogAlert({
    title: "Advisor Model Selector",
    message: [
      ...advisors.map((advisor) => `${advisor.name}: ${advisor.modelLabel} (${advisor.effectiveModel.provenance})`),
      `${providers.length} providers available. Use /advisor-model to select; persistence requires manual config.`,
    ].join("\n"),
  })
}

// -- Render helpers (headless - structured output, no JSX) ---------------

function renderErrorCard(api: TuiPluginApi, title: string, message: string): ReturnType<TuiPluginApi["ui"]["DialogAlert"]> {
  return api.ui.DialogAlert({ title, message })
}

function renderInfoCard(api: TuiPluginApi, title: string, message: string): ReturnType<TuiPluginApi["ui"]["DialogAlert"]> {
  return api.ui.DialogAlert({ title, message })
}