// -- TUI keymap commands -------------------------------------------------
// Direct slash/keymap commands for advisor status, navigation, and config
// views. These operate on synchronized TuiState without invoking a model
// or fabricating server mutations. Registered as a keymap layer.

import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { parseOptions } from "../options.js"
import { deriveAdvisorStates, deriveHealthBadge } from "./headless.js"
import { showModelSelector } from "./model-selector.js"

/**
 * Register advisor keymap commands on the TUI API.
 *
 * Commands:
 *  - advisor.status - show status page
 *  - advisor.configure - show config view (if navigable)
 *  - advisor.health - show model availability detail
 *
 * These are read-only: they read from api.state and api.kv, never
 * call generate() or mutate server state.
 */
export function registerAdvisorCommands(
  api: TuiPluginApi,
  options: Record<string, unknown>,
): () => void {
  const disposers: (() => void)[] = []

  // -- Command layer --
  const layerDispose = api.keymap.registerLayer({
    commands: [
      {
        title: "Advisor: Status",
        value: "advisor.status",
        description: "Show advisor status - personas and resolved models",
        category: "Advisor",
        suggested: true,
        slash: { name: "advisor-status" },
        onSelect: () => {
          api.route.navigate("advisor-status")
        },
      },
      {
        title: "Advisor: Configure",
        value: "advisor.configure",
        description: "View advisor configuration",
        category: "Advisor",
        suggested: true,
        slash: { name: "advisor-config" },
        onSelect: () => {
          api.route.navigate("advisor-config")
        },
      },
      {
        title: "Advisor: Availability",
        value: "advisor.health",
        description: "Show advisor model availability",
        category: "Advisor",
        suggested: false,
        slash: { name: "advisor-health" },
        onSelect: () => {
          // Show as a dialog since availability is a quick view
          showAvailabilityDialog(api, options)
        },
      },
      {
        title: "Advisor: Select Model",
        value: "advisor.select-model",
        description: "Select provider/model/variant for an advisor",
        category: "Advisor",
        suggested: false,
        slash: { name: "advisor-model" },
        onSelect: () => {
          showAdvisorModelDialog(api, options)
        },
      },
    ],
    bindings: [],
  })
  if (layerDispose) disposers.push(layerDispose)

  return () => {
    for (const d of disposers) d()
  }
}

// -- Availability dialog (inline, no JSX route needed) -------------------------

function showAvailabilityDialog(
  api: TuiPluginApi,
  options: Record<string, unknown>,
): void {
  let parsedOptions
  try {
    parsedOptions = parseOptions(options)
  } catch {
    api.ui.toast({ variant: "warning", message: "Advisor options invalid - check plugin config" })
    return
  }

  if (!api.state.ready) {
    api.ui.toast({ variant: "warning", message: "TUI state not ready" })
    return
  }

  const advisors = deriveAdvisorStates(parsedOptions, api.state)
  const badge = deriveHealthBadge(advisors)

  const message = [
    `Advisors: ${badge.activeCount}/${badge.totalCount} available`,
    `Availability: ${badge.summary}`,
    "",
    ...badge.advisors.map((a) => `  ${a.name}: ${a.health}`),
  ].join("\n")

  api.ui.toast({
    variant: badge.summary === "active" ? "success" : badge.summary === "failed" ? "error" : "warning",
    title: "Advisor Availability",
    message,
    duration: 5000,
  })
}

function showAdvisorModelDialog(
  api: TuiPluginApi,
  options: Record<string, unknown>,
): void {
  let parsedOptions
  try {
    parsedOptions = parseOptions(options)
  } catch {
    api.ui.toast({ variant: "warning", message: "Advisor options invalid; check plugin config" })
    return
  }

  const advisors = parsedOptions.advisors.filter((advisor) => advisor.enabled)
  if (advisors.length === 0) {
    api.ui.toast({ variant: "warning", message: "No enabled advisors are configured" })
    return
  }

  api.ui.dialog.replace(() => api.ui.DialogSelect({
    title: "Select Advisor",
    placeholder: "Search advisors...",
    options: advisors.map((advisor) => ({
      title: advisor.name,
      value: advisor.slug,
      description: advisor.slug,
    })),
    onSelect: (option) => {
      if (typeof option.value !== "string") return
      showModelSelector(api, options, option.value, () => {})
    },
  }))
}
