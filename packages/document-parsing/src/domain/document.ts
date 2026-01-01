import type { TableGrid } from "./table.js"

export type ParsedDocument = {
  readonly tableGrids?: readonly TableGrid[]
  readonly title?: string
  readonly content: string
  readonly format: "text" | "markdown"
  readonly meta?: Record<string, unknown>
  /**
   * Explanation when the run completed normally but found no recallable content (for example an image without text).
   * When set, empty content is the expected result, not a failure: the write path ends in the no-recallable-content
   * state and a rerun is pointless.
   */
  readonly noRecallableContent?: string
}

export type FilePayload = {
  readonly asr_hints?: { readonly language?: string | undefined; readonly vocabulary?: string[] | undefined }
  readonly bytes: Uint8Array
  readonly filename: string
  readonly mime: string
}

/**
 * Output of classifyFile. Image, PDF, audio and video go through ParserAdapters (they may need the recognition commands
 * from the environment); email and Office have their own parse functions.
 */
export type FileModality = "image" | "pdf" | "audio" | "video" | "email" | "office" | "ebook" | "text"

