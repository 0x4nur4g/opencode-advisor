import type { RuntimePluginContext, ToolExecuteContext } from "./context.js"
import type { AdvisorRuntime } from "./runtime.js"

/**
 * Register plugin tools. Each tool defaults sessionID from the tool execution
 * context when the caller does not provide one (SPEC §19.1).
 *
 * Tools expose bounded structured results — no unbounded diagnostic dumps.
 */
export async function registerAdvisorTools(
  ctx: RuntimePluginContext,
  runtime: AdvisorRuntime,
  /** getDump: standalone function wrapping runtime.getStatus for advisor_dump */
  getDump: (sessionID?: string, raw?: boolean) => unknown,
): Promise<{ dispose: () => Promise<void> }> {
  return ctx.tool.transform((tools) => {
    tools.add("advisor_status", {
      description: "Show advisor status: active advisors, models, health, queue depth",
      jsonSchema: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "Session ID (defaults to current)" },
        },
        additionalProperties: false,
      },
      execute: async (input: Record<string, unknown>, execCtx: ToolExecuteContext) => {
        const sessionID = (typeof input.sessionID === "string" ? input.sessionID : undefined) ?? execCtx.sessionID
        const status = runtime.getStatus(sessionID)
        return {
          structured: { status },
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        }
      },
    }, { group: "advisor", codemode: true })

    tools.add("advisor_review_now", {
      description: "Trigger an immediate advisor review of pending updates",
      jsonSchema: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "Session ID to review (defaults to current)" },
        },
        additionalProperties: false,
      },
      execute: async (input: Record<string, unknown>, execCtx: ToolExecuteContext) => {
        const sessionID = (typeof input.sessionID === "string" ? input.sessionID : undefined) ?? execCtx.sessionID
        const result = await runtime.reviewNow(sessionID)
        return {
          structured: { result },
          content: [{ type: "text", text: result }],
        }
      },
    }, { group: "advisor", codemode: true })

    tools.add("advisor_reset", {
      description: "Reset advisor state for a session: clear buffers, queue, dedupe, cooldown",
      jsonSchema: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "Session ID to reset (defaults to current)" },
        },
        additionalProperties: false,
      },
      execute: async (input: Record<string, unknown>, execCtx: ToolExecuteContext) => {
        const sessionID = (typeof input.sessionID === "string" ? input.sessionID : undefined) ?? execCtx.sessionID
        const result = runtime.reset(sessionID)
        return {
          structured: { result },
          content: [{ type: "text", text: result }],
        }
      },
    }, { group: "advisor", codemode: true })

    tools.add("advisor_dump", {
      description: "Dump bounded advisor state: recent updates, accepted notes, health",
      jsonSchema: {
        type: "object",
        properties: {
          sessionID: { type: "string", description: "Session ID to dump (defaults to current)" },
          raw: { type: "boolean", description: "Include raw diagnostic data (default: false)" },
        },
        additionalProperties: false,
      },
      execute: async (input: Record<string, unknown>, execCtx: ToolExecuteContext) => {
        const sessionID = (typeof input.sessionID === "string" ? input.sessionID : undefined) ?? execCtx.sessionID
        const raw = input.raw === true
        const dump = getDump(sessionID, raw)
        return {
          structured: { dump },
          content: [{ type: "text", text: JSON.stringify(dump, null, 2) }],
        }
      },
    }, { group: "advisor", codemode: true })
  })
}