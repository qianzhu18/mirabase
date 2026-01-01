import type { FilePayload } from '../domain/document.js'
import type { RecognitionValidators } from './recognition-validation.js'

export type RecognitionResult = {
  readonly stdout: string; readonly stderr: string; readonly status: number | null; readonly spawnError?: string
}
export type PdfOcrSlice = { readonly from: number; readonly to: number }
export interface OcrRecognizer { recognize(file: FilePayload, slice?: PdfOcrSlice): Promise<RecognitionResult> }
export interface AudioRecognizer { transcribe(file: FilePayload): Promise<RecognitionResult> }
export interface VisionRecognizer {
  readonly model: string
  /**
   * `signal`: abort signal of the host's job (cancellation, deletion, lost lease). Adapters attach it to the network
   * request together with their own timeout so in-flight recognition stops.
   */
  describe(file: FilePayload, signal?: AbortSignal): Promise<string>
  /**
   * Whether the host explicitly configured a vision model. Optional; absent means configured. Only a stub on the host's
   * default endpoint sets false: when no recognition command is configured and the call fails, the result is image
   * recognition not configured rather than a retryable failure.
   */
  readonly configured?: boolean
}
/**
 * `title`: the title from the PDF document information (Info `Title`), absent when missing or unreadable. The port
 * returns it as is; the parsing layer decides whether it looks like a title (`usablePdfMetadataTitle`).
 */
export interface PdfTextExtractor {
  extract(file: FilePayload): Promise<{ text: string | string[]; totalPages: number; title?: string }>
}
export type MediaParserPorts = {
  readonly ocr?: OcrRecognizer
  readonly asr?: AudioRecognizer
  readonly vision: VisionRecognizer
  readonly pdf: PdfTextExtractor
  readonly validators: RecognitionValidators
  readonly isVideo: (file: FilePayload) => boolean
  /**
   * Collision-resistant digest of the original bytes (the host supplies sha256). Recognized slices of a scanned PDF are
   * cached by it and reused when the job retries; without it nothing is cached. The package core does not depend on
   * node:crypto, and a weak hash is not acceptable: a collision would return another PDF's recognized text.
   */
  readonly contentKey?: (bytes: Uint8Array) => string
}
export type MediaParserOptions = { readonly ocrPagesPerSlice: number; readonly ocrMaxTotalPages: number }
