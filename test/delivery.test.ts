import { describe, it, expect } from "bun:test"
import { decideDelivery } from "../src/emission.js"
import { createEmissionState } from "../src/emission.js"

describe("delivery state matrix", () => {
  it("running: nit steers at the boundary, no resume", () => {
    const s = createEmissionState(); s.status = "running"
    const d = decideDelivery(s, "nit", true)
    expect(d).toEqual({ resume: false, deliver: true, steer: true })
  })

  it("running: concern steers, no resume", () => {
    const s = createEmissionState(); s.status = "running"
    const d = decideDelivery(s, "concern", true)
    expect(d).toEqual({ resume: false, deliver: true, steer: true })
  })

  it("running: blocker steers, no resume", () => {
    const s = createEmissionState(); s.status = "running"
    const d = decideDelivery(s, "blocker", true)
    expect(d).toEqual({ resume: false, deliver: true, steer: true })
  })

  it("idle terminal: nit wakes with the note", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true
    const d = decideDelivery(s, "nit", true)
    expect(d).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("idle terminal: concern wakes with the note", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true
    const d = decideDelivery(s, "concern", true)
    expect(d).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("idle terminal: blocker wakes when wake is enabled", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true
    const d = decideDelivery(s, "blocker", true)
    expect(d).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("idle terminal: blocker queues when wake is disabled", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true
    const d = decideDelivery(s, "blocker", false)
    expect(d).toEqual({ resume: false, deliver: true, steer: false })
  })

  it("idle incomplete: nit wakes with the note", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = false
    const d = decideDelivery(s, "nit", true)
    expect(d).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("idle incomplete: concern steers, resume", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = false
    const d = decideDelivery(s, "concern", true)
    expect(d).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("idle incomplete: blocker steers, resume", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = false
    const d = decideDelivery(s, "blocker", true)
    expect(d).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("user interrupted: all queue, no resume", () => {
    const s = createEmissionState(); s.userInterrupted = true
    expect(decideDelivery(s, "blocker", true)).toEqual({ resume: false, deliver: true, steer: false })
  })

  it("cooldown does not demote: idle terminal nit still wakes", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true; s.cooldownRemaining = 2
    expect(decideDelivery(s, "nit", true)).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("cooldown does not demote: idle terminal concern still wakes", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true; s.cooldownRemaining = 2
    expect(decideDelivery(s, "concern", true)).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("cooldown does not demote: idle terminal blocker still wakes when wake enabled", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true; s.cooldownRemaining = 2
    expect(decideDelivery(s, "blocker", true)).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("cooldown does not demote: running blocker still steers, no resume", () => {
    const s = createEmissionState(); s.status = "running"; s.cooldownRemaining = 2
    expect(decideDelivery(s, "blocker", true)).toEqual({ resume: false, deliver: true, steer: true })
  })
})
