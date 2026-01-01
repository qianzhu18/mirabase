/** Validated recognition results, independent of provider validation libraries. */
export type OcrBox = { x: number; y: number; width: number; height: number }
export type OcrLine = {
  text: string; page?: number | undefined; order: number; rotation_degrees: number;
  confidence?: number | undefined; box: OcrBox
}
export type Diarization = {
  readonly status: "done" | "skipped" | "failed" | "disabled"
  readonly reason_code?: "filetrans_unavailable" | "object_store_missing" | "too_short" | "unsupported_input" | "timeout" | "quota" | "other" | undefined
}
export type RawAsr = {
  diarization?: Diarization | undefined
  language?: string | undefined
  segments: Array<{
    id: string; start_ms: number; end_ms: number; text: string;
    words: Array<{ text: string; start_ms: number; end_ms: number }>
    speaker?: string | undefined
  }>
}
