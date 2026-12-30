import { createHash } from "node:crypto"
import type { Severity } from "./context.js"
import { SKEPTIC_INSTRUCTIONS } from "./prompts.js"

export interface AdvisorOptions {
  name: string
  enabled?: boolean
  model?: string
  followPrimary?: boolean
  /** Opt-in network tools (websearch/webfetch) for this advisor. Default false. */
  network?: boolean
  instructions?: string
  /** Optional per-advisor minimum severity; inherits `delivery.minSeverity` when omitted. */
  minSeverity?: Severity
}

export interface ReviewOptions {
  mode?: "async" | "sync"
  maxParallel?: number
  timeoutMs?: number
  maxInputChars?: number
  syncBacklog?: "off" | 1 | 3 | 5
}

export interface DeliveryOptions {
  immuneTurns?: number
  wakeOnTerminalBlocker?: boolean
  /** Hard-interrupt a RUNNING primary on a blocker note, then wake it with the note. Default false (opt-in); explicit true opts in. */
  hardInterruptBlockers?: boolean
  /** Pre-delivery severity floor: notes below this are suppressed (emit nothing, no interrupt/cooldown). Default "concern". */
  minSeverity?: Severity
}

export interface GuidanceOptions {
  discoverWatchdog?: boolean
  ompPaths?: boolean
}

export interface LoggingOptions {
  level?: "error" | "warn" | "info" | "debug"
  retainUpdates?: number
}

export interface AdvisorPluginOptions {
  defaultModel?: string
  enabled?: boolean
  advisors?: AdvisorOptions[]
  review?: ReviewOptions
  delivery?: DeliveryOptions
  guidance?: GuidanceOptions
  logging?: LoggingOptions
}

export interface ParsedModelRef {
  providerID: string
  modelID: string
  variant?: string
}

export interface ParsedAdvisor {
  name: string
  slug: string
  enabled: boolean
  model?: ParsedModelRef
  followPrimary: boolean
  network: boolean
  instructions?: string
  minSeverity?: Severity
  builtin?: boolean
}

export interface ParsedOptions {
  enabled: boolean
  defaultModel?: ParsedModelRef
  advisors: ParsedAdvisor[]
  review: {
    mode: "async" | "sync"
    maxParallel: number
    timeoutMs: number
    maxInputChars: number
    syncBacklog: "off" | 1 | 3 | 5
  }
  delivery: {
    immuneTurns: number
    wakeOnTerminalBlocker: boolean
    hardInterruptBlockers: boolean
    minSeverity: Severity
  }
  guidance: {
    discoverWatchdog: boolean
    ompPaths: boolean
  }
  logging: {
    level: "error" | "warn" | "info" | "debug"
    retainUpdates: number
  }
}

// ── Effective model / provenance ──────────────────────────────────────

export type ModelProvenance = "persona-override" | "advisor-default" | "follow-primary" | "no-model"

export interface EffectiveModel {
  ref?: ParsedModelRef
  provenance: ModelProvenance
}

/**
 * Resolve the effective model for a single advisor.
 *
 * Precedence: followPrimary > per-advisor model > plugin defaultModel > no_model.
 * Runtime is responsible for catalog resolution; this returns the parsed ref
 * and provenance without contacting the model catalog.
 */
export function resolveEffectiveModel(
  advisor: ParsedAdvisor,
  defaultModel?: ParsedModelRef,
): EffectiveModel {
  if (advisor.followPrimary) return { provenance: "follow-primary" }
  if (advisor.model) return { ref: advisor.model, provenance: "persona-override" }
  if (defaultModel) return { ref: defaultModel, provenance: "advisor-default" }
  return { provenance: "no-model" }
}

// ── Severity helpers ──────────────────────────────────────────────────

const SEVERITY_RANK: Record<Severity, number> = { nit: 0, concern: 1, blocker: 2 }

export function severityRank(s: Severity): number {
  return SEVERITY_RANK[s]
}

// ── Slug and ID helpers ───────────────────────────────────────────────

export function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
}

export function deterministicSessionID(
  directory: string,
  workspaceID: string | undefined,
  pluginID: string,
  slug: string,
): string {
  const input = `${directory}\0${workspaceID ?? ""}\0${pluginID}\0${slug}`
  const hash = createHash("sha256").update(input).digest("hex").slice(0, 32)
  return `ses_advisor_${hash}`
}

export function advisorAgentID(slug: string): string {
  return `advisor/${slug}`
}

// ── Model ref parsing ─────────────────────────────────────────────────

/**
 * Parse a canonical `provider/model#variant` string.
 * Returns `undefined` for paths that cannot be parsed; throws on
 * whitespace, empty, hash-only, and path-only malformed refs.
 */
export function parseModelRef(ref: string): ParsedModelRef | undefined {
  const trimmed = ref.trim()
  if (trimmed === "") {
    throw new Error(`Model ref is empty or whitespace-only`)
  }
  if (trimmed !== ref) {
    throw new Error(`Model ref "${ref}" has leading/trailing whitespace`)
  }

  const hashIdx = trimmed.indexOf("#")
  const variant = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : undefined
  const base = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed

  if (base === "") {
    throw new Error(`Model ref "${ref}" is hash-only (missing provider/model)`)
  }

  const slashIdx = base.indexOf("/")
  if (slashIdx < 0) {
    throw new Error(`Model ref "${ref}" missing provider/model separator "/"`)
  }

  const providerID = base.slice(0, slashIdx)
  const modelID = base.slice(slashIdx + 1)

  if (!providerID) {
    throw new Error(`Model ref "${ref}" has empty provider`)
  }
  if (!modelID) {
    throw new Error(`Model ref "${ref}" has empty model`)
  }
  if (providerID.includes("/")) {
    throw new Error(`Model ref "${ref}" has an extra "/" in provider`)
  }
  if (modelID.includes("/")) {
    throw new Error(`Model ref "${ref}" has an extra "/" in model`)
  }

  // Reject whitespace inside any part
  if (/\s/.test(providerID)) {
    throw new Error(`Model ref "${ref}" has whitespace in provider`)
  }
  if (/\s/.test(modelID)) {
    throw new Error(`Model ref "${ref}" has whitespace in model`)
  }
  if (variant !== undefined) {
    if (variant === "" || /^\s*$/.test(variant)) {
      throw new Error(`Model ref "${ref}" has empty variant after "#"`)
    }
    if (/\s/.test(variant)) {
      throw new Error(`Model ref "${ref}" has whitespace in variant`)
    }
  }

  return { providerID, modelID, variant: variant || undefined }
}

// ── Known-key sets for deep validation ────────────────────────────────

const KNOWN_KEYS = new Set([
  "defaultModel", "enabled", "advisors", "review", "delivery", "guidance", "logging",
])

const KNOWN_REVIEW_KEYS = new Set(["mode", "maxParallel", "timeoutMs", "maxInputChars", "syncBacklog"])
const KNOWN_DELIVERY_KEYS = new Set(["immuneTurns", "wakeOnTerminalBlocker", "hardInterruptBlockers", "minSeverity"])
const KNOWN_GUIDANCE_KEYS = new Set(["discoverWatchdog", "ompPaths"])
const KNOWN_LOGGING_KEYS = new Set(["level", "retainUpdates"])
const KNOWN_ADVISOR_KEYS = new Set(["name", "enabled", "model", "followPrimary", "network", "instructions", "minSeverity"])

function checkKeys(obj: Record<string, unknown>, known: Set<string>, path: string): string | undefined {
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) return `Unknown key "${key}" at ${path}`
  }
  return undefined
}

// ── Strict integer validation (reject, never clamp) ───────────────────

function requireInt(val: unknown, path: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || !Number.isInteger(val)) {
    throw new Error(`${path} must be an integer`)
  }
  return val
}

function requireIntRange(val: unknown, min: number, max: number, path: string): number {
  const n = requireInt(val, path)
  if (n < min || n > max) {
    throw new Error(`${path} must be ${min}..${max}`)
  }
  return n
}

function requireSeverity(val: unknown, path: string): Severity {
  if (val !== "nit" && val !== "concern" && val !== "blocker") {
    throw new Error(`${path} must be "nit", "concern", or "blocker"`)
  }
  return val
}

function requireBool(val: unknown, path: string): boolean {
  if (typeof val !== "boolean") {
    throw new Error(`${path} must be a boolean`)
  }
  return val
}

/**
 * Built-in advisor registered when the `advisors` option key is omitted and
 * the plugin is enabled. An explicit `advisors` array (including an empty
 * one) always replaces the default entirely — never merged.
 */
const BUILTIN_ADVISOR: ParsedAdvisor = {
  name: "Skeptic",
  slug: "skeptic",
  enabled: true,
  followPrimary: false,
  network: false,
  builtin: true,
  instructions: SKEPTIC_INSTRUCTIONS
}

// ── Main parse ────────────────────────────────────────────────────────

/**
 * Parse and validate raw plugin options.
 *
 * - Rejects unknown keys at every nesting level with a path-specific error.
 * - Rejects out-of-range numeric values rather than silently clamping.
 * - Does NOT load a sidecar config file — the plugin is disabled unless
 *   `enabled: true` is present in the OpenCode config.
 */
export function parseOptions(raw: Readonly<Record<string, unknown>>): ParsedOptions {
  // Disabled unless enabled: true.
  // No implicit activation from a sidecar config file.
  const options = raw as Record<string, unknown>

  const err = checkKeys(options, KNOWN_KEYS, "options")
  if (err) throw new Error(err)

  // ── enabled ──────────────────────────────────────────────────────
  if (options.enabled !== undefined) {
    requireBool(options.enabled, "options.enabled")
  }
  const enabled = options.enabled === true

  // ── defaultModel ─────────────────────────────────────────────────
  if (options.defaultModel !== undefined && typeof options.defaultModel !== "string") {
    throw new Error("options.defaultModel must be a string")
  }
  const defaultModelRaw = typeof options.defaultModel === "string" ? options.defaultModel : undefined
  if (defaultModelRaw !== undefined && defaultModelRaw.trim() === "") {
    throw new Error("options.defaultModel must not be empty")
  }
  // parseModelRef throws on malformed refs; no need for a separate undefined check
  const defaultModel = defaultModelRaw ? parseModelRef(defaultModelRaw) : undefined

  // ── review ───────────────────────────────────────────────────────
  if (options.review !== undefined) {
    if (typeof options.review !== "object" || options.review === null || Array.isArray(options.review)) {
      throw new Error("options.review must be an object")
    }
  }
  const reviewRaw = (options.review ?? {}) as Record<string, unknown>
  const reviewErr = checkKeys(reviewRaw, KNOWN_REVIEW_KEYS, "options.review")
  if (reviewErr) throw new Error(reviewErr)

  if (reviewRaw.mode !== undefined) {
    if (typeof reviewRaw.mode !== "string" || (reviewRaw.mode !== "async" && reviewRaw.mode !== "sync")) {
      throw new Error('options.review.mode must be "async" or "sync"')
    }
  }
  let maxParallel = 3
  if (reviewRaw.maxParallel !== undefined) {
    maxParallel = requireIntRange(reviewRaw.maxParallel, 1, 8, "options.review.maxParallel")
  }
  let timeoutMs = 30000
  if (reviewRaw.timeoutMs !== undefined) {
    timeoutMs = requireIntRange(reviewRaw.timeoutMs, 1000, 120000, "options.review.timeoutMs")
  }
  let maxInputChars = 30000
  if (reviewRaw.maxInputChars !== undefined) {
    maxInputChars = requireIntRange(reviewRaw.maxInputChars, 1000, 200000, "options.review.maxInputChars")
  }
  const syncBacklog = reviewRaw.syncBacklog !== undefined ? reviewRaw.syncBacklog : "off"
  if (syncBacklog !== "off" && syncBacklog !== 1 && syncBacklog !== 3 && syncBacklog !== 5) {
    throw new Error('options.review.syncBacklog must be "off", 1, 3, or 5')
  }
  if (typeof syncBacklog === "number" && (syncBacklog as number) !== 1 && (syncBacklog as number) !== 3 && (syncBacklog as number) !== 5) {
    throw new Error('options.review.syncBacklog must be "off", 1, 3, or 5')
  }

  // ── delivery ─────────────────────────────────────────────────────
  if (options.delivery !== undefined) {
    if (typeof options.delivery !== "object" || options.delivery === null || Array.isArray(options.delivery)) {
      throw new Error("options.delivery must be an object")
    }
  }
  const deliveryRaw = (options.delivery ?? {}) as Record<string, unknown>
  const deliveryErr = checkKeys(deliveryRaw, KNOWN_DELIVERY_KEYS, "options.delivery")
  if (deliveryErr) throw new Error(deliveryErr)

  let immuneTurns = 3
  if (deliveryRaw.immuneTurns !== undefined) {
    immuneTurns = requireIntRange(deliveryRaw.immuneTurns, 0, 20, "options.delivery.immuneTurns")
  }
  let wakeOnTerminalBlocker = true
  if (deliveryRaw.wakeOnTerminalBlocker !== undefined) {
    wakeOnTerminalBlocker = requireBool(deliveryRaw.wakeOnTerminalBlocker, "options.delivery.wakeOnTerminalBlocker")
  }
  // Blocker interruption is opt-in (experimental): the host documents no
  // AbortSignal/deadline or cancellation guarantee for `ctx.session.interrupt`,
  // so a default-on interrupt could stall review processing indefinitely;
  // explicit true opts in.
  let hardInterruptBlockers = false
  if (deliveryRaw.hardInterruptBlockers !== undefined) {
    hardInterruptBlockers = requireBool(deliveryRaw.hardInterruptBlockers, "options.delivery.hardInterruptBlockers")
  }
  let minSeverity: Severity = "concern"
  if (deliveryRaw.minSeverity !== undefined) {
    minSeverity = requireSeverity(deliveryRaw.minSeverity, "options.delivery.minSeverity")
  }

  // ── guidance ─────────────────────────────────────────────────────
  if (options.guidance !== undefined) {
    if (typeof options.guidance !== "object" || options.guidance === null || Array.isArray(options.guidance)) {
      throw new Error("options.guidance must be an object")
    }
  }
  const guidanceRaw = (options.guidance ?? {}) as Record<string, unknown>
  const guidanceErr = checkKeys(guidanceRaw, KNOWN_GUIDANCE_KEYS, "options.guidance")
  if (guidanceErr) throw new Error(guidanceErr)

  let discoverWatchdog = true
  if (guidanceRaw.discoverWatchdog !== undefined) {
    discoverWatchdog = requireBool(guidanceRaw.discoverWatchdog, "options.guidance.discoverWatchdog")
  }
  let ompPaths = false
  if (guidanceRaw.ompPaths !== undefined) {
    ompPaths = requireBool(guidanceRaw.ompPaths, "options.guidance.ompPaths")
  }

  // ── logging ──────────────────────────────────────────────────────
  if (options.logging !== undefined) {
    if (typeof options.logging !== "object" || options.logging === null || Array.isArray(options.logging)) {
      throw new Error("options.logging must be an object")
    }
  }
  const loggingRaw = (options.logging ?? {}) as Record<string, unknown>
  const loggingErr = checkKeys(loggingRaw, KNOWN_LOGGING_KEYS, "options.logging")
  if (loggingErr) throw new Error(loggingErr)

  const LEVELS = new Set(["error", "warn", "info", "debug"])
  let level: "error" | "warn" | "info" | "debug" = "warn"
  if (loggingRaw.level !== undefined) {
    if (typeof loggingRaw.level !== "string" || !LEVELS.has(loggingRaw.level)) {
      throw new Error('options.logging.level must be "error", "warn", "info", or "debug"')
    }
    level = loggingRaw.level as "error" | "warn" | "info" | "debug"
  }
  let retainUpdates = 100
  if (loggingRaw.retainUpdates !== undefined) {
    retainUpdates = requireIntRange(loggingRaw.retainUpdates, 0, 1000, "options.logging.retainUpdates")
  }

  // ── advisors ─────────────────────────────────────────────────────
  const advisorsRaw = (options.advisors ?? []) as unknown[]
  if (!Array.isArray(advisorsRaw)) throw new Error("options.advisors must be an array")

  const seenSlugs = new Set<string>()
  const advisors: ParsedAdvisor[] = []

  for (let i = 0; i < advisorsRaw.length; i++) {
    const a = advisorsRaw[i] as Record<string, unknown>
    if (typeof a !== "object" || a === null) throw new Error(`options.advisors[${i}] must be an object`)
    const aErr = checkKeys(a, KNOWN_ADVISOR_KEYS, `options.advisors[${i}]`)
    if (aErr) throw new Error(aErr)

    const name = a.name
    if (typeof name !== "string" || name.trim() === "") {
      throw new Error(`options.advisors[${i}].name must be a non-empty string`)
    }
    const slug = slugify(name)
    if (slug === "") throw new Error(`options.advisors[${i}].name produces empty slug`)
    if (seenSlugs.has(slug)) throw new Error(`Duplicate advisor slug "${slug}" at options.advisors[${i}]`)
    seenSlugs.add(slug)

    let aEnabled = true
    if (a.enabled !== undefined) {
      aEnabled = requireBool(a.enabled, `options.advisors[${i}].enabled`)
    }

    let aModel: ParsedModelRef | undefined
    if (a.model !== undefined) {
      if (typeof a.model !== "string") {
        throw new Error(`options.advisors[${i}].model must be a string`)
      }
      // parseModelRef throws on malformed refs; no need for a separate undefined check
      aModel = parseModelRef(a.model)
    }

    let followPrimary = false
    if (a.followPrimary !== undefined) {
      followPrimary = requireBool(a.followPrimary, `options.advisors[${i}].followPrimary`)
    }

    let network = false
    if (a.network !== undefined) {
      network = requireBool(a.network, `options.advisors[${i}].network`)
    }

    if (followPrimary && aModel) {
      throw new Error(`options.advisors[${i}]: model and followPrimary are mutually exclusive`)
    }

    let instructions: string | undefined
    if (a.instructions !== undefined) {
      if (typeof a.instructions !== "string") {
        throw new Error(`options.advisors[${i}].instructions must be a string`)
      }
      instructions = a.instructions
    }

    let aMinSeverity: Severity | undefined
    if (a.minSeverity !== undefined) {
      aMinSeverity = requireSeverity(a.minSeverity, `options.advisors[${i}].minSeverity`)
    }

    advisors.push({ name: name.trim(), slug, enabled: aEnabled, model: aModel, followPrimary, network, instructions, minSeverity: aMinSeverity })
  }

  // ── built-in default advisor ─────────────────────────────────────
  // Omitted `advisors` key + enabled plugin → one built-in advisor so the
  // plugin is useful without user-defined personas. An explicit `advisors`
  // array (including an empty one) replaces the default entirely — never
  // merged. Explicit `[]` stays a deliberate no-op.
  if (enabled && options.advisors === undefined) {
    advisors.push({ ...BUILTIN_ADVISOR })
  }

  return {
    enabled,
    defaultModel,
    advisors,
    review: {
      mode: reviewRaw.mode === "sync" ? "sync" : "async",
      maxParallel,
      timeoutMs,
      maxInputChars,
      syncBacklog: syncBacklog as "off" | 1 | 3 | 5,
    },
    delivery: { immuneTurns, wakeOnTerminalBlocker, hardInterruptBlockers, minSeverity },
    guidance: { discoverWatchdog, ompPaths },
    logging: { level, retainUpdates },
  }
}