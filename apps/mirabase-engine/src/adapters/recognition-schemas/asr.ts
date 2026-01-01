import { z } from "zod"
import { DiarizationSchema } from "../../recognition/diarization-contract.js"

import { ProcessingArtifactIdSchema, ProcessingIdSchema } from "../../processing-contracts.js"

export const LanguageSchema = z.string().trim().min(2).max(35).regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
const MillisecondsSchema = z.number().finite().min(0)
const TextSchema = z.string().trim().min(1).max(2_000_000)

const WordSchema = z
  .object({ text: TextSchema, start_ms: MillisecondsSchema, end_ms: MillisecondsSchema })
  .strict()
  .refine((word) => word.end_ms > word.start_ms, { message: "word timestamps must increase" })

const RawSegmentSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    start_ms: MillisecondsSchema,
    end_ms: MillisecondsSchema,
    text: TextSchema,
    words: z.array(WordSchema).max(100_000),
    speaker: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .refine((segment) => segment.end_ms > segment.start_ms, { message: "segment timestamps must increase" })

/**
 * Transcription contract for the structured output of host commands. The write path
 * `adapters/structured-recognition.ts` validates the JSON output of `MIRABASE_WHISPER_CMD` against it.
 *
 * Constraints for host command implementers:
 * - `segments` has at least one item and must be monotonic and non-overlapping (`current.start_ms >= previous.end_ms`);
 *   the superRefine below is the only check.
 * - `words` is required on every segment (it may be an empty array). The write path stores only the sentence-level
 *   timeline and does not persist `words`: nothing consumes them, and they would grow `documents.meta` by an order of
 *   magnitude.
 * - `language` is optional. Without it the timeline is still kept and `documents.meta` simply has no language.
 * - `start_ms` / `end_ms` may be fractional; `chunks.start_ms` is int32 and rounding happens in the index stage.
 */
export const RawAsrSchema = z
  .object({ diarization: DiarizationSchema.optional(), language: LanguageSchema.optional(), segments: z.array(RawSegmentSchema).min(1).max(100_000) })
  .strict()
  .superRefine((result, context) => {
    for (let index = 1; index < result.segments.length; index += 1) {
      const previous = result.segments[index - 1]
      const current = result.segments[index]
      if (previous !== undefined && current !== undefined && current.start_ms < previous.end_ms) {
        context.addIssue({ code: "custom", path: ["segments", index, "start_ms"], message: "segments must be monotonic" })
      }
    }
  })

export const SpeechInputSchema = z
  .object({ processing_id: ProcessingIdSchema, artifact_id: ProcessingArtifactIdSchema, audio_path: z.string().trim().min(1).max(4096) })
  .strict()

export const SpeechDocumentSchema = z
  .object({
    processing_id: ProcessingIdSchema,
    artifact_id: ProcessingArtifactIdSchema,
    language: LanguageSchema,
    segments: z.array(z.object({
      id: z.string().trim().min(1).max(128),
      start_ms: MillisecondsSchema,
      end_ms: MillisecondsSchema,
      original_text: TextSchema,
      translated_text: TextSchema.optional(),
      translation_language: LanguageSchema.optional(),
      words: z.array(WordSchema).max(100_000),
      speaker: z.string().trim().min(1).max(128).optional(),
    }).strict()).min(1).max(100_000),
  })
  .strict()

export const TranslationResponseSchema = z.object({
  segments: z.array(z.object({ id: z.string().trim().min(1).max(128), translated_text: TextSchema }).strict()).min(1).max(100_000),
}).strict()

