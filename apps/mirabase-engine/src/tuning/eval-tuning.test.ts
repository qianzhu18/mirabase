import { beforeEach, expect, test, vi } from "vitest"

import type { EvalTuningProvider } from "./eval-tuning.js"

// The seam keeps one provider per process, and a build's test setup may already have installed its own. Each case
// loads a fresh copy of the module, in which nothing is installed.
async function freshSeam(): Promise<typeof import("./eval-tuning.js")> {
  return await import("./eval-tuning.js")
}

beforeEach(() => {
  vi.resetModules()
})

const TARGET = { source_type: "agent-conversation", tier: "memory", memory_confirmed: true } as const

const TUNED: EvalTuningProvider = {
  configKeys: ["EXAMPLE_TUNING_PROFILE"],
  resolveEvalTuning: () => ({ version: "example/1" }),
  activeEvalTuning: () => ({ version: "example/1" }),
  evalWriteTuning: () => ({ version: "example/1" }),
  evalDistillSwitches: () => ({ windowed: true, typed: true, versionLinks: true }),
  evalSkipsClassification: () => true,
  evalLinksAttributeVersions: () => true,
  evalRecallSwitches: (tuning) => ({ funnel: tuning !== undefined, recency: false }),
}

test("without a provider every tuning decision is the default one, whatever the environment says", async () => {
  const seam = await freshSeam()
  for (const env of [{}, { EXAMPLE_TUNING_PROFILE: "on" }, { MIRABASE_DEVELOPER_API: "on" }]) {
    expect(seam.resolveEvalTuning(env)).toBeUndefined()
    expect(seam.activeEvalTuning(env)).toBeUndefined()
    expect(seam.evalWriteTuning(env, TARGET)).toBeUndefined()
    expect(seam.evalDistillSwitches(env, TARGET)).toEqual({ windowed: false, typed: false, versionLinks: false })
    expect(seam.evalSkipsClassification(env, TARGET)).toBe(false)
    expect(seam.evalLinksAttributeVersions(env)).toBe(false)
  }
  expect(seam.evalRecallSwitches(undefined)).toEqual({ funnel: false, recency: false })
  expect(seam.evalRecallSwitches({ version: "example/1" })).toEqual({ funnel: false, recency: false })
  expect(seam.evalTuningConfigKeys()).toEqual([])
})

test("an installed provider answers every question", async () => {
  const seam = await freshSeam()
  seam.installEvalTuning(TUNED)
  // Installing the same provider again is a no-op.
  seam.installEvalTuning(TUNED)
  expect(seam.evalTuningConfigKeys()).toEqual(["EXAMPLE_TUNING_PROFILE"])
  expect(seam.resolveEvalTuning({})).toEqual({ version: "example/1" })
  expect(seam.activeEvalTuning({})).toEqual({ version: "example/1" })
  expect(seam.evalWriteTuning({}, TARGET)).toEqual({ version: "example/1" })
  expect(seam.evalDistillSwitches({}, TARGET)).toEqual({ windowed: true, typed: true, versionLinks: true })
  expect(seam.evalSkipsClassification({}, TARGET)).toBe(true)
  expect(seam.evalLinksAttributeVersions({})).toBe(true)
  expect(seam.evalRecallSwitches({ version: "example/1" })).toEqual({ funnel: true, recency: false })
})

test("a second provider, or an install after the first question, fails", async () => {
  const first = await freshSeam()
  first.installEvalTuning(TUNED)
  expect(() => first.installEvalTuning({ ...TUNED })).toThrow("another evaluation tuning provider is already installed")

  vi.resetModules()
  const second = await freshSeam()
  expect(second.evalLinksAttributeVersions({})).toBe(false)
  expect(() => second.installEvalTuning(TUNED)).toThrow("an evaluation tuning decision was taken before the provider was installed")
  // The default stays in force: nothing was half-installed.
  expect(second.evalTuningConfigKeys()).toEqual([])
})
