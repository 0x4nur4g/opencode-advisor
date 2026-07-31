import { define } from "@opencode-ai/plugin/v2/promise"
import type { PluginContext, Plugin } from "@opencode-ai/plugin/v2/promise"
import { ctx, snapshotCatalog } from "./context.js"
import type { RuntimePluginContext } from "./context.js"
import { parseOptions } from "./options.js"
import { registerAdvisorAgents } from "./agents.js"
import type { AdvisorRegistrationResult } from "./agents.js"
import { AdvisorRuntime } from "./runtime.js"
import { registerAdvisorTools } from "./tools.js"
import { registerAdvisorCommands } from "./commands.js"
import type { ParsedOptions } from "./options.js"

const plugin: Plugin = {
  id: "opencode.advisors",
  setup: async (pluginCtx: PluginContext) => {
    // ── Validate host capabilities before any registration (SPEC §24) ──────
    // ctx() performs runtime shape assertions on the beta session/event/tool
    // APIs. If the host is missing required capabilities, it throws a clear
    // error before any partial registration occurs.
    let context: RuntimePluginContext
    try {
      context = ctx(pluginCtx)
    } catch (err) {
      console.error(`[opencode.advisors] ${err instanceof Error ? err.message : String(err)}`)
      return
    }

    // ── Parse options ──────────────────────────────────────────────────────
    let options: ParsedOptions
    try {
      options = parseOptions(context.options)
    } catch (err) {
      console.error(`[opencode.advisors] ${err instanceof Error ? err.message : String(err)}`)
      return
    }

    // Disabled or empty roster is a no-op (SPEC §8.2)
    if (!options.enabled) return
    if (options.advisors.length === 0) return

    // ── Resolve catalog for model provenance (early, before agent registration) ──
    // Snapshot the live catalog once so status output can show model provenance
    // without a second catalog round-trip. Errors are non-fatal.
    let catalogSnapshot: Awaited<ReturnType<typeof snapshotCatalog>> | null = null
    try {
      catalogSnapshot = await snapshotCatalog(pluginCtx)
    } catch {
      // Catalog snapshot is best-effort; agent registration has its own
      // catalog resolution inside registerAdvisorAgents.
    }

    // ── Setup ──────────────────────────────────────────────────────────────
    const controller = new AbortController()
    const runtime = new AdvisorRuntime(context, options, controller.signal)

    // getDump wraps getStatus for the advisor_dump tool (SPEC §19.1).
    // ponytail: standalone function to avoid extending the runtime class.
    const getDump = (sessionID?: string, raw?: boolean): unknown => {
      const status = runtime.getStatus(sessionID)
      if (!raw) return status
      return {
        ...(status as Record<string, unknown>),
        catalog: catalogSnapshot
          ? { providerCount: catalogSnapshot.providers.size }
          : { error: "catalog-unavailable" },
      }
    }

    const disposers: Array<{ dispose: () => Promise<void> }> = []
    let agentResult: AdvisorRegistrationResult | null = null

    try {
      // Register advisor agents (SPEC §10.1: hidden, deny-all, model resolved)
      agentResult = await registerAdvisorAgents(context, options)
      disposers.push(agentResult)

      // Log skipped advisors for diagnostics
      for (const skip of agentResult.skipped) {
        if (skip.reason === "no_model") {
          console.warn(`[opencode.advisors] Skipped "${skip.advisor.name}": no model configured (no_model state)`)
        } else if (skip.reason === "unresolved_variant") {
          console.warn(`[opencode.advisors] Skipped "${skip.advisor.name}": model variant not found in catalog`)
        } else if (skip.reason === "follow_primary") {
          console.warn(`[opencode.advisors] Skipped "${skip.advisor.name}": followPrimary is deferred until model-specific session reuse is proven (SPEC §8.3)`)
        }
      }

      // If no advisors were resolved, skip runtime setup (no-op)
      if (agentResult.resolved.length === 0) {
        await cleanup(disposers, controller, runtime)
        return
      }

      // Register context hook for request isolation (SPEC §10.3)
      const hook = await context.session.hook("context", (event) => runtime.onContext(event))
      disposers.push(hook)

      // Register tools (SPEC §19.1)
      const tools = await registerAdvisorTools(context, runtime, getDump)
      disposers.push(tools)

      // Register optional prompt-template commands (SPEC §19.1)
      const commands = await registerAdvisorCommands(pluginCtx)
      disposers.push(commands)

      // Start event consumption (background, never awaited)
      const events = runtime.consumeEvents(context.event.subscribe(), controller.signal)

      // ── Teardown: deterministic abort/stop/dispose (SPEC §24) ────────────
      return async () => {
        controller.abort()
        await runtime.stopEvents()
        try { await events } catch { /* stream already closed */ }
        await cleanup(disposers, controller, runtime)
      }
    } catch (err) {
      // Clean up all partial registrations on failure (SPEC §24)
      controller.abort()
      try { await runtime.stopEvents() } catch { /* best-effort */ }
      await cleanup(disposers, controller, runtime)
      throw err
    }
  },
} as Plugin

/**
 * Deterministic cleanup: dispose all registrations in reverse order,
 * then dispose the runtime. Never throws — all errors are caught.
 */
async function cleanup(
  disposers: Array<{ dispose: () => Promise<void> }>,
  controller: AbortController,
  runtime: AdvisorRuntime,
): Promise<void> {
  for (const d of disposers.reverse()) {
    try { await d.dispose() } catch { /* best-effort */ }
  }
  try { await runtime.dispose() } catch { /* best-effort */ }
  try { controller.abort() } catch { /* already aborted */ }
}

export default define(plugin)

export { parseOptions } from "./options.js"
export type { ParsedOptions } from "./options.js"
export type { AdvisorResponse, Severity } from "./context.js"
export { AdvisorRuntime } from "./runtime.js"