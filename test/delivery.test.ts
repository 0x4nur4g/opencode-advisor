import { describe, it, expect } from "bun:test"
import { decideDelivery } from "../src/emission.js"
import { createEmissionState } from "../src/emission.js"

describe("delivery state matrix", () => {
  it("running: nit queues, no resume", () => {
    const s = createEmissionState(); s.status = "running"
    const d = decideDelivery(s, "nit", true)
    expect(d).toEqual({ resume: false, deliver: true, steer: false })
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

  it("idle terminal: nit queues, no resume", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true
    const d = decideDelivery(s, "nit", true)
    expect(d).toEqual({ resume: false, deliver: true, steer: false })
  })

  it("idle terminal: concern queues, no resume", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true
    const d = decideDelivery(s, "concern", true)
    expect(d).toEqual({ resume: false, deliver: true, steer: false })
  })

  it("idle terminal: blocker steers, optional resume", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = true
    const d = decideDelivery(s, "blocker", true)
    expect(d).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("idle incomplete: concern steers, resume", () => {
    const s = createEmissionState(); s.status = "idle"; s.terminalAnswer = false
    const d = decideDelivery(s, "concern", true)
    expect(d).toEqual({ resume: true, deliver: true, steer: true })
  })

  it("user interrupted: all queue, no resume", () => {
    const s = createEmissionState(); s.userInterrupted = true
    expect(decideDelivery(s, "blocker", true)).toEqual({ resume: false, deliver: true, steer: false })
  })

  it("cooldown: all queue, no resume", () => {
    const s = createEmissionState(); s.cooldownRemaining = 2
    expect(decideDelivery(s, "blocker", true)).toEqual({ resume: false, deliver: true, steer: false })
  })
})
