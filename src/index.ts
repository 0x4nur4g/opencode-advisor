import { define } from "@opencode-ai/plugin/v2/promise"
import type { PluginContext, Plugin } from "@opencode-ai/plugin/v2/promise"
import { ctx } from "./context.js"
import { parseOptions } from "./options.js"
import { registerAdvisorAgents } from "./agents.js"
import { AdvisorRuntime } from "./runtime.js"
import { registerAdvisorTools } from "./tools.js"
import type { ParsedOptions } from "./options.js"

const plugin: Plugin = {
  id: "opencode.advisors",
  setup: async (pluginCtx: PluginContext) => {
    const context = ctx(pluginCtx)
    let options: ParsedOptions
    try {
      options = parseOptions(context.options)
    } catch (err) {
      console.error(`[opencode.advisors] ${err instanceof Error ? err.message : String(err)}`)
      return
    }

    if (!options.enabled) return
    if (options.advisors.length === 0) return

    const controller = new AbortController()
    const runtime = new AdvisorRuntime(context, options, controller.signal)

    const disposers: (() => Promise<void>)[] = []

    try {
      const agents = await registerAdvisorAgents(context, options)
      disposers.push(() => agents.dispose())

      const hook = await context.session.hook("context", (event) => runtime.onContext(event))
      disposers.push(() => hook.dispose())

      const tools = await registerAdvisorTools(context, runtime)
      disposers.push(() => tools.dispose())

      const events = runtime.consumeEvents(context.event.subscribe(), controller.signal)

      return async () => {
        controller.abort()
        await runtime.stopEvents()
        await events
        for (const d of disposers) await d()
        await runtime.dispose()
      }
    } catch (err) {
      controller.abort()
      try {
        await runtime.stopEvents()
      } catch {}
      for (const d of disposers) {
        try {
          await d()
        } catch {}
      }
      try {
        await runtime.dispose()
      } catch {}
      throw err
    }
  },
} as Plugin

export default define(plugin)

export { parseOptions } from "./options.js"
export type { ParsedOptions } from "./options.js"
export type { AdvisorResponse, Severity } from "./context.js"
export { AdvisorRuntime } from "./runtime.js"
