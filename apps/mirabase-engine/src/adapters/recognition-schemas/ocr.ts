import { z } from "zod"

import { ProcessingArtifactIdSchema, ProcessingIdSchema } from "../../processing-contracts.js"
import { MAX_OCR_PAGES, MAX_OCR_LINES } from "@mirabase/document-parsing"


const BoxSchema = z
  .object({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    width: z.number().finite().gt(0).max(1),
    height: z.number().finite().gt(0).max(1),
  })
  .strict()
  .refine((box) => box.x + box.width <= 1 && box.y + box.height <= 1, {
    message: "OCR box must stay inside normalized bounds",
  })

type Binary = Uint8Array<ArrayBufferLike>
const BinarySchema = z.custom<Binary>((value) => value instanceof Uint8Array, { message: "expected binary bytes" })
const BytesSchema = BinarySchema.optional()
const RotationSchema = z.number().int().min(0).max(359).default(0)
const ImageRefSchema = z.string().trim().min(1).max(1024).optional()

const PdfPageInputSchema = z
  .object({
    page: z.number().int().min(1),
    image_ref: ImageRefSchema,
    embedded_text: z.string().max(2_000_000).optional(),
    bytes: BytesSchema,
    rotation_degrees: RotationSchema,
  })
  .strict()

const InputBaseSchema = z.object({
  processing_id: ProcessingIdSchema,
  artifact_id: ProcessingArtifactIdSchema,
})

const ImageInputSchema = InputBaseSchema.extend({
  modality: z.literal("image"),
  image_ref: z.string().trim().min(1).max(1024).optional(),
  bytes: BinarySchema.optional(),
  rotation_degrees: RotationSchema,
})
  .strict()
  .refine((input) => input.image_ref !== undefined || input.bytes !== undefined, {
    message: "image input requires image_ref or bytes",
    path: ["image_ref"],
  })

const PdfInputSchema = InputBaseSchema.extend({
  modality: z.literal("pdf"),
  pages: z.array(PdfPageInputSchema).min(1).max(MAX_OCR_PAGES),
})
  .strict()
  .superRefine((input, context) => {
    const seen = new Set<number>()
    input.pages.forEach((page, index) => {
      if (seen.has(page.page)) {
        context.addIssue({ code: "custom", path: ["pages", index, "page"], message: "PDF pages must be unique" })
      }
      seen.add(page.page)
    })
  })

export const SpatialOcrInputSchema = z.discriminatedUnion("modality", [ImageInputSchema, PdfInputSchema])

const OcrLineSchema = z
  .object({
    text: z.string().trim().min(1).max(2_000_000),
    page: z.number().int().min(1).optional(),
    order: z.number().int().min(0),
    rotation_degrees: RotationSchema,
    confidence: z.number().finite().min(0).max(1).optional(),
    box: BoxSchema,
  })
  .strict()

/**
 * Line-level contract for the structured output of host commands. The write path `adapters/structured-recognition.ts`
 * validates the JSON output of `MIRABASE_OCR_CMD` against it, so the bounds of normalized boxes are defined only here.
 *
 * Constraints for host command implementers:
 * - `order` is the reading order within a page, not a global order. The command-side field name is the one in this
 *   schema; `reading_order` is the field name of `SpatialFragmentSchema`.
 * - `confidence` may be omitted when the provider reports none; do not fill in 0 or 1 for an unknown value. `box` is
 *   required; `page` is required for PDFs (the write path rejects slices without a page number) and omitted for images.
 * - `rotation_degrees` allows 0–359, while the wire `image-region` accepts only 0/90/180/270. The projection to the
 *   wire format must handle the difference; this schema does not.
 */
export const OcrCapabilityResultSchema = z.object({ lines: z.array(OcrLineSchema).max(MAX_OCR_LINES) }).strict()

const AnchorSchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("pdf-page"), artifact_id: ProcessingArtifactIdSchema, page: z.number().int().min(1), box: BoxSchema })
    .strict(),
  z
    .object({ kind: z.literal("image-region"), artifact_id: ProcessingArtifactIdSchema, ...BoxSchema.shape })
    .strict(),
])

const SpatialFragmentSchema = z
  .object({
    text: z.string().trim().min(1).max(2_000_000),
    page: z.number().int().min(1),
    reading_order: z.number().int().min(0),
    rotation_degrees: RotationSchema,
    confidence: z.number().finite().min(0).max(1).optional(),
    anchor: AnchorSchema,
  })
  .strict()

export const SpatialOcrDocumentSchema = z
  .object({
    processing_id: ProcessingIdSchema,
    artifact_id: ProcessingArtifactIdSchema,
    modality: z.enum(["image", "pdf"]),
    original_text: z.string().trim().min(1).max(2_000_000),
    normalized_text: z.string().trim().min(1).max(2_000_000),
    fragments: z.array(SpatialFragmentSchema).min(1).max(MAX_OCR_LINES),
  })
  .strict()

const FailureErrorSchema = z
  .object({
    kind: z.literal("validation"),
    code: z.enum(["empty_scan", "invalid_ocr_result"]),
    message: z.string().trim().min(1).max(512),
  })
  .strict()

export const SpatialOcrOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("success"), document: SpatialOcrDocumentSchema }).strict(),
  z.object({ kind: z.literal("failed"), error: FailureErrorSchema }).strict(),
  z.object({ kind: z.literal("not_configured"), slot: z.literal("ocr") }).strict(),
])

