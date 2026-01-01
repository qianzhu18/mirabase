import type { Queryable } from "@mirabase/database"
import { z } from "zod"

/**
 * Summary of what an entry was parsed into: passages and characters, duration and speakers for audio and video, sheets,
 * rows and columns for spreadsheets. Everything comes from data stored at parse time (`documents`, `chunks` and the
 * document `meta`).
 *
 * Present only on the two entry read routes (`GET /v2/entries`, `GET /v2/entries/{id}`), not on write receipts:
 * receipts are stored in the idempotency ledger and these numbers exist only after processing. It describes the current
 * version (`knowledge.indexed_version_id`); entries without one have no summary.
 */
export const ParsedSummarySchema = z.object({
  passages: z.number().int().nonnegative(),
  characters: z.number().int().nonnegative(),
  duration_ms: z.number().int().positive().optional(),
  speakers: z.number().int().positive().optional(),
  sheets: z.number().int().positive().optional(),
  rows: z.number().int().nonnegative().optional(),
  columns: z.number().int().nonnegative().optional(),
}).strict()

export type ParsedSummary = Readonly<z.infer<typeof ParsedSummarySchema>>

type Row = {
  readonly version_id: string
  readonly characters: number
  readonly passages: number
  readonly duration_ms: string | null
  readonly last_end_ms: string | null
  readonly speakers: number | null
  readonly sheets: number | null
  readonly rows: string | null
  readonly columns: number | null
}

/**
 * `meta` is JSON written by the parser and its shape varies: each number is checked before casting and treated as
 * absent otherwise, so one odd document cannot turn a list page into a 500.
 */
const digits = (expression: string, max: number): string => `CASE WHEN ${expression} ~ '^[0-9]{1,${String(max)}}$' THEN (${expression})::bigint END`
const arrayOf = (expression: string): string => `CASE WHEN jsonb_typeof(${expression}) = 'array' THEN ${expression} ELSE '[]'::jsonb END`

const SUMMARY_SQL = `
  SELECT DISTINCT ON (d.version_id)
         d.version_id,
         char_length(d.content)::int AS characters,
         (SELECT count(*)::int FROM chunks AS c WHERE c.version_id = d.version_id) AS passages,
         ${digits("d.meta->>'duration_ms'", 15)} AS duration_ms,
         seg.last_end_ms, seg.speakers, tab.sheets, tab.rows, tab.columns
    FROM documents AS d
    LEFT JOIN LATERAL (
      SELECT max(${digits("s->>'end_ms'", 15)}) AS last_end_ms,
             (count(DISTINCT s->>'speaker') FILTER (WHERE s->>'speaker' IS NOT NULL))::int AS speakers
        FROM jsonb_array_elements(${arrayOf("d.meta->'audio_segments'->'segments'")}) AS s
    ) AS seg ON TRUE
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS sheets,
             sum(COALESCE(${digits("t->>'row_count'", 12)}, 0)) AS rows,
             max(COALESCE(${digits("t->>'column_count'", 9)}, 0))::int AS columns
        FROM jsonb_array_elements(${arrayOf("d.meta->'table'->'sheets'")}) AS t
    ) AS tab ON TRUE
   WHERE d.version_id = ANY($1::text[])
   ORDER BY d.version_id, d.created_at DESC`

/**
 * Reads the parsed summary of each version. Versions without a document (not parsed yet, or failed) are absent from the
 * result. Callers pass only versions that already passed visibility.
 */
export async function readParsedSummaries(queryable: Queryable, versionIds: readonly string[]): Promise<ReadonlyMap<string, ParsedSummary>> {
  if (versionIds.length === 0) return new Map()
  const result = await queryable.query<Row>(SUMMARY_SQL, [[...versionIds]])
  return new Map(result.rows.map((row) => {
    const duration = Number(row.duration_ms ?? row.last_end_ms ?? 0)
    const sheets = row.sheets ?? 0
    return [row.version_id, {
      passages: row.passages,
      characters: row.characters,
      ...(duration > 0 ? { duration_ms: duration } : {}),
      ...(row.speakers !== null && row.speakers > 0 ? { speakers: row.speakers } : {}),
      // Columns is the widest sheet: sheets have different columns and a sum is meaningless.
      ...(sheets > 0 ? { sheets, rows: Number(row.rows ?? 0), columns: row.columns ?? 0 } : {}),
    }]
  }))
}

type WithKnowledge = { readonly knowledge: { readonly indexed_version_id?: string | undefined } }

/** Adds `parsed` to the `knowledge` of a list of entries, with one query per page. */
export async function withParsedSummaries<T extends WithKnowledge>(queryable: Queryable, entries: readonly T[]): Promise<readonly T[]> {
  const versions = entries.flatMap((entry) => entry.knowledge.indexed_version_id === undefined ? [] : [entry.knowledge.indexed_version_id])
  const summaries = await readParsedSummaries(queryable, versions)
  return entries.map((entry) => {
    const parsed = entry.knowledge.indexed_version_id === undefined ? undefined : summaries.get(entry.knowledge.indexed_version_id)
    return parsed === undefined ? entry : { ...entry, knowledge: { ...entry.knowledge, parsed } }
  })
}
