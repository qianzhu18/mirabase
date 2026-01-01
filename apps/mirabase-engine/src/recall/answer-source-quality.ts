import { isCitationReferenceText, isMirabaseAnswerSelfReference } from "../processing/source-quality.js"
import type { ChunkHit } from "./chunk-hit.js"

export const IMAGE_QUESTION_MARKERS = [
  "图片", "截图", "海报", "照片", "这张图", "图里", "图像", "logo", "image", "screenshot", "photo", "poster",
] as const
export const MIN_IMAGE_TEXT_CHARACTERS = 24
export const MAX_ANSWER_IMAGE_CHUNKS = 2
const TEXT_SOURCE_TYPES = new Set(["file", "pdf", "office", "web", "note"])

export function isImageQuestion(query: string): boolean {
  const lower = query.toLowerCase()
  return IMAGE_QUESTION_MARKERS.some((marker) => lower.includes(marker))
}

/**
 * Whether the hit is image content. Older images may be stored as `file`; a note with images must tell the note text
 * from OCR per segment.
 */
export function isImageHit(hit: ChunkHit): boolean {
  return hit.imageContent ?? (hit.source_type === "image" || hit.evidence?.unit_kind === "image"
    || hit.evidence?.locators.some((locator) => locator.type === "image-region") === true
    || hit.locator?.modality === "image")
}

function normalizedText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "")
}

/**
 * Used only on the answer path; plain search keeps images, duplicate sources and the historical citation section.
 *
 * `appScreenshots: false` keeps image evidence whatever the question says: the image
 * rule and the self-reference markers ("稍后阅读", "晚上好", "read later") were tuned for App users' phone screenshots
 * of the App itself, and dropped a developer's diagrams, receipts and scanned pages unless the question said "image".
 * Duplicate text and citation sections are still removed.
 */
export function filterAnswerSourceHits(
  ranked: readonly ChunkHit[],
  query: string,
  options: { readonly appScreenshots?: boolean } = {},
): ChunkHit[] {
  const imageQuestion = options.appScreenshots === false || isImageQuestion(query)
  const eligible = ranked.filter((hit) => !isCitationReferenceText(hit.text) && (imageQuestion || !isImageHit(hit)
    || ((hit.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= MIN_IMAGE_TEXT_CHARACTERS
      && hit.selfReference !== true && !isMirabaseAnswerSelfReference(hit.text))))
  const best = new Map<string, ChunkHit>()
  for (const hit of eligible) {
    const key = normalizedText(hit.text)
    const previous = best.get(key)
    if (previous === undefined || hit.score > previous.score) best.set(key, hit)
  }
  return eligible.filter((hit) => best.get(normalizedText(hit.text)) === hit)
}

/**
 * Neither the floor fallback nor a low-scoring chunk admitted from the same entry counts as a second text source above
 * the floor.
 */
export function answerImageCap(
  ranked: readonly ChunkHit[], query: string, minScore: number | undefined, scored: boolean, fallback: boolean,
): number | undefined {
  if (fallback || isImageQuestion(query)) return undefined
  const textEntries = new Set(ranked.filter((hit) => !isImageHit(hit) && TEXT_SOURCE_TYPES.has(hit.source_type)
    && (!scored || minScore === undefined || hit.score >= minScore)).map((hit) => hit.entry_id))
  return textEntries.size >= 2 ? MAX_ANSWER_IMAGE_CHUNKS : undefined
}
