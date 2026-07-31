// -- TUI companion types --------------------------------------------------
// Types for the optional TUI companion module. These are capability-result
// types that document what the TUI can observe and derive from synchronized
// TuiState, separate from the server plugin's runtime state.

import type { EffectiveModel } from "../options.js"

// -- Derived advisor state (from TuiState + config) ----------------------

/** An advisor's observable state derived from synchronized TUI state. */
export interface TuiAdvisorState {
  name: string
  slug: string
  enabled: boolean
  effectiveModel: EffectiveModel
  /** Human-readable model label (e.g., "Claude Sonnet 4.5 #medium"). */
  modelLabel: string
  /** Provider display name from the catalog (e.g., "Anthropic"). */
  providerLabel: string
  /** Provider ID from the catalog (e.g., "anthropic"). */
  providerID: string
  /** Whether the effective model is resolvable from the live provider catalog. */
  modelResolvable: boolean
  /** Whether the advisor is currently active (enabled + model resolvable). */
  active: boolean
}

// -- Availability indicator types ----------------------------------------------

export type AdvisorHealthSummary = "active" | "paused" | "failed" | "disabled" | "no-model"

export interface TuiHealthBadge {
  /** Overall roster availability. */
  summary: AdvisorHealthSummary
  /** Active advisor count. */
  activeCount: number
  /** Total enabled advisor count. */
  totalCount: number
  /** Per-advisor availability breakdown. */
  advisors: { name: string; slug: string; health: AdvisorHealthSummary }[]
}

// -- Model selector types ------------------------------------------------

export interface TuiProviderEntry {
  id: string
  name: string
  models: TuiModelEntry[]
}

export interface TuiModelEntry {
  id: string
  name: string
  variants: TuiVariantEntry[]
  /** Context window size from catalog (when available). */
  contextWindow?: number
  /** Pricing info from catalog (when available). */
  pricing?: { input: string; output: string }
}

export interface TuiVariantEntry {
  id: string
  label: string
}

export interface TuiExplicitModelSelection {
  mode: "explicit"
  providerID: string
  modelID: string
  variant?: string
  ref: string
}

export interface TuiDefaultModelSelection {
  mode: "default"
  ref: null
}

/** Canonical result from the picker, including the explicit default action. */
export type TuiModelSelection = TuiExplicitModelSelection | TuiDefaultModelSelection

// -- Capability result types ---------------------------------------------

/** What the TUI companion can observe and derive from synchronized state. */
export interface TuiCapabilityResult {
  /** Whether the TUI plugin API is available and stable. */
  tuiAvailable: boolean
  /** Status page: routes, keymaps, and derived state. */
  status: {
    /** Whether a status page route is registered. */
    registered: boolean
    /** Whether advisor state can be derived from TuiState. */
    derivable: boolean
  }
  /** Availability indicator: prompt-right slot. */
  health: {
    /** Whether the session_prompt_right slot is available for the badge. */
    slotAvailable: boolean
    /** Whether model availability can be derived from state alone. */
    derivable: boolean
  }
  /** Model selector: provider/model/variant picker. */
  modelSelector: {
    /** Whether the provider catalog is available from TuiState. */
    catalogAvailable: boolean
    /** Whether a selection dialog can be shown. */
    dialogAvailable: boolean
    /** Whether the selection can be persisted (false - no safe config write API). */
    canPersist: boolean
  }
  /** Transcript rendering: custom message cards. */
  transcript: {
    /** Whether a per-message renderer slot exists (false - not exposed). */
    slotAvailable: boolean
    /** Fallback: synthetic notices render as standard Notice cards. */
    fallback: "synthetic-notice"
  }
  /** Root-session limitation. */
  limitations: {
    /** Advisor sessions are roots, not children (no parentID in plugin API). */
    rootSessionsOnly: boolean
    /** No session delete/remove in plugin API. */
    noSessionCleanup: boolean
    /** No direct command execution callback (static transforms only). */
    staticCommandsOnly: boolean
    /** generate() returns text only, no usage/cost. */
    noExactUsage: boolean
  }
}

/**
 * Build the capability result from the current TUI API state.
 * Called by the headless module to report what's available.
 */
export function buildCapabilityResult(): TuiCapabilityResult {
  return {
    tuiAvailable: true,
    status: { registered: false, derivable: true },
    health: { slotAvailable: true, derivable: true },
    modelSelector: {
      catalogAvailable: true,
      dialogAvailable: true,
      canPersist: false,
    },
    transcript: { slotAvailable: false, fallback: "synthetic-notice" },
    limitations: {
      rootSessionsOnly: true,
      noSessionCleanup: true,
      staticCommandsOnly: true,
      noExactUsage: true,
    },
  }
}