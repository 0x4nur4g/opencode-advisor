import { readFile } from "node:fs/promises"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve, dirname as pathDirname } from "node:path"
import { escapeXml } from "./prompt.js"

/** Maximum file size for WATCHDOG.md files (256 KB). */
const MAX_FILE_SIZE = 256 * 1024

/**
 * Discover WATCHDOG.md files broad-to-specific:
 *   1. ~/.config/opencode/WATCHDOG.md
 *   2. From project root → session directory (descending)
 *   3. Optionally OMP paths (~/.config/omp/WATCHDOG.md)
 *
 * MVP (SPEC §9): `@path`/`@import` lines are NOT expanded — they remain
 * literal text in the returned guidance (expansion is Phase 2, where it
 * needs containment, realpath, and aggregate-budget guarantees). Bounds
 * file size, handles sessionDir outside project root safely, and only
 * reads OMP paths when ompPaths is true.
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
    // `@path`/`@import` lines are deliberately NOT expanded (SPEC §9 MVP):
    // they stay as literal text inside the escaped block. Expansion is Phase 2.
  }

  if (blocks.length === 0) return null
  return blocks.join("\n\n")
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