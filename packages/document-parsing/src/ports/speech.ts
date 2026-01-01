import type { RawAsr } from "../domain/recognition.js"
import type { SpeechDocument, SpeechInput, TranslationResponse } from "../domain/speech.js"

export interface ArgvExecutor {
  run(executable: string, argv: readonly string[], signal?: AbortSignal): Promise<{ readonly stdout: string; readonly stderr: string }>
}
export interface AsrCapability {
  transcribe(audioPath: string, signal?: AbortSignal): Promise<unknown>
}
export interface LanguageDetectionCapability {
  detect(text: string): Promise<unknown>
}
export interface TranslationCapability {
  translate(document: SpeechDocument, targetLanguage: string): Promise<unknown>
}
interface Parser<T, Input = unknown> { parse(value: Input): T }
export interface SpeechValidators {
  input: Parser<SpeechInput>
  raw: Parser<RawAsr>
  language: Parser<string>
  document: Parser<SpeechDocument>
  outputDocument: Parser<SpeechDocument, SpeechDocument>
  translation: Parser<TranslationResponse>
  isValidationError(error: unknown): error is Error
}
