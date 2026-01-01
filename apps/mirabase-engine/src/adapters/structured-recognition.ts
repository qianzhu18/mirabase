// Composition adapter: the existing provider schemas remain the sole validators.
import { createRecognitionReader } from "@mirabase/document-parsing"
import { RawAsrSchema } from "./recognition-schemas/asr.js"
import { OcrCapabilityResultSchema } from "./recognition-schemas/ocr.js"

export const STRUCTURED_OUTPUT_ENV: Readonly<Record<string, string>> = Object.freeze({ MIRABASE_OUTPUT_FORMAT: "json" })
export const { readOcrStdout, readAsrStdout } = createRecognitionReader({ ocr: OcrCapabilityResultSchema, asr: RawAsrSchema })
