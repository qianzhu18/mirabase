/**
 * Which distilled facts a source chunk carries (evidence read path, `MIRABASE_MEMORY_EVIDENCE`).
 *
 * The fact projection branch finds facts by the question's wording and routes to the source chunk. When the wording
 * differs ("Where do I live?" against "User lives in Paris"), the chunk may still be retrieved by FTS or vectors, but
 * without a projection. This module goes the other way: for chunks already in the result, it reads the distillation
 * ledger of their entry and finds the facts whose quote lies in the chunk, with the same quote location rules as the
 * projection branch (`source-quote-support.ts`).
 *
 * It does not judge visibility or change candidates or ranking: the chunk has passed the caller's authorization, and
 * the caller's `read` still decides which fact statements are returned. This module does not read the flag itself.
 */

import { SOURCE_QUOTE_WHITESPACE } from "@mirabase/evidence"
import { lexicalQuery } from "@mirabase/lexical"

import type { Engine } from "../engine.js"
import { chunkCarriesQuoteSql, sourcePositionJoinSql, sourcePositionsSql, usableSourceSql } from "./source-quote-support.js"

type CarriedRow = { readonly chunk_id: string; readonly fact_id: string }

/**
 * Maps a chunk id to the ids of the distilled facts it carries, ascending. Only facts in the current ledger of the
 * chunk's entry count, and only through the source that points back to this entry, so facts distilled from other
 * entries never attach to the chunk. `engine` must already be scoped to the caller's tenant.
 */
/*
 * `source_positions` must be MATERIALIZED: it is referenced once, so the planner would inline it into the inner side of
 * the outer left join and run `strpos` for every quote over the whole text once per (chunk, fact) pair, which takes
 * seconds instead of milliseconds. The rows are identical either way.
 */
export async function factsCarriedByChunks(engine: Engine, chunkIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
  const ids = [...new Set(chunkIds)]
  if (ids.length === 0) return new Map()
  const result = await engine.db.query<CarriedRow>(
    `WITH target AS (
       SELECT c.id AS chunk_id, c.entry_id, c.document_id, c.text, c.char_start, c.char_end
         FROM chunks c
         JOIN entries en ON en.id = c.entry_id AND en.current_version_id = c.version_id
        WHERE en.tenant = $1 AND c.id = ANY($2::text[])
     ), source_entries AS (
       SELECT DISTINCT ledger.entry_id, f.id AS fact_id, source->>'quote' AS source_quote
         FROM entry_distillations ledger
         JOIN facts f ON f.tenant = ledger.tenant AND f.id = ANY(ledger.fact_ids)
         CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
         ) source
        WHERE ledger.tenant = $1
          AND ledger.entry_id IN (SELECT entry_id FROM target)
          AND f.status <> 'deleted'
          AND ${usableSourceSql("source", "$3")}
          AND source->>'rawEventId' = ledger.entry_id
     ), source_positions AS MATERIALIZED (
       ${sourcePositionsSql("source_entries")}
     )
     SELECT target.chunk_id, source.fact_id
       FROM target
       JOIN documents d ON d.id = target.document_id
       JOIN source_entries source ON source.entry_id = target.entry_id
       LEFT JOIN source_positions position ON ${sourcePositionJoinSql("position", "source", "d")}
      WHERE ${chunkCarriesQuoteSql("target", "source.source_quote", "position.quote_byte")}
      GROUP BY target.chunk_id, source.fact_id
      ORDER BY target.chunk_id, source.fact_id`,
    [engine.tenant, ids, SOURCE_QUOTE_WHITESPACE],
  )
  const carried = new Map<string, string[]>()
  for (const row of result.rows) carried.set(row.chunk_id, [...(carried.get(row.chunk_id) ?? []), row.fact_id])
  return carried
}

export type CarriedHit = {
  readonly chunkId: string
  /** The projected fact, when the chunk came in through the fact projection. */
  readonly factId: string | undefined
}

/**
 * Number of the question's content words that occur in the statement. Used only to pick one of several memories on a
 * chunk, not for ranking.
 */
function overlap(terms: readonly string[], text: string): number {
  const lowered = text.toLowerCase()
  return terms.filter((term) => lowered.includes(term)).length
}

/**
 * The one distilled memory each result chunk carries (chunk id → memory).
 *
 * - A readable fact from the projection hit wins: it was found by the question.
 * - Otherwise, among the readable memories the chunk carries: a single one is used; among several, the one sharing the
 *   most content words with the question (a replaced value first among equals). When no word matches, a value that a
 *   later one replaced (`replaced_by`) is used if there is one, because it tells the reader that this passage is out of
 *   date and what replaced it: the question and the statement may be in different languages ("我现在住在哪里？" against
 *   "The user lives in Chengdu.", seen in an evaluation run, where the passage was then read as current). Otherwise
 *   none: an arbitrary pick would present an unrelated statement as the conclusion of this hit.
 *
 * `read` is called once with all candidate ids; unreadable ones (candidate, rejected, superseded, source not visible)
 * are omitted.
 */
export async function carriedFactMemories<M extends { readonly id: string; readonly text: string; readonly replaced_by?: unknown }>(input: {
  readonly engine: Engine
  readonly query: string
  readonly hits: readonly CarriedHit[]
  readonly read: (factIds: readonly string[]) => Promise<ReadonlyMap<string, M>>
}): Promise<ReadonlyMap<string, M>> {
  if (input.hits.length === 0) return new Map()
  const carried = await factsCarriedByChunks(input.engine, input.hits.map((hit) => hit.chunkId))
  const wanted = [...new Set(input.hits.flatMap((hit) => [...(hit.factId === undefined ? [] : [hit.factId]), ...(carried.get(hit.chunkId) ?? [])]))]
  if (wanted.length === 0) return new Map()
  const readable = await input.read(wanted)
  if (readable.size === 0) return new Map()
  const terms = lexicalQuery(input.query, undefined, { dropStopwords: true }).terms.map((term) => term.toLowerCase())
  const chosen = new Map<string, M>()
  for (const hit of input.hits) {
    const projected = hit.factId === undefined ? undefined : readable.get(hit.factId)
    if (projected !== undefined) {
      chosen.set(hit.chunkId, projected)
      continue
    }
    const candidates = (carried.get(hit.chunkId) ?? []).flatMap((factId) => readable.get(factId) ?? [])
    const [only] = candidates
    if (only === undefined) continue
    if (candidates.length === 1) {
      chosen.set(hit.chunkId, only)
      continue
    }
    const replaced = (memory: M): number => memory.replaced_by === undefined ? 0 : 1
    const best = candidates.reduce((left, right) => {
      const byWords = overlap(terms, right.text) - overlap(terms, left.text)
      return byWords > 0 || (byWords === 0 && replaced(right) > replaced(left)) ? right : left
    })
    if (overlap(terms, best.text) > 0 || replaced(best) > 0) chosen.set(hit.chunkId, best)
  }
  return chosen
}

/**
 * Moves a hit that carries a current value ahead of the hit that carries the old value it replaced; other order is
 * unchanged.
 *
 * Ranking only compares text with the question, so an older statement with closer wording can outrank the current one.
 * `replaced_by` on the old value names the current value: when both are in the result, the current value takes the old
 * value's position and the old value follows, still carrying `replaced_by`. Nothing moves when the current value is not
 * on this page. Scores are unchanged, so they are not monotonic between the two.
 */
export function currentValuesFirst<H extends {
  readonly memory?: { readonly id: string; readonly replaced_by?: { readonly id: string } | undefined } | undefined
}>(
  hits: readonly H[],
): readonly H[] {
  const order = [...hits]
  for (let index = 0; index < order.length; index += 1) {
    const current = order[index]?.memory?.id
    if (current === undefined) continue
    const stale = order.findIndex((hit, at) => at < index && hit.memory?.replaced_by?.id === current)
    if (stale === -1) continue
    const [moved] = order.splice(index, 1)
    if (moved !== undefined) order.splice(stale, 0, moved)
  }
  return order
}
