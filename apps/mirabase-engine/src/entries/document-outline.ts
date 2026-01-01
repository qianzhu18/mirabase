import { z } from "zod"

import { outlineOf, type OutlineItem } from "../contracts/read-window.js"

/**
 * The outline of a parsed document, stored at parse time in `documents.meta.outline` (no migration: `meta` is the
 * parser's JSON). It is the same outline the text view returns with a windowed read (`outlineOf` in
 * `contracts/read-window.ts`): Markdown ATX headings outside fenced code, offsets in code points of the stored text
 * (usable as the `offset` of `view=text` windows), at most `READ_OUTLINE_MAX_ITEMS` entries, shallow levels first.
 *
 * The key is written for every document parsed since 2026-11-29, also when the text has no headings (`[]`), so a
 * reader can tell "no headings" from "parsed before outlines were recorded" (key absent). Documents parsed earlier get
 * it when they are processed again; nothing computes it on read.
 */
export const OUTLINE_META_KEY = "outline"

const StoredOutlineSchema = z.array(z.object({
  level: z.number().int().min(1).max(6),
  title: z.string(),
  offset: z.number().int().nonnegative(),
}).strict())

/** The `meta` to store for this text: the parser's meta with the outline added. An existing outline is replaced. */
export function withDocumentOutline(meta: Readonly<Record<string, unknown>> | undefined, content: string): Record<string, unknown> {
  return { ...(meta ?? {}), [OUTLINE_META_KEY]: outlineOf(content) }
}

/** Whether a stored `meta` already records an outline (an empty one counts). */
export function hasDocumentOutline(meta: unknown): boolean {
  return meta !== null && typeof meta === "object" && !Array.isArray(meta) && OUTLINE_META_KEY in meta
}

/**
 * Reads the stored outline. `undefined` when the document was parsed before outlines were recorded, or the value is
 * not in the stored shape (never repaired on read).
 */
export function storedDocumentOutline(meta: unknown): readonly OutlineItem[] | undefined {
  if (!hasDocumentOutline(meta)) return undefined
  const parsed = StoredOutlineSchema.safeParse((meta as Record<string, unknown>)[OUTLINE_META_KEY])
  return parsed.success ? parsed.data : undefined
}
