import type { Queryable } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { entrySpacePredicate, type EntrySpaceFilter } from "./entry-space-filter.js"

// evo compatibility: highlights and annotations from the App's reader, keyed by
// entry_id (= the evo rawEventId the reader uses). Upsert by highlight id.

export type EvoHighlight = {
  readonly id: string
  readonly rawEventId: string
  readonly variant?: string
  readonly start: number
  readonly length: number
  readonly quote: string
  readonly color: string
  readonly note?: string
  readonly createdAt?: string
  /**
   * Set when the highlight no longer matches after the text was rewritten: the quote is missing from the new text, or
   * occurs more than once and cannot be told apart. Present only when stale; the client decides what to do (migration
   * 0060). Not accepted on write.
   */
  readonly staleAt?: string
}

type HighlightRow = {
  readonly id: string
  readonly entry_id: string
  readonly variant: string
  readonly start_offset: number
  readonly length: number
  readonly quote: string
  readonly color: string
  readonly note: string | null
  readonly created_at: string
  readonly stale_at: string | null
}

/**
 * Clears stale only when the user places the highlight elsewhere (position or quote changed). A save that changes only
 * color or note and sends back the old offsets leaves it stale. The SET refers to the old values of the conflicting
 * row.
 */
const CLEAR_STALE_WHEN_REPLACED = `CASE
               WHEN highlights.start_offset IS DISTINCT FROM $5
                 OR highlights.length IS DISTINCT FROM $6
                 OR highlights.quote IS DISTINCT FROM $7
               THEN NULL
               ELSE highlights.stale_at
             END`

export async function saveHighlights(engine: Engine, highlights: readonly EvoHighlight[]): Promise<number> {
  let saved = 0
  for (const highlight of highlights) {
    await engine.db.query(
      `INSERT INTO highlights (id, tenant, entry_id, variant, start_offset, length, quote, color, note, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (id) DO UPDATE
         SET variant = $4, start_offset = $5, length = $6, quote = $7, color = $8, note = $9,
             stale_at = ${CLEAR_STALE_WHEN_REPLACED}`,
      [
        highlight.id,
        engine.tenant,
        highlight.rawEventId,
        highlight.variant ?? "original",
        highlight.start,
        highlight.length,
        highlight.quote,
        highlight.color,
        highlight.note ?? null,
        highlight.createdAt ?? new Date().toISOString(),
      ],
    )
    saved += 1
  }
  return saved
}

export async function saveHighlightsForSpace(
  engine: Engine,
  highlights: readonly EvoHighlight[],
  space: EntrySpaceFilter,
): Promise<number | undefined> {
  let saved = 0
  for (const highlight of highlights) {
    const result = await engine.db.query<{ readonly id: string }>(
      `INSERT INTO highlights (
         id, tenant, entry_id, variant, start_offset, length, quote, color, note, created_at
       )
       SELECT $1, $2, entry.id, $4, $5, $6, $7, $8, $9, $10
         FROM entries entry
        WHERE entry.tenant = $2 AND entry.id = $3 AND entry.deleted = FALSE
          AND ${entrySpacePredicate("entry", "$11", "$12")}
       ON CONFLICT (id) DO UPDATE
         SET variant = $4, start_offset = $5, length = $6, quote = $7, color = $8, note = $9,
             stale_at = ${CLEAR_STALE_WHEN_REPLACED}
       WHERE highlights.tenant = $2 AND highlights.entry_id = EXCLUDED.entry_id
       RETURNING highlights.id`,
      [
        highlight.id,
        engine.tenant,
        highlight.rawEventId,
        highlight.variant ?? "original",
        highlight.start,
        highlight.length,
        highlight.quote,
        highlight.color,
        highlight.note ?? null,
        highlight.createdAt ?? new Date().toISOString(),
        space.collectionIds,
        space.includesDefault,
      ],
    )
    if (result.rows.length !== 1) return undefined
    saved += 1
  }
  return saved
}

export async function listHighlights(engine: Engine, space?: EntrySpaceFilter): Promise<EvoHighlight[]> {
  const params: unknown[] = [engine.tenant]
  const scoped = space === undefined
    ? ""
    : `AND ${entrySpacePredicate("entry", `$${params.push(space.collectionIds)}`, `$${params.push(space.includesDefault)}`)}`
  const result = await engine.db.query<HighlightRow>(
    `SELECT highlight.id, highlight.entry_id, highlight.variant,
            highlight.start_offset, highlight.length, highlight.quote,
            highlight.color, highlight.note, highlight.created_at, highlight.stale_at
       FROM highlights highlight
       JOIN entries entry
         ON entry.id = highlight.entry_id AND entry.tenant = highlight.tenant
      WHERE highlight.tenant = $1 AND entry.deleted = FALSE ${scoped}
      ORDER BY highlight.created_at ASC`,
    params,
  )
  return result.rows.map((row) => ({
    id: row.id,
    rawEventId: row.entry_id,
    variant: row.variant,
    start: row.start_offset,
    length: row.length,
    quote: row.quote,
    color: row.color,
    ...(row.note ? { note: row.note } : {}),
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.stale_at === null ? {} : { staleAt: new Date(row.stale_at).toISOString() }),
  }))
}

export async function deleteHighlight(engine: Engine, id: string): Promise<void> {
  await engine.db.query(`DELETE FROM highlights WHERE tenant = $1 AND id = $2`, [engine.tenant, id])
}

export async function deleteHighlightForSpace(
  engine: Engine,
  id: string,
  space: EntrySpaceFilter,
): Promise<boolean> {
  const result = await engine.db.query<{ readonly id: string }>(
    `DELETE FROM highlights highlight
       USING entries entry
       WHERE highlight.tenant = $1 AND highlight.id = $2
         AND entry.tenant = highlight.tenant AND entry.id = highlight.entry_id
         AND entry.deleted = FALSE
         AND ${entrySpacePredicate("entry", "$3", "$4")}
       RETURNING highlight.id`,
    [engine.tenant, id, space.collectionIds, space.includesDefault],
  )
  return result.rows.length === 1
}

/** Where a highlight lands in the new text. Offset and length are UTF-16 indexes. */
export type HighlightAnchor = { readonly start: number; readonly length: number; readonly stale: boolean }

/**
 * Characters of context kept on each side of the quote to tell whether it is still the same occurrence. Must equal the
 * value in the API-side `reanchor.ts`.
 */
const CONTEXT_UNITS = 32
/**
 * A wider window on the new text: comparison ignores whitespace, and extra line breaks must not push a full match out
 * of the window.
 */
const CONTEXT_PROBE_UNITS = CONTEXT_UNITS * 4

const withoutWhitespace = (value: string): string => value.replace(/\s+/gu, "")

function occurrencesOf(content: string, quote: string): number[] {
  const found: number[] = []
  for (let at = content.indexOf(quote); at !== -1; at = content.indexOf(quote, at + 1)) found.push(at)
  return found
}

/**
 * Decides whether a highlight still points at the right place after the text changed. A highlight is never silently
 * moved to a different passage.
 *
 * The evidence is the 32 characters on each side of the quote in the previous text:
 * - The quote is still at the original offset with matching context: kept as is.
 * - Exactly one place in the new text matches quote and context: moved there.
 * - Anything else (not found, several occurrences that cannot be told apart, one occurrence with different context, no
 *   previous text, or an offset that was not this quote in the previous text) is marked stale with offsets unchanged,
 *   for the user to place again.
 *
 * A single occurrence of the quote alone is not enough: after a deletion the same words elsewhere would take over the
 * user's color and note.
 *
 * Comparison ignores whitespace. Where the previous context was cut short by the start or end of the text, the new text
 * may have more characters on that side.
 */
export function reanchorHighlight(
  previous: string | null,
  content: string,
  highlight: { readonly start: number; readonly length: number; readonly quote: string },
): HighlightAnchor {
  const { start, length, quote } = highlight
  if (quote === "") return { start, length, stale: false }
  const stale: HighlightAnchor = { start, length, stale: true }
  if (previous === null || previous.slice(start, start + length) !== quote) return stale

  const wantPrefix = withoutWhitespace(previous.slice(Math.max(0, start - CONTEXT_UNITS), start))
  const wantSuffix = withoutWhitespace(previous.slice(start + length, start + length + CONTEXT_UNITS))
  const contextMatchesAt = (at: number): boolean => {
    const before = withoutWhitespace(content.slice(Math.max(0, at - CONTEXT_PROBE_UNITS), at))
    const after = withoutWhitespace(content.slice(at + quote.length, at + quote.length + CONTEXT_PROBE_UNITS))
    if (wantPrefix === "" && wantSuffix === "") return before === "" && after === ""
    return before.endsWith(wantPrefix) && after.startsWith(wantSuffix)
  }

  const matching = occurrencesOf(content, quote).filter(contextMatchesAt)
  if (length === quote.length && matching.includes(start)) return { start, length, stale: false }
  if (matching.length === 1) return { start: matching[0]!, length: quote.length, stale: false }
  return stale
}

async function versionContent(tx: Queryable, versionId: string | null): Promise<string | null> {
  if (versionId === null) return null
  const document = await tx.query<{ readonly content: string }>(
    `SELECT content FROM documents
      WHERE version_id = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    [versionId],
  )
  return document.rows[0]?.content ?? null
}

/**
 * Re-anchors all highlights of an entry when a new version is published, in the same transaction as the version switch
 * (called from `runPublish` in `ingest/stage-publish.ts`). Stale is a flag; highlights are never deleted.
 *
 * `previousVersionId` is the current version before the switch: offsets were stored against it and the context evidence
 * is taken from it. A highlight that is already stale is never revived automatically, because its offsets refer to an
 * even earlier version and the previous text at that position may be an unrelated passage.
 */
export async function reanchorHighlights(
  tx: Queryable,
  input: {
    readonly tenant: string
    readonly entryId: string
    readonly versionId: string
    readonly previousVersionId: string | null
  },
): Promise<void> {
  const content = await versionContent(tx, input.versionId)
  if (content === null) return
  const highlights = await tx.query<{
    readonly id: string
    readonly start_offset: number
    readonly length: number
    readonly quote: string
    readonly stale_at: string | null
  }>(
    "SELECT id, start_offset, length, quote, stale_at FROM highlights WHERE tenant = $1 AND entry_id = $2",
    [input.tenant, input.entryId],
  )
  if (highlights.rows.length === 0) return
  const previous = input.previousVersionId === input.versionId
    ? content
    : await versionContent(tx, input.previousVersionId)
  const anchors = highlights.rows.map((row) =>
    row.stale_at !== null
      ? { start: row.start_offset, length: row.length, stale: true }
      : reanchorHighlight(previous, content, { start: row.start_offset, length: row.length, quote: row.quote }))
  await tx.query(
    `UPDATE highlights h
        SET start_offset = u.start_offset,
            length = u.length,
            stale_at = CASE WHEN u.stale THEN COALESCE(h.stale_at, now()) ELSE NULL END
       FROM unnest($3::text[], $4::int[], $5::int[], $6::bool[]) AS u(id, start_offset, length, stale)
      WHERE h.tenant = $1 AND h.entry_id = $2 AND h.id = u.id`,
    [
      input.tenant,
      input.entryId,
      highlights.rows.map((row) => row.id),
      anchors.map((anchor) => anchor.start),
      anchors.map((anchor) => anchor.length),
      anchors.map((anchor) => anchor.stale),
    ],
  )
}
