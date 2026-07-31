import type { PluginContext } from "@opencode-ai/plugin/v2/promise"
import type { ModelV2Info, ProviderV2Info, ModelRef } from "@opencode-ai/sdk/v2/types"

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
 * The host OpenCode runtime injects session, event, and tool APIs that are not
 * yet declared in the @opencode-ai/plugin 1.18.4 types. This adapter validates
 * their presence at setup time and surfaces a clear error if they are missing,
 * avoiding the need for a broad `as unknown as` cast at every call site.
 *
 * SPEC §7.1: "Implementation must target the installed package types, hide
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
      "Check that your OpenCode version matches the pinned commit in SPEC.md §0."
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

/**
 * Snapshot the live catalog via the transform-only API. The installed
 * @opencode-ai/plugin 1.18.4 promise catalog only exposes `transform`, not a
 * direct `model.get`. This adapter captures the full catalog state inside a
 * transform callback so the caller can resolve models before agent registration.
 *
 * SPEC §8.3: "If the installed promise catalog only exposes transform rather
 * than get, implement a transform snapshot adapter instead of inventing APIs."
 */
export async function snapshotCatalog(c: PluginContext): Promise<CatalogSnapshot> {
  const providers = new Map<string, ProviderSnapshot>()

  await c.catalog.transform((draft) => {
    for (const record of draft.provider.list()) {
      const models = new Map<string, ModelV2Info>()
      for (const [modelID, model] of record.models) {
        models.set(modelID, model)
      }
      providers.set(record.provider.id, {
        provider: { ...record.provider },
        models,
      })
    }
  })

  return {
    providers,
    resolve(ref: ModelRef): ResolvedModel | null {
      const ps = providers.get(ref.providerID)
      if (!ps) return null
      const model = ps.models.get(ref.id)
      if (!model) return null

      // Validate variant if specified
      let variant: string | undefined
      if (ref.variant) {
        const found = model.variants.find((v) => v.id === ref.variant)
        if (!found) return null // variant doesn't exist
        variant = ref.variant
      } else {
        // Use the model's default variant (from request)
        variant = model.request.variant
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