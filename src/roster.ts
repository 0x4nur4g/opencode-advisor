/**
 * Phase 2: WATCHDOG.yml roster discovery and parsing.
 *
 * Walks the same broad-to-specific path order as WATCHDOG.md discovery
 * (guidance.ts) but for `WATCHDOG.yml` / `WATCHDOG.yaml` files.  Merges
 * deterministically: more-specific entries override same-slug scalar fields
 * while shared instructions concatenate broad-to-specific.
 *
 * Tool grants are VALIDATION-ONLY in this release.  Any non-empty or
 * tool list is recorded as unsupported; the caller decides
 * whether to error or warn.  The initial release grants no workspace
 * tools (SPEC section 4.4 / section 28).
 *
 * Unknown keys and malformed values produce path-specific diagnostics;
 * there is no silent fallback.
 *
 * Imports are self-contained: this module does NOT import ParsedOptions
 * or any other project type to avoid circular dependencies.
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, dirname as pathDirname } from "node:path";
import { parse as yamlParse, parseDocument } from "yaml";

// -- Package-scoped YAML import - explicit here so the integration report
//    can document the dependency.  The `yaml` package (v2.9+ used here)
//    provides `parse()` and `parseDocument()`; the latter is used for
//    unknown-key detection via its CST node tree.

// -- Constants -----------------------------------------------------------

/** Maximum file size for WATCHDOG.yml/yaml (256 KB). */
const MAX_FILE_SIZE = 256 * 1024;

/** Maximum recursion depth and aggregate bytes for @path imports. */
const MAX_IMPORT_DEPTH = 8;
const MAX_IMPORT_BYTES = 256 * 1024;

/** Known YAML file extensions for roster discovery. */
const YAML_EXTS = [".yml", ".yaml"];

// -- Types ---------------------------------------------------------------

/** A single diagnostic emitted during discovery or parsing. */
export interface RosterDiagnostic {
  /** Absolute path of the file that produced this diagnostic. */
  path: string;
  message: string;
  severity: "warning" | "error";
}

/** A single discovered advisor from the merged roster. */
export interface DiscoveredAdvisor {
  name: string;
  slug: string;
  enabled: boolean;
  /** Raw model selector string (e.g. `"anthropic/claude-sonnet-4-20250514"`).
   *  Caller is responsible for resolving via parseModelRef / catalog. */
  model?: string;
  /** Persona-specific instructions, merged from all occurrences of this slug.
   *  Later (more-specific) files override the scalar fields; instructions
   *  from each file are concatenated. */
  instructions?: string;
  /** Non-empty tool grants that were detected and rejected.
   *  Empty only when the advisor had no tool grants. */
  unsupportedTools?: string[];
}

/** The fully-merged roster discovered from the search path. */
export interface DiscoveredRoster {
  /** Whether the roster is enabled at the top level.  The last file's
   *  `enabled` key wins; if no file sets it, defaults to `true`. */
  enabled: boolean;
  /** Merged advisors, keyed by slug.  Order is discovery order (first
   *  occurrence wins for position). */
  advisors: DiscoveredAdvisor[];
  /** Shared instructions concatenated from all files in discovery order
   *  (broad to specific). */
  sharedInstructions?: string;
  /** All diagnostics collected during discovery and parsing. */
  diagnostics: RosterDiagnostic[];
}

/** Raw (single-file) schema before merge. */
interface RawRosterEntry {
  enabled?: boolean;
  name: string;
  /** Slugified name, computed during parsing. */
  slug: string;
  model?: string;
  tools?: string[];
  instructions?: string;
}

interface RawRosterFile {
  enabled?: boolean;
  instructions?: string;
  advisors?: RawRosterEntry[];
}

// -- Slugify -------------------------------------------------------------

/** Self-contained slugify (avoids importing from options.ts). */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/, "");
}

// -- File-system helpers -------------------------------------------------

/** Read a file if it exists and is within the size bound. Returns null on skip. */
async function readFileIfBounded(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    if (info.size > MAX_FILE_SIZE) return null;
    if (info.size === 0) return null;
    const content = await readFile(filePath, "utf-8");
    return content.trim() ? content : null;
  } catch {
    return null;
  }
}

/** Check if `child` is within (or equal to) `parent`. */
function isWithin(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// -- Path discovery ------------------------------------------------------

/** Resolve a file path to an absolute, normalised form. */
function normPath(p: string): string {
  return resolve(p);
}

// -- Unknown-key detection (CST-level) -----------------------------------

/**
 * Collect unknown keys from a YAML mapping node using the CST.
 * `parseDocument` preserves comments and mapping structure so we can
 * compare against the known-key set without re-serialising.
 */
function detectUnknownKeys(
  rawYaml: string,
  knownKeys: Set<string>,
  path: string,
): RosterDiagnostic[] {
  const diags: RosterDiagnostic[] = [];
  try {
    const doc = parseDocument(rawYaml);
    const root = doc.contents;
    if (!root || !("items" in (root as unknown as Record<string, unknown>))) return diags;
    const map = root as { items: Array<{ key: unknown }> };
    if (!Array.isArray(map.items)) return diags;
    for (const item of map.items) {
      const key = typeof item.key === "string" ? item.key : String(item.key ?? "");
      if (!knownKeys.has(key) && key !== "") {
        diags.push({
          path,
          message: `Unknown key "${key}" at top level`,
          severity: "warning",
        });
      }
    }
  } catch {
    // CST parse failure is handled by the YAML parse step; skip CST diagnostics.
  }
  return diags;
}

// -- Tool validation -----------------------------------------------------

/**
 * Validate a tools list.  Returns the list of unsupported tool names
 * (non-empty means at least one tool was rejected). Phase 5 is capability
 * gated, so every non-empty grant remains unsupported, including read-only
 * names that may be enabled in a later release.
 */
function validateTools(tools: string[] | undefined): string[] | undefined {
  if (tools === undefined) return undefined;
  if (tools.length === 0) return undefined; // explicit empty = no tools = fine
  const unsupported = new Set<string>();
  for (const t of tools) {
    const norm = t.trim().toLowerCase();
    if (norm === "") continue;
    unsupported.add(norm);
  }
  return unsupported.size > 0 ? [...unsupported] : undefined;
}

// -- @path import resolution ---------------------------------------------

/**
 * Resolve @path imports within instruction text.  Lines matching
 * `@path/to/file` (at start of line, optional whitespace) are treated
 * as file references relative to the importing file's directory.
 * Cycle protection via `seen` set, depth limit via `MAX_IMPORT_DEPTH`.
 *
 * Returns the expanded text with imports inlined, or the original text
 * if no imports were found.
 */
async function resolveImports(
  text: string,
  importingFile: string,
  projectRoot: string,
  seen: Set<string>,
  depth: number,
  budget: { remaining: number },
  diagnostics: RosterDiagnostic[],
): Promise<string> {
  if (depth > MAX_IMPORT_DEPTH) {
    diagnostics.push({
      path: importingFile,
      message: `@path import depth exceeded (max ${MAX_IMPORT_DEPTH})`,
      severity: "error",
    });
    return text;
  }

  const baseDir = pathDirname(importingFile);
  const lines = text.split("\n");
  const resultLines: string[] = [];

  for (const line of lines) {
    const match = line.match(/^\s*@(?:path(?:\s+|\/)|import\s+)(\S+)/);
    if (!match) {
      resultLines.push(line);
      continue;
    }

    const rawPath = match[1].trim();
    const resolved = resolve(baseDir, rawPath);
    const canonicalRoot = await realpath(projectRoot).catch(() => resolve(projectRoot));
    const canonicalPath = await realpath(resolved).catch(() => resolved);

    // Project-root containment check
    if (!isWithin(canonicalRoot, canonicalPath)) {
      diagnostics.push({
        path: importingFile,
        message: `@path import "${rawPath}" resolves outside project root, skipping`,
        severity: "error",
      });
      resultLines.push(line); // Keep the @path line as-is
      continue;
    }

    if (seen.has(canonicalPath)) {
      diagnostics.push({
        path: importingFile,
        message: `@path import cycle detected for "${rawPath}", skipping`,
        severity: "error",
      });
      resultLines.push(line);
      continue;
    }

    seen.add(canonicalPath);

    const imported = await readFileIfBounded(canonicalPath);
    if (imported === null) {
      diagnostics.push({
        path: importingFile,
        message: `@path import "${rawPath}" not found or too large, skipping`,
        severity: "warning",
      });
      resultLines.push(line);
      continue;
    }

    const importedBytes = Buffer.byteLength(imported, "utf8");
    if (importedBytes > budget.remaining) {
      diagnostics.push({
        path: importingFile,
        message: `@path import byte budget exceeded (max ${MAX_IMPORT_BYTES})`,
        severity: "error",
      });
      resultLines.push(line);
      continue;
    }
    budget.remaining -= importedBytes;

    // Recurse into nested @path imports within the imported file
    const expanded = await resolveImports(
      imported,
      canonicalPath,
      projectRoot,
      seen,
      depth + 1,
      budget,
      diagnostics,
    );
    resultLines.push(expanded);
  }

  return resultLines.join("\n");
}

// -- Single-file parsing -------------------------------------------------

const KNOWN_TOP_KEYS = new Set(["enabled", "instructions", "advisors"]);
const KNOWN_ADVISOR_KEYS = new Set(["name", "enabled", "model", "tools", "instructions"]);

/**
 * Parse a single WATCHDOG.yml/yaml file.  Returns the parsed roster
 * and any diagnostics.  Malformed files are logged and skipped (never
 * thrown) so a bad project config cannot kill the session.
 */
async function parseRosterFile(
  filePath: string,
  projectRoot: string,
): Promise<{ parsed: RawRosterFile | null; diagnostics: RosterDiagnostic[] }> {
  const diagnostics: RosterDiagnostic[] = [];
  const content = await readFileIfBounded(filePath);

  if (content === null) {
    // File doesn't exist or is empty; not an error, just skip.
    return { parsed: null, diagnostics };
  }

  // CST-level unknown-key detection (before schema validation)
  const topDiags = detectUnknownKeys(content, KNOWN_TOP_KEYS, filePath);
  diagnostics.push(...topDiags);

  // Parse YAML
  let parsed: unknown;
  try {
    parsed = yamlParse(content);
  } catch (err) {
    diagnostics.push({
      path: filePath,
      message: `YAML parse error: ${String(err)}`,
      severity: "error",
    });
    return { parsed: null, diagnostics };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    diagnostics.push({
      path: filePath,
      message: "Expected a YAML mapping (object) at top level",
      severity: "error",
    });
    return { parsed: null, diagnostics };
  }

  const obj = parsed as Record<string, unknown>;
  const normalizedProjectRoot = resolve(projectRoot);
  const normalizedFile = resolve(filePath);
  const importRoot = isWithin(normalizedProjectRoot, normalizedFile) ? normalizedProjectRoot : pathDirname(normalizedFile);
  const importBudget = { remaining: MAX_IMPORT_BYTES };

  // -- Validate top-level keys ---------------------------------------
  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    diagnostics.push({
      path: filePath,
      message: `"enabled" must be a boolean, got ${typeof obj.enabled}`,
      severity: "error",
    });
    // Continue parsing; this is a non-fatal schema error per file.
  }

  if (obj.instructions !== undefined && typeof obj.instructions !== "string") {
    diagnostics.push({
      path: filePath,
      message: `"instructions" must be a string, got ${typeof obj.instructions}`,
      severity: "error",
    });
    return { parsed: null, diagnostics };
  }

  if (obj.advisors !== undefined) {
    if (!Array.isArray(obj.advisors)) {
      diagnostics.push({
        path: filePath,
        message: `"advisors" must be an array, got ${typeof obj.advisors}`,
        severity: "error",
      });
      return { parsed: null, diagnostics };
    }
  }

  // -- Expand @path imports in shared instructions -------------------
  let instructions: string | undefined;
  if (typeof obj.instructions === "string" && obj.instructions.trim()) {
    instructions = await resolveImports(
      obj.instructions,
      filePath,
      importRoot,
      new Set<string>(),
      0,
      importBudget,
      diagnostics,
    );
    if (!instructions.trim()) instructions = undefined;
  }

  // -- Parse advisors ------------------------------------------------
  const advisorsRaw = (obj.advisors ?? []) as unknown[];
  const advisors: RawRosterEntry[] = [];
  const seenSlugs = new Set<string>();

  for (let i = 0; i < advisorsRaw.length; i++) {
    const a = advisorsRaw[i];
    if (typeof a !== "object" || a === null || Array.isArray(a)) {
      diagnostics.push({
        path: filePath,
        message: `advisors[${i}] must be an object, got ${Array.isArray(a) ? "array" : typeof a}`,
        severity: "error",
      });
      continue;
    }

    const entry = a as Record<string, unknown>;

    // Unknown keys at advisor level
    for (const key of Object.keys(entry)) {
      if (!KNOWN_ADVISOR_KEYS.has(key)) {
        diagnostics.push({
          path: filePath,
          message: `Unknown key "${key}" at advisors[${i}]`,
          severity: "warning",
        });
      }
    }

    // name (required)
    const name = entry.name;
    if (typeof name !== "string" || name.trim() === "") {
      diagnostics.push({
        path: filePath,
        message: `advisors[${i}].name must be a non-empty string`,
        severity: "error",
      });
      continue;
    }

    const slug = slugify(name);
    if (slug === "") {
      diagnostics.push({
        path: filePath,
        message: `advisors[${i}].name produces empty slug`,
        severity: "error",
      });
      continue;
    }

    if (seenSlugs.has(slug)) {
      diagnostics.push({
        path: filePath,
        message: `Duplicate advisor slug "${slug}" at advisors[${i}]`,
        severity: "error",
      });
      continue;
    }
    seenSlugs.add(slug);

    // enabled
    let enabled: boolean | undefined;
    if (entry.enabled !== undefined) {
      if (typeof entry.enabled !== "boolean") {
        diagnostics.push({
          path: filePath,
          message: `advisors[${i}].enabled must be a boolean`,
          severity: "error",
        });
      } else {
        enabled = entry.enabled;
      }
    }

    // model
    let model: string | undefined;
    if (entry.model !== undefined) {
      if (typeof entry.model !== "string") {
        diagnostics.push({
          path: filePath,
          message: `advisors[${i}].model must be a string`,
          severity: "error",
        });
      } else if (entry.model.trim() === "") {
        diagnostics.push({
          path: filePath,
          message: `advisors[${i}].model must be a non-empty string`,
          severity: "error",
        });
      } else {
        model = entry.model.trim();
      }
    }

    // Tools are validation-only in this release.
    let tools: string[] | undefined;
    if (entry.tools !== undefined) {
      if (!Array.isArray(entry.tools)) {
        diagnostics.push({
          path: filePath,
          message: `advisors[${i}].tools must be an array`,
          severity: "error",
        });
      } else {
        tools = [];
        for (let toolIndex = 0; toolIndex < entry.tools.length; toolIndex++) {
          const tool = entry.tools[toolIndex];
          if (typeof tool !== "string" || tool.trim() === "") {
            diagnostics.push({
              path: filePath,
              message: `advisors[${i}].tools[${toolIndex}] must be a non-empty string`,
              severity: "error",
            });
            continue;
          }
          tools.push(tool);
        }
      }
    }

    // instructions
    let advisorInstructions: string | undefined;
    if (entry.instructions !== undefined) {
      if (typeof entry.instructions !== "string") {
        diagnostics.push({
          path: filePath,
          message: `advisors[${i}].instructions must be a string`,
          severity: "error",
        });
      } else if (entry.instructions.trim()) {
        advisorInstructions = await resolveImports(
          entry.instructions,
          filePath,
          importRoot,
          new Set<string>(),
          0,
          importBudget,
          diagnostics,
        );
        if (!advisorInstructions.trim()) advisorInstructions = undefined;
      }
    }

    const unsupportedTools = validateTools(tools);

    advisors.push({
      enabled,
      name: name.trim(),
      slug,
      model,
      tools,
      instructions: advisorInstructions,
      ...(unsupportedTools ? { _unsupportedTools: unsupportedTools } : {}),
    } as RawRosterEntry & { _unsupportedTools?: string[] });
  }

  return {
    parsed: {
      enabled: typeof obj.enabled === "boolean" ? obj.enabled : undefined,
      instructions,
      advisors,
    },
    diagnostics,
  };
}

// -- Merge ----------------------------------------------------------------

/**
 * Merge a parsed file into the accumulator.  Order is broad-to-specific:
 * earlier files are broader, later files are more specific.
 *
 * Merge rules:
 * - `enabled`: last non-undefined win
 * - `instructions` (shared): concatenate (broad to specific)
 * - `advisors`: later same-slug entry overrides scalar fields
 *   (`enabled`, `model`); `instructions` concatenate.
 */
function mergeFile(
  acc: {
    enabled: boolean;
    sharedParts: string[];
    advisorMap: Map<string, DiscoveredAdvisor>;
    order: string[];
  },
  file: RawRosterFile,
  filePath: string,
  diagnostics: RosterDiagnostic[],
): void {
  // Top-level enabled
  if (file.enabled !== undefined) {
    acc.enabled = file.enabled;
  }

  // Shared instructions
  if (file.instructions?.trim()) {
    acc.sharedParts.push(file.instructions.trim());
  }

  // Advisors
  for (const entry of file.advisors ?? []) {
    const raw = entry as RawRosterEntry & { _unsupportedTools?: string[] };
    const slug = raw.slug;
    const existing = acc.advisorMap.get(slug);

    // Persona instructions
    const personaInstructions = raw.instructions?.trim() || undefined;

    if (existing) {
      // Later (more specific) file: override scalar fields
      if (raw.enabled !== undefined) existing.enabled = raw.enabled;
      if (raw.model !== undefined) existing.model = raw.model;
      // Concatenate persona instructions
      if (personaInstructions) {
        existing.instructions = existing.instructions
          ? `${existing.instructions}\n\n${personaInstructions}`
          : personaInstructions;
      }
      // Track unsupported tools (keep the most specific file's tools)
      if (raw._unsupportedTools && raw._unsupportedTools.length > 0) {
        existing.unsupportedTools = raw._unsupportedTools;
      } else if (raw.tools !== undefined) {
        // An explicit empty tools list clears prior unsupported declarations.
        existing.unsupportedTools = undefined;
      }
    } else {
      // First occurrence
      acc.order.push(slug);
      acc.advisorMap.set(slug, {
        name: raw.name,
        slug,
        enabled: raw.enabled ?? true,
        model: raw.model,
        instructions: personaInstructions,
        unsupportedTools: raw._unsupportedTools,
      });
    }
  }
}

// -- Public API -----------------------------------------------------------

/**
 * Discover and parse WATCHDOG.yml/yaml files broad-to-specific.
 *
 * Search order:
 *   1. `~/.config/opencode/WATCHDOG.{yml,yaml}`
 *   2. `WATCHDOG.{yml,yaml}` and `.opencode/WATCHDOG.{yml,yaml}` from
 *      project root toward session directory
 *   3. OMP paths (`~/.config/omp/WATCHDOG.{yml,yaml}`) only when
 *      `ompPaths` is `true`
 *
 * Returns the merged roster with all diagnostics.  An empty roster is
 * valid (no files found) and returns `{ enabled: true, advisors: [] }`.
 */
export async function discoverRoster(
  projectRoot: string,
  sessionDir: string,
  ompPaths: boolean,
): Promise<DiscoveredRoster> {
  const diagnostics: RosterDiagnostic[] = [];
  const paths: string[] = [];
  const root = resolve(projectRoot);
  const dir = resolve(sessionDir);
  const canonicalRoot = await realpath(root).catch(() => root);
  const home = homedir();

  // 1. Global config
  for (const ext of YAML_EXTS) {
    paths.push(join(home, ".config", "opencode", `WATCHDOG${ext}`));
  }

  // 2. Walk from project root toward sessionDir (broad-to-specific).
  const dirs: string[] = [root];
  if (isWithin(root, dir)) {
    let current = dir;
    while (
      current !== root &&
      current !== "/" &&
      current !== pathDirname(current)
    ) {
      dirs.push(current);
      current = pathDirname(current);
      if (current === root) {
        dirs.push(root);
        break;
      }
    }
    // Reverse so root is first, then descending toward sessionDir.
    dirs.reverse();
  }

  for (const d of dirs) {
    for (const ext of YAML_EXTS) {
      paths.push(join(d, `WATCHDOG${ext}`));
      paths.push(join(d, ".opencode", `WATCHDOG${ext}`));
    }
  }

  // 3. OMP paths (opt-in)
  if (ompPaths) {
    for (const ext of YAML_EXTS) {
      paths.push(join(home, ".config", "omp", `WATCHDOG${ext}`));
    }
    for (const d of dirs) {
      for (const ext of YAML_EXTS) {
        paths.push(join(d, `WATCHDOG${ext}`));
      }
    }
  }

  // Accumulator for merge
  const acc = {
    enabled: true,
    sharedParts: [] as string[],
    advisorMap: new Map<string, DiscoveredAdvisor>(),
    order: [] as string[],
  };

  const seenFiles = new Set<string>();

  for (const p of paths) {
    const norm = normPath(p);
    if (seenFiles.has(norm)) continue;
    seenFiles.add(norm);

    const canonicalFile = await realpath(norm).catch(() => norm);
    if (isWithin(root, norm) && !isWithin(canonicalRoot, canonicalFile)) {
      diagnostics.push({
        path: norm,
        message: "Roster file resolves outside project root, skipping",
        severity: "error",
      });
      continue;
    }

    const { parsed, diagnostics: fileDiags } = await parseRosterFile(
      norm,
      projectRoot,
    );
    diagnostics.push(...fileDiags);

    if (parsed) {
      mergeFile(acc, parsed, norm, diagnostics);
    }
  }

  // Build final result
  const advisors = acc.order
    .map((slug) => acc.advisorMap.get(slug)!)
    .filter((a): a is DiscoveredAdvisor => a !== undefined);

  return {
    enabled: acc.enabled,
    advisors,
    sharedInstructions:
      acc.sharedParts.length > 0
        ? acc.sharedParts.join("\n\n")
        : undefined,
    diagnostics,
  };
}

/**
 * Quick check: does the roster contain any advisors with unsupported tool
 * grants?  Callers can use this to decide whether to warn or error.
 */
export function hasUnsupportedTools(
  roster: DiscoveredRoster,
): boolean {
  return roster.advisors.some(
    (a) => a.unsupportedTools && a.unsupportedTools.length > 0,
  );
}

/**
 * Return all advisors that have unsupported tool grants.
 */
export function advisorsWithUnsupportedTools(
  roster: DiscoveredRoster,
): DiscoveredAdvisor[] {
  return roster.advisors.filter(
    (a) => a.unsupportedTools && a.unsupportedTools.length > 0,
  );
}