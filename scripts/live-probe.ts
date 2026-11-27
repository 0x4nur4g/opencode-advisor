import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createConnection } from "node:net"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const PLUGIN_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const SCRATCH_PARENT = "/tmp/opencode"

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolvePort(port))
    })
  })
}

function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const sock = createConnection({ host: "127.0.0.1", port })
    sock.once("connect", () => {
      sock.destroy()
      resolveOpen(true)
    })
    sock.once("error", () => {
      sock.destroy()
      resolveOpen(false)
    })
  })
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await fn()
    if (res !== null) return res
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function main(): Promise<void> {
  await mkdir(SCRATCH_PARENT, { recursive: true })
  const isoRoot = await mkdtemp(join(SCRATCH_PARENT, `adv-live-${process.pid}-`))
  const dataDir = join(isoRoot, "data")
  const stateDir = join(isoRoot, "state")
  const configDir = join(isoRoot, "config")
  const cacheDir = join(isoRoot, "cache")
  const projDir = join(isoRoot, "proj")
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(configDir, { recursive: true }),
    mkdir(cacheDir, { recursive: true }),
    mkdir(projDir, { recursive: true }),
  ])

  const createdSessionIDs = new Set<string>()
  let serverProc: ReturnType<typeof Bun.spawn> | null = null
  let stubServer: ReturnType<typeof createServer> | null = null
  let serverUrl = ""
  let authHeader = ""
  let cleaned = false

  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    if (serverUrl && authHeader) {
      try {
        const listRes = await fetch(`${serverUrl}/api/session`, { headers: { Authorization: authHeader } })
        if (listRes.ok) {
          const payload = (await listRes.json()) as { data?: Array<{ id?: string }> }
          for (const row of payload.data ?? []) {
            if (typeof row.id === "string") createdSessionIDs.add(row.id)
          }
        }
      } catch {
        // Server may already be stopping; proceed with tracked IDs.
      }
      for (const id of createdSessionIDs) {
        try {
          await fetch(`${serverUrl}/api/session/${encodeURIComponent(id)}`, {
            method: "DELETE",
            headers: { Authorization: authHeader },
          })
        } catch {
          // Best-effort session cleanup before tearing down isolated DB.
        }
      }
    }
    if (serverProc) {
      try {
        serverProc.kill("SIGTERM")
        await Promise.race([serverProc.exited, new Promise((r) => setTimeout(r, 3000))])
      } catch {
        try { serverProc.kill("SIGKILL") } catch {}
      }
    }
    if (stubServer) {
      await new Promise<void>((r) => stubServer!.close(() => r()))
    }
    await rm(isoRoot, { recursive: true, force: true })
  }

  const onSignal = () => {
    void cleanup().finally(() => process.exit(130))
  }
  process.once("SIGINT", onSignal)
  process.once("SIGTERM", onSignal)

  try {
    const stubPort = await freePort()
    const opencodePort = await freePort()

    const stubCalls: Array<{ path: string; body: string }> = []
    stubServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf-8")
        stubCalls.push({ path: req.url ?? "", body })
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        const isAdvisor = body.includes("<advisor-policy>")
        const text = isAdvisor ? '{"action":"silence"}' : "FAKE_PROBE_OK"
        const chunk1 = JSON.stringify({
          id: "chatcmpl-fake-1",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
        })
        const chunk2 = JSON.stringify({
          id: "chatcmpl-fake-1",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })
        res.end(`data: ${chunk1}\n\ndata: ${chunk2}\n\ndata: [DONE]\n\n`)
      })
    })
    await new Promise<void>((r) => stubServer!.listen(stubPort, "127.0.0.1", () => r()))

    const cfgPath = join(configDir, "opencode.json")
    await writeFile(
      cfgPath,
      JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          model: "fakestub/fake-model",
          provider: {
            fakestub: {
              npm: "@ai-sdk/openai-compatible",
              options: { baseURL: `http://127.0.0.1:${stubPort}/v1`, apiKey: "FAKE-KEY-PROBE" },
              models: { "fake-model": { name: "Fake Probe Model" } },
            },
          },
          plugins: [
            {
              package: PLUGIN_ROOT,
              options: {
                enabled: true,
                defaultModel: "fakestub/fake-model",
                advisors: [{ name: "Skeptic" }],
              },
            },
          ],
        },
        null,
        2,
      ),
    )

    const serveLog = join(isoRoot, "serve.log")
    const childEnv: Record<string, string | undefined> = { ...process.env }
    delete childEnv.XDG_RUNTIME_DIR
    childEnv.XDG_DATA_HOME = dataDir
    childEnv.XDG_STATE_HOME = stateDir
    childEnv.XDG_CONFIG_HOME = configDir
    childEnv.XDG_CACHE_HOME = cacheDir
    childEnv.OPENCODE_CONFIG = cfgPath

    const logFile = Bun.file(serveLog)
    serverProc = Bun.spawn(["opencode", "serve", "--port", String(opencodePort), "--hostname", "127.0.0.1"], {
      cwd: projDir,
      env: childEnv,
      stdout: logFile,
      stderr: logFile,
    })

    serverUrl = `http://127.0.0.1:${opencodePort}`
    const password = await waitFor(async () => {
      try {
        const txt = await readFile(serveLog, "utf-8")
        const match = txt.match(/^server password (\S+)/m)
        if (!match) return null
        const info = await fetch(`${serverUrl}/api/info`)
        return info.status ? match[1] : null
      } catch {
        return null
      }
    }, 15_000, "isolated opencode serve startup")

    authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`

    const createRes = await fetch(`${serverUrl}/api/session`, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ location: { directory: projDir }, title: "FAKE probe primary" }),
    })
    if (!createRes.ok) throw new Error(`create session failed: ${createRes.status}`)
    const created = (await createRes.json()) as { data: { id: string } }
    const primaryID = created.data.id
    createdSessionIDs.add(primaryID)

    const advPlugin = await waitFor(async () => {
      const pluginRes = await fetch(
        `${serverUrl}/api/plugin?directory=${encodeURIComponent(projDir)}`,
        { headers: { Authorization: authHeader } },
      )
      if (!pluginRes.ok) return null
      const pluginJson = (await pluginRes.json()) as { data?: Array<{ id?: string; state?: { status?: string } }> }
      return (pluginJson.data ?? []).find((p) => p.id === "opencode.advisors") ?? null
    }, 10_000, "opencode.advisors plugin activation")

    const msgRes = await fetch(`${serverUrl}/api/session/${encodeURIComponent(primaryID)}/prompt`, {
      method: "POST",
      headers: { Authorization: authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "FAKE probe prompt" }),
    })
    if (!msgRes.ok) throw new Error(`prompt failed: ${msgRes.status} ${await msgRes.text()}`)

    const advisorRow = await waitFor(async () => {
      const listRes = await fetch(`${serverUrl}/api/session`, { headers: { Authorization: authHeader } })
      const listJson = (await listRes.json()) as {
        data?: Array<{ id: string; parentID?: string | null; title?: string | null }>
      }
      const rows = listJson.data ?? []
      const adv = rows.find((r) => r.id.startsWith("ses_advisor_"))
      if (!adv) return null
      if (!stubCalls.some((c) => c.body.includes("<advisor-policy>"))) return null
      return adv
    }, 15_000, "advisor review and child session creation")

    createdSessionIDs.add(advisorRow.id)
    if (advisorRow.parentID !== primaryID) {
      throw new Error(`Expected advisor session parentID=${primaryID}, got ${String(advisorRow.parentID)}`)
    }
    if (advisorRow.title !== "Advisor: Skeptic") {
      throw new Error(`Expected advisor session title="Advisor: Skeptic", got ${String(advisorRow.title)}`)
    }

    // Delete primary and confirm advisor child session is removed cleanly.
    const delRes = await fetch(`${serverUrl}/api/session/${encodeURIComponent(primaryID)}`, {
      method: "DELETE",
      headers: { Authorization: authHeader },
    })
    if (!delRes.ok) throw new Error(`delete primary failed: ${delRes.status}`)
    createdSessionIDs.delete(primaryID)

    const remainingRes = await fetch(`${serverUrl}/api/session`, { headers: { Authorization: authHeader } })
    const remainingJson = (await remainingRes.json()) as { data?: Array<{ id: string }> }
    if ((remainingJson.data ?? []).length !== 0) {
      throw new Error(`Expected 0 sessions after primary delete, got ${JSON.stringify(remainingJson.data)}`)
    }
    createdSessionIDs.delete(advisorRow.id)

    console.log(
      JSON.stringify({
        ok: true,
        pluginStatus: advPlugin.state?.status ?? "loaded",
        advisorSessionID: advisorRow.id,
        advisorParentID: advisorRow.parentID,
        advisorTitle: advisorRow.title,
        stubCalls: stubCalls.length,
        remainingSessionsAfterDelete: 0,
      }),
    )
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
    await cleanup()
  }
}

await main()
