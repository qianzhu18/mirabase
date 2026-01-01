import { z } from "zod"

import { EngineError } from "../engine-error.js"

/** Patches apply to text only, with a baseline of at most 1 MiB. */
export const PATCH_TEXT_MAX_BYTES = 1024 * 1024

export const FilePatchRequestSchema = z.object({
  edits: z.array(z.object({
    old_text: z.string().min(1),
    new_text: z.string(),
    replace_all: z.boolean().default(false),
  }).strict()).min(1).max(100),
}).strict()

export type FileEdit = z.infer<typeof FilePatchRequestSchema>["edits"][number]

/**
 * Bytes that are not valid UTF-8 or contain NUL are not text. The BOM is kept: an edit must not strip the first three
 * bytes of the file.
 */
export function decodeEditableText(bytes: Uint8Array): string | undefined {
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (error) {
    if (error instanceof TypeError) return undefined
    throw error
  }
  return text.includes("\0") ? undefined : text
}

/**
 * Applies edits in order; each sees the result of the previous one. Uses `split`, not `replace`: `$&` in `new_text` is
 * literal user text.
 *
 * The length is computed before the string is built: replacing single characters in a 1 MiB baseline with tens of MiB
 * each would reach terabytes.
 */
export function applyEdits(text: string, edits: readonly FileEdit[], maxLength: number): string {
  return applyEditsMeasured(text, edits, maxLength).text
}

/**
 * `applyEdits`, also measuring what the edits changed for the version's record (`entries/version-edit.ts`):
 * `replacements` is the number of places replaced, `bytesChanged` the UTF-8 bytes they removed plus the bytes they
 * added. Counted per edit in order, from the match count `split` already gives; nothing is diffed.
 */
export function applyEditsMeasured(text: string, edits: readonly FileEdit[], maxLength: number): {
  readonly text: string
  readonly replacements: number
  readonly bytesChanged: number
} {
  let current = text
  let replacements = 0
  let bytesChanged = 0
  for (const [index, edit] of edits.entries()) {
    const parts = current.split(edit.old_text)
    const matches = parts.length - 1
    const field = `edits[${String(index)}].old_text`
    if (matches === 0) throw new EngineError("edit_no_match", 422, "old_text does not appear in the file", field)
    if (matches > 1 && !edit.replace_all) {
      throw new EngineError("edit_ambiguous", 422, "old_text appears more than once; add context or set replace_all", field)
    }
    if (current.length + matches * (edit.new_text.length - edit.old_text.length) > maxLength) {
      throw new EngineError("payload_too_large", 413, "the edited file would be too large", `edits[${String(index)}].new_text`)
    }
    current = parts.join(edit.new_text)
    replacements += matches
    bytesChanged += matches * (Buffer.byteLength(edit.old_text, "utf8") + Buffer.byteLength(edit.new_text, "utf8"))
  }
  return { text: current, replacements, bytesChanged }
}
