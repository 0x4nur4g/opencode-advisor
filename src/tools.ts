import type { RuntimePluginContext } from "./context.js"
import type { AdvisorRuntime } from "./runtime.js"

export async function registerAdvisorTools(
  ctx: RuntimePluginContext,
  runtime: AdvisorRuntime,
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
      execute: async (input) => {
        const sessionID = (input as Record<string, unknown>).sessionID as string | undefined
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
          sessionID: { type: "string", description: "Session ID to review" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const sessionID = (input as Record<string, unknown>).sessionID as string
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
          sessionID: { type: "string", description: "Session ID to reset" },
        },
        required: ["sessionID"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const sessionID = (input as Record<string, unknown>).sessionID as string
        const result = runtime.reset(sessionID)
        return {
          structured: { result },
          content: [{ type: "text", text: result }],
        }
      },
    }, { group: "advisor", codemode: true })
  })
}
