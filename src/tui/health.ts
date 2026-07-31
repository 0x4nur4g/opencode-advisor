// -- TUI availability indicator ------------------------------------------------
// Compact prompt-right badge showing configured model availability.
// Registered as a slot in the session_prompt_right position.
// ponytail: minimal render - derived from state, no model invocation.

import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { parseOptions } from "../options.js"
import { deriveAdvisorStates, deriveHealthBadge } from "./headless.js"
import type { AdvisorHealthSummary } from "./types.js"

/**
 * Register the model-availability indicator slot in the prompt-right position.
 * Returns a dispose function.
 *
 * The badge shows:
 *  - ++ (all configured models available)
 *  - +- (server health map reports a pause)
 *  - -- (server health map reports failure)
 *  - ?? (one or more models unavailable)
 *
 
 */
export function registerHealthIndicator(
  api: TuiPluginApi,
  options: Record<string, unknown>,
): () => void {
  // The slot registration returns a plugin ID string; we need to track it
  // for cleanup. The api.slots.register returns a string ID.
  const slotID = api.slots.register({
    name: "session_prompt_right",
    mode: "append",
    render: (props: { session_id: string }) => {
      return renderHealthBadge(api, options, props.session_id)
    },
  })

  return () => {
    // ponytail: slots are cleaned up by the plugin lifecycle.
    // If an explicit unregister is needed, the slot ID would be used.
    void slotID
  }
}

// -- Badge render --------------------------------------------------------

function renderHealthBadge(
  api: TuiPluginApi,
  options: Record<string, unknown>,
  _sessionID: string,
): string | null {
  // Guard: state not ready
  if (!api.state.ready) {
    return null
  }

  let parsedOptions
  try {
    parsedOptions = parseOptions(options)
  } catch {
    return null
  }

  // No advisors configured - don't show badge
  if (parsedOptions.advisors.length === 0) {
    return null
  }

  const advisors = deriveAdvisorStates(parsedOptions, api.state)
  const badge = deriveHealthBadge(advisors)

  // No enabled advisors - don't clutter the prompt
  if (badge.totalCount === 0) {
    return null
  }

  return renderBadgeElement(badge)
}

/** Render the smallest slot-compatible badge without a JSX dependency. */
function renderBadgeElement(badge: ReturnType<typeof deriveHealthBadge>): string {
  return `${badgeSymbol(badge.summary)} ${badgeLabel(badge)}`
}

// -- Badge formatting ----------------------------------------------------

function badgeSymbol(summary: AdvisorHealthSummary): string {
  switch (summary) {
    case "active": return "++"
    case "paused": return "+-"
    case "failed": return "--"
    case "disabled": return "xx"
    case "no-model": return "??"
  }
}

function badgeLabel(badge: ReturnType<typeof deriveHealthBadge>): string {
  if (badge.summary === "active") {
    return `${badge.activeCount}/${badge.totalCount}`
  }
  return badge.summary
}

