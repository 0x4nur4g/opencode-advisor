import type { PluginContext, ModelV2Info, ProviderV2Info, ModelRef } from "./types.js"

export type Severity = "nit" | "concern" | "blocker"

export type AdvisorResponse =
  | { action: "silence" }
  | { action: "advise"; severity: Severity; note: string; evidence?: string }

// ── Beta API shapes (host-injected, not in the installed package types) ────

export interface SessionHookEvent {
  sessionID: string
  agent: string
  model: { id: string; providerID: string; variant?: string }
  system: unknown[]
  messages: unknown[]
  tools: Record<string, unknown>
}

export interface SessionCreateInput {
  id?: string
  agent?: string
  model?: { id: string; providerID: string; variant?: string }
  location?: { directory: string; workspaceID?: string }
}

export interface SyntheticInput {
  sessionID: string
  text: string
  description?: string
  metadata?: Record<string, unknown>
  resume?: boolean
}

export interface GenerateInput {
  sessionID: string
  prompt: string
}

export interface ToolExecuteContext {
  sessionID: string
  agent: string
  assistantMessageID: string
  toolCallID: string
}

export interface ToolDefinition {
  description: string
  jsonSchema: Record<string, unknown>
  execute: (input: Record<string, unknown>, context: ToolExecuteContext) => Promise<unknown>
}

// ── RuntimePluginContext — typed beta API adapter ──────────────────────────

export interface RuntimePluginContext extends PluginContext {
  session: {
    hook: (name: "context", callback: (event: SessionHookEvent) => void | Promise<void>) => Promise<{ dispose: () => Promise<void> }>
    create: (input?: SessionCreateInput) => Promise<{ id: string; [key: string]: unknown }>
    get: (input: { sessionID: string }) => Promise<unknown>
    generate: (input: GenerateInput) => Promise<{ text: string; [key: string]: unknown }>
    synthetic: (input: SyntheticInput) => Promise<void>
    interrupt: (input: { sessionID: string }) => Promise<void>
  }
  event: {
    subscribe: () => AsyncIterable<{ type: string; [key: string]: unknown }>
  }
  tool: {
    transform: (callback: (draft: ToolTransformDraft) => void | Promise<void>) => Promise<{ dispose: () => Promise<void> }>
  }
}

export interface ToolTransformDraft {
  add: (name: string, tool: ToolDefinition, options?: { group?: string; codemode?: boolean }) => void
}

// ── Catalog snapshot — adapter for transform-only catalog API ──────────────

export interface CatalogSnapshot {
  providers: Map<string, ProviderSnapshot>
  /** Resolve a model ref against the snapshot. Returns the ModelV2Info and
   *  validated variant, or null if the provider/model is unknown. */
  resolve(ref: ModelRef): ResolvedModel | null
}

export interface ProviderSnapshot {
  provider: ProviderV2Info
  models: Map<string, ModelV2Info>
}

export interface ResolvedModel {
  provider: ProviderV2Info
  model: ModelV2Info
  variant?: string
  /** The canonical ModelRef to assign to an agent. */
  ref: ModelRef
}

// ── Host shape validation ──────────────────────────────────────────────────

/**
 * The host OpenCode runtime injects session, event, and tool APIs that the
 * historical V1-line plugin-package types never declared (that devDependency
 * is gone as of 2026-09-17; the local shapes live in `types.ts`). This adapter validates
 * their presence at setup time and surfaces a clear error if they are missing,
 * avoiding the need for a broad `as unknown as` cast at every call site.
 *
 * Design rule: "Implementation must target the installed package types, hide
 * registration behind one adapter, fail compilation on API change, and
 * smoke-test the actual release."
 */
export function ctx(c: PluginContext): RuntimePluginContext {
  // Runtime shape assertions — fail fast with clear messages
  const session = (c as unknown as Record<string, unknown>).session
  if (!session || typeof session !== "object") {
    throw new Error(
      "opencode.advisors: host is missing ctx.session (beta API). " +
      "This plugin requires OpenCode V2 with the session plugin extension. " +
      "Check that your OpenCode version supports the session plugin extension."
    )
  }
  const s = session as Record<string, unknown>
  if (typeof s.hook !== "function") throw new Error("opencode.advisors: host is missing ctx.session.hook")
  if (typeof s.create !== "function") throw new Error("opencode.advisors: host is missing ctx.session.create")
  if (typeof s.get !== "function") throw new Error("opencode.advisors: host is missing ctx.session.get")
  if (typeof s.generate !== "function") throw new Error("opencode.advisors: host is missing ctx.session.generate")
  if (typeof s.synthetic !== "function") throw new Error("opencode.advisors: host is missing ctx.session.synthetic")

  const event = (c as unknown as Record<string, unknown>).event
  if (!event || typeof event !== "object") {
    throw new Error("opencode.advisors: host is missing ctx.event (beta API)")
  }
  const ev = event as Record<string, unknown>
  if (typeof ev.subscribe !== "function") throw new Error("opencode.advisors: host is missing ctx.event.subscribe")

  const tool = (c as unknown as Record<string, unknown>).tool
  if (!tool || typeof tool !== "object") {
    throw new Error("opencode.advisors: host is missing ctx.tool (beta API)")
  }
  const tl = tool as Record<string, unknown>
  if (typeof tl.transform !== "function") throw new Error("opencode.advisors: host is missing ctx.tool.transform")

  return c as unknown as RuntimePluginContext
}

/** Read surface for the host catalog snapshot. */
interface CatalogReadSurface {
  kind: "catalog" | "model"
  transform: (callback: (draft: unknown) => void) => Promise<unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/**
 * Resolve the catalog read surface, newest first: v2.0.4+ `ctx.model` (the
 * split runtime has no `ctx.catalog`; calling `ctx.catalog.transform` there
 * crashed setup), then the legacy `ctx.catalog` (beta line through v2.0.3).
 * Undefined means no known surface — the snapshot stays empty instead of
 * throwing so setup still loads (advisors resolve as no_model).
 */
function resolveCatalogReadSurface(c: PluginContext): CatalogReadSurface | undefined {
  const host = c as unknown as {
    catalog?: { transform?: unknown }
    model?: { transform?: unknown }
  }
  if (host.model && typeof host.model.transform === "function") {
    const transform = host.model.transform as CatalogReadSurface["transform"]
    return { kind: "model", transform: transform.bind(host.model) }
  }
  if (host.catalog && typeof host.catalog.transform === "function") {
    const transform = host.catalog.transform as CatalogReadSurface["transform"]
    return { kind: "catalog", transform: transform.bind(host.catalog) }
  }
  return undefined
}

/**
 * Ingest one `{provider, models}` host provider record. Both catalog surfaces
 * expose the same provider-list shape; malformed records are skipped so a host
 * shape change degrades the snapshot instead of crashing setup.
 */
function ingestProviderRecord(providers: Map<string, ProviderSnapshot>, record: unknown): void {
  try {
    if (!isRecord(record) || !isRecord(record.provider)) return
    const provider = record.provider
    if (typeof provider.id !== "string") return
    const models = new Map<string, ModelV2Info>()
    const rawModels = record.models
    if (rawModels instanceof Map) {
      for (const [modelID, model] of rawModels) {
        models.set(String(modelID), model as ModelV2Info)
      }
    } else if (isRecord(rawModels)) {
      for (const [modelID, model] of Object.entries(rawModels)) {
        models.set(modelID, model as ModelV2Info)
      }
    }
    providers.set(provider.id, {
      provider: { ...(provider as unknown as ProviderV2Info), models } as ProviderV2Info,
      models,
    })
  } catch {
    // Skip the malformed record.
  }
}

/** Read `draft.provider.list()` from a catalog draft; empty on host drift. */
function ingestProviderList(providers: Map<string, ProviderSnapshot>, draft: unknown): void {
  try {
    const providerDraft = isRecord(draft) ? draft.provider : undefined
    if (!isRecord(providerDraft) || typeof providerDraft.list !== "function") return
    for (const record of (providerDraft.list as () => readonly unknown[])()) {
      ingestProviderRecord(providers, record)
    }
  } catch {
    // A malformed catalog draft contributes no providers.
  }
}

/**
 * Snapshot the live catalog via the transform-only API. The historical V1-line
 * promise catalog only exposed `transform`, not a direct `model.get`. This
 * adapter captures the full catalog state inside a transform callback so the
 * caller can resolve models before agent registration.
 *
 * Dual-surface (v2.0.4+ split): `ctx.model.transform` replaces `ctx.catalog`;
 * both surfaces expose the provider namespace as `draft.provider`, so the same
 * read body serves both. Verified on 2.0.5: `ctx.catalog` is undefined.
 *
 * Design rule: "If the installed promise catalog only exposes transform rather
 * than get, implement a transform snapshot adapter instead of inventing APIs."
 */
export async function snapshotCatalog(c: PluginContext): Promise<CatalogSnapshot> {
  const providers = new Map<string, ProviderSnapshot>()

  const surface = resolveCatalogReadSurface(c)
  if (surface) {
    await surface.transform((draft) => ingestProviderList(providers, draft))
  }

  return {
    providers,
    resolve(ref: ModelRef): ResolvedModel | null {
      const ps = providers.get(ref.providerID)
      if (!ps) return null
      const model = ps.models.get(ref.id)
      if (!model) return null

      // Validate variant if specified. Host drift degrades to a skip (null),
      // never a throw through setup.
      const variants = Array.isArray(model.variants) ? model.variants : []
      const request = isRecord(model.request) ? model.request : undefined
      let variant: string | undefined
      if (ref.variant) {
        const found = variants.find((v) => v && v.id === ref.variant)
        if (!found) return null // variant doesn't exist
        variant = ref.variant
      } else {
        // Use the model's default variant (from request)
        variant = typeof request?.variant === "string" ? request.variant : undefined
      }

      return {
        provider: ps.provider,
        model,
        variant,
        ref: { id: model.id, providerID: model.providerID, variant },
      }
    },
  }
}