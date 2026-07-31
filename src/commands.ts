import type { PluginContext } from "@opencode-ai/plugin/v2/promise"

/**
 * Register optional prompt-template commands. V2 command transforms are prompt
 * templates, not direct callbacks (SPEC §19.1). These commands instruct the
 * primary model to call the corresponding advisor tool.
 *
 * Commands do not mutate enable/disable state — they are passive dispatch helpers.
 */
export async function registerAdvisorCommands(
  ctx: PluginContext,
): Promise<{ dispose: () => Promise<void> }> {
  let registration: { dispose: () => Promise<void> } | undefined

  try {
    registration = await ctx.command.transform((commands) => {
      // Only add if not already present (idempotent on reload)
      if (!commands.get("advisor-status")) {
        commands.update("advisor-status", (cmd) => {
          cmd.name = "advisor-status"
          cmd.template = "Please run the advisor_status tool to show the current advisor status, including active advisors, models, health, and queue depth."
          cmd.description = "Show advisor status: active advisors, models, health, queue depth"
        })
      }

      if (!commands.get("advisor-review")) {
        commands.update("advisor-review", (cmd) => {
          cmd.name = "advisor-review"
          cmd.template = "Please run the advisor_review_now tool to trigger an immediate advisor review of pending updates."
          cmd.description = "Trigger an immediate advisor review of pending updates"
        })
      }

      if (!commands.get("advisor-reset")) {
        commands.update("advisor-reset", (cmd) => {
          cmd.name = "advisor-reset"
          cmd.template = "Please run the advisor_reset tool to reset advisor state (clear buffers, queue, dedupe, and cooldown) for the current session."
          cmd.description = "Reset advisor state for the current session"
        })
      }
    })

    return registration
  } catch {
    // Command transforms may not be available in all host versions.
    // Return a no-op disposer.
    return { dispose: async () => {} }
  }
}