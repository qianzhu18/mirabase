/**
 * Locator facts of a chunk: the locator columns of `chunks` (migration 0040) plus the web paragraph anchor.
 *
 * Any item may be null, meaning the chunk has no precise position of that kind. `modality` comes from
 * `documents.meta.modality` (written by the parser, not reported by the caller) and decides whether a page number
 * becomes a `pdf-region`; a value in the page column does not: a pptx slide number looks like a page and would produce
 * a locator for a PDF that does not exist.
 */
export type ChunkLocatorFacts = {
  readonly page: number | null
  readonly startMs: number | null
  readonly endMs: number | null
  /** Half-open range in `documents.content`, in UTF-8 bytes. */
  readonly charStart: number | null
  readonly charEnd: number | null
  readonly modality: string | null
  /** The web paragraph the chunk falls on (selector in the snapshot HTML plus the byte length of the element text). */
  readonly dom: {
    readonly snapshotHash: string
    readonly selector: string
    readonly textBytes: number
  } | null
  /**
   * Bounding rectangle of the OCR line boxes the chunk covers (normalized to [0,1], origin at the top-left of the page
   * or image), from `documents.meta.ocr_regions`.
   *
   * `orientationDegrees` carries the recognized angle unchanged: recognition allows 0–359 while the wire `image-region`
   * accepts only 0/90/180/270. Other angles do not produce this locator (see `locatorFor`); snapping to the nearest
   * step would make the client draw the highlight skewed.
   */
  readonly region: {
    readonly box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    readonly orientationDegrees: number
  } | null
}

/** Only the authoritative facts needed for locating; no database handle, candidate score or retrieval policy. */
export type EvidenceLocationSource = {
  readonly chunk_id: string
  readonly text: string
  readonly locator?: ChunkLocatorFacts
}
