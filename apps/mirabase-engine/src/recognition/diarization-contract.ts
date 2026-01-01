import { z } from "zod"

export const DiarizationReasonSchema = z.enum([
  "filetrans_unavailable", "object_store_missing", "too_short", "unsupported_input", "timeout", "quota", "other",
])
export type DiarizationReason = z.infer<typeof DiarizationReasonSchema>
export const DiarizationSchema = z.object({
  status: z.enum(["done", "skipped", "failed", "disabled"]),
  reason_code: DiarizationReasonSchema.optional(),
}).strict()
export type Diarization = z.infer<typeof DiarizationSchema>

// Internal diagnostics only: these never enter audio_segments or the public enum.
export const DiarizationDiagnosticSchema = z.object({
  sub_reason: z.enum([
    "unspecified", "credentials_missing", "store_configuration", "probe", "duration", "normalize", "upload", "filetrans",
    "audio_upload", "audio_presign", "audio_url", "request_failed", "network_or_json", "task_id", "task_failed", "subtask_failed",
    "transcripts_shape", "sentences_shape", "empty_transcript", "sentence_shape", "sentence_text", "sentence_timestamps",
    "words_shape", "word_shape", "word_text", "word_punctuation", "word_timestamps", "speaker_id", "result_schema", "result_url", "audio_input_url",
  ]),
  provider_code: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,95}$/u).optional(),
})
export type DiarizationDiagnostic = z.infer<typeof DiarizationDiagnosticSchema>
export type DiarizationSubReason = DiarizationDiagnostic["sub_reason"]

/** Retain only a bounded machine code, never the provider body, message or URL. */
export class DiarizationError extends Error {
  readonly diagnostic: DiarizationDiagnostic

  constructor(readonly reason: DiarizationReason, safeMessage = `Diarization unavailable: ${reason}`, readonly invalidVocabulary = false, subReason: DiarizationSubReason = "unspecified", providerCode?: unknown) {
    super(safeMessage)
    const code = DiarizationDiagnosticSchema.shape.provider_code.safeParse(providerCode)
    this.diagnostic = { sub_reason: subReason, ...(code.success && code.data !== undefined ? { provider_code: code.data } : {}) }
  }
}

/** Classify machine codes only. Unknown provider strings never become public reasons. */
export function filetransFailureReason(code: unknown, status?: number): DiarizationReason {
  if (code === "AudioTooShort" || code === "AUDIO_DURATION_TOO_SHORT" || code === "EmptyAudio") return "too_short"
  if (["UNSUPPORTED_FORMAT", "DECODE_ERROR", "FILE_TOO_LARGE", "InvalidParameter.UnsupportedFileFormat"].includes(String(code))) return "unsupported_input"
  if (status === 402 || status === 429 || ["Throttling.RateQuota", "Throttling.AllocationQuota", "QuotaExceeded", "PrepaidBillOverdue"].includes(String(code))) return "quota"
  if (status === 408 || status === 504 || code === "Timeout" || code === "TASK_TIMEOUT") return "timeout"
  if ((status !== undefined && [401, 403, 404, 500, 502, 503].includes(status)) || code === "ModelNotFound" || code === "InvalidApiKey") return "filetrans_unavailable"
  if (status === 413 || status === 415 || status === 422) return "unsupported_input"
  return "other"
}

export function diarizationFailureReason(error: unknown): DiarizationReason {
  if (error instanceof DiarizationError) return error.reason
  if (error instanceof Error && error.name === "TimeoutError") return "timeout"
  return "other"
}


export function isInvalidVocabularyCode(code: unknown): boolean {
  return typeof code === "string" && ["InvalidVocabularyId", "VocabularyNotFound", "InvalidParameter.VocabularyNotFound", "InvalidParameter.VocabularyId"].includes(code)
}
