import { readFile } from "node:fs/promises"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve, dirname as pathDirname } from "node:path"
import { escapeXml } from "./prompt.js"

/** Maximum file size for WATCHDOG.md and @path imports (256 KB). */
const MAX_FILE_SIZE = 256 * 1024

/** Maximum recursion depth for @path imports. */
const MAX_IMPORT_DEPTH = 8

/**
 * Discover WATCHDOG.md files broad-to-specific:
 *   1. ~/.config/opencode/WATCHDOG.md
 *   2. From project root → session directory (descending)
 *   3. Optionally OMP paths (~/.config/omp/WATCHDOG.md)
 *
 * Bounds file size, supports @path imports with cycle/depth protection,
 * handles sessionDir outside project root safely, and only reads OMP
 * paths when ompPaths is true.
 */
export async function discoverWatchdog(
  projectRoot: string,
  sessionDir: string,
  ompPaths: boolean,
): Promise<string | null> {
  const paths: string[] = []

  // Global config
  paths.push(join(homedir(), ".config", "opencode", "WATCHDOG.md"))

  const root = resolve(projectRoot)
  const dir = resolve(sessionDir)

  // Walk from project root toward sessionDir (broad-to-specific).
  // If sessionDir is outside root, stop at root — never walk outside
  // the project root (SPEC §9).
  const dirs: string[] = [root]
  if (isWithin(root, dir)) {
    let current = dir
    while (current !== root && current !== "/" && current !== pathDirname(current)) {
      dirs.push(current)
      current = pathDirname(current)
      if (current === root) {
        dirs.push(root)
        break
      }
    }
    // Reverse so root is first, then descending toward sessionDir.
    dirs.reverse()
  }

  for (const d of dirs) {
    if (d === root) {
      paths.push(join(d, "WATCHDOG.md"))
      paths.push(join(d, ".opencode", "WATCHDOG.md"))
    } else {
      paths.push(join(d, "WATCHDOG.md"))
      paths.push(join(d, ".opencode", "WATCHDOG.md"))
    }
  }

  if (ompPaths) {
    paths.push(join(homedir(), ".config", "omp", "WATCHDOG.md"))
    for (const d of dirs) {
      paths.push(join(d, "WATCHDOG.md"))
    }
  }

  const blocks: string[] = []
  const seen = new Set<string>()
  const importDepth = 0

  for (const p of paths) {
    const norm = resolve(p)
    if (seen.has(norm)) continue
    seen.add(norm)

    const content = await readFileIfBounded(norm)
    if (content === null) continue

    const rel = norm.startsWith(homedir())
      ? norm.replace(homedir(), "~")
      : norm
    blocks.push(
      `<review-attention source="${escapeXml(rel)}">\n${escapeXml(content.trim())}\n</review-attention>`,
    )

    // Process @path imports within this file (SPEC §9: deferred to phase 2,
    // but implemented here for completeness with cycle/depth protection).
    const imported = await resolveImports(
      content,
      norm,
      seen,
      importDepth + 1,
      homedir(),
    )
    blocks.push(...imported)
  }

  if (blocks.length === 0) return null
  return blocks.join("\n\n")
}

// ── @path import resolution ───────────────────────────────────────────────

/**
 * Resolve @path imports from WATCHDOG.md content. Lines matching
 * `@path/to/file.md` (at start of line, optional whitespace) are treated
 * as file references relative to the importing file's directory.
 * Cycle protection via seen set, depth limit via MAX_IMPORT_DEPTH.
 */
async function resolveImports(
  content: string,
  importingFile: string,
  seen: Set<string>,
  depth: number,
  home: string,
): Promise<string[]> {
  if (depth > MAX_IMPORT_DEPTH) return []

  const baseDir = pathDirname(importingFile)
  const results: string[] = []
  const lines = content.split("\n")

  for (const line of lines) {
    const match = line.match(/^\s*@(path|import)\s+(\S+)/)
    if (!match) continue

    const rawPath = match[2].trim()
    // Resolve relative to the importing file's directory.
    const resolved = resolve(baseDir, rawPath)
    if (seen.has(resolved)) continue
    seen.add(resolved)

    const imported = await readFileIfBounded(resolved)
    if (imported === null) continue

    const rel = resolved.startsWith(home)
      ? resolved.replace(home, "~")
      : resolved
    results.push(
      `<review-attention source="${escapeXml(rel)}">\n${escapeXml(imported.trim())}\n</review-attention>`,
    )

    // Recurse into nested @path imports.
    const nested = await resolveImports(imported, resolved, seen, depth + 1, home)
    results.push(...nested)
  }

  return results
}

// ── Helpers ───────────────────────────────────────────────────────────────

/** Read a file if it exists and is within the size bound. Returns null on skip. */
async function readFileIfBounded(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return null
    if (info.size > MAX_FILE_SIZE) return null
    if (info.size === 0) return null
    const content = await readFile(filePath, "utf-8")
    return content.trim() ? content : null
  } catch {
    // File doesn't exist or unreadable — skip
    return null
  }
}

/** Check if `child` is within (or equal to) `parent`. */
function isWithin(parent: string, child: string): boolean {
  const rel = child.startsWith(parent)
    ? child.slice(parent.length)
    : ""
  return child === parent || rel.startsWith("/")
}