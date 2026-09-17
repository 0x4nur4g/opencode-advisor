import { describe, it, expect } from "bun:test"
import {
  renderTranscript,
  fingerprintMessages,
  prefixMatches,
  isNoise,
  normalizeForDedupe,
  redactSecrets,
  stripControlChars,
  isAdvisoryMessage,
} from "../src/transcript.js"
import type { StepBuffer } from "../src/transcript.js"

function makeBuffer(text: string[] = [], reasoning: string[] = [], tools: Map<string, { name: string; input?: string; result?: string; failed?: boolean }> = new Map()): StepBuffer {
  return { assistantMessageID: "msg1", text, reasoning, tools, state: "terminal" }
}

describe("renderTranscript", () => {
  it("renders text and tools", () => {
    const tools = new Map([["call1", { name: "read", input: '{"path":"foo.ts"}', result: "file contents" }]])
    const buf = makeBuffer(["Hello world"], [], tools)
    const result = renderTranscript(buf, 30000, "build", { id: "claude", providerID: "anthropic" })
    expect(result).toContain("[Assistant] Hello world")
    expect(result).toContain("[Tool: read (OK)]")
    expect(result).toContain("Agent: build")
    expect(result).toContain("Model: anthropic/claude")
  })

  it("includes reasoning", () => {
    const buf = makeBuffer([], ["thinking deeply"], new Map())
    const result = renderTranscript(buf, 30000, "build", { id: "m", providerID: "p" })
    expect(result).toContain("[Reasoning] thinking deeply")
  })

  it("truncates at maxChars", () => {
    const buf = makeBuffer([("x".repeat(100))], [], new Map())
    const result = renderTranscript(buf, 50, "a", { id: "m", providerID: "p" })
    expect(result.length).toBeLessThanOrEqual(70)
    expect(result).toContain("[...truncated...]")
  })
})

describe("fingerprintMessages", () => {
  it("produces stable hashes", () => {
    const msgs = [{ id: "1", role: "user", content: "hello" }]
    const fp1 = fingerprintMessages(msgs)
    const fp2 = fingerprintMessages(msgs)
    expect(fp1).toEqual(fp2)
  })

  it("differs on content change", () => {
    const fp1 = fingerprintMessages([{ id: "1", role: "user", content: "hello" }])
    const fp2 = fingerprintMessages([{ id: "1", role: "user", content: "world" }])
    expect(fp1).not.toEqual(fp2)
  })
})

describe("prefixMatches", () => {
  it("matches prefix", () => {
    expect(prefixMatches(["a", "b"], ["a", "b", "c"])).toBe(true)
  })
  it("rejects shrink", () => {
    expect(prefixMatches(["a", "b", "c"], ["a", "b"])).toBe(false)
  })
  it("rejects mismatch", () => {
    expect(prefixMatches(["a", "x"], ["a", "b"])).toBe(false)
  })
})

describe("isNoise", () => {
  it("suppresses empty phrases", () => {
    expect(isNoise("lgtm")).toBe(true)
    expect(isNoise("looks good to me")).toBe(true)
    expect(isNoise("done")).toBe(true)
    expect(isNoise("nothing to add")).toBe(true)
  })
  it("keeps real notes", () => {
    expect(isNoise("The catch block is too broad")).toBe(false)
  })
})

describe("normalizeForDedupe", () => {
  it("normalizes case and punctuation", () => {
    expect(normalizeForDedupe("Hello, World!")).toBe("hello world")
    expect(normalizeForDedupe("Same    spacing")).toBe("same spacing")
  })
})

describe("redactSecrets", () => {
  it("redacts API keys", () => {
    expect(redactSecrets("key is sk_abc123def456ghi789jkl012mno345")).toContain("[REDACTED]")
    expect(redactSecrets("token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234")).toContain("[REDACTED]")
  })
  it("leaves normal text alone", () => {
    expect(redactSecrets("normal text")).toBe("normal text")
  })
})

describe("redactSecrets — extended formats (A4)", () => {
  const POSITIVE: Array<[string, string]> = [
    ["PEM private key (RSA)", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7d8sensitivebodybytes\n-----END RSA PRIVATE KEY-----"],
    ["GitHub fine-grained PAT", "pat github_pat_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234"],
    ["OpenAI/Anthropic sk- key", "key sk-proj-abcdefghijklmnopqrstuvwxyz"],
    ["AWS access key ID", "id AKIAIOSFODNN7EXAMPLE"],
    ["Slack token", "slack xoxb-123456789012-abcdefghij"],
    ["cookie header value", "set-cookie: sessionid=abc123; HttpOnly"],
    ["URL userinfo", "https://alice:s3cr3tpass@internal.example.com/x"],
    ["existing-pattern sanity (ghp_)", "token ghp_1234567890abcdefghijklmnopqrstuvwxyz1234"],
  ]

  it.each(POSITIVE)("redacts %s", (_label, input) => {
    const out = redactSecrets(input)
    expect(out).toContain("[REDACTED]")
    expect(out).not.toBe(input)
  })

  it("redacts the full PEM block, not just a fragment", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7d8body\n-----END RSA PRIVATE KEY-----\ntrailing"
    const out = redactSecrets(pem)
    expect(out).not.toContain("-----BEGIN")
    expect(out).not.toContain("MIIEpAIBAAKCAQEA7d8body")
  })

  const FALSE_POSITIVE: Array<[string, string]> = [
    ["task id with digits/hyphens", "task-1234567890123456789012345"],
    ["plain https URL", "https://example.com/path"],
    ["bare email", "user@example.com"],
    ["public key block", "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----"],
    ["prose with the word cookie but no colon", "we discussed cookie handling at length today"],
    ["short sk- fragment under min length", "run sk-1 then sk-abc"],
  ]

  it.each(FALSE_POSITIVE)("leaves %s unchanged", (_label, input) => {
    expect(redactSecrets(input)).toBe(input)
  })
})

describe("stripControlChars", () => {
  it("strips control characters except newline/tab", () => {
    expect(stripControlChars("hello\x00world")).toBe("helloworld")
    expect(stripControlChars("hello\nworld")).toBe("hello\nworld")
    expect(stripControlChars("hello\tworld")).toBe("hello\tworld")
  })
})

describe("isAdvisoryMessage", () => {
  it("detects advisory wrapper", () => {
    expect(isAdvisoryMessage('<advisory source="opencode.advisors">note</advisory>')).toBe(true)
    expect(isAdvisoryMessage("normal text")).toBe(false)
  })
})
