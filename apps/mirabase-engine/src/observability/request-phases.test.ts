import { expect, test } from "vitest"

import { phasesLogField, recordPhase, runWithRequestPhases, serverTimingHeader, timePhase, type RequestPhases } from "./request-phases.js"

test("phases are summed per name, counted, and rendered for the log and Server-Timing", async () => {
  const phases: RequestPhases = new Map()
  await runWithRequestPhases(phases, async () => {
    recordPhase("write.commit", 10)
    recordPhase("write.commit", 5.04)
    await timePhase("write.original", async () => "ok")
  })
  expect(phases.get("write.commit")).toEqual({ ms: 15.04, count: 2 })
  expect(phasesLogField(phases)).toMatch(/^write\.commit=15\*2 write\.original=\d/u)
  expect(serverTimingHeader(phases, 20)).toMatch(/^write-commit;dur=15, write-original;dur=[\d.]+, total;dur=20$/u)
})

test("outside a request, and with names that are not fixed identifiers, nothing is recorded", async () => {
  recordPhase("write.commit", 1)
  expect(await timePhase("x", async () => 7)).toBe(7)
  const phases: RequestPhases = new Map()
  runWithRequestPhases(phases, () => recordPhase("/v2/spaces/abc", 1))
  expect(phases.size).toBe(0)
  expect(phasesLogField(phases)).toBeUndefined()
})

test("a failing phase still counts", async () => {
  const phases: RequestPhases = new Map()
  await runWithRequestPhases(phases, () => timePhase("auth", () => Promise.reject(new Error("no")))).catch(() => undefined)
  expect(phases.get("auth")?.count).toBe(1)
})
