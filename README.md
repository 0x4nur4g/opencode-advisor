# opencode-advisors-v2

Native OpenCode V2 advisor/watchdog plugin. Attaches passive reviewer personas to an OpenCode session. Each reviewer observes completed primary-agent model steps, independently checks for mistakes or drift, and emits at most one concise note (nit / concern / blocker).

## Install

```bash
bun install
bun run build        # produces dist/index.js
```

Add to your OpenCode config (`~/.config/opencode/config.json`):

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-advisors-v2",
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

The plugin is **disabled unless `enabled: true`** is set. There is no implicit activation from `~/.config/opencode/advisors.json`.

## Configuration

See `SPEC.md` for the full configuration reference. Key options:

| Key | Default | Notes |
|---|---|---|
| `enabled` | `false` | Must be `true` to activate |
| `defaultModel` | — | `provider/model#variant` |
| `advisors` | `[]` | Array of persona definitions |
| `review.mode` | `"async"` | `"async"` or `"sync"` |
| `review.maxParallel` | `3` | `1..8` |
| `review.timeoutMs` | `30000` | `1000..120000` |
| `delivery.immuneTurns` | `3` | `0..20` |

Out-of-range values are rejected with a path-specific error, not silently clamped.

## Build

```bash
bun run build    # dist/index.js + dist/tui/index.js
bun run typecheck
bun test
```

## API Exports

```ts
import { parseOptions, resolveEffectiveModel } from "opencode-advisors-v2"
import { tui } from "opencode-advisors-v2/tui"
```

- `parseOptions(raw)` — strict validation; throws on unknown keys, out-of-range values, malformed model refs
- `resolveEffectiveModel(advisor, defaultModel?)` — returns `{ ref?, provenance }` where provenance is `"persona-override" | "advisor-default" | "follow-primary" | "no-model"`
- `opencode-advisors-v2/tui` — optional TUI companion (slash commands, status route, availability indicator)

### Deferred

- `followPrimary: true` is accepted in config but advisors using it are skipped until model-specific session reuse is proven (SPEC §8.3).
- `WATCHDOG.yml` roster discovery (`src/roster.ts`) is implemented but not wired into the runtime (Phase 2).

## Privacy

A cross-provider advisor means your transcript data reaches another provider. The plugin never sends binaries, redacts secrets before dispatch, and never logs full prompts by default. See `SPEC.md` §21 for the full security posture.

## Known Limitation

Advisor sessions are created as root sessions because the exposed V2 plugin `create` omits `parentID` and `title`. Deterministic session IDs prevent unbounded duplication. Upstream child-session support is the intended fix (SPEC §22.1).