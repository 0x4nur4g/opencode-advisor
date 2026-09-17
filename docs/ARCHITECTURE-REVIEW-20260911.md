# Architecture Review — 2026-09-11

Method: codebase-memory graph audit (Verify tier, gen 2026-08-25) + source reads.
Verdict: core SOUND, host surfaces UNVERIFIED/DRIFTED. No full rewrite.

## Verdicts

| Area | Verdict | Evidence |
|---|---|---|
| Entry shape | Sound but suboptimal | `index.ts:13,142`; `define()` is identity in 1.18.4 dist — zero runtime effect, but keeps sole runtime package import + weakens `as Plugin` compile-fail goal |
| Host envelopes | Drifted (existence-checked, shape-unverified) | `context.ts:111-143` asserts function presence only; `session`/`event`/`tool` absent from pinned `PluginContext` types; all call-site envelopes unverified live |
| Agent upsert | Unverified (creation) | `agents.ts:81-96` updates nonexistent `advisor/*` IDs; `effect/agent.d.ts` unspecified; tests mock transform as no-op. Sibling live finding (beta-19381): `update()` on file agents runs clean, changes nothing |
| Hook naming | Sound | Only `"context"` in tree (`index.ts:95`); divergence documented in UPSTREAM |
| TUI | Sound vs 1.18.4, unverified vs live | All `api.*` symbols exist in pinned `tui.d.ts` with callers; zero `context.*`/`@opencode/plugin` in tree — port only if runtime serves new API |
| Roster | Dead | `roster.ts` ~787 lines, 0 callers, `yaml` in devDeps only |
| followPrimary | Deferred by design | Parse/skip consistent; no action |
| Failure paths | Sound, 1 residual | `onContext` lines 240-258 pre-try can reject into host on malformed events |
| Cycles | Sound | 1 benign SCC: `processQueue ↔ scanPendingPrimaries`, flag-guarded |

## Ranked fixes (smallest first)

1. `runtime.ts:232-289` — extend `onContext` try to function top (only host-reject path).
2. Live-probe `agents.update` creation on current runtime before any agent work; same probe covers `commands.update` (`commands.ts:19-31`).
3. `index.ts:1,13,124,142` — literal `{id, setup}` export; drop sole runtime package import.
4. One acceptance probe pinning beta-injected envelopes (hook arity, subscribe fields, tool form + execCtx + return envelope, generate/synthetic shapes); record in SPEC.
5. `src/tui/` — determine live TUI API via one live load; port only if `context.*`.
6. `roster.ts` + `package.json:13-21` — wire (`yaml` → dependencies) or delete.
7. `followPrimary` — no action unless model-reuse sessions land.

## Limitations

Graph gen 2026-08-25 (~17d stale); host runtime not indexed; live probes outstanding.
