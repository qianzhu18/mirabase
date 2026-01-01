import { ArgvProcessError, type SpeechFailure, type SpeechOutcome, type TranslationOutcome } from "../domain/speech.js"
import type { AsrCapability, LanguageDetectionCapability, TranslationCapability, SpeechValidators } from "../ports/speech.js"

function validationFailure(code: string, message: string): SpeechFailure {
  return { kind: "failed", error: { kind: "validation", code, message } }
}

export function createSpeechProcessor(validators: SpeechValidators) {
  async function transcribeSpeech(
    value: unknown,
    capability?: AsrCapability,
    detector?: LanguageDetectionCapability,
  ): Promise<SpeechOutcome> {
    const input = validators.input.parse(value)
    if (capability === undefined) return { kind: "not_configured", slot: "asr" }
    try {
      const raw = validators.raw.parse(await capability.transcribe(input.audio_path))
      let language = raw.language
      if (language === undefined) {
        if (detector === undefined) return { kind: "not_configured", slot: "language_detect" }
        language = validators.language.parse(await detector.detect(raw.segments.map((segment) => segment.text).join(" ")))
      }
      return {
        kind: "success",
        document: validators.outputDocument.parse({
          processing_id: input.processing_id,
          artifact_id: input.artifact_id,
          language,
          segments: raw.segments.map((segment) => ({
            id: segment.id,
            start_ms: segment.start_ms,
            end_ms: segment.end_ms,
            original_text: segment.text,
            words: segment.words,
            ...(segment.speaker === undefined ? {} : { speaker: segment.speaker }),
          })),
        }),
      }
    } catch (error) {
      if (validators.isValidationError(error) || error instanceof ArgvProcessError) return validationFailure("invalid_asr_output", error.message)
      throw error
    }
  }

  /** Alpha extraction only: translation remains disconnected from production ingest. */
  async function translateSpeech(
    value: unknown,
    targetLanguage: string,
    capability?: TranslationCapability,
  ): Promise<TranslationOutcome> {
    const document = validators.document.parse(value)
    const target = validators.language.parse(targetLanguage)
    if (capability === undefined) return { kind: "not_configured", slot: "translate" }
    try {
      const response = validators.translation.parse(await capability.translate(document, target))
      const translations = new Map(response.segments.map((segment) => [segment.id, segment.translated_text]))
      if (translations.size !== document.segments.length) return validationFailure("translation_alignment", "translation segment IDs do not align")
      const segments = document.segments.map((segment) => {
        const translatedText = translations.get(segment.id)
        if (translatedText === undefined) throw new ArgvProcessError("translation segment ID is missing")
        const protectedTokens = segment.original_text.match(/(?:(?<![A-Z])[A-Z]{2,}-\d+|https?:\/\/\S+|@[A-Za-z0-9_]+)/g) ?? []
        if (protectedTokens.some((token) => !translatedText.includes(token))) throw new ArgvProcessError("translation dropped a protected token")
        return { ...segment, translated_text: translatedText, translation_language: target }
      })
      return { kind: "success", document: validators.outputDocument.parse({ ...document, segments }) }
    } catch (error) {
      if (validators.isValidationError(error) || error instanceof ArgvProcessError) return validationFailure("translation_alignment", error.message)
      throw error
    }
  }

  return { transcribeSpeech, translateSpeech }
}
