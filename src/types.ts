/**
 * Hand-written, runtime-free type slices of the OpenCode host contracts.
 *
 * Server surface: written for the v2.0.5 runtime-verified shape — `ctx.model`
 * and `ctx.provider` are the split catalog surfaces and `ctx.catalog` is gone
 * (opencode 2.0.4+). The session /
 * event extension APIs are host-injected and were never typed for our
 * import specifiers in the published packages.
 *
 * Only members this repository actually consumes are declared; host-injected
 * records stay loose (`unknown` / index signatures). These are independent lite
 * declarations, not copies of any package `.d.ts`.
 */

// ── Plugin registration (server) ───────────────────────────────────────────

export type PluginOptions = Readonly<Record<string, unknown>>

export interface Plugin {
  readonly id: string
  readonly setup: (context: PluginContext) => Promise<unknown> | void
}

// ── Model / provider catalog data ──────────────────────────────────────────

/** Canonical model reference assigned to an agent (`provider/model#variant`). */
export interface ModelRef {
  id: string
  providerID: string
  variant?: string
}

export interface GenerateTextModelInput {
  id: string
  providerID: string
  variant?: string
}

export interface GenerateTextInput {
  prompt: string
  model?: GenerateTextModelInput | null
}

export interface GenerateTextOptions {
  signal?: AbortSignal
}

export interface GenerateTextApiLite {
  text?: (input: GenerateTextInput, options?: GenerateTextOptions) => Promise<{ text: string }>
}

/** Model record as read from the host catalog snapshot. */
export interface ModelV2Info {
  id: string
  providerID: string
  variants?: ReadonlyArray<{ id: string; [key: string]: unknown }>
  request?: { variant?: string; [key: string]: unknown }
  [key: string]: unknown
}

/** Provider record as read from the host catalog snapshot. */
export interface ProviderV2Info {
  id: string
  name?: string
  /** Host records carry models as a Map or a plain record; both are handled. */
  models?: Map<string, ModelV2Info> | Record<string, ModelV2Info>
  [key: string]: unknown
}

// ── Host-injected extension surfaces ───────────────────────────────────────

interface TransformRegistrationLite {
  dispose: () => Promise<void>
}

/** Agent record handed to `ctx.agent.transform` update callbacks. */
export interface AgentRecordLite {
  description?: string
  mode?: string
  hidden?: boolean
  system?: string
  model?: ModelRef
  permissions?: ReadonlyArray<{ action: string; resource: string; effect: string }>
  [key: string]: unknown
}

export interface AgentDraftLite {
  update(id: string, update: (agent: AgentRecordLite) => void): void
}

/** Command registration draft handed to `ctx.command.transform` callbacks (add-callback form). */
export interface CommandDraftLite {
  add(command: {
    name: string
    description: string
    execute: (context: { sessionID?: string }) => void | Promise<void>
  }): void
}

/** Session extension surface (host-injected beta line; typed adapter in context.ts). */
export interface SessionApiLite {
  hook(name: string, callback: (event: unknown) => void | Promise<void>): Promise<TransformRegistrationLite>
  create?(input?: unknown): Promise<{ id: string; [key: string]: unknown }>
  get(input: { sessionID: string }): Promise<unknown>
  remove?(input: { sessionID: string }): Promise<unknown>
  generate?(input: { sessionID: string; prompt: string }): Promise<{ text: string; [key: string]: unknown }>
  synthetic(input: {
    sessionID: string
    text: string
    description?: string
    metadata?: Record<string, unknown>
    /** Explicit host delivery mode; queue = FIFO promotion, steer = boundary steering. */
    delivery?: "steer" | "queue"
    resume?: boolean
  }): Promise<unknown>
  /** Re-bind a persisted session's model when config changes across restarts. */
  switchModel?(input: { sessionID: string; model: { id: string; providerID: string; variant?: string } }): Promise<unknown>
  /** Interrupt a running session's execution. Resolves `{ interrupted }` on
   *  hosts that report the outcome (true = preempted, false = idle no-op
   *  race); nothing is assumed about the return value. */
  interrupt(input: { sessionID: string }): Promise<{ interrupted?: boolean } | void>
}

/** Event subscription surface (host-injected; typed adapter in context.ts).
 *  Session-event payload fields may arrive wrapped under `event.data`; the
 *  runtime normalizes both that shape and the legacy top-level shape. */
export interface EventApiLite {
  subscribe(): AsyncIterable<{ type: string; [key: string]: unknown }>
}

/** Transform-only catalog read surface: `ctx.model` (2.0.4+) and legacy `ctx.catalog`. */
export interface TransformSurfaceLite {
  transform(callback: (draft: unknown) => void): Promise<unknown>
  reload?(): Promise<void>
}

/** Split provider surface (2.0.4+): provider records live here. */
export interface ProviderTransformLite {
  transform(callback: (draft: unknown) => void): Promise<unknown>
  list?(): Promise<readonly unknown[]>
  get?(providerID: string): Promise<unknown>
  reload?(): Promise<void>
}

/** Server setup context as the host injects it. */
export interface PluginContext {
  readonly options: Readonly<Record<string, unknown>>
  readonly agent: {
    transform(callback: (draft: AgentDraftLite) => void | Promise<void>): Promise<TransformRegistrationLite>
    reload?(): Promise<void>
  }
  readonly command: {
    transform(callback: (draft: CommandDraftLite) => void | Promise<void>): Promise<TransformRegistrationLite>
    reload?(): Promise<void>
  }
  /** Legacy single-catalog surface (beta line through v2.0.3); gone on 2.0.4+. */
  readonly catalog?: TransformSurfaceLite
  /** v2.0.4+ split model surface: the transform draft IS the model namespace. */
  readonly model?: TransformSurfaceLite
  /** v2.0.4+ split provider surface. */
  readonly provider?: ProviderTransformLite
  /** Host-injected session extension; presence validated in `ctx()` (context.ts). */
  readonly session?: SessionApiLite
  /** Host-injected event subscription; presence validated in `ctx()` (context.ts). */
  readonly event?: EventApiLite
  readonly experimental?: { generate?: GenerateTextApiLite }
  readonly generate?: GenerateTextApiLite
}
