import type { PluginContext } from "./types.js"
import type { AdvisorRuntime } from "./runtime.js"

/**
 * Register administrative notification commands. Both commands are direct
 * in-memory controls: they read or mutate runtime state synchronously and
 * deliver a deterministic notification via `ctx.session.synthetic` — no model
 * generation, no tool call, no instruction text. Notifications are posted with
 * `resume: false`: they are recorded in the session inbox WITHOUT scheduling
 * any model execution (zero-wake) — the same non-generating pattern the host
 * TUI uses for its own editor-context notes. Reviews are passive: session
 * hooks enqueue updates, thresholds drain the queue, and advisory notes reach
 * the session as synthetic messages. Registration is best-effort: a missing
 * or throwing command surface never fails setup.
 */

/** Bounded advisor-status view over `AdvisorRuntime.getStatus` for one session. */
interface StatusView {
  status?: string
  reviewMode?: string
  pending?: number
  desynced?: boolean
  cooldown?: number
  interrupted?: boolean
  epoch?: number
  advisors?: Array<{
    name?: string
    slug?: string
    builtin?: boolean
    model?: string
    health?: string
    metrics?: { requests?: number; acceptedNotes?: number; suppressedNotes?: number }
  }>
}

/** Advisor lines stay bounded even with a large roster. */
const MAX_STATUS_ADVISORS = 20

/** Deterministic, timestamp-free status text — safe to assert on verbatim. */
function formatStatus(sessionID: string, view: StatusView): string {
  const lines: string[] = []
  lines.push(`advisor-status: ${sessionID}`)
  lines.push(`status: ${view.status ?? "unknown"} | epoch: ${view.epoch ?? 0}`)
  if (view.reviewMode === "sessionless") lines.push("mode: sessionless")
  lines.push(
    `pending: ${view.pending ?? 0} | cooldown: ${view.cooldown ?? 0} | ` +
      `interrupted: ${view.interrupted === true} | desynced: ${view.desynced === true}`,
  )
  const advisors = Array.isArray(view.advisors) ? view.advisors : []
  if (advisors.length > 0) {
    lines.push("advisors:")
    for (const a of advisors.slice(0, MAX_STATUS_ADVISORS)) {
      const requests = a.metrics?.requests ?? 0
      const accepted = a.metrics?.acceptedNotes ?? 0
      const suppressed = a.metrics?.suppressedNotes ?? 0
      const builtinTag = a.builtin === true ? " [builtin]" : ""
      lines.push(
        `  ${a.name ?? "unknown"} (${a.slug ?? "unknown"})${builtinTag}: model ${a.model ?? "no_model"}, ` +
          `health ${a.health ?? "unknown"}, metrics requests/accepted/suppressed ${requests}/${accepted}/${suppressed}`,
      )
    }
    if (advisors.length > MAX_STATUS_ADVISORS) {
      lines.push(`  (+${advisors.length - MAX_STATUS_ADVISORS} more advisor(s))`)
    }
  }
  return lines.join("\n")
}

export async function registerAdvisorCommands(
  ctx: PluginContext,
  runtime: AdvisorRuntime,
): Promise<{ dispose: () => Promise<void> }> {
  // Best-effort synthetic notification: headless invocations carry no
  // sessionID, and a missing or rejecting session surface must never break
  // the command.
  const post = (sessionID: string, description: string, text: string): void => {
    try {
      const sessionApi = (ctx as unknown as { session?: { synthetic?: (input: unknown) => unknown } }).session
      const posted = sessionApi?.synthetic?.({ sessionID, text, description, resume: false })
      if (posted !== undefined && typeof (posted as { catch?: unknown }).catch === "function") {
        ;(posted as { catch: (onRejected: () => void) => void }).catch(() => {})
      }
    } catch {
      // A failing notification surface must not break the command.
    }
  }

  let registration: { dispose: () => Promise<void> } | undefined

  try {
    registration = await ctx.command.transform((draft) => {
      // Drafts without `add` (hosts whose command surface differs) register
      // nothing — graceful, never a throw.
      if (typeof draft?.add !== "function") return

      draft.add({
        name: "advisor-status",
        description: "Show advisor status: active advisors, models, health, queue depth",
        execute: async (context) => {
          try {
            const sessionID = context?.sessionID
            if (!sessionID) return
            const view = runtime.getStatus(sessionID) as StatusView
            if (view?.status === "no-session") {
              post(sessionID, "advisor-status", `advisor-status: no session state for ${sessionID}`)
              return
            }
            post(sessionID, "advisor-status", formatStatus(sessionID, view))
          } catch {
            // A failing status read must not throw into the host.
          }
        },
      })
      draft.add({
        name: "advisor-reset",
        description: "Reset advisor state for the current session",
        execute: async (context) => {
          try {
            const sessionID = context?.sessionID
            if (!sessionID) return
            const result = runtime.reset(sessionID)
            if (result === "no-session") {
              post(sessionID, "advisor-reset", `advisor-reset: no session state for ${sessionID}`)
              return
            }
            post(
              sessionID,
              "advisor-reset",
              `advisor-reset: state reset for ${sessionID} (buffers, queue, dedupe, cooldown cleared; pending 0)`,
            )
          } catch {
            // A failing reset must not throw into the host.
          }
        },
      })
    })

    return registration
  } catch {
    // Command transforms may not be available in all host versions.
    // Return a no-op disposer.
    return { dispose: async () => {} }
  }
}
