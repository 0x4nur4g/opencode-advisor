import type {
  PluginContext,
  ModelV2Info,
  ProviderV2Info,
  ModelRef,
  GenerateTextInput,
  GenerateTextOptions,
} from "./types.js"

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
  parentID?: string
  title?: string
  agent?: string
  model?: { id: string; providerID: string; variant?: string }
  location?: { directory: string; workspaceID?: string }
}

export interface SyntheticInput {
  sessionID: string
  text: string
  description?: string
  metadata?: Record<string, unknown>
  /** Explicit host delivery mode; queue = FIFO promotion, steer = boundary steering. */
  delivery?: "steer" | "queue"
  resume?: boolean
}

export interface GenerateInput {
  sessionID: string
  prompt: string
}

export type SessionlessTextGenerator = (
  input: GenerateTextInput,
  options?: GenerateTextOptions,
) => Promise<{ text: string }>

export function resolveSessionlessTextGenerator(
  raw: Pick<PluginContext, "experimental" | "generate">,
): SessionlessTextGenerator | undefined {
  const experimentalGenerate = raw.experimental?.generate
  if (typeof experimentalGenerate?.text === "function") {
    return (input, options) => experimentalGenerate.text!(input, options)
  }
  const legacyGenerate = raw.generate
  if (typeof legacyGenerate?.text === "function") {
    return (input, options) => legacyGenerate.text!(input, options)
  }
  return undefined
}

// ── RuntimePluginContext — typed beta API adapter ──────────────────────────

export interface RuntimePluginContext extends PluginContext {
  experimental?: PluginContext["experimental"]
  generate?: PluginContext["generate"]
  session: {
    hook: (name: "context", callback: (event: SessionHookEvent) => void | Promise<void>) => Promise<{ dispose: () => Promise<void> }>
    create?: (input?: SessionCreateInput) => Promise<{ id: string; [key: string]: unknown }>
    get: (input: { sessionID: string }) => Promise<unknown>
    remove?: (input: { sessionID: string }) => Promise<unknown>
    generate?: (input: GenerateInput) => Promise<{ text: string; [key: string]: unknown }>
    synthetic: (input: SyntheticInput) => Promise<void>
    interrupt: (input: { sessionID: string }) => Promise<{ interrupted?: boolean } | void>
    switchModel?: (input: { sessionID: string; model: { id: string; providerID: string; variant?: string } }) => Promise<unknown>
  }
  event: {
    subscribe: () => AsyncIterable<{ type: string; [key: string]: unknown }>
  }
}

// ── Catalog snapshot — adapter for transform-only catalog API ──────────────

export interface CatalogSnapshot {
  providers: Map<string, ProviderSnapshot>
  /** Resolve a model ref against the snapshot. Returns the ModelV2Info and
   *  validated variant, or null if the provider/model is unknown. */
  resolve(ref: ModelRef): ResolvedModel | null
}

export interface SnapshotWaitOptions {
  waitMs?: number
  retryMs?: number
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
 * The host OpenCode runtime injects session and event APIs that the
 * historical V1-line plugin-package types never declared (that devDependency
 * is gone as of 2026-09-17; the local shapes live in `types.ts`). This adapter validates
 * their presence at setup time and surfaces a clear error if they are missing,
 * avoiding the need for a broad `as unknown as` cast at every call site.
 *
 * Design rule: "Implementation must target the installed package types, hide
 * registration behind one adapter, fail compilation on API change, and
 * smoke-test the actual release."
 */
export function ctx(raw: PluginContext): RuntimePluginContext {
  // Runtime shape assertions — fail fast with clear messages
  const session = (raw as unknown as Record<string, unknown>).session
  if (!session || typeof session !== "object") {
    throw new Error(
      "opencode.advisors: host is missing ctx.session (beta API). " +
      "This plugin requires OpenCode V2 with the session plugin extension. " +
      "Check that your OpenCode version supports the session plugin extension."
    )
  }
  const s = session as Record<string, unknown>
  if (typeof s.hook !== "function") throw new Error("opencode.advisors: host is missing ctx.session.hook")
  if (typeof s.get !== "function") throw new Error("opencode.advisors: host is missing ctx.session.get")
  if (typeof s.synthetic !== "function") throw new Error("opencode.advisors: host is missing ctx.session.synthetic")

  const event = (raw as unknown as Record<string, unknown>).event
  if (!event || typeof event !== "object") {
    throw new Error("opencode.advisors: host is missing ctx.event (beta API)")
  }
  const ev = event as Record<string, unknown>
  if (typeof ev.subscribe !== "function") throw new Error("opencode.advisors: host is missing ctx.event.subscribe")

  if (
    !resolveSessionlessTextGenerator(raw)
    && (typeof s.create !== "function" || typeof s.generate !== "function")
  ) {
    throw new Error(
      "opencode.advisors: host is missing generation capability; provide " +
      "ctx.experimental.generate.text (or ctx.generate.text), or both " +
      "ctx.session.create and ctx.session.generate",
    )
  }

  return raw as RuntimePluginContext
}

/** Read surface for the host catalog snapshot. */
interface CatalogReadSurface {
  kind: "catalog" | "model"
  transform: (callback: (draft: unknown) => void) => Promise<unknown>
  /** Present when the host exposes a reload trigger; reload re-fires transforms. */
  reload?: () => Promise<void>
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
    catalog?: { transform?: unknown; reload?: unknown }
    model?: { transform?: unknown; reload?: unknown }
  }
  if (host.model && typeof host.model.transform === "function") {
    const transform = host.model.transform as CatalogReadSurface["transform"]
    const reload =
      typeof host.model.reload === "function"
        ? (host.model.reload as () => Promise<void>).bind(host.model)
        : undefined
    return { kind: "model", transform: transform.bind(host.model), reload }
  }
  if (host.catalog && typeof host.catalog.transform === "function") {
    const transform = host.catalog.transform as CatalogReadSurface["transform"]
    const reload =
      typeof host.catalog.reload === "function"
        ? (host.catalog.reload as () => Promise<void>).bind(host.catalog)
        : undefined
    return { kind: "catalog", transform: transform.bind(host.catalog), reload }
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

/** Bounded, exit-early wait on the satisfied promise. Uses the global
 *  setTimeout — no module imports (the static zero-dep gate allowlists
 *  relative + builtins). An optional abort signal wakes the wait
 *  immediately so teardown never blocks on a pending deadline. */
export async function raceResolved(
  satisfied: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const aborter =
    signal === undefined
      ? undefined
      : new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve()
            return
          }
          signal.addEventListener("abort", () => resolve(), { once: true })
        })
  try {
    await Promise.race([
      satisfied,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
      ...(aborter !== undefined ? [aborter] : []),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Dispose a transform registration; the contract returns { dispose }, any
 *  other shape is treated as disposable-free. Best-effort, never throws. */
async function disposeRegistration(registration: unknown): Promise<void> {
  const dispose = (registration as { dispose?: unknown } | undefined | null)?.dispose
  if (typeof dispose !== "function") return
  try {
    await (dispose as () => Promise<void> | void)()
  } catch {
    // Disposal is best-effort.
  }
}

/** Build a CatalogSnapshot over a live provider map. The `resolve` closure
 *  reads the map at call time, so snapshots returned by `watchCatalog`
 *  reflect late fires while one-shot `snapshotCatalog` readers see the
 *  frozen post-wait state. */
function makeSnapshot(providers: Map<string, ProviderSnapshot>): CatalogSnapshot {
  return {
    providers,
    resolve(ref: ModelRef): ResolvedModel | null {
      const entry = findSnapshotEntry(providers, ref)
      if (entry === null) return null
      return {
        provider: entry.provider,
        model: entry.model,
        variant: entry.variant,
        ref: { id: entry.model.id, providerID: entry.model.providerID, variant: entry.variant },
      }
    },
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
 * When `refs` are supplied, the snapshot additionally completes them through
 * direct, capability-checked draft reads (`get(providerID, modelID)`, then a
 * provider-record fallback) and waits briefly for deferred or replayed
 * transform fires: some hosts under-report the provider list (config-defined
 * providers absent) or defer the first callback fire until after `transform()`
 * resolves. The wait is bounded and exit-early; a genuinely missing model
 * still resolves null. Without refs the call behaves exactly as the historical
 * single-shot snapshot.
 *
 * Design rule: "If the installed promise catalog only exposes transform rather
 * than get, implement a transform snapshot adapter instead of inventing APIs."
 */

/** Bounded setup-time wait for deferred transform fires (exit-early). */
const DEFAULT_SNAPSHOT_WAIT_MS = 2500

/** Bounded direct-lookup retry window when the one-shot snapshot cannot
 *  resolve configured refs (late-populated / discovery-added models). */
const DEFAULT_SNAPSHOT_RETRY_MS = 20000
const SNAPSHOT_RETRY_BACKOFF_MS = [50, 100, 200, 400, 800]

export async function snapshotCatalog(
  c: PluginContext,
  refs?: readonly ModelRef[],
  opts?: SnapshotWaitOptions,
): Promise<CatalogSnapshot> {
  const providers = new Map<string, ProviderSnapshot>()
  // Only refs that must resolve engage the completion fallback and the wait;
  // the dump-only path (no refs) stays a single one-shot transform read.
  const wanted = refs !== undefined && refs.length > 0 ? refs : undefined

  const surface = resolveCatalogReadSurface(c)
  if (surface) {
    let signalSatisfied!: () => void
    const satisfied = new Promise<void>((resolve) => {
      signalSatisfied = resolve
    })
    const allSatisfied = (): boolean =>
      wanted === undefined || wanted.every((ref) => findSnapshotEntry(providers, ref) !== null)

    // The callback may fire many times (host replays); every fire re-runs
    // ingest + completion into the same closure map, and satisfaction is
    // re-checked each fire so late population resolves the pending wait.
    const work = (draft: unknown) => {
      try {
        ingestProviderList(providers, draft)
        if (wanted !== undefined) completeRefsFromDraft(providers, draft, wanted)
      } finally {
        try {
          if (allSatisfied()) signalSatisfied()
        } catch {
          // Satisfaction evaluation must never throw out of the callback.
        }
      }
    }

    // Registrations created here are all disposed before returning —
    // repeated (hot-reloaded) setups must not accumulate them.
    const registrations: unknown[] = []
    try {
      registrations.push(await surface.transform(work))

      if (wanted !== undefined && !allSatisfied()) {
        // Deferred transforms: the first fire may happen after transform()
        // resolves. Reload re-fires transforms when the host exposes it.
        try {
          await surface.reload?.()
        } catch {
          // Reload is best-effort.
        }
        const waitMs = opts?.waitMs ?? DEFAULT_SNAPSHOT_WAIT_MS
        await raceResolved(satisfied, waitMs)

        // Direct-lookup fallback: when the provider-list snapshot cannot
        // resolve configured refs (config-defined providers are omitted
        // from draft.provider.list(); discovery-added models can land after
        // setup), re-register the transform so each fresh fire re-runs the
        // direct model reads in completeRefsFromDraft against the host's
        // CURRENT catalog state. Bounded by an absolute deadline with
        // backoff; exits the moment every ref resolves.
        if (!allSatisfied()) {
          const deadlineMs = opts?.retryMs ?? DEFAULT_SNAPSHOT_RETRY_MS
          const start = Date.now()
          let attempt = 0
          while (!allSatisfied() && Date.now() - start < deadlineMs) {
            const remaining = deadlineMs - (Date.now() - start)
            const backoff =
              SNAPSHOT_RETRY_BACKOFF_MS[Math.min(attempt, SNAPSHOT_RETRY_BACKOFF_MS.length - 1)]
            try {
              registrations.push(await surface.transform(work))
            } catch {
              // A failing registration attempt contributes nothing.
            }
            await raceResolved(satisfied, Math.max(1, Math.min(backoff, remaining)))
            attempt++
          }
        }
      }
    } finally {
      for (const registration of registrations) {
        await disposeRegistration(registration)
      }
    }
  }

  return makeSnapshot(providers)
}

export interface CatalogWatchOptions {
  /** Absolute deadline for background retries (ms). */
  retryMs?: number
  /** Abort: stops retries, settles unsatisfied, wakes waits promptly. */
  signal?: AbortSignal
}

export interface CatalogWatch {
  /** Live view — resolve() reflects the completing closure map. */
  snapshot: CatalogSnapshot
  /** True once every wanted ref has resolved. */
  satisfied: () => boolean
  /** Settles (never rejects) when every wanted ref resolves, the retry
   *  deadline passes, or the signal aborts. */
  settled: Promise<boolean>
  /** Idempotent; disposes every transform registration created. */
  dispose: () => Promise<void>
}

/**
 * Live catalog watch for configured refs. Keeps a transform registration
 * alive so LATE fires — hosts dispatch transform callbacks only after
 * plugin setup returns, and discovery-added models can land after that —
 * still resolve the refs through the direct model reads. Background
 * retries re-register the transform (each fresh registration fires with
 * the host's CURRENT catalog state) on a bounded, backoff schedule.
 */
export async function watchCatalog(
  c: PluginContext,
  refs: readonly ModelRef[],
  opts?: CatalogWatchOptions,
): Promise<CatalogWatch> {
  const providers = new Map<string, ProviderSnapshot>()
  const wanted = refs.length > 0 ? refs : undefined
  const surface = resolveCatalogReadSurface(c)

  let signalSatisfied!: () => void
  const satisfied = new Promise<void>((resolve) => {
    signalSatisfied = resolve
  })
  const allSatisfied = (): boolean =>
    wanted === undefined || wanted.every((ref) => findSnapshotEntry(providers, ref) !== null)

  const work = (draft: unknown) => {
    try {
      ingestProviderList(providers, draft)
      if (wanted !== undefined) completeRefsFromDraft(providers, draft, wanted)
    } finally {
      try {
        if (allSatisfied()) signalSatisfied()
      } catch {
        // Satisfaction evaluation must never throw out of the callback.
      }
    }
  }

  const registrations: unknown[] = []
  let disposed = false
  const dispose = async (): Promise<void> => {
    disposed = true
    for (const registration of registrations) await disposeRegistration(registration)
    registrations.length = 0
  }
  const registerOnce = async (): Promise<void> => {
    if (disposed || surface === undefined) return
    try {
      registrations.push(await surface.transform(work))
    } catch {
      // A failing registration attempt contributes nothing.
    }
  }

  let settle!: (satisfied: boolean) => void
  const settled = new Promise<boolean>((resolve) => {
    settle = resolve
  })

  if (surface === undefined || wanted === undefined) {
    settle(allSatisfied())
    return { snapshot: makeSnapshot(providers), satisfied: allSatisfied, settled, dispose }
  }

  // Primary registration: on sync-fire hosts this resolves the refs during
  // the await below; on deferred-fire hosts the fire lands after setup
  // returns and the background loop below completes it.
  await registerOnce()

  void (async () => {
    try {
      const deadlineMs = opts?.retryMs ?? DEFAULT_SNAPSHOT_RETRY_MS
      const start = Date.now()
      let attempt = 0
      while (
        !allSatisfied() &&
        !disposed &&
        !opts?.signal?.aborted &&
        Date.now() - start < deadlineMs
      ) {
        const remaining = deadlineMs - (Date.now() - start)
        const backoff = SNAPSHOT_RETRY_BACKOFF_MS[Math.min(attempt, SNAPSHOT_RETRY_BACKOFF_MS.length - 1)]
        // Wait first: the primary registration stays live, so a late fire
        // wakes this immediately with no redundant re-registration; only an
        // unsatisfied wait creates a fresh registration (current host state).
        await raceResolved(satisfied, Math.max(1, Math.min(backoff, remaining)), opts?.signal)
        if (allSatisfied() || disposed || opts?.signal?.aborted) break
        await registerOnce()
        attempt++
      }
    } catch {
      // The watch must always settle.
    } finally {
      settle(allSatisfied())
    }
  })()

  return { snapshot: makeSnapshot(providers), satisfied: allSatisfied, settled, dispose }
}

/**
 * Exact lookup semantics shared by `resolve()` and the fallback satisfaction
 * check: provider map → model map → variant-present check (or the model's
 * request default). A ref counts as satisfied only when `resolve()` would
 * succeed on it.
 */
function findSnapshotEntry(
  providers: Map<string, ProviderSnapshot>,
  ref: ModelRef,
): { provider: ProviderV2Info; model: ModelV2Info; variant?: string } | null {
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

  return { provider: ps.provider, model, variant }
}

/**
 * Complete refs the provider list did not satisfy, via direct
 * capability-checked draft reads. Both surface nestings are probed — never
 * assume which surface implies which nesting:
 *
 * 1. direct model read `get(providerID, modelID)` through `draft.model.get`
 *    (legacy nesting) and `draft.get` (split model surface);
 * 2. tertiary provider-record read `draft.provider.get(providerID)` with the
 *    model extracted from its models collection.
 *
 * Insertion replaces an existing variant-missing model record (the rescue).
 * Every step is guarded — nothing throws out of the transform callback;
 * unknown or missing draft methods are silent no-ops.
 */
function completeRefsFromDraft(
  providers: Map<string, ProviderSnapshot>,
  draft: unknown,
  refs: readonly ModelRef[],
): void {
  for (const ref of refs) {
    try {
      // Satisfied by the provider list — no direct reads (a complete list
      // stays authoritative).
      if (findSnapshotEntry(providers, ref) !== null) continue

      const direct = readDraftModel(draft, ref)
      if (direct !== undefined) {
        upsertSnapshotModel(providers, ref, direct)
        if (findSnapshotEntry(providers, ref) !== null) continue
      }

      const tertiary = readDraftProviderModel(draft, ref)
      if (tertiary !== undefined) {
        upsertSnapshotModel(providers, ref, tertiary.model, tertiary.providerRecord)
      }
    } catch {
      // A failing fallback step contributes nothing.
    }
  }
}

/** Direct `get(providerID, modelID)` reads against both draft nestings. */
function readDraftModel(draft: unknown, ref: ModelRef): ModelV2Info | undefined {
  const getters: Array<(providerID: string, modelID: string) => unknown> = []
  if (isRecord(draft)) {
    // Legacy catalog surface: the model namespace nests under draft.model.
    const modelNamespace = draft.model
    if (isRecord(modelNamespace) && typeof modelNamespace.get === "function") {
      getters.push(
        (modelNamespace.get as (providerID: string, modelID: string) => unknown).bind(modelNamespace),
      )
    }
    // Split model surface: the draft IS the model namespace.
    if (typeof draft.get === "function") {
      getters.push((draft.get as (providerID: string, modelID: string) => unknown).bind(draft))
    }
  }
  for (const get of getters) {
    try {
      const record = get(ref.providerID, ref.id)
      if (isRecord(record)) return normalizeDraftModel(record, ref)
    } catch {
      // A failing lookup contributes nothing; the other shape may still work.
    }
  }
  return undefined
}

/** Tertiary provider-record read: `draft.provider.get(providerID)`. */
function readDraftProviderModel(
  draft: unknown,
  ref: ModelRef,
): { model: ModelV2Info; providerRecord: Record<string, unknown> | undefined } | undefined {
  if (!isRecord(draft)) return undefined
  const providerNamespace = draft.provider
  if (!isRecord(providerNamespace) || typeof providerNamespace.get !== "function") return undefined
  const get = (providerNamespace.get as (providerID: string) => unknown).bind(providerNamespace)

  let record: unknown
  try {
    record = get(ref.providerID)
  } catch {
    return undefined // a failing provider lookup contributes nothing
  }
  if (!isRecord(record)) return undefined

  const rawModel = extractProviderModels(record)?.get(ref.id)
  if (!isRecord(rawModel)) return undefined
  return {
    model: normalizeDraftModel(rawModel, ref),
    providerRecord: isRecord(record.provider) ? record.provider : undefined,
  }
}

/** Read a provider record's models as a Map (Map or plain record input). */
function extractProviderModels(record: Record<string, unknown>): Map<string, unknown> | undefined {
  const rawModels = record.models
  if (rawModels instanceof Map) {
    const models = new Map<string, unknown>()
    for (const [modelID, model] of rawModels) {
      models.set(String(modelID), model)
    }
    return models
  }
  if (isRecord(rawModels)) return new Map<string, unknown>(Object.entries(rawModels))
  return undefined
}

/** Normalize a direct-read model record: fill id/providerID from the ref. */
function normalizeDraftModel(record: Record<string, unknown>, ref: ModelRef): ModelV2Info {
  const id = typeof record.id === "string" ? record.id : ref.id
  const providerID = typeof record.providerID === "string" ? record.providerID : ref.providerID
  return { ...record, id, providerID }
}

/**
 * Insert (or replace) a model for one ref. Get-or-create the ProviderSnapshot,
 * synthesizing the provider record when the list provided none; replacing
 * covers the variant-missing rescue.
 */
function upsertSnapshotModel(
  providers: Map<string, ProviderSnapshot>,
  ref: ModelRef,
  model: ModelV2Info,
  providerRecord?: Record<string, unknown>,
): void {
  let ps = providers.get(ref.providerID)
  if (!ps) {
    ps = {
      provider: { ...(providerRecord ?? {}), id: ref.providerID } as ProviderV2Info,
      models: new Map<string, ModelV2Info>(),
    }
    providers.set(ref.providerID, ps)
  }
  ps.models.set(ref.id, model)
}
