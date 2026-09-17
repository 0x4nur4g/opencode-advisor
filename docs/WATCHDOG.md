# WATCHDOG - Guidance & Roster Configuration

## Overview

The OpenCode advisors plugin uses two parallel file formats for reviewer
configuration:

| File | Purpose | Phase | Runtime status |
|------|---------|-------|----------------|
| `WATCHDOG.md` | Reviewer-only **attention guidance** (Markdown) | MVP (discovery) | **Wired** via `discoverWatchdog()` in runtime |
| `WATCHDOG.yml` | **Roster**: named advisors, models, instructions, tool declarations | Phase 2 | **Deferred** — `src/roster.ts` is implemented but not imported by the runtime |

The distinction matters: `WATCHDOG.md` is raw reviewer attention data
discovered as escaped XML blocks; `WATCHDOG.yml` is structured config that
defines _which advisors exist_ and _how they behave_.

## Discovery Order

Both file types are discovered **broad-to-specific** in this order:

1. `~/.config/opencode/WATCHDOG.{yml,yaml}` - user-level global
2. `WATCHDOG.{yml,yaml}` and `.opencode/WATCHDOG.{yml,yaml}` from **project root** toward the **session directory** - project-level descending
3. `~/.config/omp/WATCHDOG.{yml,yaml}` - OMP paths (**only** when `guidance.ompPaths: true`)

The same `.yml` and `.yaml` extensions are equivalent; `.yml` is preferred
for canonical paths. WATCHDOG.md discovery uses the identical walk (implemented
in `src/guidance.ts`).

## WATCHDOG.yml Schema

### Top-level keys

```yaml
enabled: true          # boolean - whether the roster is active (default: true)
instructions: |        # string - shared instructions for all advisors
  These are concatenated broad-to-specific.
  They form the baseline before persona-specific instructions.

advisors:              # array - named advisor definitions
  - name: "security"   # string (required) - display name, slugified for id
    enabled: true      # boolean (default: true) - per-advisor toggle
    model: "anthropic/claude-sonnet-4-20250514"  # string - provider/model ref
    instructions: |    # string - persona-specific instructions
      You are a security reviewer...
    tools:             # string[] - declarations rejected in this release
      - read
      - grep
      - glob
```

### Merge Semantics

Files are merged in discovery order (broad -> specific):

| Key | Merge rule |
|-----|------------|
| `enabled` (top-level) | **Last file wins** - the most specific file's value |
| `instructions` (shared) | **Concatenated** in discovery order with `\n\n` separator |
| `advisors[*].enabled` | **Last file wins** for same slug |
| `advisors[*].model` | **Last file wins** for same slug |
| `advisors[*].instructions` | **Concatenated** for same slug across files |
| `advisors[*].tools` | **Last file wins** for same slug |

Persona text **extends** rather than replaces the safety baseline. A more
specific file's shared instructions are appended after the broader file's
instructions; a more specific file's persona instructions for the same slug
are appended after the broader file's persona instructions.

### Unknown Keys

Unknown keys at any level produce **path-specific warnings** in the
`diagnostics` array. They are never silently dropped. The file is still
parsed - unknown keys do not cause a hard failure.

### Malformed Values

Malformed values (wrong types, missing required fields) produce **path-specific
errors** in the `diagnostics` array. The affected entry is skipped (if it's
an advisor) or the entire file is skipped (if the top-level structure is
invalid). A bad project config cannot kill the session.

## Tool Grants - Validation Only

**The initial release grants no workspace tools.** Tool grants in
`WATCHDOG.yml` are parsed and validated but **not applied**:

- **Empty `tools: []`** - explicit "no tools" - accepted with no warning.
- **Any non-empty list**, including `read`, `grep`, and `glob`, is **rejected** and recorded in `unsupportedTools` until Phase 5's lifecycle and permission gates are met.
- Mutating and unknown tool names are rejected by the same rule.

The `hasUnsupportedTools()` and `advisorsWithUnsupportedTools()` helpers let
the caller decide whether to warn or error. The roster still loads; tools
are just flagged.

### Why Validation-Only?

Current OMP can broaden a persona's grant through `WATCHDOG.yml`, including
mutating tools. That grant bypasses the primary approval wrapper and is
explicitly dangerous. This V2 plugin intentionally starts with transcript-only
review. A later read-only investigation mode requires clean child-session
lifecycle and verified permission behavior (SPEC section 4.4).

## @path Imports

**NOT expanded in the MVP (Phase 2).** SPEC §9: the MVP omits `@path`
imports and YAML roster parsing.

- Lines matching `@path/to/file` (or the `@import` alias) at the start of a
  line are **kept as literal text** inside the escaped
  `<review-attention>` block. They are never resolved against the
  filesystem, never read, and never stripped.
- No containment, cycle-detection, depth, or size guarantees apply to
  imports because no import resolution happens in the MVP.
- Phase 2 will add import expansion together with the containment, realpath,
  cycle, depth, and aggregate-size guarantees described here. Do not rely on
  `@path` references reaching reviewer models in the MVP.

## Canonical Example

### `~/.config/opencode/WATCHDOG.yml` (user-level, broad)

```yaml
instructions: |
  Always review for security issues first.
  Flag any hardcoded secrets or exposed credentials.

advisors:
  - name: "Security"
    model: "anthropic/claude-sonnet-4-20250514"
    instructions: |
      You are a security reviewer. Check for:
      - Hardcoded secrets
      - Insecure cryptography
      - Missing input validation

  - name: "Performance"
    enabled: false
```

### `WATCHDOG.yml` (project root, more specific)

```yaml
instructions: |
  This is a TypeScript project. Flag `any` types and missing exhaustiveness checks.

advisors:
  - name: "Security"
    model: "anthropic/claude-opus-4-20250514"
    instructions: |
      Additionally, check for prototype pollution and unsafe DOM manipulation.
```

### Merged Result

- **Shared instructions**: "Always review for security issues first..." + "This is a TypeScript project..."
- **Security advisor**: `enabled: true`, model `anthropic/claude-opus-4-20250514` (overridden), instructions concatenated
- **Performance advisor**: `enabled: false` (from the user-level file)

## Unsupported Tool Grants Example

```yaml
advisors:
  - name: "Dangerous"
    tools:
      - read
      - write
      - bash
      - edit
```

This produces `unsupportedTools: ["read", "write", "bash", "edit"]` on the
"Dangerous" advisor. No tool is granted.

## Privacy & Security

- `WATCHDOG.yml` files are read locally and are not uploaded as files.
- Instruction text from WATCHDOG.md files is included in the
  reviewer prompt and therefore sent to the advisor model provider. In the
  MVP it is also redacted for secret-like patterns before provider dispatch
  (SPEC §15/§21).
- Tool grants are **not applied** in this release. The reviewer has no
  workspace tool access.
- WATCHDOG.md discovery never walks outside the project root toward the
  session directory. `@path`/`@import` lines are **not** resolved or read in
  the MVP, so no import path can escape anything.
- OMP paths are **opt-in only** (`guidance.ompPaths: true`). The default is
  `false` to avoid activating another tool's private config.

## API Reference

### `src/roster.ts`

```ts
// Discover and parse WATCHDOG.yml/yaml files broad-to-specific.
export async function discoverRoster(
  projectRoot: string,
  sessionDir: string,
  ompPaths: boolean,
): Promise<DiscoveredRoster>

// Check if any advisor has unsupported tool grants.
export function hasUnsupportedTools(roster: DiscoveredRoster): boolean

// Return advisors with unsupported tool grants.
export function advisorsWithUnsupportedTools(
  roster: DiscoveredRoster,
): DiscoveredAdvisor[]
```

### Types

```ts
export interface RosterDiagnostic {
  path: string               // absolute file path
  message: string            // human-readable diagnostic
  severity: "warning" | "error"
}

export interface DiscoveredAdvisor {
  name: string               // display name
  slug: string               // slugified id
  enabled: boolean           // per-advisor toggle
  model?: string             // raw model ref (caller resolves)
  instructions?: string      // merged persona instructions
  unsupportedTools?: string[] // rejected tool names (if any)
}

export interface DiscoveredRoster {
  enabled: boolean           // top-level roster enabled
  advisors: DiscoveredAdvisor[]  // merged advisors in discovery order
  sharedInstructions?: string    // concatenated shared instructions
  diagnostics: RosterDiagnostic[] // all diagnostics from discovery
}
```

## Integration Notes

### Required Dependency

The `yaml` package (v2.9.0+ tested) is used for YAML parsing. It is **not** a
direct dependency of the MVP package because roster discovery is deferred and
unreachable from the published entrypoints. When wiring Phase 2:

```bash
bun add yaml
```

The import is isolated in `src/roster.ts` - no other module imports `yaml`.
Typecheck of `src/roster.ts` still resolves `yaml` via the hoisted transitive
copy from the lockfile when present locally.

### Runtime Wiring (NOT YET CONNECTED)

**Status: deferred.** `src/roster.ts` is not imported from `src/index.ts`,
`src/runtime.ts`, or any other live entrypoint. Plugin options remain the only
roster source in MVP. When Phase 2 lands, call `discoverRoster()` alongside
`discoverWatchdog()` — a typical integration point in `src/runtime.ts` would be:

```ts
import { discoverRoster } from "./roster.js"

// In the runtime's processCoalesced or similar:
const roster = await discoverRoster(
  projectRoot,
  sessionDir,
  options.guidance.ompPaths,
)
if (roster.diagnostics.length > 0) {
  // Log diagnostics
}
if (hasUnsupportedTools(roster)) {
  // Warn or error
}
```

### No Circular Imports

`src/roster.ts` does not import from `options.ts`, `runtime.ts`, or any other
project module. It only imports from `node:*` builtins and `yaml`. This means
it can be imported by `options.ts`, `runtime.ts`, or any other module without
creating a cycle.