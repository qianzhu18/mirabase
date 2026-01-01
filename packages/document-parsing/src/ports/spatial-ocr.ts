import type { OcrLine } from "../domain/recognition.js"
import type { SpatialOcrInput, SpatialOcrDocument, OcrCapabilityInput } from "../domain/spatial-ocr.js"
import type { OutputValidator } from "./recognition-validation.js"

export interface OcrCapability {
  recognize(input: OcrCapabilityInput): Promise<unknown>
}
/** Validation stays at the host boundary; core assembly sees no schema library. */
export interface SpatialOcrValidators {
  input: { parse(value: unknown): SpatialOcrInput }
  result: OutputValidator<{ lines: OcrLine[] }>
  document: { parse(value: SpatialOcrDocument): SpatialOcrDocument }
}
