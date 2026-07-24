import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { escapeXml } from "./prompt.js"

export async function discoverWatchdog(
  projectRoot: string,
  sessionDir: string,
  ompPaths: boolean,
): Promise<string | null> {
  const paths: string[] = []

  paths.push(join(homedir(), ".config", "opencode", "WATCHDOG.md"))

  const root = resolve(projectRoot)
  const dir = resolve(sessionDir)
  let current = dir
  const dirs: string[] = [current]
  while (current !== root && current !== "/" && current !== dirname(current)) {
    current = dirname(current)
    if (current === root) break
    dirs.unshift(current)
  }
  dirs.unshift(root)

  for (const d of dirs) {
    paths.push(join(d, "WATCHDOG.md"))
    paths.push(join(d, ".opencode", "WATCHDOG.md"))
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
    try {
      const content = await readFile(norm, "utf-8")
      if (content.trim()) {
        const rel = norm.startsWith(homedir())
          ? norm.replace(homedir(), "~")
          : norm
        blocks.push(`<review-attention source="${escapeXml(rel)}">\n${escapeXml(content.trim())}\n</review-attention>`)
      }
    } catch {
      // File doesn't exist or unreadable — skip
    }
  }

  if (blocks.length === 0) return null
  return blocks.join("\n\n")
}

function dirname(p: string): string {
  const idx = p.lastIndexOf("/")
  if (idx <= 0) return "/"
  return p.slice(0, idx)
}
