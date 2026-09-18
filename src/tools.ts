import type { RuntimePluginContext, ToolExecuteContext } from "./context.js"
import type { AdvisorRuntime } from "./runtime.js"

/**
 * Register plugin tools. Each tool binds to the tool execution context's
 * sessionID (`execCtx.sessionID`) — no sessionID input is exposed in the
 * schema. Tools invoked without a bound session return
 * `{ error: "no-session-context" }` and never reach the runtime.
 *
 * Tools expose bounded structured results — no unbounded diagnostic dumps.
 */

/** Result for a tool invoked with no bound execution session. */
function noSessionContext(toolName: string): {
  output: { error: string }
  content: Array<{ type: string; text: string }>
} {
  return {
    output: { error: "no-session-context" },
    content: [{ type: "text", text: `${toolName}: no session context available` }],
  }
}

export async function registerAdvisorTools(
  ctx: RuntimePluginContext,
  runtime: AdvisorRuntime,
  /** getDump: standalone function wrapping runtime.getStatus for advisor_dump */
  getDump: (sessionID?: string, raw?: boolean) => unknown,
): Promise<{ dispose: () => Promise<void> }> {
  return ctx.tool.transform((tools) => {
    tools.add({
      name: "advisor_status",
      description: "Show advisor status: active advisors, models, health, queue depth",
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async (_input: Record<string, unknown>, execCtx: ToolExecuteContext) => {
        const sessionID = execCtx?.sessionID
        if (!sessionID) return noSessionContext("advisor_status")
        const status = runtime.getStatus(sessionID)
        return {
          output: { status },
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        }
      },
      options: { namespace: "advisor", codemode: true },
    })

    tools.add({
      name: "advisor_review_now",
      description: "Trigger an immediate advisor review of pending updates",
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async (_input: Record<string, unknown>, execCtx: ToolExecuteContext) => {
        const sessionID = execCtx?.sessionID
        if (!sessionID) return noSessionContext("advisor_review_now")
        const result = await runtime.reviewNow(sessionID)
        return {
          output: { result },
          content: [{ type: "text", text: result }],
        }
      },
      options: { namespace: "advisor", codemode: true },
    })

    tools.add({
      name: "advisor_reset",
      description: "Reset advisor state for a session: clear buffers, queue, dedupe, cooldown",
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async (_input: Record<string, unknown>, execCtx: ToolExecuteContext) => {
        const sessionID = execCtx?.sessionID
        if (!sessionID) return noSessionContext("advisor_reset")
        const result = runtime.reset(sessionID)
        return {
          output: { result },
          content: [{ type: "text", text: result }],
        }
      },
      options: { namespace: "advisor", codemode: true },
    })

    tools.add({
      name: "advisor_dump",
      description: "Dump bounded advisor state: recent updates, accepted notes, health",
      input: {
        type: "object",
        properties: {
          raw: { type: "boolean", description: "Include raw diagnostic data (default: false)" },
        },
        additionalProperties: false,
      },
      execute: async (input: Record<string, unknown>, execCtx: ToolExecuteContext) => {
        const sessionID = execCtx?.sessionID
        if (!sessionID) return noSessionContext("advisor_dump")
        const raw = input.raw === true
        const dump = getDump(sessionID, raw)
        return {
          output: { dump },
          content: [{ type: "text", text: JSON.stringify(dump, null, 2) }],
        }
      },
      options: { namespace: "advisor", codemode: true },
    })
  })
}