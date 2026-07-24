import { describe, it, expect, mock } from "bun:test"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { parseOptions } from "../src/options.js"
import { AdvisorRuntime } from "../src/runtime.js"
import { ctx } from "../src/context.js"
import { buildReviewerPrompt } from "../src/prompt.js"
import { discoverWatchdog } from "../src/guidance.js"
import { escapeXml } from "../src/prompt.js"
import { runReview } from "../src/review.js"
import { registerAdvisorAgents } from "../src/agents.js"
import { registerAdvisorTools } from "../src/tools.js"
import type { RuntimePluginContext } from "../src/context.js"

function mockCtx(overrides?: Partial<RuntimePluginContext>): RuntimePluginContext {
  const sessions = new Map<string, unknown>()
  return ctx({
    options: {},
    event: {
      subscribe: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.resolve({ done: true as const, value: undefined }),
        }),
      }),
    },
    session: {
      hook: async () => ({ dispose: async () => {} }),
      create: async (input?: { id?: string }) => {
        if (input?.id) sessions.set(input.id, { id: input.id })
        return { id: input?.id ?? "ses_new" }
      },
      get: async (input: { sessionID: string }) => sessions.get(input.sessionID) ?? null,
      generate: async () => ({ text: '{"action":"silence"}' }),
      synthetic: async () => {},
      prompt: async () => ({}),
      command: async () => ({}),
      interrupt: async () => {},
    },
    agent: {
      transform: async () => ({ dispose: async () => {} }),
    },
    tool: {
      transform: async () => ({ dispose: async () => {} }),
      hook: async () => ({ dispose: async () => {} }),
    },
    ...overrides,
  } as any)
}

describe("AdvisorRuntime", () => {
  it("constructs with valid options", () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(mockCtx(), opts)
    expect(runtime).toBeDefined()
    const status = runtime.getStatus() as Record<string, unknown>
    expect(status.primaries).toBeDefined()
    expect(status.advisors).toBeDefined()
  })

  it("handles event stream with step lifecycle", async () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(mockCtx(), opts)
    const sessionID = "ses_primary_1"

    async function* makeStream() {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: "msg_1" }
      yield { type: "session.text.ended", sessionID, assistantMessageID: "msg_1", text: "Hello from assistant" }
      yield { type: "session.step.ended", sessionID, assistantMessageID: "msg_1" }
      yield { type: "session.execution.succeeded", sessionID }
    }

    const events = runtime.consumeEvents(makeStream())
    await events

    await new Promise(r => queueMicrotask(r))

    const status = runtime.getStatus(sessionID) as Record<string, unknown>
    expect(status.status).toBe("idle")
  })

  it("skips failed steps", async () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(mockCtx(), opts)
    const sessionID = "ses_primary_fail"

    async function* makeStream() {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: "msg_fail" }
      yield { type: "session.text.ended", sessionID, assistantMessageID: "msg_fail", text: "Some work" }
      yield { type: "session.step.failed", sessionID, assistantMessageID: "msg_fail" }
    }

    const events = runtime.consumeEvents(makeStream())
    await events
    await new Promise(r => queueMicrotask(r))

    const status = runtime.getStatus(sessionID) as Record<string, unknown>
    expect(status.pending).toBe(0)
  })

  it("supports multiple concurrent primary sessions", async () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }, { name: "Verifier" }],
    })
    const runtime = new AdvisorRuntime(mockCtx(), opts)
    const sessionA = "ses_a"
    const sessionB = "ses_b"

    async function* makeStream() {
      yield { type: "session.execution.started", sessionID: sessionA }
      yield { type: "session.step.started", sessionID: sessionA, assistantMessageID: "a_1" }
      yield { type: "session.text.ended", sessionID: sessionA, assistantMessageID: "a_1", text: "Work A" }
      yield { type: "session.step.ended", sessionID: sessionA, assistantMessageID: "a_1" }

      yield { type: "session.execution.started", sessionID: sessionB }
      yield { type: "session.step.started", sessionID: sessionB, assistantMessageID: "b_1" }
      yield { type: "session.text.ended", sessionID: sessionB, assistantMessageID: "b_1", text: "Work B" }
      yield { type: "session.step.ended", sessionID: sessionB, assistantMessageID: "b_1" }
    }

    const events = runtime.consumeEvents(makeStream())
    await events
    await new Promise(r => queueMicrotask(r))

    const statusA = runtime.getStatus(sessionA) as Record<string, unknown>
    const statusB = runtime.getStatus(sessionB) as Record<string, unknown>
    expect(statusA).toBeDefined()
    expect(statusB).toBeDefined()
  })

  it("stops event consumption on abort signal", async () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Skeptic" }],
    })
    const controller = new AbortController()
    const runtime = new AdvisorRuntime(mockCtx(), opts, controller.signal)
    const sessionID = "ses_abort"

    let emitted = 0
    async function* makeStream() {
      emitted++
      yield { type: "session.execution.started", sessionID }
      emitted++
      yield { type: "session.step.started", sessionID, assistantMessageID: "msg_1" }
    }

    controller.abort()
    const events = runtime.consumeEvents(makeStream(), controller.signal)
    await events

    expect(emitted).toBe(1)
  })

  it("creates advisor sessions on first review via reviewNow", async () => {
    const createCalls: string[] = []
    const options = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic", instructions: "Test" }],
    })
    const runtime = new AdvisorRuntime(mockCtx({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        create: async (input?: { id?: string }) => {
          if (input?.id) createCalls.push(input.id)
          return { id: input?.id ?? "ses_new" }
        },
        get: async () => ({ location: { directory: "/test/project" } }),
        generate: async () => ({ text: '{"action":"silence"}' }),
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
    } as any), options)

    const sessionID = "ses_create_test"

    async function* makeStream() {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: "msg_1" }
      yield { type: "session.text.ended", sessionID, assistantMessageID: "msg_1", text: "Test work" }
      yield { type: "session.step.ended", sessionID, assistantMessageID: "msg_1" }
    }

    const events = runtime.consumeEvents(makeStream())
    await events
    await new Promise(r => setTimeout(r, 10))

    expect(createCalls.length).toBeGreaterThanOrEqual(1)
    expect(createCalls[0]).toMatch(/^ses_advisor_/)
  })

  it("resets session state", () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(mockCtx(), opts)
    const sessionID = "ses_reset"

    runtime.getStatus(sessionID)
    expect(runtime.reset(sessionID)).toBe("reset")
    const status = runtime.getStatus(sessionID) as Record<string, unknown>
    expect(status.pending).toBe(0)
  })

  it("handles context hook fingerprint resync", async () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(mockCtx({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        create: async () => ({ id: "ses_advisor" }),
        get: async () => ({ location: { directory: "/test" } }),
        generate: async () => ({ text: '{"action":"silence"}' }),
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
    } as any), opts)
    const sessionID = "ses_fingerprint"

    await runtime.onContext({
      sessionID,
      agent: "default",
      model: { id: "claude", providerID: "anthropic" },
      system: [],
      messages: [{ id: "m1", role: "user", content: "hello" }],
      tools: {},
    })

    const status = runtime.getStatus(sessionID) as Record<string, unknown>
    expect(status.desynced).toBe(false)
  })
})

describe("parseOptions", () => {
  it("produces valid config for single advisor", () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic", instructions: "Challenge assumptions" }],
    })
    expect(opts.enabled).toBe(true)
    expect(opts.advisors).toHaveLength(1)
    expect(opts.advisors[0].name).toBe("Skeptic")
    expect(opts.advisors[0].instructions).toBe("Challenge assumptions")
  })
})

describe("buildReviewerPrompt", () => {
  it("produces valid XML structure", () => {
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    const advisor = opts.advisors[0]
    const prompt = buildReviewerPrompt(opts, advisor, null, [], "test transcript", "terminal")
    expect(prompt).toContain("<advisor-policy>")
    expect(prompt).toContain("</advisor-policy>")
    expect(prompt).toContain('<session-update state="terminal">')
    expect(prompt).toContain("test transcript")
    expect(prompt).toContain("Return exactly one JSON object")
  })

  it("includes watchdog guidance", () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Skeptic" }],
    })
    const advisor = opts.advisors[0]
    const prompt = buildReviewerPrompt(opts, advisor, "<review-attention>custom guidance</review-attention>", [], "transcript", "terminal")
    expect(prompt).toContain("&lt;review-attention&gt;custom guidance&lt;/review-attention&gt;")
  })

  it("includes prior advice", () => {
    const opts = parseOptions({
      enabled: true,
      advisors: [{ name: "Skeptic" }],
    })
    const advisor = opts.advisors[0]
    const prompt = buildReviewerPrompt(opts, advisor, null, ["previous note 1", "previous note 2"], "transcript", "terminal")
    expect(prompt).toContain("<prior-advice>")
    expect(prompt).toContain("previous note 1")
    expect(prompt).toContain("previous note 2")
  })
})

describe("escapeXml", () => {
  it("escapes special characters", () => {
    expect(escapeXml("a < b > c & d \"e\" 'f'")).toBe("a &lt; b &gt; c &amp; d &quot;e&quot; &apos;f&apos;")
  })
})

describe("discoverWatchdog", () => {
  it("returns null when no files exist", async () => {
    const result = await discoverWatchdog("/nonexistent", "/nonexistent", false)
    expect(result).toBeNull()
  })
})

describe("deterministicSessionID", () => {
  it("is stable", async () => {
    const { deterministicSessionID } = await import("../src/options.js")
    const id1 = deterministicSessionID("/project", undefined, "opencode.advisors", "skeptic")
    const id2 = deterministicSessionID("/project", undefined, "opencode.advisors", "skeptic")
    expect(id1).toBe(id2)
    expect(id1).toMatch(/^ses_advisor_[a-f0-9]{32}$/)
  })

  it("differs per slug", async () => {
    const { deterministicSessionID } = await import("../src/options.js")
    const id1 = deterministicSessionID("/project", undefined, "opencode.advisors", "skeptic")
    const id2 = deterministicSessionID("/project", undefined, "opencode.advisors", "verifier")
    expect(id1).not.toBe(id2)
  })
})

describe("runReview abort handling", () => {
  function makeCtx(generate: (input: { sessionID: string; prompt: string }) => Promise<{ text: string }>): RuntimePluginContext {
    return mockCtx({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        create: async () => ({ id: "ses_advisor" }),
        get: async () => null,
        generate,
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
    } as any)
  }

  it("returns null immediately on already-aborted signal without calling generate", async () => {
    const generateCalls: { sessionID: string; prompt: string }[] = []
    const c = makeCtx(async (input) => {
      generateCalls.push(input)
      return { text: '{"action":"silence"}' }
    })
    const opts = parseOptions({ enabled: true, advisors: [{ name: "Skeptic" }] })
    const advisor = opts.advisors[0]
    const controller = new AbortController()
    controller.abort()

    const result = await runReview(c, opts, advisor, "ses_x", "prompt", 30000, controller.signal)
    expect(result).toBeNull()
    expect(generateCalls.length).toBe(0)
  })

  it("returns null when signal aborts during in-flight generation", async () => {
    let resolveGenerate: (v: { text: string }) => void = () => {}
    const generatePromise = new Promise<{ text: string }>((r) => { resolveGenerate = r })
    const c = makeCtx(async () => generatePromise)
    const opts = parseOptions({ enabled: true, advisors: [{ name: "Skeptic" }] })
    const advisor = opts.advisors[0]
    const controller = new AbortController()

    const reviewPromise = runReview(c, opts, advisor, "ses_x", "prompt", 30000, controller.signal)
    queueMicrotask(() => controller.abort())
    const result = await reviewPromise
    expect(result).toBeNull()
    // unblock the orphaned generate so the test doesn't hang on exit
    resolveGenerate({ text: "" })
  })

  it("clears the timeout timer on timeout and returns null", async () => {
    let resolveGenerate: (v: { text: string }) => void = () => {}
    const generatePromise = new Promise<{ text: string }>((r) => { resolveGenerate = r })
    const c = makeCtx(async () => generatePromise)
    const opts = parseOptions({ enabled: true, advisors: [{ name: "Skeptic" }] })
    const advisor = opts.advisors[0]

    const start = Date.now()
    const result = await runReview(c, opts, advisor, "ses_x", "prompt", 40, undefined)
    const elapsed = Date.now() - start
    expect(result).toBeNull()
    expect(elapsed).toBeGreaterThanOrEqual(30)
    expect(elapsed).toBeLessThan(2000)
    resolveGenerate({ text: "" })
  })

  it("does not leak abort listeners across repeated calls on the same signal", async () => {
    const c = makeCtx(async () => ({ text: '{"action":"silence"}' }))
    const opts = parseOptions({ enabled: true, advisors: [{ name: "Skeptic" }] })
    const advisor = opts.advisors[0]

    const listeners = new Set<() => void>()
    const fakeSignal = {
      aborted: false,
      addEventListener: (_type: string, cb: () => void) => { listeners.add(cb) },
      removeEventListener: (_type: string, cb: () => void) => { listeners.delete(cb) },
    } as any as AbortSignal

    for (let i = 0; i < 5; i++) {
      await runReview(c, opts, advisor, "ses_x", "prompt", 30000, fakeSignal)
    }
    expect(listeners.size).toBe(0)
  })
})

describe("AdvisorRuntime session creation", () => {
  it("passes agent and location to session.create and does not duplicate on second review", async () => {
    const createCalls: { id?: string; agent?: string; location?: { directory: string } }[] = []
    const c = mockCtx({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        create: async (input?: { id?: string; agent?: string; location?: { directory: string } }) => {
          createCalls.push(input ?? {})
          return { id: input?.id ?? "ses_new" }
        },
        get: async () => ({ location: { directory: "/test/project" } }),
        generate: async () => ({ text: '{"action":"silence"}' }),
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
    } as any)
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic", instructions: "x" }],
    })
    const runtime = new AdvisorRuntime(c, opts)
    const sessionID = "ses_create_dedup"

    await runtime.onContext({
      sessionID,
      agent: "default",
      model: { id: "claude", providerID: "anthropic" },
      system: [],
      messages: [{ id: "m0", role: "user", content: "init" }],
      tools: {},
    })

    async function* stream1() {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: "m1" }
      yield { type: "session.text.ended", sessionID, assistantMessageID: "m1", text: "work" }
      yield { type: "session.step.ended", sessionID, assistantMessageID: "m1" }
    }
    async function* stream2() {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: "m2" }
      yield { type: "session.text.ended", sessionID, assistantMessageID: "m2", text: "more" }
      yield { type: "session.step.ended", sessionID, assistantMessageID: "m2" }
    }

    await runtime.consumeEvents(stream1())
    await new Promise((r) => setTimeout(r, 20))
    await runtime.consumeEvents(stream2())
    await new Promise((r) => setTimeout(r, 20))

    expect(createCalls.length).toBe(1)
    expect(createCalls[0].agent).toBe("advisor/skeptic")
    expect(createCalls[0].location?.directory).toBe("/test/project")
  })

  it("retries session creation after a transient failure where get returns null", async () => {
    let createAttempts = 0
    const c = mockCtx({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        create: async (input?: { id?: string }) => {
          createAttempts++
          if (createAttempts === 1) throw new Error("provider unavailable")
          return { id: input?.id ?? "ses_new" }
        },
        get: async () => null,
        generate: async () => ({ text: '{"action":"silence"}' }),
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
    } as any)
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(c, opts)
    const sessionID = "ses_retry"

    await runtime.onContext({
      sessionID,
      agent: "default",
      model: { id: "claude", providerID: "anthropic" },
      system: [],
      messages: [{ id: "m0", role: "user", content: "init" }],
      tools: {},
    })

    async function* stream1() {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: "m1" }
      yield { type: "session.text.ended", sessionID, assistantMessageID: "m1", text: "work" }
      yield { type: "session.step.ended", sessionID, assistantMessageID: "m1" }
    }
    async function* stream2() {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: "m2" }
      yield { type: "session.text.ended", sessionID, assistantMessageID: "m2", text: "more" }
      yield { type: "session.step.ended", sessionID, assistantMessageID: "m2" }
    }

    await runtime.consumeEvents(stream1())
    await new Promise((r) => setTimeout(r, 20))
    expect(createAttempts).toBe(1)

    await runtime.consumeEvents(stream2())
    await new Promise((r) => setTimeout(r, 20))
    expect(createAttempts).toBe(2)
  })

  it("generates against the created advisor session ID", async () => {
    const generateCalls: { sessionID: string; prompt: string }[] = []
    const c = mockCtx({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        create: async (input?: { id?: string }) => ({ id: input?.id ?? "ses_new" }),
        get: async () => ({ location: { directory: "/test/project" } }),
        generate: async (input: { sessionID: string; prompt: string }) => {
          generateCalls.push(input)
          return { text: '{"action":"silence"}' }
        },
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
    } as any)
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(c, opts)
    const sessionID = "ses_gen_target"

    await runtime.onContext({
      sessionID,
      agent: "default",
      model: { id: "claude", providerID: "anthropic" },
      system: [],
      messages: [{ id: "m0", role: "user", content: "init" }],
      tools: {},
    })

    async function* stream() {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: "m1" }
      yield { type: "session.text.ended", sessionID, assistantMessageID: "m1", text: "work" }
      yield { type: "session.step.ended", sessionID, assistantMessageID: "m1" }
    }

    await runtime.consumeEvents(stream())
    await new Promise((r) => setTimeout(r, 20))

    expect(generateCalls.length).toBe(1)
    expect(generateCalls[0].sessionID).toMatch(/^ses_advisor_/)
    expect(generateCalls[0].prompt).toContain("advisor-policy")
  })
})

describe("AdvisorRuntime concurrency draining", () => {
  it("drains both primary queues and generates reviews for each", async () => {
    const generateCalls: { sessionID: string }[] = []
    const c = mockCtx({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        create: async (input?: { id?: string }) => ({ id: input?.id ?? "ses_new" }),
        get: async (input: { sessionID: string }) => ({ location: { directory: `/proj/${input.sessionID}` } }),
        generate: async (input: { sessionID: string; prompt: string }) => {
          generateCalls.push({ sessionID: input.sessionID })
          return { text: '{"action":"silence"}' }
        },
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
    } as any)
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(c, opts)
    const sessionA = "ses_drain_a"
    const sessionB = "ses_drain_b"

    for (const sid of [sessionA, sessionB]) {
      await runtime.onContext({
        sessionID: sid,
        agent: "default",
        model: { id: "claude", providerID: "anthropic" },
        system: [],
        messages: [{ id: "m0", role: "user", content: "init" }],
        tools: {},
      })
    }

    async function* stream() {
      yield { type: "session.execution.started", sessionID: sessionA }
      yield { type: "session.step.started", sessionID: sessionA, assistantMessageID: "a1" }
      yield { type: "session.text.ended", sessionID: sessionA, assistantMessageID: "a1", text: "A" }
      yield { type: "session.step.ended", sessionID: sessionA, assistantMessageID: "a1" }
      yield { type: "session.execution.succeeded", sessionID: sessionA }

      yield { type: "session.execution.started", sessionID: sessionB }
      yield { type: "session.step.started", sessionID: sessionB, assistantMessageID: "b1" }
      yield { type: "session.text.ended", sessionID: sessionB, assistantMessageID: "b1", text: "B" }
      yield { type: "session.step.ended", sessionID: sessionB, assistantMessageID: "b1" }
      yield { type: "session.execution.succeeded", sessionID: sessionB }
    }

    await runtime.consumeEvents(stream())
    await new Promise((r) => setTimeout(r, 40))

    const statusA = runtime.getStatus(sessionA) as Record<string, unknown>
    const statusB = runtime.getStatus(sessionB) as Record<string, unknown>
    expect(statusA.pending).toBe(0)
    expect(statusB.pending).toBe(0)
    expect(generateCalls.length).toBe(2)
    const advisorSessionA = (statusA.advisors as Array<{ sessionID?: string }>)[0]?.sessionID
    const advisorSessionB = (statusB.advisors as Array<{ sessionID?: string }>)[0]?.sessionID
    expect(advisorSessionA).toBeTruthy()
    expect(advisorSessionB).toBeTruthy()
    expect(advisorSessionA).not.toBe(advisorSessionB)
    expect(generateCalls.map((g) => g.sessionID).sort()).toEqual([advisorSessionA!, advisorSessionB!].sort())
  })
})

describe("AdvisorRuntime watchdog per-project isolation", () => {
  it("caches watchdog guidance per primary project root, not globally", async () => {
    const projectA = await mkdtemp(join(tmpdir(), "adv-wd-a-"))
    const projectB = await mkdtemp(join(tmpdir(), "adv-wd-b-"))
    await writeFile(join(projectA, "WATCHDOG.md"), "# Watchdog A\nproject-a-guidance")
    await writeFile(join(projectB, "WATCHDOG.md"), "# Watchdog B\nproject-b-guidance")

    const generateCalls: { sessionID: string; prompt: string }[] = []
    const locations = new Map<string, string>([
      ["ses_wd_a", projectA],
      ["ses_wd_b", projectB],
    ])
    const c = mockCtx({
      session: {
        hook: async () => ({ dispose: async () => {} }),
        create: async (input?: { id?: string }) => ({ id: input?.id ?? "ses_new" }),
        get: async (input: { sessionID: string }) => ({ location: { directory: locations.get(input.sessionID) ?? projectA } }),
        generate: async (input: { sessionID: string; prompt: string }) => {
          generateCalls.push(input)
          return { text: '{"action":"silence"}' }
        },
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
    } as any)
    const opts = parseOptions({
      enabled: true,
      defaultModel: "anthropic/claude-sonnet-4-5#medium",
      advisors: [{ name: "Skeptic" }],
    })
    const runtime = new AdvisorRuntime(c, opts)

    for (const sid of ["ses_wd_a", "ses_wd_b"]) {
      await runtime.onContext({
        sessionID: sid,
        agent: "default",
        model: { id: "claude", providerID: "anthropic" },
        system: [],
        messages: [{ id: "m0", role: "user", content: "init" }],
        tools: {},
      })
    }

    async function* streamFor(sessionID: string, msgID: string) {
      yield { type: "session.execution.started", sessionID }
      yield { type: "session.step.started", sessionID, assistantMessageID: msgID }
      yield { type: "session.text.ended", sessionID, assistantMessageID: msgID, text: "work" }
      yield { type: "session.step.ended", sessionID, assistantMessageID: msgID }
    }

    await runtime.consumeEvents(streamFor("ses_wd_a", "a1"))
    await new Promise((r) => setTimeout(r, 20))
    await runtime.consumeEvents(streamFor("ses_wd_b", "b1"))
    await new Promise((r) => setTimeout(r, 20))

    expect(generateCalls.length).toBe(2)
    const promptA = generateCalls[0].prompt
    const promptB = generateCalls[1].prompt
    expect(promptA).toContain("project-a-guidance")
    expect(promptA).not.toContain("project-b-guidance")
    expect(promptB).toContain("project-b-guidance")
    expect(promptB).not.toContain("project-a-guidance")

    await rm(projectA, { recursive: true, force: true })
    await rm(projectB, { recursive: true, force: true })
  })
})

describe("registration teardown", () => {
  it("registerAdvisorAgents returns a disposer that runs", async () => {
    let disposed = false
    const c = mockCtx({
      agent: {
        transform: async () => ({ dispose: async () => { disposed = true } }),
      },
    } as any)
    const opts = parseOptions({ enabled: true, advisors: [{ name: "Skeptic" }] })
    const reg = await registerAdvisorAgents(c, opts)
    expect(typeof reg.dispose).toBe("function")
    await reg.dispose()
    expect(disposed).toBe(true)
  })

  it("registerAdvisorTools returns a disposer that runs", async () => {
    let disposed = false
    const c = mockCtx({
      tool: {
        transform: async () => ({ dispose: async () => { disposed = true } }),
        hook: async () => ({ dispose: async () => {} }),
      },
    } as any)
    const opts = parseOptions({ enabled: true, advisors: [{ name: "Skeptic" }] })
    const runtime = new AdvisorRuntime(c, opts)
    const reg = await registerAdvisorTools(c, runtime)
    expect(typeof reg.dispose).toBe("function")
    await reg.dispose()
    expect(disposed).toBe(true)
  })

  it("every registration disposer runs when plugin teardown is invoked", async () => {
    const { default: pluginWrapped } = await import("../src/index.js")
    const plugin = pluginWrapped as unknown as { setup: (ctx: unknown) => Promise<(() => Promise<void>) | void> }

    const disposeCalls: string[] = []
    const c = {
      options: { enabled: true, defaultModel: "anthropic/claude-sonnet-4-5#medium", advisors: [{ name: "Skeptic" }] },
      event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true as const, value: undefined }) }) }) },
      session: {
        hook: async () => ({ dispose: async () => { disposeCalls.push("hook") } }),
        create: async (input: { id?: string }) => ({ id: input?.id ?? "ses_new" }),
        get: async () => ({ location: { directory: "/test" } }),
        generate: async () => ({ text: '{"action":"silence"}' }),
        synthetic: async () => {},
        prompt: async () => ({}),
        command: async () => ({}),
        interrupt: async () => {},
      },
      agent: { transform: async () => ({ dispose: async () => { disposeCalls.push("agents") } }) },
      tool: {
        transform: async () => ({ dispose: async () => { disposeCalls.push("tools") } }),
        hook: async () => ({ dispose: async () => {} }),
      },
    } as any

    const teardown = await plugin.setup(c)
    expect(typeof teardown).toBe("function")
    await teardown!()
    expect(disposeCalls).toContain("agents")
    expect(disposeCalls).toContain("tools")
    expect(disposeCalls).toContain("hook")
  })
})
