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

Works on any machine with git access once the repository is pushed; pin a commit with `github:0x4nur4g/opencode-advisors-v2#<commit>`.

**Local checkout:**

```bash
bun install          # dev dependencies only
```

```jsonc
{ "package": "/path/to/opencode-advisors-v2" }
```

The plugin ships a TypeScript source entry (`exports` → `src/index.ts`) and loads without a build step; `bun run build` remains available as optional local tooling.

The plugin is **disabled unless `enabled: true`** is set. There is no implicit activation from a sidecar config file.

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
bun run build    # optional local tooling: dist/index.js
bun run typecheck
bun test
```

## API Exports

```ts
import { parseOptions, resolveEffectiveModel } from "opencode-advisors-v2"
```

- `parseOptions(raw)` — strict validation; throws on unknown keys, out-of-range values, malformed model refs
- `resolveEffectiveModel(advisor, defaultModel?)` — returns `{ ref?, provenance }` where provenance is `"persona-override" | "advisor-default" | "follow-primary" | "no-model"`

### Deferred

- `followPrimary: true` is accepted in config but advisors using it are skipped until model-specific session reuse is proven (SPEC §8.3).
- `WATCHDOG.yml` roster discovery (`src/roster.ts`) is implemented but not wired into the runtime (Phase 2).

## Privacy

A cross-provider advisor means your transcript data reaches another provider. The plugin never sends binaries, redacts secrets before dispatch, and never logs full prompts by default. See `SPEC.md` §21 for the full security posture.

## Known Limitation

Advisor sessions are created as root sessions because the exposed V2 plugin `create` omits `parentID` and `title`. Deterministic session IDs prevent unbounded duplication. Upstream child-session support is the intended fix (SPEC §22.1).