import type { OcrBox } from "./recognition.js"

export const MAX_OCR_PAGES = 32
export const MAX_OCR_LINES = 100_000
export type Binary = Uint8Array<ArrayBufferLike>
export type PdfPageInput = { page: number; image_ref?: string | undefined; embedded_text?: string | undefined; bytes?: Binary | undefined; rotation_degrees: number }
type InputBase = { processing_id: string; artifact_id: string }
export type SpatialOcrInput = InputBase & (
  | { modality: "image"; image_ref?: string | undefined; bytes?: Binary | undefined; rotation_degrees: number }
  | { modality: "pdf"; pages: PdfPageInput[] }
)
export type OcrCapabilityInput = InputBase & { modality: "image" | "pdf"; page: number; image_ref?: string | undefined; bytes?: Binary | undefined; rotation_degrees: number }
export type SpatialFragment = {
  text: string; page: number; reading_order: number; rotation_degrees: number; confidence?: number | undefined
  anchor: { kind: "pdf-page"; artifact_id: string; page: number; box: OcrBox } | ({ kind: "image-region"; artifact_id: string } & OcrBox)
}
export type SpatialOcrDocument = InputBase & { modality: "image" | "pdf"; original_text: string; normalized_text: string; fragments: SpatialFragment[] }
export type SpatialOcrOutcome =
  | { kind: "success"; document: SpatialOcrDocument }
  | { kind: "failed"; error: { kind: "validation"; code: "empty_scan" | "invalid_ocr_result"; message: string } }
  | { kind: "not_configured"; slot: "ocr" }
