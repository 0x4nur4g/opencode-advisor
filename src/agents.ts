import type { PluginContext, ModelRef } from "./types.js"
import type { RuntimePluginContext, ResolvedModel, SnapshotWaitOptions, CatalogSnapshot } from "./context.js"
import { raceResolved, watchCatalog } from "./context.js"
import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import { advisorAgentID } from "./options.js"
import { advisorSystemPolicy } from "./prompt.js"

/** How long setup may block on first transform fires. Hosts dispatch
 *  transform callbacks only after plugin setup returns, so this stays
 *  small; sync-fire hosts and legacy catalog surfaces resolve here. */
const EAGER_RESOLUTION_WAIT_MS = 250

export interface ResolvedAdvisor {
  advisor: ParsedAdvisor
  model: ResolvedModel
  /** Provenance: where the model came from */
  source: "persona-override" | "advisor-default"
}

/** A single agent permission rule: bare tool action name, resource, effect. */
export interface AdvisorPermissionRule {
  action: string
  resource: string
  effect: string
}

/** Read-only investigation tools granted to every advisor by default. */
export const ADVISOR_READ_ONLY_TOOLS = ["read", "glob", "grep"] as const

/** Network tools granted only with the per-advisor `network` opt-in. */
export const ADVISOR_NETWORK_TOOLS = ["websearch", "webfetch"] as const

/**
 * Permission rules for one advisor agent. Host matching is last-match-wins,
 * so the deny-all rule goes FIRST and the specific allows follow: those
 * actions are allowed, everything else (edit, shell, write, ...) stays
 * denied. The host removes a tool from the model's tool list when the last
 * matching rule is `{resource:"*", effect:"deny"}`, so unmatched tools are
 * dropped rather than merely denied.
 */
export function advisorPermissionRules(network: boolean): AdvisorPermissionRule[] {
  const rules: AdvisorPermissionRule[] = [{ action: "*", resource: "*", effect: "deny" }]
  for (const action of ADVISOR_READ_ONLY_TOOLS) {
    rules.push({ action, resource: "*", effect: "allow" })
  }
  if (network) {
    for (const action of ADVISOR_NETWORK_TOOLS) {
      rules.push({ action, resource: "*", effect: "allow" })
    }
  }
  return rules
}

/**
 * Tool names an advisor may see: the read-only set for every advisor, plus
 * the network tools only when that advisor opted in.
 */
export function advisorAllowedToolNames(network: boolean): Set<string> {
  const names = new Set<string>(ADVISOR_READ_ONLY_TOOLS)
  if (network) {
    for (const action of ADVISOR_NETWORK_TOOLS) names.add(action)
  }
  return names
}

export interface AdvisorRegistrationResult {
  dispose: () => Promise<void>
  /** Resolved advisors that were successfully registered */
  resolved: ResolvedAdvisor[]
  /** Advisors that could not be registered (no_model, follow_primary deferred, or disabled) */
  skipped: Array<{ advisor: ParsedAdvisor; reason: "disabled" | "no_model" | "unresolved_variant" | "follow_primary" }>
  /** Present when configured refs could not be resolved during setup:
   *  resolves (never rejects) once background retries settle; the same
   *  result object is mutated with the final resolved/skipped lists. */
  deferred?: Promise<AdvisorRegistrationResult>
}

/**
 * Register hidden advisor agents. Resolves effective models through the live
 * catalog before registration. Advisors with unresolved models are skipped
 * (no enabled unresolved advisor agent).
 *
 * Model precedence:
 *   followPrimary: true > per-advisor model > plugin defaultModel > no_model
 *
 * Hidden advisor agents, mode all, model only when resolved. Permission rules
 * are a deny-all rule first plus specific allows after it (host matching is
 * last-match-wins): read/glob/grep for every advisor, and websearch/webfetch
 * only when that advisor opts in with `network: true` (default false).
 * Everything not explicitly allowed (edit, shell, write, ...) stays denied.
 * If the host rejects the allow-list transform, registration degrades to the
 * shipped pure deny-all shape, then to no registration — setup never crashes.
 *
 * Configured refs are watched through a persistent transform registration:
 * a short eager wait resolves sync-fire hosts inline, while deferred-fire
 * hosts finalize through the returned `deferred` promise after the watch's
 * bounded background retries settle — setup never blocks on the host
 * dispatching transform callbacks.
 */
export async function registerAdvisorAgents(
  ctx: RuntimePluginContext,
  options: ParsedOptions,
  snapshotOpts?: { waitMs?: number; retryMs?: number; signal?: AbortSignal },
): Promise<AdvisorRegistrationResult> {
  // Snapshot the live catalog for model resolution (transform-only adapter).
  // Configured refs are collected up front so the snapshot can complete them
  // via direct draft reads when the provider list under-reports or defers.
  const refs: ModelRef[] = []
  for (const advisor of options.advisors) {
    if (!advisor.enabled || advisor.followPrimary) continue
    const modelRef = advisor.model ?? options.defaultModel
    if (!modelRef) continue
    refs.push({ providerID: modelRef.providerID, id: modelRef.modelID, variant: modelRef.variant })
  }

  const result: AdvisorRegistrationResult = { dispose: async () => {}, resolved: [], skipped: [] }
  let agentRegistration: { dispose: () => Promise<void> } | undefined
  let finalized = false

  // Compute resolved/skipped from the live snapshot and, when any advisor
  // resolved, apply the agent transform. Idempotent.
  const finalize = async (snapshot: CatalogSnapshot): Promise<void> => {
    if (finalized) return
    finalized = true

    const resolvedList: ResolvedAdvisor[] = []
    const skipped: AdvisorRegistrationResult["skipped"] = []

    for (const advisor of options.advisors) {
      if (!advisor.enabled) {
        skipped.push({ advisor, reason: "disabled" })
        continue
      }

      // followPrimary is deferred — do not register a fixed-model agent
      if (advisor.followPrimary) {
        skipped.push({ advisor, reason: "follow_primary" })
        continue
      }

      // Resolve effective model: per-advisor override > plugin defaultModel > no_model
      const modelRef = advisor.model ?? options.defaultModel
      if (!modelRef) {
        skipped.push({ advisor, reason: "no_model" })
        continue
      }

      const resolved = snapshot.resolve({
        id: modelRef.modelID,
        providerID: modelRef.providerID,
        variant: modelRef.variant,
      })
      if (!resolved) {
        skipped.push({
          advisor,
          reason: modelRef.variant ? "unresolved_variant" : "no_model",
        })
        continue
      }

      const source = advisor.model ? "persona-override" as const : "advisor-default" as const
      resolvedList.push({ advisor, model: resolved, source })
    }

    result.resolved = resolvedList
    result.skipped = skipped

    // Register only resolved advisors
    if (resolvedList.length > 0) {
      agentRegistration = await ctx.agent.transform((agents) => {
        for (const { advisor, model } of resolvedList) {
          const id = advisorAgentID(advisor.slug)
          agents.update(id, (agent) => {
            agent.description = `Passive reviewer: ${advisor.name}`
            agent.mode = "all"
            agent.hidden = true
            agent.system = advisorSystemPolicy(advisor.network)
            agent.model = model.ref
            agent.permissions = advisorPermissionRules(advisor.network)
            // ProviderRequest is required by AgentV2Info but the host fills
            // defaults; we leave it as-is from the existing agent record.
            // Request field is required by the type but host-initialized
          })
        }
      })
    }
  }

  const watch = await watchCatalog(ctx as PluginContext, refs, {
    retryMs: snapshotOpts?.retryMs,
    signal: snapshotOpts?.signal,
  })
  result.dispose = async () => {
    try {
      await watch.dispose()
    } catch {
      // best-effort
    }
    try {
      await agentRegistration?.dispose()
    } catch {
      // best-effort
    }
  }

  if (refs.length === 0) {
    await finalize(watch.snapshot)
    await watch.dispose()
    return result
  }

  // EAGER: bounded first-fire wait (sync-fire hosts resolve here; deferred
  // hosts fall through without blocking setup for long).
  await raceResolved(
    watch.settled,
    snapshotOpts?.waitMs ?? EAGER_RESOLUTION_WAIT_MS,
    snapshotOpts?.signal,
  )
  if (watch.satisfied()) {
    await finalize(watch.snapshot)
    await watch.dispose()
    return result
  }

  // DEFERRED: setup stays non-blocking. The watch's background retries
  // settle after the host starts dispatching fires; finalize then applies
  // the agent registration.
  result.deferred = (async (): Promise<AdvisorRegistrationResult> => {
    try {
      await watch.settled
      // Aborted teardown must not register anything new.
      if (!snapshotOpts?.signal?.aborted) await finalize(watch.snapshot)
    } finally {
      try {
        await watch.dispose()
      } catch {
        // best-effort
      }
    }
    return result
  })()
  return result
}

/**
 * Reload advisor agents after config change. Re-resolves the catalog and
 * re-applies the agent transform. Uses ctx.agent.reload() when available
 * (on config change, replay the agent transform and call
 * ctx.agent.reload()).
 */
export async function reloadAdvisorAgents(
  ctx: RuntimePluginContext,
  options: ParsedOptions,
  snapshotOpts?: SnapshotWaitOptions,
): Promise<AdvisorRegistrationResult> {
  // Dispose is handled by the caller — we just re-register
  const result = await registerAdvisorAgents(ctx, options, snapshotOpts)

  // Reload when available (the Reload capability is mixed into AgentHooks
  // by the promise API — ctx.agent.reload()).
  const agentAny = ctx.agent as unknown as Record<string, unknown>
  if (typeof agentAny.reload === "function") {
    await (agentAny.reload as () => Promise<void>)()
  }

  return result
}