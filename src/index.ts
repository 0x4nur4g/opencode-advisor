import type { PluginContext, Plugin } from "./types.js"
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
    // ── Validate host capabilities before any registration ─────────────────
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

    // Disabled or empty roster is a no-op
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

    // getDump wraps getStatus for the advisor_dump tool.
    // Standalone function to avoid extending the runtime class.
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
    let eventsPromise: Promise<void> | undefined
    let alive = true

    // Log skipped advisors for diagnostics. Shared by the inline path and the
    // deferred completion chain (a deferred result starts with an empty list).
    const logSkips = (skipped: AdvisorRegistrationResult["skipped"]): void => {
      for (const skip of skipped) {
        if (skip.reason === "no_model") {
          console.warn(`[opencode.advisors] Skipped "${skip.advisor.name}": no model configured (no_model state)`)
        } else if (skip.reason === "unresolved_variant") {
          console.warn(`[opencode.advisors] Skipped "${skip.advisor.name}": model variant not found in catalog`)
        } else if (skip.reason === "follow_primary") {
          console.warn(`[opencode.advisors] Skipped "${skip.advisor.name}": followPrimary is deferred until model-specific session reuse is proven`)
        }
      }
    }

    try {
      // Register advisor agents (hidden, deny-all, model resolved). The
      // controller signal ties the catalog watch's background retries to
      // plugin teardown.
      agentResult = await registerAdvisorAgents(context, options, { signal: controller.signal })
      disposers.push(agentResult)

      if (agentResult.deferred !== undefined) {
        // Deferred catalog resolution: hosts dispatch transform callbacks only
        // after plugin setup returns, so setup must not block on them. The
        // watch's bounded background retries settle the deferred result;
        // register the dependent surfaces then and return teardown now. The
        // completion chain logs the final skip list exactly once.
        const deferredCompletion = agentResult.deferred
          .then(async (final) => {
            logSkips(final.skipped)
            if (final.resolved.length === 0) return
            try {
              const hook = await context.session.hook("context", (event) => runtime.onContext(event))
              if (alive) disposers.push(hook)
              else await hook.dispose()
              const tools = await registerAdvisorTools(context, runtime, getDump)
              if (alive) disposers.push(tools)
              else await tools.dispose()
              const commands = await registerAdvisorCommands(pluginCtx)
              if (alive) disposers.push(commands)
              else await commands.dispose()
              eventsPromise = runtime.consumeEvents(context.event.subscribe(), controller.signal)
            } catch (err) {
              // Registration failures degrade to inert — sanitized, never raw stacks.
              console.error(`[opencode.advisors] ${err instanceof Error ? err.message : String(err)}`)
              controller.abort()
            }
          })
          .catch(() => {})

        // ── Teardown: deterministic abort/stop/dispose ─────────────────────
        return async () => {
          alive = false
          controller.abort()
          await deferredCompletion
          await runtime.stopEvents()
          try { await eventsPromise } catch { /* stream already closed */ }
          await cleanup(disposers, controller, runtime)
        }
      }

      logSkips(agentResult.skipped)

      // If no advisors were resolved, skip runtime setup (no-op)
      if (agentResult.resolved.length === 0) {
        await cleanup(disposers, controller, runtime)
        return
      }

      // Register context hook for request isolation
      const hook = await context.session.hook("context", (event) => runtime.onContext(event))
      disposers.push(hook)

      // Register tools
      const tools = await registerAdvisorTools(context, runtime, getDump)
      disposers.push(tools)

      // Register optional advisor commands (callback commands posting a synthetic instruction)
      const commands = await registerAdvisorCommands(pluginCtx)
      disposers.push(commands)

      // Start event consumption (background, never awaited)
      eventsPromise = runtime.consumeEvents(context.event.subscribe(), controller.signal)

      // ── Teardown: deterministic abort/stop/dispose ───────────────────────
      return async () => {
        controller.abort()
        await runtime.stopEvents()
        try { await eventsPromise } catch { /* stream already closed */ }
        await cleanup(disposers, controller, runtime)
      }
    } catch (err) {
      // Clean up all partial registrations on failure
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

export default plugin

export { parseOptions } from "./options.js"
export type { ParsedOptions } from "./options.js"
export type { AdvisorResponse, Severity } from "./context.js"
export { AdvisorRuntime } from "./runtime.js"