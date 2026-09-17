# Troubleshooting & Operational Lessons

Findings from debugging opencode v2 chat failures caused by this plugin. Update this doc every time a new failure mode is found.

---

## Incident 2026-07-26: opencode v2 chat stopped responding

### Symptom

User sends any message in opencode v2 chat -> no response. The model generates output (logs show `stream providerID=... modelID=...`), but the chat UI never receives it.

### Root cause

A shim file at `~/.config/opencode/plugins/advisors-v2.ts`:

```ts
export { default } from "/Users/notme/tools/opencode-advisors-v2/src/index.ts"
```

This re-exports from the v2 plugin's **TypeScript source**. opencode v2's plugin loader cannot execute `.ts` source - it needs a built `.mjs`/`.js` module that default-exports an object with a `server()` method (or whatever shape `@opencode-ai/plugin/v2/promise`'s `define()` returns).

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

Build the package, then load it through the V2 `plugins` configuration. Do not create a legacy file-plugin shim.

```bash
bun run build
```

```jsonc
{
  "plugins": [
    {
      "package": "/Users/notme/tools/opencode-advisors-v2",
      "options": { "enabled": true }
    }
  ]
}
```

---

## Rules to avoid repeating this

### 1. Do not install a V2 promise plugin through a legacy file shim

A file discovered under `~/.config/opencode/plugins/` is validated as a generic plugin module with a `server` export. This package uses the V2 promise contract (`id` + `setup`) and belongs in the V2 `plugins` configuration after it is built.

### 2. The plugin must build before it can be tested live

`package.json` must have a `build` script. Without it, the plugin cannot be loaded into opencode v2 - only unit-tested in isolation.

```json
"scripts": {
  "typecheck": "tsc --noEmit",
  "test": "bun test",
  "build": "bun build src/index.ts --outdir dist --target=bun --format=esm"
}
```

### 3. Smoke-test the built module before loading

Before dropping a shim into `~/.config/opencode/plugins/`, verify the built module actually default-exports a valid v2 plugin:

```bash
bun -e 'import("./dist/index.js").then(m => {
  const p = m.default;
  if (typeof p?.setup !== "function") throw new Error("not a valid v2 plugin");
  console.log("ok", p.id);
})'
```

If this fails, do not configure the package. If the log says `must default export an object with server()`, the package was sent through the wrong loader; remove the file shim and use the V2 `plugins` configuration.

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

Mixing them causes confusion. The v2 `plugins` key accepts `package` pointing at a built module path or npm package name. It does **not** accept `.ts` source.

### 7. When chat stops responding, check these in order

1. `ps aux | grep opencode` - is the process running?
2. `tail -30 ~/.local/share/opencode/log/opencode.log` - what's the last activity?
3. `grep "Failed to drain Session" ~/.local/share/opencode/log/opencode.log | tail` - tool registry crash?
4. `grep "failed to load plugin" ~/.local/share/opencode/log/opencode.log | tail` - plugin load failure?
5. `ls ~/.config/opencode/plugins/` - any stray shims pointing at unbuilt source?
6. `curl -sS --max-time 5 <provider baseURL>/v1/models` - is the model provider reachable?

### 8. The V2 promise entrypoint must export through `define()`

`src/index.ts` must end with:
```ts
export default define(plugin)
```
where `plugin` is an object with `id` and `setup`. Without `define()`, the loader sees a plain object and rejects it. Without `setup`, the loader rejects it. A `server()` error instead indicates that the generic file-plugin loader was used.

> **Addendum (2026-09-11):** the statement above is stale. A literal
> `export default { id, setup }` object — no `define()`, no `@opencode-ai/*`
> runtime import — is runtime-verified to register/activate on current betas
> (see parent-tree doc `opencode-v2-plugin-raw-object-export.md`;
> `define()` is identity in pinned 1.18.4). This plugin now ships that literal form.

### 9. Keep a known-good `opencode.json` backup

The backup `opencode.json.bak` was critical for diagnosing this incident - it showed the `plugins` key that caused the registry crash. Always keep a backup before editing plugin config:
```bash
cp ~/.config/opencode/opencode.json ~/.config/opencode/opencode.json.bak
```

### 10. Test in a clean directory

Stale session state in `~/.local/share/opencode/storage/` can mask or cause issues. When smoke-testing the plugin live, start opencode v2 in a fresh directory:
```bash
mkdir -p /tmp/oc2-test && cd /tmp/oc2-test && opencode2
```
This avoids picking up session state from other projects.

---

## Standard verification loop

Before declaring the plugin ready to load into opencode v2:

```bash
cd /Users/notme/tools/opencode-advisors-v2

# 1. Unit tests
bun test

# 2. Typecheck
bun run typecheck

# 3. Build
bun run build

# 4. Smoke-test the built module
bun -e 'import("./dist/index.js").then(m => {
  const p = m.default;
  if (typeof p?.setup !== "function") throw new Error("invalid v2 plugin");
  console.log("ok", p.id);
})'

# 5. Drop shim and load live
cp <shim> ~/.config/opencode/plugins/advisors-v2.ts
cd /tmp && opencode2
# In chat: /api/plugin  ->  should list opencode.advisors
# Send a message ->  should respond, no "Failed to drain" in log
```

If any step fails, **do not** drop the shim into `~/.config/opencode/plugins/`. Fix the build first.

---

## File locations reference

| What | Path |
|---|---|
| opencode v2 config | `~/.config/opencode/opencode.json` |
| opencode v2 plugins dir (auto-loaded) | `~/.config/opencode/plugins/` |
| opencode v2 log | `~/.local/share/opencode/log/opencode.log` |
| opencode v2 main DB | `~/.local/share/opencode/opencode.db` |
| opencode v2 next DB | `~/.local/share/opencode/opencode-next.db` |
| opencode v2 TUI DB | `~/.local/share/opencode/opencode-tui-v2.db` |
| opencode package cache | `~/.cache/opencode/` |
| This plugin source | `/Users/notme/tools/opencode-advisors-v2/src/` |
| This plugin tests | `/Users/notme/tools/opencode-advisors-v2/test/` |
| This plugin built output (after build) | `/Users/notme/tools/opencode-advisors-v2/dist/` |

---

## Changelog

- 2026-07-27: Initial doc. Recorded incident where `advisors-v2.ts` shim pointed at unbuilt `.ts` source, causing `Failed to drain Session` crashes and silent chat failure. Fix: remove shim, build plugin before re-adding.
