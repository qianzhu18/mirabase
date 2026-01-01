import { expect, test } from "vitest"
import { createSpeechProcessor } from "../src/index.js"

test("an in-memory recognizer keeps fractional timestamps, words, and unknown speaker", async () => {
  const processor = createSpeechProcessor({
    input: { parse: () => ({ processing_id: "processing:1", artifact_id: "artifact:1", audio_path: "/voice.wav" }) },
    raw: { parse: () => ({ segments: [{ id: "s1", start_ms: 0.5, end_ms: 900.5, text: "中😀", words: [] }] }) },
    language: { parse: () => "zh-CN" },
    document: { parse: () => { throw new Error("input document validation is only used for translation") } },
    outputDocument: { parse: (document) => document },
    translation: { parse: () => ({ segments: [] }) },
    isValidationError: (_error): _error is Error => false,
  })
  const result = await processor.transcribeSpeech({}, { transcribe: async () => "memory payload" }, { detect: async () => "zh-CN" })
  expect(result).toEqual({ kind: "success", document: {
    processing_id: "processing:1", artifact_id: "artifact:1", language: "zh-CN",
    segments: [{ id: "s1", start_ms: 0.5, end_ms: 900.5, original_text: "中😀", words: [] }],
  } })
})
