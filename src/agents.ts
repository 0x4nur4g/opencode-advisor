import type { PluginContext } from "@opencode-ai/plugin/v2/promise"
import type { RuntimePluginContext, ResolvedModel } from "./context.js"
import { snapshotCatalog } from "./context.js"
import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import { advisorAgentID } from "./options.js"
import { BASE_POLICY } from "./prompt.js"

export interface ResolvedAdvisor {
  advisor: ParsedAdvisor
  model: ResolvedModel
  /** Provenance: where the model came from */
  source: "persona-override" | "advisor-default"
}

export interface AdvisorRegistrationResult {
  dispose: () => Promise<void>
  /** Resolved advisors that were successfully registered */
  resolved: ResolvedAdvisor[]
  /** Advisors that could not be registered (no_model, follow_primary deferred, or disabled) */
  skipped: Array<{ advisor: ParsedAdvisor; reason: "disabled" | "no_model" | "unresolved_variant" | "follow_primary" }>
}

/**
 * Register hidden, deny-all advisor agents. Resolves effective models through
 * the live catalog before registration. Advisors with unresolved models are
 * skipped (no enabled unresolved advisor agent — SPEC §8.3).
 *
 * Model precedence:
 *   followPrimary: true > per-advisor model > plugin defaultModel > no_model
 *
 * SPEC §10.1: Hidden advisor agents with deny-all permissions, mode all,
 * model only when resolved.
 */
export async function registerAdvisorAgents(
  ctx: RuntimePluginContext,
  options: ParsedOptions,
): Promise<AdvisorRegistrationResult> {
  // Snapshot the live catalog for model resolution (SPEC §8.3: transform-only adapter)
  const catalog = await snapshotCatalog(ctx as PluginContext)

  const resolvedList: ResolvedAdvisor[] = []
  const skipped: AdvisorRegistrationResult["skipped"] = []

  for (const advisor of options.advisors) {
    if (!advisor.enabled) {
      skipped.push({ advisor, reason: "disabled" })
      continue
    }

    // followPrimary is deferred (SPEC §8.3) — do not register a fixed-model agent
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

    const resolved = catalog.resolve({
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

  // Register only resolved advisors
  const registration = await ctx.agent.transform((agents) => {
    for (const { advisor, model } of resolvedList) {
      const id = advisorAgentID(advisor.slug)
      agents.update(id, (agent) => {
        agent.description = `Passive reviewer: ${advisor.name}`
        agent.mode = "all"
        agent.hidden = true
        agent.system = BASE_POLICY
        agent.model = model.ref
        agent.permissions = [{ action: "*", resource: "*", effect: "deny" }]
        // ProviderRequest is required by AgentV2Info but the host fills
        // defaults; we leave it as-is from the existing agent record.
        // ponytail: request field is required by the type but host-initialized
      })
    }
  })

  return {
    dispose: () => registration.dispose(),
    resolved: resolvedList,
    skipped,
  }
}

/**
 * Reload advisor agents after config change. Re-resolves the catalog and
 * re-applies the agent transform. Uses ctx.agent.reload() when available
 * (SPEC §8.3: "On config change, replay the agent transform and call
 * ctx.agent.reload()").
 */
export async function reloadAdvisorAgents(
  ctx: RuntimePluginContext,
  options: ParsedOptions,
): Promise<AdvisorRegistrationResult> {
  // Dispose is handled by the caller — we just re-register
  const result = await registerAdvisorAgents(ctx, options)

  // Reload when available (the Reload capability is mixed into AgentHooks
  // by the promise API — ctx.agent.reload()).
  const agentAny = ctx.agent as unknown as Record<string, unknown>
  if (typeof agentAny.reload === "function") {
    await (agentAny.reload as () => Promise<void>)()
  }

  return result
}