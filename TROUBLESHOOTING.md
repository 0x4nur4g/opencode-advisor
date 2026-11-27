# Troubleshooting & Operational Lessons

Findings from debugging an opencode v2 chat failure that traced to a manually-created shim/compat file, not the plugin itself. Update this doc every time a new failure mode is found.

---

## Incident 2026-07-26: opencode v2 chat stopped responding

### Symptom

User sends any message in opencode v2 chat -> no response. The model generates output (logs show `stream providerID=... modelID=...`), but the chat UI never receives it.

### Root cause

A shim file at `~/.config/opencode/plugins/advisors-v2.ts`:

```ts
export { default } from "<repo>/src/index.ts"
```

This hand-made file re-exported the plugin's **TypeScript source** through the legacy generic file-plugin loader. The premise that made it fail was the shim, not `.ts` loading: opencode v2's plugin loader **does** execute TypeScript source (since beta-18286; this repository loads its `index.ts` entry with no build step). A file discovered under `~/.config/opencode/plugins/` is validated as a generic plugin module and must default-export an object with a `server()` method — the v2 `{ id, setup }` contract this plugin uses does not provide one.

### Two failure modes, same cause

1. **Hard crash (yesterday, 25 occurrences):** When the v2 plugin was loaded via the `plugins` config key with `package` pointing at the raw `.ts`, the loader partially loaded it. The tool registry got `undefined` tool descriptors. When the model tried to respond, the registry snapshot blew up:
   ```
   TypeError: t is not an Object. (evaluating '"~standard" in t')
     at ../plugin/src/v2/effect/internal/tool.ts:207:25
     at ToolRegistry.snapshot -> SessionContext.select -> SessionRunner.runSteps
   ```
   Each crash = one chat message that never got a response. 25 crashes between 22:18–22:50 on 2026-07-26.

2. **Clean rejection (after config revert):** After reverting `opencode.json` to remove the `plugins` key, the shim file remained in `~/.config/opencode/plugins/`. The loader now rejects it cleanly on every startup:
   ```
   failed to load plugin path=file:///.../advisors-v2.ts
   error="Plugin ... must default export an object with server()"
   ```
   This is non-fatal but noisy - and confusing because the plugin appears "registered" (file in plugins dir) but never actually loads.

### Fix applied

```bash
rm ~/.config/opencode/plugins/advisors-v2.ts
```

### Correct installation

Load the package through the V2 `plugins` configuration. No build is required for live loading; do not create a legacy file-plugin shim.

```jsonc
{
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-advisors-v2",
      "options": { "enabled": true }
    }
  ]
}
```

---

## Rules to avoid repeating this

### 1. Do not install a V2 promise plugin through a legacy file shim

A file discovered under `~/.config/opencode/plugins/` is validated as a generic plugin module with a `server` export. This package uses the V2 promise contract (`id` + `setup`) and belongs in the V2 `plugins` configuration.

### 2. No build step is required for live loading

The v2 loader executes TypeScript source (since beta-18286). `bun run bundle` remains optional local tooling (`dist/`); it is not required to load the plugin. The `bundle` script is available as:

```json
"scripts": {
  "typecheck": "tsc --noEmit",
  "test": "bun test",
  "bundle": "bun build src/index.ts --outdir dist --target node --format esm"
}
```

### 3. Smoke-test the entry before loading

Before loading the plugin into opencode v2, verify the entry actually default-exports a valid v2 plugin:

```bash
bun -e 'import("./index.ts").then(m => {
  const p = m.default;
  if (typeof p?.setup !== "function") throw new Error("not a valid v2 plugin");
  console.log("ok", p.id);
})'
```

If this fails, do not configure the package. If the log says `must default export an object with server()`, the package was sent through the legacy file-plugin loader; remove the file shim and use the V2 `plugins` configuration.

### 4. Check the log before declaring "chat is broken"

The log at `~/.local/share/opencode/log/opencode.log` tells you exactly what's wrong. Key grep patterns:

```bash
# Plugin load failures (non-fatal but noisy)
grep "failed to load plugin" ~/.local/share/opencode/log/opencode.log | tail

# Chat-blocking crashes (fatal - these are why chat doesn't respond)
grep "Failed to drain Session" ~/.local/share/opencode/log/opencode.log | tail

# Per-day count
grep "2026-07-27" ~/.local/share/opencode/log/opencode.log | grep -c "Failed to drain Session"
```

If `Failed to drain Session` count is > 0 for today, chat is broken by a tool registry crash. Find the `cause=` in the log - it's almost always a plugin returning a bad tool descriptor.

### 5. v1 plugins in the `plugin` array fail v2 schema validation - that's expected

Under opencode v2, all v1-style plugins in the `plugin` array will warn:
```
failed to load plugin target=oh-my-openagent@latest cause=SchemaError(Missing key "effect", "setup")
failed to load plugin target=ponytail.mjs cause=SchemaError(Expected object, got async function)
```

These are **non-fatal** - opencode v2 continues without them. Don't chase these warnings unless you actually need the plugin working under v2. They're v1 plugins running under a v2 loader; they need to be ported to v2's plugin contract to load.

### 6. The `plugins` config key (plural) is v2-only; `plugin` (singular) is v1

- `opencode.json` `"plugin": [...]` - v1 array of paths/packages, loaded by v1 loader
- `opencode.json` `"plugins": [{ "package": "...", "options": {...} }]` - v2 array with options, loaded by v2 loader

Mixing them causes confusion. The v2 `plugins` key accepts `package` pointing at a directory path or npm package name; the entry must default-export the v2 `{ id, setup }` contract. TypeScript source is supported (since beta-18286; no build step required).

### 7. When chat stops responding, check these in order

1. `ps aux | grep opencode` - is the process running?
2. `tail -30 ~/.local/share/opencode/log/opencode.log` - what's the last activity?
3. `grep "Failed to drain Session" ~/.local/share/opencode/log/opencode.log | tail` - tool registry crash?
4. `grep "failed to load plugin" ~/.local/share/opencode/log/opencode.log | tail` - plugin load failure?
5. `ls ~/.config/opencode/plugins/` - any stray shims?
6. `curl -sS --max-time 5 <provider baseURL>/v1/models` - is the model provider reachable?

### 8. The V2 entrypoint default-exports a literal `{ id, setup }` object

`src/index.ts` ends with:
```ts
export default plugin
```
where `plugin` is a literal object with `id` and `setup` — no `define()` wrapper and no `@opencode-ai/*` runtime import. This form is runtime-verified from beta-18286 through v2.0.5. Without `setup`, the loader rejects the plugin. A `server()` error instead indicates that the legacy file-plugin loader was used.

### 9. Keep a known-good `opencode.json` backup

The backup `opencode.json.bak` was critical for diagnosing this incident - it showed the `plugins` key that caused the registry crash. Always keep a backup before editing plugin config:
```bash
cp ~/.config/opencode/opencode.json ~/.config/opencode/opencode.json.bak
```

### 10. Isolate XDG directories and delete probe sessions

OpenCode shares a single session database (`~/.local/share/opencode/opencode.db`) across all directories, and the OpenCode mobile app lists sessions regardless of directory. Creating a new `/tmp/...` directory is **not** sufficient isolation: any `opencode` command run without isolated XDG paths writes into the main database.

When running live smoke checks or probes:

```bash
bun run probe   # isolated XDG + ephemeral ports + automatic session/dir cleanup
```

If running a manual `opencode serve` probe, always set isolated `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, and `OPENCODE_CONFIG` (and `env -u XDG_RUNTIME_DIR`) inside a disposable directory, and delete created sessions via `DELETE /api/session/<id>` (or `opencode session delete <id>`) in a `finally` / `trap` block so failures never leave sessions behind.

---

## Standard verification loop

Before declaring the plugin ready to load into opencode v2:

```bash
cd <repo>

# 1. Unit tests
bun test

# 2. Typecheck
bun run typecheck

# 3. Bundle (optional local tooling)
bun run bundle

# 4. Smoke-test the entry
bun -e 'import("./index.ts").then(m => {
  const p = m.default;
  if (typeof p?.setup !== "function") throw new Error("invalid v2 plugin");
  console.log("ok", p.id);
})'

# 5. Isolated live probe (never targets the shared service or default DB)
bun run probe
```

If any step fails, **do not** create a legacy file-plugin shim. Fix the failure first.

---

## Plugin is `active` but no advisor agents or commands appear

Symptom: the plugin reports `active`, but the `advisor-status` and
`advisor-reset` commands are missing and no advisor agent is registered.

Cause: every advisor needs a resolvable model reference at setup. The catalog
snapshot reads the provider list first, and that list omits config-defined
providers entirely and can lag models populated after plugin setup (for example
models added by a discovery plugin). Unresolved references skip the advisor, and
setup stops before registering agents, the session hook, and commands.

Fix behavior: when the provider-list snapshot cannot resolve a configured
reference, the plugin retries the direct model lookup on a bounded window
(fresh transform reads with backoff for up to 20 s), so late-populated models
still register; a model that never appears is skipped safely.

Check, in order:

1. Service log skip lines — `Skipped "…": no model configured (no_model state)`
   or `model variant not found in catalog` — they name the advisor and reason.
2. `GET /api/model` — confirm the referenced provider/model (and `#variant`
   when the ref has one) exists.
3. Reload — editing the plugin registration in `opencode.json` hot-reloads
   plugins without a restart; if the service keeps the old behavior, restart
   it (restarts drop running sessions).

---

## Runtime compatibility

Live-acceptance + v2.0.15 event note: see [docs/LIVE-ACCEPTANCE-20260924.md](./docs/LIVE-ACCEPTANCE-20260924.md) — on v2.0.15 `session.tool.called` carries the call id under `id` with no `name`; fixed in `10b0abb` (decode `session.tool.input.started` for the name; key `called`/`success`/`failed` by `id`). Tool-only steps now deliver reviews, and the reviewer transcript carries tool identity + outcome + bounded input/result values (full reviewer visibility, user directive 2026-09-24; recognized credential values masked by `redactSecrets`).

---

## File locations reference

| What | Path |
|---|---|
| opencode v2 config | `~/.config/opencode/opencode.json` |
| opencode v2 plugins dir (auto-loaded) | `~/.config/opencode/plugins/` |
| opencode v2 log | `~/.local/share/opencode/log/opencode.log` |
| opencode v2 main DB | `~/.local/share/opencode/opencode.db` |
| opencode v2 next DB | `~/.local/share/opencode/opencode-next.db` |
| opencode package cache | `~/.cache/opencode/` |
| This plugin source | `<repo>/src/` |
| This plugin tests | `<repo>/test/` |
| This plugin built output (after bundle) | `<repo>/dist/` |

---

## Changelog

- 2026-07-27: Initial doc. Recorded incident where `advisors-v2.ts` shim pointed at unbuilt `.ts` source, causing `Failed to drain Session` crashes and silent chat failure. Fix: remove shim, build plugin before re-adding.
- 2026-09-18: Model-resolution fallback. The provider-list snapshot omits config-defined providers and can lag models populated after setup; configured references it cannot resolve are now retried via direct draft reads on a bounded window (fresh transform registrations with backoff, up to 20 s). Late-populated models now register, unreachable models still skip safely, and every transform registration is disposed so hot-reloaded setups do not accumulate them.
- 2026-09-18: Passive-only review surface. Removed the manual review command and all model-callable advisor tools; reviews are strictly automated. `advisor-status` and `advisor-reset` are direct administrative commands that read or mutate in-memory runtime state and post synthetic notifications with zero model generation.
- 2026-09-18: Zero-wake command notifications. Command notifications now post `resume:false` — command invocation is proven zero-wake (no model execution scheduled).
- 2026-09-21: Event-envelope dual-shape normalization (hosts may wrap session-event payload fields under `event.data`; legacy top-level shape still accepted), explicit `delivery`/`resume` on advisory posts instead of the host default, and post-only bounded retry (success-gated dedupe commit; a failed post no longer suppresses the note).
- 2026-09-21: Advisor sessions now bind their configured provider/model/variant at creation (create-time `model`, a capability-shaped field accepted across host generations; the generate surface takes no model).
- 2026-09-24: Attention-parity delivery + hard interrupt shipped. Running notes of every severity now steer at the next provider-turn boundary (a queued note promoted behind pending user turns — strictly lower ordering than a normal chat message, which the host admits with default delivery `steer`). Idle nit/concern notes wake the session (`resume:true`) so the note becomes the next turn's input; idle blocker wake stays gated by `delivery.wakeOnTerminalBlocker`. `delivery.hardInterruptBlockers` is now implemented as an experimental explicit opt-in (probe-verified on opencode v2.0.15, 2026-09-24, resolved path only; no v2.0.16 advisors-v2 acceptance yet) and defaults to `false`: blocker + running + explicit `hardInterruptBlockers: true` interrupts the in-flight turn first, then posts the note with `resume:true` — interrupt FIRST, note SECOND (the reverse order parks the note in the inbox indefinitely, silent loss). The host documents no deadline/cancellation guarantee for `ctx.session.interrupt`: the bare await can hang review processing. User-interrupted rows still queue by design; cooldown no longer queues or demotes notes — it throttles repeated resolved hard interrupts only. Runtime-level counters (hard-interrupt attempted/succeeded/failed) are exposed on the runtime `getStatus()` surface (no-sessionID branch). Retries re-post with the effective delivery/resume actually attempted, so a successful interrupt is never undone by a recomputed queue decision.
- 2026-09-24: Quality-debt snapshot, recorded so it is not silently dropped: `ripwire --quality-delta` exits 2 after the v2.0.15 tool-event fix — 8 preexisting-worse majors, including `handleEvent` complexity 26→29 and `AdvisorRuntime` verbosity 1012→1041; 0 new-symbol debt. This is an honest historical snapshot, explicitly NOT a green claim and NOT asserted as a mandatory gate; update with re-measured numbers if the blocker change moves them.
- 2026-09-24: Release evidence for the attention-parity + hard-interrupt ship: full suite 233 pass / 0 fail / 607 expects; s1 live acceptance PASS all 14 checks on opencode v2.0.16 (interrupt FIRST then note, note carried into the resumed request, privacy markers absent). The s7 live assertion `exactly_one_note_request` failed on a HARNESS artifact only — the unscoped global note counter counted a sibling scenario's still-draining session, while every s7 session-scoped check passed (1 interrupt, 1 transcript note, 1 own note request). Remediation for future harnesses: scope note-request and advisor-request counters by sessionID (the global stub log counts sibling scenarios), and give each scenario a distinct control marker so a still-draining session cannot pick up the newest script via the flat control fallback. `ripwire --quality-delta` exits 2 with 13 gating preexisting-worse rows recorded above.
- 2026-09-24: Release evidence for the reviewer-visibility ship: full suite 234 pass / 0 fail / 603 expects; live visibility acceptance PASS on an isolated serve on opencode v2.0.16 — the reviewer request carried both the tool input marker and the tool output marker, and the fake Basic credential value was absent (markers only, ports left free). `ripwire --quality-delta` exits 2 with 8 gating preexisting-worse rows (down from 13, snapshot above); the reviewer-render surface symbols `onToolResult` complexity 22 and `renderTranscript` 20 are recorded as debt.
