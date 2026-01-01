import type { RawAsr } from "./recognition.js"

export type SpeechInput = { processing_id: string; artifact_id: string; audio_path: string }
export type SpeechDocument = {
  processing_id: string; artifact_id: string; language: string
  segments: Array<{
    id: string; start_ms: number; end_ms: number; original_text: string
    translated_text?: string | undefined; translation_language?: string | undefined
    words: RawAsr["segments"][number]["words"]; speaker?: string | undefined
  }>
}
export type TranslationResponse = { segments: Array<{ id: string; translated_text: string }> }
export type SpeechFailure = { readonly kind: "failed"; readonly error: { readonly kind: "validation"; readonly code: string; readonly message: string } }
export type SpeechOutcome =
  | { readonly kind: "success"; readonly document: SpeechDocument }
  | { readonly kind: "not_configured"; readonly slot: "asr" | "language_detect" }
  | SpeechFailure
export type TranslationOutcome =
  | { readonly kind: "success"; readonly document: SpeechDocument }
  | { readonly kind: "not_configured"; readonly slot: "translate" }
  | SpeechFailure
export class ArgvProcessError extends Error {
  override readonly name = "ArgvProcessError"
}
