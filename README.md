# opencode-advisors-v2

Native OpenCode V2 advisor/watchdog plugin. Attaches passive reviewer personas to an OpenCode session. Each reviewer observes completed primary-agent model steps, independently checks for mistakes or drift, and emits at most one concise note (nit / concern / blocker).

## Install

**Git (recommended):**

```jsonc
// ~/.config/opencode/opencode.json (or project opencode.json)
{
  "plugins": [
    {
      "package": "github:0x4nur4g/opencode-advisors-v2",
      "options": {
        "enabled": true,
        "defaultModel": "anthropic/claude-sonnet-4-5#medium",
        "advisors": [
          { "name": "Skeptic", "instructions": "Challenge assumptions..." }
        ]
      }
    }
  ]
}
```

Works on any machine with git access; pin a commit with `github:0x4nur4g/opencode-advisors-v2#<commit>` (or track the default branch with `github:0x4nur4g/opencode-advisors-v2#main`).

**Local checkout:**

```bash
bun install          # dev dependencies only
```

```jsonc
{
  "plugins": [
    { "package": "/absolute/path/to/opencode-advisors-v2", "options": { "enabled": true } }
  ]
}
```

This minimal form activates the built-in Skeptic advisor bound to the configured default model (see Configuration).

The plugin loads from TypeScript source with no build step: the OpenCode
directory loader resolves the repo-root `index.ts` (a 3-line re-export of
`src/index.ts`), with `package.json` beside it as the loader requires. The
`exports` field points tooling and import consumers at the same root
`index.ts`; `bun run bundle` remains available as optional local tooling.

The plugin is **disabled unless `enabled: true`** is set. There is no implicit activation from a sidecar config file.

## Compatibility

OpenCode v2 line only — v1 is not supported.

Status: **experimental** (v0.1.0). The plugin is written against the v2 plugin
API; plugin loading is live-verified on opencode v2.0.5 (serve probe,
2026-09-17), and the raw `{ id, setup }` object-export contract it uses has
been verified from the beta line (beta-18286) through v2.0.5. Some host
surfaces the plugin relies on (agent transform on plugin-defined agents, the
session context hook) are not live-verified on every runtime build — pin a
commit for stability.

## Configuration

Key options (the full option set is defined in `src/options.ts`):

| Key | Default | Notes |
|---|---|---|
| `enabled` | `false` | Must be `true` to activate |
| `defaultModel` | — | `provider/model#variant` |
| `advisors` | built-in `Skeptic` | Array of persona definitions; omitted key → built-in default; explicit array (incl. `[]`) replaces it entirely |
| `review.mode` | `"async"` | `"async"` or `"sync"` |
| `review.maxParallel` | `3` | `1..8` |
| `review.timeoutMs` | `30000` | `1000..120000` |
| `delivery.immuneTurns` | `3` | `0..20` |

Out-of-range values are rejected with a path-specific error, not silently clamped.

When the `advisors` key is omitted and the plugin is enabled, one built-in
advisor — **Skeptic** — is registered automatically, bound to `defaultModel`
and marked `[builtin]` in `advisor-status` output. An explicit `advisors`
array always replaces the default entirely (it is never merged), and an
explicit empty array (`[]`) registers no advisors at all — a deliberate
opt-out.

## Reviews and Controls

Reviews are fully automated and passive: session hooks observe context, updates
queue inside the runtime, thresholds drain the queue, and advisory notes are
delivered as synthetic session messages (`ctx.session.synthetic`). No tool call
or manual trigger is involved.

Advisory notes post with an explicit `delivery` mode. `queue` deliveries
promote FIFO at the end of the next drain (one head promotes when the drain
would otherwise end), so a queued advisory enters the transcript and the
outbound model context of the successor turn, ordered after pending user
turns; `steer` promotes at the next safe provider-turn boundary. An
independent `resume` wake policy is selected by the severity/state matrix —
the host default is never relied on. A failed post is retained as bounded
post-only retry state and re-posted on later session events (no regeneration,
FIFO: one attempt at emission plus at most 3 bounded retries — 4 total post
attempts — before abandonment). Emission dedupe state commits only after
durable admission, so a lost post never silently suppresses the note.

Advisor sessions are created with the advisor's configured model bound
explicitly at session creation (per-advisor override, else the plugin
default) — hosts otherwise resolve a session's run model from the
session/config default, which would leak the primary model into advisor runs.

The only user-facing controls are two administrative commands:

| Command | Effect |
|---|---|
| `advisor-status` | Reads in-memory runtime state for the current session and posts a bounded status notification (status, queue depth, per-advisor model, health, metrics). |
| `advisor-reset` | Clears the current session's advisor state (buffers, queue, dedupe, cooldown) and posts a deterministic confirmation. |

Both run directly in the plugin process: they read or mutate in-memory state and
post a notification-style message with `resume:false`, so it appears in the
session inbox without scheduling any model execution — invoking either command
performs zero primary-model generation. They stay silent when invoked without a
session (headless runs). There are no model-callable advisor tools and no manual
review command.

## Bundle

```bash
bun run bundle   # optional local tooling: dist/index.js
bun run typecheck
bun test
```

The script is named `bundle`, not `build`: lifecycle-named scripts (`build`, `prepare`, `preinstall`, `postinstall`, `install`, `prepack`) trigger the host's git-dependency preparation path during Git-hosted plugin installation, which is not lifecycle-safe; `bundle` avoids it.

## API Exports

```ts
import plugin, { parseOptions, AdvisorRuntime } from "opencode-advisors-v2"
```

The root `index.ts` re-exports all three from `src/index.ts`.

- `default` — the plugin object `{ id: "opencode.advisors", setup }`; this is what the loader registers
- `parseOptions(raw)` — strict validation; throws on unknown keys, out-of-range values, malformed model refs
- `AdvisorRuntime` — runtime class for lifecycle, event consumption, and status (embedding/advanced use)

### Deferred

- `followPrimary: true` is accepted in config but advisors using it are skipped until model-specific session reuse is proven.
- `WATCHDOG.yml` roster discovery (`src/roster.ts`) is implemented but not wired into the runtime (Phase 2).

### Advisor tool capabilities

Every advisor gets the read-only investigation tools `read`, `glob`, and
`grep` as agent capabilities. `bash`, `edit`, `write`, and all mutating tools
stay denied. Passive reviews do not invoke tools; a tool-capable review loop
remains deferred.

Network tools are opt-in per advisor:

```jsonc
{ "name": "Researcher", "network": true }
```

`network` defaults to `false`. The advisor reviews untrusted transcript
content; with network egress, injected instructions in that content can
steer it to exfiltrate file secrets via fetch URLs or search queries
(tool arguments and tool results/outputs are excluded from reviewer
transcripts entirely — fail-closed, not redacted end-to-end — so only the
remaining narration/reasoning with best-effort credential-shape redaction
travels). Opt in only if you
accept that risk. Networked advisors get a policy addendum restricting
what they may place into queries and URLs.

The passive review path is tool-free. It uses `ctx.session.generate()` with an
explicit no-tools instruction because advisor agents may still advertise read
tools. Read-only permissions remain registered for advisor agents, but passive
reviews do not invoke them.

## Privacy

A cross-provider advisor means your transcript data reaches another provider. The plugin excludes tool arguments and tool results/outputs from reviewer transcripts entirely (fail-closed — they are not redacted end-to-end), skips binary content, applies best-effort pattern-based redaction (API keys, tokens, env-var assignments, URL userinfo, and Basic credentials in curl `-u`/`--user` argv and `Authorization: Basic` headers) to the remaining narration/reasoning before dispatch, and does not log full prompts by default. Redaction is pattern-based and best-effort: unrecognized credential shapes in rendered narration/reasoning are NOT redacted; Basic header values below 8 characters are not redacted.

## Known Limitation

Advisor sessions are created as root sessions because the exposed V2 plugin `create` omits `parentID` and `title`. Deterministic session IDs prevent unbounded duplication. Upstream child-session support is the intended fix.

## License

MIT — see [LICENSE](LICENSE).