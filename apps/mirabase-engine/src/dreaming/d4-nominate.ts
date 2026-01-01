import { createHash } from "node:crypto"

import type { Db, Queryable } from "@mirabase/database"
import { SOURCE_QUOTE_WHITESPACE } from "@mirabase/evidence"

import { CANDIDATE_REVIEW_STATE } from "../consolidation/entry-distillation.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { statementKeySql } from "../memory-model/statement-key.js"
import { usableSourceSql } from "../recall/source-quote-support.js"
import { cellFactsFrom, type D1Scope } from "./d1-quotes.js"
import { D4_QUOTE_WINDOW_CHARS } from "./d4-prompt.js"
import type { D4Member } from "./d4-validate.js"
import { layerOf, layerSql, type MemoryLayer } from "./layers.js"
import { confirmedFactSql, dormantMarkSql, factDigestSql } from "./marks.js"
import { memberDigest } from "./proposals.js"

/**
 * Deterministic nomination for D4: pairs are nominated in one `REPEATABLE READ` read-only transaction. Facts compared
 * are the cell's current, non-candidate distilled facts without an effective dormant mark and outside the `event`
 * layer. Signals, all from existing tables:
 *
 * - `entity`: the current claims of both facts share an `entity_id` through `claim_evidence` and `entity_mentions`.
 * - `predicate`: both have a typed current claim with the same `predicate`.
 * - `kind`: same kind.
 *
 * A pair needs `entity` and (`predicate` or `kind`). Pairs are ordered by `predicate` match, shared entity count and
 * the two ids, at most 1000. Excluded: the same sentence (`statementKeySql` equal, already grouped by D2), both
 * confirmed with `kind` as the only signal, pairs with an `open` proposal, and pairs with a `proposal:<kind>` veto.
 * Cache hits sort last; `readD4Cache` still classifies them.
 *
 * Time is compared and computed only in SQL, never through a JS Date.
 */

export const D4_NOMINATE_PAIR_LIMIT = 1000
export const D4_CACHE_DAYS = 30

export type D4Pair = {
  readonly ids: readonly [string, string]
  readonly signals: readonly string[]
  readonly memberDigestValue: string
  readonly contentDigest: string
}

type PairRow = {
  readonly left_id: string
  readonly right_id: string
  readonly left_entry: string
  readonly right_entry: string
  readonly left_version: string
  readonly right_version: string
  readonly left_digest: string
  readonly right_digest: string
  readonly shared_entities: number
  readonly predicate_hit: boolean
  readonly same_kind: boolean
}

/**
 * Content digest: `<fact_id>@<version_id>@<factDigest>` lines sorted by id, joined by newlines, plus the prompt
 * version. A change to any fact's content or version, or to the prompt version, misses the cache.
 */
export function contentDigestOf(
  members: readonly { readonly id: string; readonly versionId: string; readonly factDigest: string }[],
  promptVersion: number,
): string {
  const lines = members.toSorted((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((member) => `${member.id}@${member.versionId}@${member.factDigest}`)
  return createHash("sha256").update(`${lines.join("\n")}\n${String(promptVersion)}`).digest("hex")
}

/**
 * Phase 1 nomination: at most 1000 pairs for the cell. `db` must be bound to the tenant of the run. Cache hits that
 * need no further work sort last so they do not use up the limit and starve later pairs until the cache expires. A
 * shadow judgment that must become a proposal (`flipShadow`, `propose` mode) still needs work.
 */
export async function nominateD4Pairs(
  db: Db,
  scope: D1Scope,
  promptVersion: number,
  options: { readonly flipShadow: boolean; readonly limit?: number },
): Promise<readonly D4Pair[]> {
  const rows = await db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    return tx.query<PairRow>(
      `WITH live AS MATERIALIZED (
         SELECT f.id, f.kind, e.id AS entry_id, ledger.version_id, ${factDigestSql("f")} AS digest,
                ${statementKeySql("f.statement")} AS stmt_key, ${confirmedFactSql("f", "ledger")} AS confirmed
           ${cellFactsFrom("$3")}
            AND f.review_state IS DISTINCT FROM '${CANDIDATE_REVIEW_STATE}'
            AND NOT ${dormantMarkSql("f", "ledger")}
            AND ${layerSql("f")} <> 'event'
       ), typed AS (
         SELECT DISTINCT ON (c.source_fact_id) c.source_fact_id AS id, c.predicate::text AS predicate
           FROM claims AS c JOIN live ON live.id = c.source_fact_id
          WHERE c.tenant = $1 AND c.typing = 'typed' AND c.recorded_to IS NULL
          ORDER BY c.source_fact_id, c.recorded_from DESC, c.id
       ), mentions AS (
         SELECT DISTINCT c.source_fact_id AS id, m.entity_id
           FROM claims AS c
           JOIN live ON live.id = c.source_fact_id
           JOIN claim_evidence AS ce ON ce.tenant = c.tenant AND ce.claim_id = c.id
           JOIN entity_mentions AS m ON m.tenant = ce.tenant AND m.observation_id = ce.observation_id
          WHERE c.tenant = $1 AND c.recorded_to IS NULL
       ), cached AS MATERIALIZED (
         SELECT DISTINCT ON (p.content_digest) p.content_digest, p.state
           FROM memory_dream_proposals AS p
          WHERE p.tenant = $1 AND p.space_id = $2 AND p.cell = $3 AND p.content_digest IS NOT NULL
            AND p.created_at > now() - make_interval(days => $6)
            AND p.state NOT IN ('stale', 'withdrawn') AND COALESCE(p.discard_reason, '') <> 'model_failed'
          ORDER BY p.content_digest, p.created_at DESC, p.id DESC
       ), pairs AS (
         SELECT left_m.id AS left_id, right_m.id AS right_id, count(*)::int AS shared_entities
           FROM mentions AS left_m
           JOIN mentions AS right_m ON right_m.entity_id = left_m.entity_id AND left_m.id COLLATE "C" < right_m.id COLLATE "C"
          GROUP BY left_m.id, right_m.id
       )
       SELECT p.left_id, p.right_id, p.shared_entities,
              l.entry_id AS left_entry, r.entry_id AS right_entry, l.version_id AS left_version, r.version_id AS right_version,
              l.digest AS left_digest, r.digest AS right_digest,
              (tl.predicate IS NOT NULL AND tl.predicate = tr.predicate) AS predicate_hit,
              (l.kind IS NOT DISTINCT FROM r.kind) AS same_kind
         FROM pairs AS p
         JOIN live AS l ON l.id = p.left_id
         JOIN live AS r ON r.id = p.right_id
         LEFT JOIN typed AS tl ON tl.id = p.left_id
         LEFT JOIN typed AS tr ON tr.id = p.right_id
         LEFT JOIN cached ON cached.content_digest = encode(sha256(convert_to(
              p.left_id || '@' || l.version_id || '@' || l.digest || E'\\n' || p.right_id || '@' || r.version_id || '@' || r.digest
              || E'\\n' || $5::text, 'UTF8')), 'hex')
        WHERE l.stmt_key <> r.stmt_key
          AND ((tl.predicate IS NOT NULL AND tl.predicate = tr.predicate) OR l.kind IS NOT DISTINCT FROM r.kind)
          AND NOT (l.confirmed AND r.confirmed AND NOT (tl.predicate IS NOT NULL AND tl.predicate = tr.predicate))
          AND NOT EXISTS (
            SELECT 1 FROM memory_dream_proposals AS open_p
             WHERE open_p.tenant = $1 AND open_p.space_id = $2 AND open_p.cell = $3 AND open_p.state = 'open'
               AND open_p.member_digest = encode(sha256(convert_to(p.left_id || E'\\n' || p.right_id, 'UTF8')), 'hex'))
          AND NOT EXISTS (
            SELECT 1 FROM memory_dream_vetoes AS veto
             WHERE veto.tenant = $1 AND veto.space_id = $2 AND veto.cell = $3 AND veto.action LIKE 'proposal:%'
               AND veto.subject = encode(sha256(convert_to(p.left_id || E'\\n' || p.right_id, 'UTF8')), 'hex'))
        ORDER BY (cached.state IS NOT NULL AND NOT (cached.state = 'shadow' AND $7::boolean)) ASC,
                 (tl.predicate IS NOT NULL AND tl.predicate = tr.predicate) DESC, p.shared_entities DESC,
                 p.left_id COLLATE "C", p.right_id COLLATE "C"
        LIMIT $4`,
      [scope.tenant, scope.spaceId, scope.cell, options.limit ?? D4_NOMINATE_PAIR_LIMIT, promptVersion, D4_CACHE_DAYS, options.flipShadow],
    )
  })
  return rows.rows.map((row) => {
    const ids: readonly [string, string] = [row.left_id, row.right_id]
    return {
      ids,
      signals: [ "entity", ...(row.predicate_hit ? ["predicate"] : []), ...(row.same_kind ? ["kind"] : []) ],
      memberDigestValue: memberDigest(ids),
      contentDigest: contentDigestOf([
        { id: row.left_id, versionId: row.left_version, factDigest: row.left_digest },
        { id: row.right_id, versionId: row.right_version, factDigest: row.right_digest },
      ], promptVersion),
    }
  })
}

export type D4NominationFact = {
  readonly statement: string
  readonly kind: string | null
  readonly layer: MemoryLayer
  readonly entityIds: readonly string[]
  readonly predicate: string | null
  readonly confirmed: boolean
}

/**
 * Pure version of the pair rule, for evaluation fixtures and unit tests; it matches the SQL of `nominateD4Pairs`. No
 * nomination for the event layer, without a shared entity, without a `predicate` or `kind` match, for the same sentence
 * (normalized as in `statementKeySql`: trimmed, whitespace collapsed, NFKC, lowercased), or when both are confirmed and
 * `kind` is the only signal. Returns the signals, or undefined for no nomination.
 */
export function pairSignals(left: D4NominationFact, right: D4NominationFact): readonly string[] | undefined {
  if (left.layer === "event" || right.layer === "event") return undefined
  if (normalizedStatement(left.statement) === normalizedStatement(right.statement)) return undefined
  const entity = left.entityIds.some((id) => right.entityIds.includes(id))
  if (!entity) return undefined
  const predicate = left.predicate !== null && left.predicate === right.predicate
  const kind = left.kind === right.kind
  if (!predicate && !kind) return undefined
  if (left.confirmed && right.confirmed && !predicate) return undefined
  return ["entity", ...(predicate ? ["predicate"] : []), ...(kind ? ["kind"] : [])]
}

function normalizedStatement(statement: string): string {
  return statement.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase()
}

export type D4LoadedMember = D4Member & { readonly windows: readonly string[] }

type MemberRow = {
  readonly id: string
  readonly entry_id: string
  readonly version_id: string
  readonly fact_digest: string
  readonly review_state: string | null
  readonly kind: string | null
  readonly valid_from: string | null
  readonly statement: string
  readonly sources: unknown
  readonly source_time: string
  readonly created_at: string
  readonly confirmed: boolean
  readonly predicate: string | null
  readonly polarity: string | null
  readonly entity_ids: readonly string[]
  readonly served: number
  readonly windows: readonly string[]
}

function quotesOf(sources: unknown, entryId: string): readonly string[] {
  if (!Array.isArray(sources)) return []
  return sources.flatMap((source: unknown) => {
    if (typeof source !== "object" || source === null) return []
    const quote = "quote" in source ? source.quote : undefined
    const rawEventId = "rawEventId" in source ? source.rawEventId : undefined
    return typeof quote === "string" && quote.trim() !== "" && rawEventId === entryId ? [quote] : []
  })
}

/**
 * Loads both members of a group with every field that validation and the prompt need, from the read-only snapshot.
 * Whether they are still current is checked in the apply phase, not here. Returns `undefined` when either is gone.
 * Windows are cut in SQL by characters, 400 on each side of the quote.
 */
export async function loadD4Members(
  db: Db,
  scope: D1Scope,
  ids: readonly [string, string],
): Promise<readonly [D4LoadedMember, D4LoadedMember] | undefined> {
  const sourcesOf = "jsonb_array_elements(CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END) AS s"
  const rows = await db.transaction(async (tx) => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
    return tx.query<MemberRow>(
      `SELECT f.id, e.id AS entry_id, ledger.version_id, ${factDigestSql("f")} AS fact_digest, f.review_state, f.kind,
              f.valid_from::text AS valid_from, f.statement, f.sources,
              ${utcTimestampText("COALESCE(e.occurred_at, e.created_at)")} AS source_time,
              ${utcTimestampText("f.created_at")} AS created_at,
              ${confirmedFactSql("f", "ledger")} AS confirmed,
              (SELECT c.predicate::text FROM claims AS c
                WHERE c.tenant = f.tenant AND c.source_fact_id = f.id AND c.typing = 'typed' AND c.recorded_to IS NULL
                ORDER BY c.recorded_from DESC, c.id LIMIT 1) AS predicate,
              (SELECT c.polarity FROM claims AS c
                WHERE c.tenant = f.tenant AND c.source_fact_id = f.id AND c.typing = 'typed' AND c.recorded_to IS NULL
                ORDER BY c.recorded_from DESC, c.id LIMIT 1) AS polarity,
              COALESCE((SELECT array_agg(DISTINCT m.entity_id)
                 FROM claims AS c
                 JOIN claim_evidence AS ce ON ce.tenant = c.tenant AND ce.claim_id = c.id
                 JOIN entity_mentions AS m ON m.tenant = ce.tenant AND m.observation_id = ce.observation_id
                WHERE c.tenant = f.tenant AND c.source_fact_id = f.id AND c.recorded_to IS NULL), ARRAY[]::text[]) AS entity_ids,
              COALESCE((SELECT served.served_count FROM memory_served AS served
                         WHERE served.tenant = f.tenant AND served.fact_id = f.id), 0)::int AS served,
              COALESCE((SELECT array_agg(win.text) FROM (
                 SELECT substr(d.content, GREATEST(strpos(d.content, s->>'quote') - $4::int, 1),
                               char_length(s->>'quote') + 2 * $4::int) AS text
                   FROM ${sourcesOf}
                   JOIN documents AS d ON d.version_id = ledger.version_id
                  WHERE ${usableSourceSql("s", "$5")} AND s->>'rawEventId' = e.id
                    AND strpos(d.content, s->>'quote') > 0
                  LIMIT 8) AS win), ARRAY[]::text[]) AS windows
         ${cellFactsFrom("$3")}
         AND f.id = ANY($6::text[])
        ORDER BY f.id COLLATE "C"`,
      [scope.tenant, scope.spaceId, scope.cell, D4_QUOTE_WINDOW_CHARS, SOURCE_QUOTE_WHITESPACE, [...ids]],
    )
  })
  const [left, right] = rows.rows
  if (left === undefined || right === undefined) return undefined
  return [toMember(left), toMember(right)]
}

function toMember(row: MemberRow): D4LoadedMember {
  const kind = row.kind
  const layer: MemoryLayer = layerOf({ kind, validFrom: row.valid_from })
  return {
    id: row.id, entryId: row.entry_id, versionId: row.version_id, factDigest: row.fact_digest, reviewState: row.review_state,
    kind, layer, statement: row.statement, sourceQuotes: quotesOf(row.sources, row.entry_id), sourceTime: row.source_time,
    createdAt: row.created_at, confirmed: row.confirmed, predicate: row.predicate, polarity: row.polarity, entityIds: row.entity_ids,
    served: row.served, windows: row.windows,
  }
}

/**
 * Reports which of the quotes are found in the text or chunks of their version (the `quote_unverified` rule, same SQL
 * as D1). Returns a set of `memberId + \n + quote`.
 */
export async function quotesSupported(
  db: Queryable,
  items: readonly { readonly memberId: string; readonly entryId: string; readonly versionId: string; readonly quote: string }[],
): Promise<ReadonlySet<string>> {
  if (items.length === 0) return new Set()
  const rows = await db.query<{ readonly member_id: string; readonly quote: string }>(
    `WITH item AS (
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS i (member_id, entry_id, version_id, quote)
     )
     SELECT item.member_id, item.quote
       FROM item
      WHERE EXISTS (
        SELECT 1 FROM documents AS d
         WHERE d.version_id = item.version_id
           AND (strpos(d.content, item.quote) > 0
             OR EXISTS (SELECT 1 FROM chunks AS ch
                         WHERE ch.document_id = d.id AND ch.entry_id = item.entry_id AND ch.version_id = item.version_id
                           AND strpos(ch.text, item.quote) > 0)))`,
    [
      items.map((item) => item.memberId), items.map((item) => item.entryId), items.map((item) => item.versionId),
      items.map((item) => item.quote),
    ],
  )
  return new Set(rows.rows.map((row) => `${row.member_id}\n${row.quote}`))
}

export type D4CacheRow = {
  readonly id: string
  readonly state: string
  readonly dream_run_id: string
  readonly content_digest: string
}

/**
 * Content cache: the latest judgment within 30 days for the same cell and `content_digest`. `stale`, `withdrawn` and
 * `model_failed` rows do not count and are asked again.
 */
export async function readD4Cache(
  db: Queryable,
  scope: D1Scope,
  digests: readonly string[],
): Promise<ReadonlyMap<string, D4CacheRow>> {
  if (digests.length === 0) return new Map()
  const rows = await db.query<D4CacheRow>(
    `SELECT DISTINCT ON (p.content_digest) p.id, p.state, p.dream_run_id, p.content_digest
       FROM memory_dream_proposals AS p
      WHERE p.tenant = $1 AND p.space_id = $2 AND p.cell = $3 AND p.content_digest = ANY($4::text[])
        AND p.created_at > now() - make_interval(days => $5)
        AND p.state NOT IN ('stale', 'withdrawn')
        AND COALESCE(p.discard_reason, '') <> 'model_failed'
      ORDER BY p.content_digest, p.created_at DESC, p.id DESC`,
    [scope.tenant, scope.spaceId, scope.cell, [...digests], D4_CACHE_DAYS],
  )
  return new Map(rows.rows.map((row) => [row.content_digest, row]))
}
