import type { PluginContext } from "./types.js"

/**
 * Register optional callback commands. Each command posts a synthetic
 * instruction message telling the primary model to call the corresponding
 * advisor tool — the plugin never invokes an LLM directly; the session's model
 * handles the posted instruction when the session runs. Registration is
 * best-effort: a missing or throwing command surface never fails setup.
 *
 * Commands do not mutate enable/disable state — they are passive dispatch helpers.
 */
export async function registerAdvisorCommands(
  ctx: PluginContext,
): Promise<{ dispose: () => Promise<void> }> {
  // Best-effort synthetic session post: headless invocations carry no
  // sessionID, and a missing or rejecting session surface must never break
  // the command.
  const post = (sessionID: string | undefined, text: string): void => {
    if (sessionID === undefined) return
    try {
      const sessionApi = (ctx as unknown as { session?: { synthetic?: (input: unknown) => unknown } }).session
      const posted = sessionApi?.synthetic?.({ sessionID, text, description: "advisor-command" })
      if (posted !== undefined && typeof (posted as { catch?: unknown }).catch === "function") {
        ;(posted as { catch: (onRejected: () => void) => void }).catch(() => {})
      }
    } catch {
      // A failing ack surface must not break the command.
    }
  }

  // Callback command: posts the former prompt-template instruction as a
  // synthetic session message; the primary model handles it on the next run.
  const command = (
    name: string,
    description: string,
    instruction: string,
  ): { name: string; description: string; execute: (context: { sessionID?: string }) => Promise<void> } => ({
    name,
    description,
    execute: async (context) => {
      try {
        post(context?.sessionID, instruction)
      } catch {
        // A failing command surface must not break the command.
      }
    },
  })

  let registration: { dispose: () => Promise<void> } | undefined

  try {
    registration = await ctx.command.transform((draft) => {
      // Drafts without `add` (hosts whose command surface differs) register
      // nothing — graceful, never a throw.
      if (typeof draft?.add !== "function") return

      draft.add(
        command(
          "advisor-status",
          "Show advisor status: active advisors, models, health, queue depth",
          "Please run the advisor_status tool to show the current advisor status, including active advisors, models, health, and queue depth.",
        ),
      )
      draft.add(
        command(
          "advisor-review",
          "Trigger an immediate advisor review of pending updates",
          "Please run the advisor_review_now tool to trigger an immediate advisor review of pending updates.",
        ),
      )
      draft.add(
        command(
          "advisor-reset",
          "Reset advisor state for the current session",
          "Please run the advisor_reset tool to reset advisor state (clear buffers, queue, dedupe, and cooldown) for the current session.",
        ),
      )
    })

    return registration
  } catch {
    // Command transforms may not be available in all host versions.
    // Return a no-op disposer.
    return { dispose: async () => {} }
  }
}