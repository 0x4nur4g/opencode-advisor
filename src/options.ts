import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Severity } from "./context.js"

export interface AdvisorOptions {
  name: string
  enabled?: boolean
  model?: string
  followPrimary?: boolean
  instructions?: string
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
  hardInterruptBlockers?: boolean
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
  instructions?: string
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

const SEVERITY_RANK: Record<Severity, number> = { nit: 0, concern: 1, blocker: 2 }

export function severityRank(s: Severity): number {
  return SEVERITY_RANK[s]
}

export function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
}

export function parseModelRef(ref: string): ParsedModelRef | undefined {
  const hashIdx = ref.indexOf("#")
  const variant = hashIdx >= 0 ? ref.slice(hashIdx + 1) : undefined
  const base = hashIdx >= 0 ? ref.slice(0, hashIdx) : ref
  const slashIdx = base.indexOf("/")
  if (slashIdx < 0) return undefined
  const providerID = base.slice(0, slashIdx)
  const modelID = base.slice(slashIdx + 1)
  if (!providerID || !modelID) return undefined
  return { providerID, modelID, variant: variant || undefined }
}

const KNOWN_KEYS = new Set([
  "defaultModel", "enabled", "advisors", "review", "delivery", "guidance", "logging",
])

const KNOWN_REVIEW_KEYS = new Set(["mode", "maxParallel", "timeoutMs", "maxInputChars", "syncBacklog"])
const KNOWN_DELIVERY_KEYS = new Set(["immuneTurns", "wakeOnTerminalBlocker", "hardInterruptBlockers"])
const KNOWN_GUIDANCE_KEYS = new Set(["discoverWatchdog", "ompPaths"])
const KNOWN_LOGGING_KEYS = new Set(["level", "retainUpdates"])
const KNOWN_ADVISOR_KEYS = new Set(["name", "enabled", "model", "followPrimary", "instructions"])

function checkKeys(obj: Record<string, unknown>, known: Set<string>, path: string): string | undefined {
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) return `Unknown key "${key}" at ${path}`
  }
  return undefined
}

function loadAdvisorsJson(): Record<string, unknown> | null {
  const paths = [
    join(homedir(), ".config", "opencode", "advisors.json"),
  ]
  for (const p of paths) {
    try {
      const content = readFileSync(p, "utf-8")
      return JSON.parse(content)
    } catch {
      // File doesn't exist or unreadable — skip
    }
  }
  return null
}

export function parseOptions(raw: Readonly<Record<string, unknown>>): ParsedOptions {
  let options = raw as Record<string, unknown>

  if (Object.keys(options).length === 0) {
    const fallback = loadAdvisorsJson()
    if (fallback) {
      const advisors = (fallback.advisors as unknown[]) ?? []
      const mapped = advisors.map((a) => {
        const obj = a as Record<string, unknown>
        return {
          name: obj.name as string,
          enabled: obj.enabled !== false,
          model: typeof obj.model === "string" ? obj.model : undefined,
          instructions: (obj.persona as string) ?? (obj.instructions as string),
        }
      })
      options = {
        enabled: true,
        defaultModel: (fallback.defaultModel as string) ?? "bifrost/cerebras/gemma-4-31b",
        advisors: mapped,
      }
    }
  }

  const err = checkKeys(options, KNOWN_KEYS, "options")
  if (err) throw new Error(err)

  const enabled = options.enabled === true
  const defaultModelRaw = typeof options.defaultModel === "string" ? options.defaultModel : undefined
  const defaultModel = defaultModelRaw ? parseModelRef(defaultModelRaw) : undefined

  const reviewRaw = (options.review ?? {}) as Record<string, unknown>
  const reviewErr = checkKeys(reviewRaw, KNOWN_REVIEW_KEYS, "options.review")
  if (reviewErr) throw new Error(reviewErr)

  const deliveryRaw = (options.delivery ?? {}) as Record<string, unknown>
  const deliveryErr = checkKeys(deliveryRaw, KNOWN_DELIVERY_KEYS, "options.delivery")
  if (deliveryErr) throw new Error(deliveryErr)

  const guidanceRaw = (options.guidance ?? {}) as Record<string, unknown>
  const guidanceErr = checkKeys(guidanceRaw, KNOWN_GUIDANCE_KEYS, "options.guidance")
  if (guidanceErr) throw new Error(guidanceErr)

  const loggingRaw = (options.logging ?? {}) as Record<string, unknown>
  const loggingErr = checkKeys(loggingRaw, KNOWN_LOGGING_KEYS, "options.logging")
  if (loggingErr) throw new Error(loggingErr)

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
    if (typeof name !== "string" || name.trim() === "") throw new Error(`options.advisors[${i}].name must be a non-empty string`)
    const slug = slugify(name)
    if (slug === "") throw new Error(`options.advisors[${i}].name produces empty slug`)
    if (seenSlugs.has(slug)) throw new Error(`Duplicate advisor slug "${slug}" at options.advisors[${i}]`)
    seenSlugs.add(slug)

    const aEnabled = a.enabled !== false
    const aModel = typeof a.model === "string" ? parseModelRef(a.model) : undefined
    if (a.model && !aModel) throw new Error(`Invalid model ref "${a.model}" at options.advisors[${i}].model`)
    const followPrimary = a.followPrimary === true

    if (followPrimary && aModel) throw new Error(`options.advisors[${i}]: model and followPrimary are mutually exclusive`)

    const instructions = typeof a.instructions === "string" ? a.instructions : undefined

    advisors.push({ name: name.trim(), slug, enabled: aEnabled, model: aModel, followPrimary, instructions })
  }

  const maxParallel = clampInt(reviewRaw.maxParallel, 1, 8, 3)
  const timeoutMs = clampInt(reviewRaw.timeoutMs, 1000, 120000, 30000)
  const maxInputChars = clampInt(reviewRaw.maxInputChars, 1000, 200000, 30000)
  const syncBacklog = reviewRaw.syncBacklog ?? "off"
  if (syncBacklog !== "off" && syncBacklog !== 1 && syncBacklog !== 3 && syncBacklog !== 5) {
    throw new Error('options.review.syncBacklog must be "off", 1, 3, or 5')
  }

  const immuneTurns = clampInt(deliveryRaw.immuneTurns, 0, 20, 3)
  const wakeOnTerminalBlocker = deliveryRaw.wakeOnTerminalBlocker !== false
  const hardInterruptBlockers = deliveryRaw.hardInterruptBlockers === true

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
    delivery: { immuneTurns, wakeOnTerminalBlocker, hardInterruptBlockers },
    guidance: {
      discoverWatchdog: guidanceRaw.discoverWatchdog !== false,
      ompPaths: guidanceRaw.ompPaths === true,
    },
    logging: {
      level: (loggingRaw.level as "error" | "warn" | "info" | "debug") ?? "warn",
      retainUpdates: clampInt(loggingRaw.retainUpdates, 0, 1000, 100),
    },
  }
}

function clampInt(val: unknown, min: number, max: number, def: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return def
  return Math.max(min, Math.min(max, Math.floor(val)))
}

export function deterministicSessionID(directory: string, workspaceID: string | undefined, pluginID: string, slug: string): string {
  const input = `${directory}\0${workspaceID ?? ""}\0${pluginID}\0${slug}`
  const hash = createHash("sha256").update(input).digest("hex").slice(0, 32)
  return `ses_advisor_${hash}`
}

export function advisorAgentID(slug: string): string {
  return `advisor/${slug}`
}
