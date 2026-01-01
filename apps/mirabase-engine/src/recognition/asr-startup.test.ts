import { expect, test } from "vitest"
import { warnDiarizationConfiguration } from "../bootstrap/asr.js"
import { captureLogs } from "../observability/logger.js"

test("enabled Worker missing scratch storage emits one safe startup warning", () => {
  const logs = captureLogs()
  try {
    warnDiarizationConfiguration({ MIRABASE_ASR_DIARIZATION_ENABLED: "1", DASHSCOPE_API_KEY: "private-key" })
    expect(logs.lines()).toEqual([expect.objectContaining({ event: "startup.asr_diarization_unavailable", reason_code: "object_store_missing", level: "warn" })])
    expect(logs.text()).not.toContain("private-key")
  } finally { logs.restore() }
})

test("disabled diarization produces no storage warning", () => {
  const logs = captureLogs()
  try { warnDiarizationConfiguration({}); expect(logs.lines()).toEqual([]) }
  finally { logs.restore() }
})


test("the ordinary object bucket is usable when ASR_AUDIO_BUCKET is absent", () => {
  const logs = captureLogs()
  try {
    warnDiarizationConfiguration({ MIRABASE_ASR_DIARIZATION_ENABLED: "1", MIRABASE_OBJECT_STORE_DRIVER: "s3", MIRABASE_OBJECT_STORE_BUCKET: "mirabase", MIRABASE_OBJECT_STORE_REGION: "ap-southeast-1", MIRABASE_OBJECT_STORE_KEY_SECRET: "test-only-derivation-key" })
    expect(logs.lines()).toEqual([])
  } finally { logs.restore() }
})
