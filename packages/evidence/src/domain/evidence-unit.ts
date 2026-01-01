import type { EvidenceLocator, TableWindow } from "./locator-types.js"

/** A unit of source evidence. Derived text is never presented as the original. */
export type EvidenceUnitKind = "block" | "page_block" | "image" | "audio_segment"

export type EvidenceUnit = {
  readonly id: string
  readonly space_id: string | null
  readonly entry_id: string
  readonly version_id: string
  readonly unit_kind: EvidenceUnitKind
  readonly content_text: string
  readonly content_hash: string
  readonly locators: readonly EvidenceLocator[]
  readonly captured_at: string
  readonly event_time: string | null
  readonly speaker_or_author: string | null
  readonly parent_id: string | null
  readonly prev_id: string | null
  readonly next_id: string | null
  readonly context_prefix: string | null
}

/**
 * Auxiliary facts saved in the same transaction as the text row; identity, text, Space and time remain owned by the
 * normalized authoritative columns.
 */
export type ChunkEvidenceMetadata = Pick<EvidenceUnit,
  "unit_kind" | "content_hash" | "locators" | "speaker_or_author" | "parent_id" | "prev_id" | "next_id"
> & { readonly format: "mirabase.chunk-evidence/1"; readonly table?: TableWindow | undefined }

export function evidenceUnitKind(modality: unknown): EvidenceUnitKind {
  if (modality === "pdf") return "page_block"
  if (modality === "image") return "image"
  if (modality === "audio" || modality === "video" || modality === "subtitle") return "audio_segment"
  return "block"
}
