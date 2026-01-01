import { expect, test } from "vitest"

import { drainProviderCallTally } from "./provider-call-tally.js"
import { runWithoutProviderRecording, safeRecord, type ProviderCallRecorder } from "./provider-calls.js"

const call = { stage: "embed_index", provider: "jina", model: "m", estimated: false } as const

test("counts every call once and errors separately; draining resets the tally", () => {
  drainProviderCallTally()
  const recorded: unknown[] = []
  const recorder: ProviderCallRecorder = { record: (item) => recorded.push(item) }
  safeRecord(recorder, { ...call, outcome: "ok" })
  safeRecord(recorder, { ...call, outcome: "error" })
  safeRecord(undefined, { ...call, outcome: "ok" })
  runWithoutProviderRecording(() => safeRecord(recorder, { ...call, outcome: "error" }))
  expect(recorded).toHaveLength(2)
  expect(drainProviderCallTally()).toEqual({ calls: 4, errors: 2, spendMicroUsd: 0 })
  expect(drainProviderCallTally()).toEqual({ calls: 0, errors: 0, spendMicroUsd: 0 })
})
