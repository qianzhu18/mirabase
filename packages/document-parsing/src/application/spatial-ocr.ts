import type { OcrLine } from "../domain/recognition.js"
import type { Binary, SpatialFragment, SpatialOcrInput, SpatialOcrOutcome, OcrCapabilityInput } from "../domain/spatial-ocr.js"
import type { OcrCapability, SpatialOcrValidators } from "../ports/spatial-ocr.js"

function embeddedLines(input: SpatialOcrInput, page: number, text: string, rotation: number): readonly OcrLine[] {
  return text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line, order) => ({
      text: line,
      page,
      order,
      rotation_degrees: rotation,
      confidence: 1,
      box: { x: 0, y: 0, width: 1, height: 1 },
      ...(input.modality === "image" ? { page: 1 } : {}),
    }))
}

function capabilityInput(input: SpatialOcrInput, page: number, imageRef: string | undefined, bytes: Binary | undefined, rotation: number): OcrCapabilityInput {
  return {
    processing_id: input.processing_id,
    artifact_id: input.artifact_id,
    modality: input.modality,
    page,
    rotation_degrees: rotation,
    ...(imageRef === undefined ? {} : { image_ref: imageRef }),
    ...(bytes === undefined ? {} : { bytes }),
  }
}

function emptyFailure(code: "empty_scan" | "invalid_ocr_result"): SpatialOcrOutcome {
  return { kind: "failed", error: { kind: "validation", code, message: code === "empty_scan" ? "OCR produced no text" : "OCR result was invalid" } }
}

export function createSpatialOcrExtractor(validators: SpatialOcrValidators) {
  return async function extractSpatialOcr(value: unknown, capability?: OcrCapability): Promise<SpatialOcrOutcome> {
    const input = validators.input.parse(value)
    const pages = input.modality === "image"
      ? [{ page: 1, image_ref: input.image_ref, bytes: input.bytes, embedded_text: undefined, rotation_degrees: input.rotation_degrees }]
      : input.pages
    const fragments: SpatialFragment[] = []
    let order = 0

    for (const page of pages) {
      const embedded = page.embedded_text?.trim()
      if (embedded !== undefined && embedded.length > 0) {
        for (const line of embeddedLines(input, page.page, embedded, page.rotation_degrees)) {
          fragments.push({
            text: line.text,
            page: page.page,
            reading_order: order,
            rotation_degrees: line.rotation_degrees,
            ...(line.confidence === undefined ? {} : { confidence: line.confidence }),
            anchor: input.modality === "pdf"
              ? { kind: "pdf-page", artifact_id: input.artifact_id, page: page.page, box: line.box }
              : { kind: "image-region", artifact_id: input.artifact_id, ...line.box },
          })
          order += 1
        }
        continue
      }

      if (capability === undefined) return { kind: "not_configured", slot: "ocr" }
      const request = capabilityInput(input, page.page, page.image_ref, page.bytes, page.rotation_degrees)
      const raw = await capability.recognize(request)
      const parsed = validators.result.safeParse(raw)
      if (!parsed.success) return emptyFailure("invalid_ocr_result")
      if (parsed.data.lines.length === 0) return emptyFailure("empty_scan")
      for (const line of parsed.data.lines) {
        const linePage = line.page ?? page.page
        if (linePage !== page.page) return emptyFailure("invalid_ocr_result")
        fragments.push({
          text: line.text,
          page: linePage,
          reading_order: line.order,
          rotation_degrees: line.rotation_degrees,
          ...(line.confidence === undefined ? {} : { confidence: line.confidence }),
          anchor: input.modality === "pdf"
            ? { kind: "pdf-page", artifact_id: input.artifact_id, page: linePage, box: line.box }
            : { kind: "image-region", artifact_id: input.artifact_id, ...line.box },
        })
      }
    }

    if (fragments.length === 0) return emptyFailure("empty_scan")
    const text = fragments.map((fragment) => fragment.text).join("\n")
    const document = validators.document.parse({
      processing_id: input.processing_id,
      artifact_id: input.artifact_id,
      modality: input.modality,
      original_text: text,
      normalized_text: text,
      fragments,
    })
    return { kind: "success", document }
  }
}
