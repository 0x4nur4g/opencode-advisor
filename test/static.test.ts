import { describe, it, expect } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const SRC_ROOT = fileURLToPath(new URL("../src", import.meta.url))

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listSourceFiles(full))
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full)
  }
  return out
}

describe("static release gates", () => {
  // Zero-dep invariant: source imports resolve to relative modules, node
  // builtins, or the one allowlisted deferred roster parser.
  const ALLOWED_PACKAGES = new Set(["yaml"])

  function externalImports(source: string): string[] {
    const offenders: string[] = []
    const lines = source.split("\n")
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim()
      // Comments and JSDoc mentions are not imports.
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) continue
      if (!/\b(import|export)\b/.test(t)) continue
      const specifier = t.match(/\bfrom\s+"([^"]+)"/)?.[1]
      if (specifier === undefined) continue
      const allowed =
        specifier.startsWith(".") ||
        specifier.startsWith("node:") ||
        ALLOWED_PACKAGES.has(specifier)
      if (!allowed) offenders.push(`${specifier} @ ${i + 1}: ${t}`)
    }
    return offenders
  }

  it("has zero host-package imports in src (host types are local ambient types)", () => {
    const offenders: string[] = []
    for (const file of listSourceFiles(SRC_ROOT)) {
      for (const offender of externalImports(readFileSync(file, "utf-8"))) {
        offenders.push(`${file}: ${offender}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it("preserves the literal plugin default export in src/index.ts", () => {
    const src = readFileSync(join(SRC_ROOT, "index.ts"), "utf-8")
    // Literal {id, setup} object export — no define() wrapper, no value import.
    expect(src).toContain('const plugin')
    expect(src).toContain('id: "opencode.advisors"')
    expect(src).toMatch(/setup:\s*async/)
    expect(src).toMatch(/export default plugin\b/)
    expect(src).not.toMatch(/\bdefine\s*\(/)
    // Host types are local (zero-dep) — the src-wide scan above is the full gate.
    expect(externalImports(src)).toEqual([])
  })

  it("keeps lifecycle script names out of package.json for Git-hosted plugin installs", () => {
    const pkg: { scripts?: Record<string, string> } = JSON.parse(
      readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf-8"),
    )
    const scripts = pkg.scripts ?? {}
    // Git-hosted install lifecycle safety: these script names (or workspaces) trigger the host's git-dependency preparation path.
    for (const name of ["postinstall", "preinstall", "install", "prepare", "prepack", "build"]) {
      expect(scripts).not.toHaveProperty(name)
    }
    expect(pkg).not.toHaveProperty("workspaces")
  })
})
