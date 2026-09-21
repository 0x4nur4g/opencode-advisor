import { describe, it, expect } from "bun:test"
import {
  createEmissionState,
  checkEmission,
  commitEmission,
  buildAdvisoryBody,
  buildAdvisoryDescription,
  decideDelivery,
  shouldArmCooldown,
  resetEmissionState,
} from "../src/emission.js"
import type { AcceptedNote, EmissionState, EmittedNote } from "../src/emission.js"

/** Decide → (simulated successful post) → commit. Returns the accepted note or null. */
function acceptAndCommit(
  state: EmissionState,
  advisor: string,
  severity: "nit" | "concern" | "blocker",
  note: string,
): AcceptedNote | null {
  const accepted = checkEmission(state, advisor, severity, note)
  if (accepted) commitEmission(state, [accepted])
  return accepted
}

describe("checkEmission", () => {
  it("accepts a valid note", () => {
    const state = createEmissionState()
    const result = checkEmission(state, "Skeptic", "concern", "Narrow the catch block")
    expect(result).not.toBeNull()
    expect(result!.note.severity).toBe("concern")
  })

  it("suppresses noise", () => {
    const state = createEmissionState()
    expect(checkEmission(state, "Skeptic", "nit", "lgtm")).toBeNull()
  })

  it("suppresses exact duplicates at same severity", () => {
    const state = createEmissionState()
    acceptAndCommit(state, "Skeptic", "concern", "Narrow the catch block")
    expect(checkEmission(state, "Skeptic", "concern", "Narrow the catch block")).toBeNull()
  })

  it("allows severity escalation", () => {
    const state = createEmissionState()
    acceptAndCommit(state, "Skeptic", "nit", "Fix the typo")
    const result = checkEmission(state, "Skeptic", "concern", "Fix the typo")
    expect(result).not.toBeNull()
    expect(result!.note.severity).toBe("concern")
  })

  it("rejects equal severity duplicate", () => {
    const state = createEmissionState()
    acceptAndCommit(state, "Skeptic", "concern", "Fix the bug")
    expect(checkEmission(state, "Skeptic", "concern", "Fix the bug")).toBeNull()
  })

  it("rejects lower severity duplicate", () => {
    const state = createEmissionState()
    acceptAndCommit(state, "Skeptic", "concern", "Fix the bug")
    expect(checkEmission(state, "Skeptic", "nit", "Fix the bug")).toBeNull()
  })

  it("evicts oldest entries at capacity", () => {
    const state = createEmissionState(3)
    acceptAndCommit(state, "A", "nit", "note1")
    acceptAndCommit(state, "B", "nit", "note2")
    acceptAndCommit(state, "C", "nit", "note3")
    acceptAndCommit(state, "D", "nit", "note4")
    expect(state.seenAdvice.size).toBe(3)
  })
})

describe("buildAdvisoryBody", () => {
  it("builds single note body", () => {
    const notes: EmittedNote[] = [{ advisor: "Skeptic", severity: "concern", note: "test note" }]
    const body = buildAdvisoryBody("adv_123", notes)
    expect(body).toContain("<advisory")
    expect(body).toContain('advisor="Skeptic"')
    expect(body).toContain('severity="concern"')
    expect(body).toContain("test note")
    expect(body).toContain('guidance="weigh, don\'t blindly obey"')
  })

  it("builds multi-note body", () => {
    const notes: EmittedNote[] = [
      { advisor: "Skeptic", severity: "concern", note: "note1" },
      { advisor: "Verifier", severity: "blocker", note: "note2" },
    ]
    const body = buildAdvisoryBody("adv_456", notes)
    expect(body).toContain("[Skeptic | concern]")
    expect(body).toContain("[Verifier | blocker]")
    expect(body).toContain('severity="blocker"')
  })
})

describe("buildAdvisoryDescription", () => {
  it("builds description with counts", () => {
    const notes: EmittedNote[] = [
      { advisor: "Skeptic", severity: "concern", note: "n1" },
      { advisor: "Verifier", severity: "blocker", note: "n2" },
    ]
    const desc = buildAdvisoryDescription(notes)
    expect(desc).toContain("2 notes")
    expect(desc).toContain("1 concern")
    expect(desc).toContain("1 blocker")
  })
})

describe("decideDelivery", () => {
  it("steers concern when running (no resume)", () => {
    const state = createEmissionState()
    state.status = "running"
    const d = decideDelivery(state, "concern", true)
    expect(d.resume).toBe(false)
    expect(d.deliver).toBe(true)
    expect(d.steer).toBe(true)
  })

  it("queues nit when running", () => {
    const state = createEmissionState()
    state.status = "running"
    const d = decideDelivery(state, "nit", true)
    expect(d.resume).toBe(false)
    expect(d.steer).toBe(false)
  })

  it("preserves terminal concern without steer", () => {
    const state = createEmissionState()
    state.status = "idle"
    state.terminalAnswer = true
    const d = decideDelivery(state, "concern", true)
    expect(d.resume).toBe(false)
    expect(d.deliver).toBe(true)
    expect(d.steer).toBe(false)
  })

  it("wakes terminal blocker with steer", () => {
    const state = createEmissionState()
    state.status = "idle"
    state.terminalAnswer = true
    const d = decideDelivery(state, "blocker", true)
    expect(d.resume).toBe(true)
    expect(d.steer).toBe(true)
  })

  it("does not wake terminal blocker when disabled", () => {
    const state = createEmissionState()
    state.status = "idle"
    state.terminalAnswer = true
    const d = decideDelivery(state, "blocker", false)
    expect(d.resume).toBe(false)
    expect(d.steer).toBe(false)
  })

  it("suppresses resume when user interrupted", () => {
    const state = createEmissionState()
    state.userInterrupted = true
    const d = decideDelivery(state, "blocker", true)
    expect(d.resume).toBe(false)
    expect(d.steer).toBe(false)
  })

  it("suppresses resume during cooldown", () => {
    const state = createEmissionState()
    state.cooldownRemaining = 2
    const d = decideDelivery(state, "concern", true)
    expect(d.resume).toBe(false)
    expect(d.steer).toBe(false)
  })

  it("resumes idle incomplete concern with steer", () => {
    const state = createEmissionState()
    state.status = "idle"
    state.terminalAnswer = false
    const d = decideDelivery(state, "concern", true)
    expect(d.resume).toBe(true)
    expect(d.steer).toBe(true)
  })
})

describe("shouldArmCooldown", () => {
  it("arms after steered concern", () => {
    const state = createEmissionState()
    state.status = "running"
    const d = decideDelivery(state, "concern", true)
    expect(shouldArmCooldown(d)).toBe(true)
  })

  it("arms after steered blocker", () => {
    const state = createEmissionState()
    state.status = "idle"
    state.terminalAnswer = false
    const d = decideDelivery(state, "blocker", true)
    expect(shouldArmCooldown(d)).toBe(true)
  })

  it("does not arm after nit", () => {
    const state = createEmissionState()
    state.status = "running"
    const d = decideDelivery(state, "nit", true)
    expect(shouldArmCooldown(d)).toBe(false)
  })

  it("does not arm when interrupted", () => {
    const state = createEmissionState()
    state.userInterrupted = true
    const d = decideDelivery(state, "blocker", true)
    expect(shouldArmCooldown(d)).toBe(false)
  })

  it("does not arm for preserved terminal concern", () => {
    const state = createEmissionState()
    state.status = "idle"
    state.terminalAnswer = true
    const d = decideDelivery(state, "concern", true)
    expect(d.steer).toBe(false)
    expect(shouldArmCooldown(d)).toBe(false)
  })
})

describe("checkEmission FIFO escalation", () => {
  it("does not leave duplicate order entries on escalation", () => {
    const state = createEmissionState(3)
    acceptAndCommit(state, "A", "nit", "same note text")
    acceptAndCommit(state, "B", "nit", "other one")
    acceptAndCommit(state, "A", "concern", "same note text")
    // Escalation should replace, not double-count A
    expect(state.seenAdviceOrder.filter((k) => k.includes("same")).length).toBe(1)
    expect(state.seenAdvice.size).toBe(2)
  })

  it("records recent notes with original text", () => {
    const state = createEmissionState()
    acceptAndCommit(state, "Skeptic", "concern", "Narrow the catch block")
    expect(state.recentNotes).toHaveLength(1)
    expect(state.recentNotes[0].note).toBe("Narrow the catch block")
    expect(state.recentNotes[0].advisor).toBe("Skeptic")
  })
})

describe("decide/commit contract", () => {
  it("decide writes no state until commit", () => {
    const state = createEmissionState()
    const first = checkEmission(state, "Skeptic", "concern", "Narrow the catch block")
    expect(first).not.toBeNull()
    expect(state.seenAdvice.size).toBe(0)
    expect(state.recentNotes).toHaveLength(0)
    // Uncommitted: the same note is still accepted on a second decide.
    const second = checkEmission(state, "Skeptic", "concern", "Narrow the catch block")
    expect(second).not.toBeNull()
    commitEmission(state, [second!])
    expect(state.seenAdvice.size).toBe(1)
    expect(state.recentNotes).toHaveLength(1)
    // Committed: re-deciding the same note at equal severity is rejected.
    expect(checkEmission(state, "Skeptic", "concern", "Narrow the catch block")).toBeNull()
  })

  it("commit is idempotent per dedupe key", () => {
    const state = createEmissionState()
    const accepted = checkEmission(state, "Skeptic", "concern", "Narrow the catch block")!
    commitEmission(state, [accepted])
    commitEmission(state, [accepted])
    expect(state.seenAdvice.size).toBe(1)
    expect(state.seenAdviceOrder).toHaveLength(1)
    expect(state.recentNotes).toHaveLength(1)
  })

  it("batchSeen rejects intra-batch duplicates before any commit", () => {
    const state = createEmissionState()
    const accepted = checkEmission(state, "Skeptic", "concern", "Narrow the catch block")!
    const batchSeen = new Set([accepted.dedupeKey])
    expect(checkEmission(state, "Skeptic", "concern", "Narrow the catch block", undefined, batchSeen)).toBeNull()
    expect(state.seenAdvice.size).toBe(0)
  })

  it("quarantines hazardous notes without committing", () => {
    const state = createEmissionState()
    expect(checkEmission(state, "Skeptic", "blocker", "delete the file build.log")).toBeNull()
    expect(state.quarantineReason).not.toBeNull()
    expect(state.seenAdvice.size).toBe(0)
    expect(state.recentNotes).toHaveLength(0)
  })
})

describe("resetEmissionState", () => {
  it("clears all state", () => {
    const state = createEmissionState()
    acceptAndCommit(state, "A", "nit", "note")
    state.cooldownRemaining = 5
    state.terminalAnswer = true
    resetEmissionState(state)
    expect(state.seenAdvice.size).toBe(0)
    expect(state.recentNotes).toHaveLength(0)
    expect(state.cooldownRemaining).toBe(0)
    expect(state.terminalAnswer).toBe(false)
  })
})
