import { beforeEach, expect, test } from "vitest"
import type { Queryable } from "@mirabase/database"
import { createParserAdaptersFromEnv } from "../adapters/parsers.js"
import { readVisibleVersionContent } from "../entries/entry-store.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"

import { renderPrometheus, resetMetrics } from "../observability/metrics.js"
import { captureLogs } from "../observability/logger.js"
beforeEach(() => resetMetrics())

const auth: AuthContext = { tenant_id: TenantIdSchema.parse("tenant-asr"), principal_id: PrincipalIdSchema.parse("principal-asr"), roles: [], entitlements: [], capabilities: ["knowledge:read"] }
// Read-boundary fixture, not a substitute for the separately prepared PG acceptance.
function rows(row: Record<string, unknown>): Queryable {
  return { query: async <T>() => ({ rows: [row as T], rowCount: 1 }), exec: async () => [] }
}
const segments = [{ id: "s1", start_ms: 0, end_ms: 1000, text: "你好", words: [], speaker: "spk1" }]

test.each([
  { status: "done" }, { status: "disabled" },
  { status: "skipped", reason_code: "object_store_missing" },
  { status: "failed", reason_code: "quota" },
])("host output persists and version content exposes diarization %j", async (diarization) => {
  const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: `: '{input}'; printf '%s' '${JSON.stringify({ segments, diarization })}'` })
  const parsed = await parsers.parseAudio({ filename: "audio.wav", mime: "audio/wav", bytes: Buffer.from("fake audio") })
  expect(parsed.content).toBe("你好")
  expect(parsed.meta?.["audio_segments"]).toMatchObject({ diarization })
  const content = await readVisibleVersionContent(rows({ entry_id: "ent-asr", version_id: "ver-asr", content: parsed.content, content_format: "text", meta: parsed.meta }), auth, "ent-asr", "ver-asr")
  expect(content?.audio_segments).toEqual({ version_id: "ver-asr", diarization, segments: [{ id: "s1", start: 0, end: 6, start_ms: 0, end_ms: 1000, speaker: "spk1" }] })
})

test("historic audio has no invented status; stored provider fields never leak", async () => {
  for (const diarization of [undefined, { status: "failed", reason_code: "provider secret", message: "sensitive" }]) {
    const content = await readVisibleVersionContent(rows({ entry_id: "ent-asr", version_id: "ver-asr", content: "你好", content_format: "text", meta: { modality: "audio", audio_segments: { diarization, segments: [{ id: "s1", start: 0, end: 6, start_ms: 0, end_ms: 1000 }] } } }), auth, "ent-asr", "ver-asr")
    expect(content?.audio_segments).not.toHaveProperty("diarization")
    expect(JSON.stringify(content)).not.toContain("sensitive")
  }
})


test.each([
  [0, "filetrans_unavailable"], [0, "object_store_missing"], [0, "too_short"],
  [0, "unsupported_input"], [0, "timeout"], [0, "quota"], [0, "other"], [1, "quota"],
])("fallback reaches Worker metrics and structured logs even when sync exits %s (%s)", async (exitCode, reason) => {
  const logs = captureLogs()
  try {
    const event = JSON.stringify({ event: "asr.filetrans_fallback", reason_code: reason })
    const result = JSON.stringify({ segments, diarization: { status: "failed", reason_code: "quota" } })
    const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: `: '{input}'; printf '%s\\n' '${event}' >> "$MIRABASE_PROVIDER_USAGE_FILE"; printf '%s' '${result}'; exit ${exitCode}` })
    await parsers.parseAudio({ filename: "audio.wav", mime: "audio/wav", bytes: Buffer.from("fake audio") }).catch(() => undefined)
    expect(renderPrometheus()).toContain(`mirabase_asr_filetrans_fallback_total{reason_code="${reason}"} 1`)
    expect(logs.lines()).toContainEqual(expect.objectContaining({ event: "asr.filetrans_fallback", reason_code: reason }))
  } finally { logs.restore() }
})
