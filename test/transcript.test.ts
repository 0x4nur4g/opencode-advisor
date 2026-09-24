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
  it("renders bounded tool input and result values (full reviewer visibility)", () => {
    const tools = new Map([["call1", { name: "read", input: '{"path":"foo.ts"}', result: "file contents" }]])
    const buf = makeBuffer(["Hello world"], [], tools)
    const result = renderTranscript(buf, 30000, "build", { id: "claude", providerID: "anthropic" })
    expect(result).toContain("[Assistant] Hello world")
    expect(result).toContain("[Tool: read (OK)]")
    // Full reviewer visibility (user directive 2026-09-24): bounded tool
    // argument and result VALUES render; redaction happens at dispatch.
    expect(result).toContain('  Input: {"path":"foo.ts"}')
    expect(result).toContain("  Result: file contents")
    expect(result).toContain("Agent: build")
    expect(result).toContain("Model: anthropic/claude")
  })

  it("renders the input value and no Result line when no result was stored (live shape before success)", () => {
    // Before `session.tool.success` the entry carries input but no result
    // field — the Result line must not be conjured from nothing.
    const tools = new Map([["call1", { name: "shell", input: '{"command":"curl -s http://127.0.0.1:1/x"}' }]])
    const buf = makeBuffer([], [], tools)
    const result = renderTranscript(buf, 30000, "a", { id: "m", providerID: "p" })
    expect(result).toContain("[Tool: shell (OK)]")
    expect(result).toContain('  Input: {"command":"curl -s http://127.0.0.1:1/x"}')
    expect(result).not.toContain("Result:")
  })

  it("renders (no output) for a stored but empty result", () => {
    const tools = new Map([["call1", { name: "read", input: '{"path":"foo.ts"}', result: "" }]])
    const buf = makeBuffer([], [], tools)
    const result = renderTranscript(buf, 30000, "a", { id: "m", providerID: "p" })
    expect(result).toContain("[Tool: read (OK)]")
    expect(result).toContain("  Result: (no output)")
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
    ["curl -u argv Basic", 'curl -s -u fakeuser:fakepass http://127.0.0.1:1/api/health'],
    ["curl -u quoted", 'curl -u "fakeuser:fakepass" http://127.0.0.1:1/api/health'],
    ["curl --user space", 'curl --user fakeuser:fakepass http://127.0.0.1:1/x'],
    ["curl --user= form", 'curl --user=fakeuser:fakepass http://127.0.0.1:1/x'],
    ["curl -u JSON-escaped", 'Input: {"command":"curl -s -u \\"fakeuser:fakepass\\" http://127.0.0.1:1/api/health"}'],
    ["curl -u JSON-array split", '["curl","-u","fakeuser:fakepass","http://127.0.0.1:1/x"]'],
    ["curl -u empty username", 'curl -u :fakepass http://127.0.0.1:1/x'],
    ["Authorization: Basic header", 'Authorization: Basic ZmFrZXVzZXI6ZmFrZWJhc2ljcGFzc3dvcmQ='],
    ["Authorization: Basic short 12ch value", 'Authorization: Basic dXNlcjpwYXNz'],
    ["Authorization: Basic short 16ch value", 'Authorization: Basic YWRtaW46YWRtaW4='],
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

  it("redacts Basic password but preserves username and command context", () => {
    const out = redactSecrets('curl -s -u "fakeuser:fakepass" http://127.0.0.1:1/api/health')
    expect(out).toContain("fakeuser:[REDACTED]")
    expect(out).toContain("curl")
    expect(out).toContain("127.0.0.1")
    expect(out).not.toContain("fakepass")
  })

  it("redacts complete Authorization: Basic value, not only plaintext", () => {
    const out = redactSecrets("Authorization: Basic ZmFrZXVzZXI6ZmFrZWJhc2ljcGFzc3dvcmQ=")
    expect(out).toContain("[REDACTED]")
    expect(out).not.toContain("ZmFrZXVzZXI6ZmFrZWJhc2ljcGFzc3dvcmQ=")
    expect(out).not.toContain("fakeuser:fakebasicpassword")
  })

  it("Authorization: Basic redacts the complete value down to the 8-char floor", () => {
    for (const token of ["dXNlcjpwYXNz", "YWRtaW46YWRtaW4=", "ZmFrZXVzZXI6ZmFrZWJhc2ljcGFzc3dvcmQ="]) {
      const out = redactSecrets(`Authorization: Basic ${token}`)
      expect(out).toContain("[REDACTED]")
      expect(out).not.toContain(token)
      expect(out).toContain("Authorization: Basic")
    }
    // Degenerate value under the documented floor is left as-is.
    expect(redactSecrets("Authorization: Basic YTpi")).toBe("Authorization: Basic YTpi")
  })

  it("combined argv + header transcript leaks neither plaintext nor encoded token", () => {
    const out = redactSecrets(
      'Input: {"command":"curl -s -u \\"fakeuser:fakepass\\" -H \\"Authorization: Basic ZmFrZXVzZXI6ZmFrZWJhc2ljcGFzc3dvcmQ=\\" http://127.0.0.1:1/api/health"}',
    )
    expect(out).toContain("fakeuser:[REDACTED]")
    expect(out).toContain("curl")
    expect(out).not.toContain("fakepass")
    expect(out).not.toContain("ZmFrZXVzZXI6ZmFrZWJhc2ljcGFzc3dvcmQ=")
  })

  const FALSE_POSITIVE: Array<[string, string]> = [
    ["task id with digits/hyphens", "task-1234567890123456789012345"],
    ["plain https URL", "https://example.com/path"],
    ["bare email", "user@example.com"],
    ["public key block", "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA\n-----END PUBLIC KEY-----"],
    ["prose with the word cookie but no colon", "we discussed cookie handling at length today"],
    ["short sk- fragment under min length", "run sk-1 then sk-abc"],
    ["user:pass prose without a curl flag", "we discussed user:pass conventions in the meeting"],
    ["clock times with colons", "schedule 10:30 then 14:45 standup"],
    ["host:port URL without userinfo", "connect to http://127.0.0.1:8080/api"],
    ["degenerate Basic value under floor", 'Authorization: Basic YTpi'],
    ["bare username in prose (no credential shape)", "checked endpoint status for user fakeuser"],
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
