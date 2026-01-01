import { createHash } from "node:crypto"

import type { Queryable } from "@mirabase/database"

/**
 * The one relation from a memory to the source text that supports it (`memory_provenance`, migration 0137).
 *
 * Every writer of a memory writes rows here and every lifecycle event of a source entry is a set operation on the rows
 * of that entry:
 *
 * | event                                   | rows of the entry                                   |
 * |-----------------------------------------|-----------------------------------------------------|
 * | a memory is written                     | upserted `live` from its sources (`syncFactProvenance`) |
 * | a new version is published              | quote found in the new text: `live` at the new version; not found: `stale` (`reanchorEntryProvenance`) |
 * | the next distillation lands             | rows of memories it no longer yields: `retired`; the rest are written `live` again |
 * | the entry goes to the trash             | `trashed` (`trashEntryProvenance`)                  |
 * | the entry is restored                   | re-anchored like a publish, no model call           |
 * | the entry is purged                     | deleted (`dropEntryProvenance`)                     |
 * | a memory is merged into another         | the kept memory gets `merge` rows naming the merged one (`inheritMergedProvenance`) |
 *
 * A memory is supported while it has a `live` or `stale` row. `facts.sources` keeps the quote text and is a display
 * cache; this table decides.
 *
 * Every function takes the handle of the caller's transaction, bound to the tenant of the rows.
 */

export type ProvenanceState = "live" | "stale" | "trashed" | "retired"

/**
 * Kinds of memory that can have provenance rows. `fact` and `account` are written today. The others are reserved names
 * for memory objects that do not exist yet (an event with its time, the current value and history of an attribute, a
 * standing rule, a profile, a rolling summary): the column accepts them, nothing writes or reads them.
 */
export const MEMORY_KINDS = ["fact", "account", "event", "attribute", "rule", "profile", "summary"] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]

/**
 * Vocabulary of `memory_provenance.reason`: why a row is in its state. The system writes the first group. The last two
 * are withdrawals it does not decide itself: `user_request` (the user asked to forget this: in a conversation, written
 * by `consolidation/directive-retirement.ts` and undone only by `POST /v2/forget-requests/{id}/undo`; or through the
 * API, written by `cloud-api/memory-forgetting.ts` and undone only by `POST /v2/memories/{id}/restore`) and `policy` (a
 * disclosure or retention policy withdrew it; nothing writes it yet). Automatic rules must treat them as final and
 * never restore such a row.
 */
export const PROVENANCE_REASONS = [
  "written", "distilled", "reanchored", "restored", "backfill", "merged",
  "version_switched", "entry_trashed", "tombstoned", "redistilled", "restated", "closed", "retired", "not_distillable",
  "memory_excluded", "space_moved", "superseded_version",
  "user_request", "policy",
] as const
export type ProvenanceReason = (typeof PROVENANCE_REASONS)[number]

/**
 * Typed links between two memories (`memory_relations`): `updates` (the memory replaces the related one), `extends`
 * (adds detail to it), `derives` (was inferred from it), `forgets` (a user directive retired the related memory at the
 * user's request; `consolidation/directive-retirement.ts`). `updates` is written when a dreaming approval lets one fact
 * supersede another, `forgets` when a directive takes effect; `extends` and `derives` are defined for the writers to
 * come. `forgotten` is not a link between two statements: it records a forget made through the API
 * (`DELETE /v2/memories/{id}`, `cloud-api/memory-forgetting.ts`). The `memory_id` names the forget (`forgetHolderId` of
 * the memory the caller named; the table does not link a memory to itself), each memory it hid (the named one, copies
 * of the sentence, the wordings it replaced; for a memory written as an Entry, the entries and facts it superseded) is
 * a `related_memory_id`, and `created_at` is when it was forgotten.
 */
export const MEMORY_RELATIONS = ["updates", "extends", "derives", "forgets", "forgotten"] as const
export type MemoryRelation = (typeof MEMORY_RELATIONS)[number]

export function quoteHash(quote: string): string {
  return createHash("sha256").update(quote, "utf8").digest("hex")
}

/** Hash of a source without a quote. */
export const EMPTY_QUOTE_HASH = quoteHash("")

const SOURCES = (alias: string): string =>
  `CASE WHEN jsonb_typeof(${alias}.sources) = 'array' THEN ${alias}.sources ELSE '[]'::jsonb END`

const QUOTE_HASH = (quote: string): string => `encode(sha256(convert_to(${quote}, 'UTF8')), 'hex')`

/**
 * The (entry, quote) pairs these facts cite. A distilled fact (`distill:<entry>:<id>`) that cites nothing in its own
 * entry still belongs to it, so it gets that entry with the empty quote. Parameters: `$1` tenant, `$2` fact ids.
 */
const CITED_CTE = `
  picked AS MATERIALIZED (
    SELECT f.tenant, f.id, ${SOURCES("f")} AS sources
      FROM facts f
     WHERE f.tenant = $1 AND f.id = ANY($2::text[])
  ), cited AS (
    SELECT p.tenant, p.id, COALESCE(s.item->>'rawEventId', s.item->>'entry_id') AS entry_id, COALESCE(s.item->>'quote', '') AS quote
      FROM picked p
      CROSS JOIN LATERAL jsonb_array_elements(p.sources) AS s (item)
     WHERE jsonb_typeof(s.item) = 'object'
    UNION
    SELECT p.tenant, p.id, split_part(p.id, ':', 2), ''
      FROM picked p
     WHERE left(p.id, 8) = 'distill:'
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(p.sources) AS own (item)
          WHERE jsonb_typeof(own.item) = 'object'
            AND COALESCE(own.item->>'rawEventId', own.item->>'entry_id') = split_part(p.id, ':', 2))
  )`

/**
 * Writes the rows of these facts from their `sources`, locating each quote in the text of the source entry's current
 * version, and retires own-source rows the facts no longer cite. Call it after the facts were stored, for facts that
 * are in effect (or pending candidates).
 *
 * An existing row keeps `stale` when its quote is still not in the current text: rewriting a memory (a confirmation, an
 * undo) does not make an edited-away quote current again. Rows of an entry in the trash are `trashed`. Sources naming
 * an entry that does not exist, or one already purged, produce no row.
 */
export async function syncFactProvenance(db: Queryable, tenant: string, factIds: readonly string[]): Promise<void> {
  if (factIds.length === 0) return
  // `written_version_id` (migration 0140) is set only when the row is inserted: an existing row keeps the version it
  // was first written from (`readMemoryWriters`), so the update below leaves it alone.
  const ids = [...new Set(factIds)]
  await db.query(
    `WITH ${CITED_CTE}, anchored AS (
       SELECT DISTINCT ON (c.id, e.id, c.quote)
              c.tenant, c.id, e.id AS entry_id, c.quote, e.current_version_id AS version_id, e.deleted,
              CASE WHEN c.quote <> '' AND d.content IS NOT NULL THEN strpos(d.content, c.quote) ELSE 0 END AS found_at, d.content
         FROM cited c
         JOIN entries e ON e.id = c.entry_id AND e.tenant = c.tenant
         LEFT JOIN LATERAL (
           SELECT content FROM documents WHERE version_id = e.current_version_id ORDER BY created_at DESC LIMIT 1
         ) d ON TRUE
        WHERE NOT (e.deleted AND e.deletion_mode IS NOT DISTINCT FROM 'purge')
        ORDER BY c.id, e.id, c.quote
     )
     INSERT INTO memory_provenance AS p (
       tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, byte_start, byte_end, state, reason,
       written_version_id)
     SELECT a.tenant, 'fact', a.id, a.entry_id, ${QUOTE_HASH("a.quote")}, a.version_id,
            CASE WHEN a.found_at > 0 THEN octet_length(left(a.content, a.found_at - 1)) END,
            CASE WHEN a.found_at > 0 THEN octet_length(left(a.content, a.found_at - 1)) + octet_length(a.quote) END,
            CASE WHEN a.deleted THEN 'trashed' ELSE 'live' END, 'written', a.version_id
       FROM anchored a
     ON CONFLICT (tenant, memory_kind, memory_id, entry_id, quote_hash) DO UPDATE
       SET version_id = EXCLUDED.version_id,
           byte_start = EXCLUDED.byte_start,
           byte_end = EXCLUDED.byte_end,
           origin = 'source',
           via_memory_id = NULL,
           state = CASE WHEN EXCLUDED.state = 'trashed' THEN 'trashed'
                        WHEN p.state = 'stale' AND EXCLUDED.byte_start IS NULL THEN 'stale'
                        ELSE 'live' END,
           reason = CASE WHEN p.state = 'stale' AND EXCLUDED.byte_start IS NULL AND EXCLUDED.state <> 'trashed' THEN p.reason ELSE 'written' END,
           memory_status = CASE WHEN EXCLUDED.state = 'trashed' THEN p.memory_status END,
           state_changed_at = CASE
             WHEN p.state = (CASE WHEN EXCLUDED.state = 'trashed' THEN 'trashed'
                                  WHEN p.state = 'stale' AND EXCLUDED.byte_start IS NULL THEN 'stale'
                                  ELSE 'live' END) THEN p.state_changed_at
             ELSE now() END`,
    [tenant, ids],
  )
  // Refined, not overwritten: a source the rewritten fact no longer cites keeps its row as `retired` (`restated`), so
  // where an earlier wording came from stays on record until the memory itself is erased.
  await db.query(
    `WITH ${CITED_CTE}
     UPDATE memory_provenance p
        SET state = 'retired', reason = 'restated', memory_status = NULL, state_changed_at = now()
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($2::text[]) AND p.origin = 'source'
        AND p.state <> 'retired'
        AND NOT EXISTS (
          SELECT 1 FROM cited c
           WHERE c.id = p.memory_id AND c.entry_id = p.entry_id AND ${QUOTE_HASH("c.quote")} = p.quote_hash)`,
    [tenant, ids],
  )
}

/** Rows for an account memory: the anchor entry carries the quote, the other source documents are pointers. */
export async function writeAccountMemoryProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly memoryId: string; readonly anchorEntryId: string; readonly quote: string; readonly sourceEntryIds: readonly string[] },
): Promise<void> {
  const pointers = [...new Set(input.sourceEntryIds)].filter((entryId) => entryId !== input.anchorEntryId)
  await db.query(
    `INSERT INTO memory_provenance (tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, state, reason, written_version_id)
     SELECT $1, 'account', $2, e.id, cited.quote_hash, e.current_version_id, CASE WHEN e.deleted THEN 'trashed' ELSE 'live' END, 'written',
            e.current_version_id
       FROM unnest($3::text[], $4::text[]) AS cited (entry_id, quote_hash)
       JOIN entries e ON e.id = cited.entry_id AND e.tenant = $1
     ON CONFLICT (tenant, memory_kind, memory_id, entry_id, quote_hash) DO NOTHING`,
    [
      tenant, input.memoryId, [input.anchorEntryId, ...pointers],
      [quoteHash(input.quote), ...pointers.map(() => EMPTY_QUOTE_HASH)],
    ],
  )
}

const SUPPORTING = "('live', 'stale', 'trashed')"

/**
 * A version of the entry became current. With unchanged text every row of the entry simply moves to the new version.
 * Otherwise each quote is looked up in the new text: found rows are `live` at their new position, the rest are `stale`
 * and wait for the next distillation, which replaces them atomically. Rows in the trash take part: a restore is a
 * publish of the same version.
 *
 * The quote text is read from `facts.sources` (of the merged-in fact for an inherited row); a row whose quote is no
 * longer in the cache cannot be verified and is `stale`.
 */
export async function reanchorEntryProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly entryId: string; readonly versionId: string; readonly unchanged: boolean },
): Promise<void> {
  if (input.unchanged) {
    await db.query(
      `UPDATE memory_provenance
          SET version_id = $3,
              reason = CASE WHEN state = 'live' THEN reason ELSE 'reanchored' END,
              state_changed_at = CASE WHEN state = 'live' THEN state_changed_at ELSE now() END,
              state = 'live'
        WHERE tenant = $1 AND entry_id = $2 AND state IN ${SUPPORTING}`,
      [tenant, input.entryId, input.versionId],
    )
    return
  }
  await db.query(
    `WITH doc AS (
       SELECT content FROM documents WHERE version_id = $3 ORDER BY created_at DESC LIMIT 1
     ), quoted AS (
       SELECT p.memory_id, p.quote_hash, min(COALESCE(s.item->>'quote', '')) AS quote
         FROM memory_provenance p
         JOIN facts f ON f.tenant = p.tenant AND f.id = COALESCE(p.via_memory_id, p.memory_id)
         CROSS JOIN LATERAL jsonb_array_elements(${SOURCES("f")}) AS s (item)
        WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact' AND p.state IN ${SUPPORTING}
          AND jsonb_typeof(s.item) = 'object'
          AND COALESCE(s.item->>'rawEventId', s.item->>'entry_id') = p.entry_id
          AND ${QUOTE_HASH("COALESCE(s.item->>'quote', '')")} = p.quote_hash
        GROUP BY p.memory_id, p.quote_hash
     ), located AS (
       SELECT q.memory_id, q.quote_hash, q.quote, doc.content,
              CASE WHEN q.quote <> '' THEN strpos(doc.content, q.quote) ELSE 0 END AS found_at
         FROM quoted q CROSS JOIN doc
     ), target AS (
       SELECT p.memory_id, p.quote_hash, COALESCE(l.found_at, 0) AS found_at, l.content, l.quote
         FROM memory_provenance p
         LEFT JOIN located l ON l.memory_id = p.memory_id AND l.quote_hash = p.quote_hash
        WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact' AND p.state IN ${SUPPORTING}
     )
     UPDATE memory_provenance p
        SET version_id = $3,
            byte_start = CASE WHEN t.found_at > 0 THEN octet_length(left(t.content, t.found_at - 1)) END,
            byte_end = CASE WHEN t.found_at > 0 THEN octet_length(left(t.content, t.found_at - 1)) + octet_length(t.quote) END,
            state = CASE WHEN t.found_at > 0 THEN 'live' ELSE 'stale' END,
            reason = CASE WHEN t.found_at > 0 THEN 'reanchored' ELSE 'version_switched' END,
            state_changed_at = CASE WHEN p.state = (CASE WHEN t.found_at > 0 THEN 'live' ELSE 'stale' END)
                                    THEN p.state_changed_at ELSE now() END
       FROM target t
      WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact' AND p.state IN ${SUPPORTING}
        AND p.memory_id = t.memory_id AND p.quote_hash = t.quote_hash`,
    [tenant, input.entryId, input.versionId],
  )
  // Account memories carry no quote to verify against an ordinary document: their rows only follow the entry.
  await db.query(
    `UPDATE memory_provenance SET version_id = $3, state = 'live', reason = 'reanchored', state_changed_at = now()
      WHERE tenant = $1 AND entry_id = $2 AND memory_kind = 'account' AND state = 'trashed'`,
    [tenant, input.entryId, input.versionId],
  )
}

/**
 * The entry left the trash before its cleanup ran, so nothing was removed and no version is published again: rows that
 * a cleanup of another kind had marked simply return.
 */
export async function untrashEntryProvenance(db: Queryable, tenant: string, entryId: string): Promise<void> {
  await db.query(
    `UPDATE memory_provenance SET state = 'live', reason = 'restored', memory_status = NULL, state_changed_at = now()
      WHERE tenant = $1 AND entry_id = $2 AND state = 'trashed'`,
    [tenant, entryId],
  )
}

/**
 * The entry went to the trash: its supporting rows become `trashed`. `suspended` maps a memory that the caller
 * tombstoned for the duration to the status it had, so a restore can bring it back unchanged.
 */
export async function trashEntryProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly entryId: string; readonly suspended: ReadonlyMap<string, string> },
): Promise<void> {
  await db.query(
    `UPDATE memory_provenance p
        SET state = 'trashed', reason = 'entry_trashed', state_changed_at = now(),
            memory_status = COALESCE(
              (SELECT suspended.status FROM unnest($3::text[], $4::text[]) AS suspended (memory_id, status)
                WHERE suspended.memory_id = p.memory_id AND p.memory_kind = 'fact' LIMIT 1),
              p.memory_status)
      WHERE p.tenant = $1 AND p.entry_id = $2 AND p.state IN ('live', 'stale')`,
    [tenant, input.entryId, [...input.suspended.keys()], [...input.suspended.values()]],
  )
}

/**
 * Withdraws support: the rows become `retired` and stay until retention erases the tombstone. With `entryId` only the
 * rows of that entry; with `memoryIds` only those memories; with both, their intersection.
 */
export async function retireProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly entryId?: string; readonly memoryIds?: readonly string[]; readonly reason: string },
): Promise<void> {
  if (input.entryId === undefined && input.memoryIds === undefined) return
  if (input.memoryIds !== undefined && input.memoryIds.length === 0) return
  await db.query(
    `UPDATE memory_provenance
        SET state = 'retired', reason = $4, memory_status = NULL, state_changed_at = now()
      WHERE tenant = $1 AND memory_kind = 'fact' AND state <> 'retired'
        AND ($2::text IS NULL OR entry_id = $2)
        AND ($3::text[] IS NULL OR memory_id = ANY($3::text[]))`,
    [tenant, input.entryId ?? null, input.memoryIds === undefined ? null : [...input.memoryIds], input.reason],
  )
}

/**
 * A distillation of the entry's current version yielded these memories: their rows on the entry are `live` whether or
 * not the quote could be located (a model may paraphrase its quote).
 */
export async function confirmProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly entryId: string; readonly memoryIds: readonly string[] },
): Promise<void> {
  if (input.memoryIds.length === 0) return
  await db.query(
    `UPDATE memory_provenance SET state = 'live', reason = 'distilled', state_changed_at = now()
      WHERE tenant = $1 AND memory_kind = 'fact' AND entry_id = $2 AND memory_id = ANY($3::text[]) AND state = 'stale'`,
    [tenant, input.entryId, [...input.memoryIds]],
  )
}

/** A memory was physically deleted (forget, purge, retention): its rows and the rows other memories inherited from it. */
export async function dropMemoryProvenance(
  db: Queryable,
  tenant: string,
  memoryIds: readonly string[],
  kind: MemoryKind = "fact",
): Promise<void> {
  if (memoryIds.length === 0) return
  await db.query(
    `DELETE FROM memory_provenance
      WHERE tenant = $1 AND ((memory_kind = $3 AND memory_id = ANY($2::text[]))
        OR ($3 = 'fact' AND via_memory_id = ANY($2::text[])))`,
    [tenant, [...memoryIds], kind],
  )
  if (kind === "fact") {
    await db.query(
      "DELETE FROM memory_relations WHERE tenant = $1 AND (memory_id = ANY($2::text[]) OR related_memory_id = ANY($2::text[]))",
      [tenant, [...memoryIds]],
    )
  }
}

/**
 * The rows of facts already gone from `facts`, but only rows still `retired` for at least `retainedSeconds`, and
 * relations only of memories left with no row. For the tombstone sweep (`cloud-api/memory-lifecycle-sweep.ts`): a gone
 * fact has no row to lock, so a distillation that wrote the same id back as `live` after the sweep found it must not
 * lose that row when the delete waits for it and re-checks. `dropMemoryProvenance` deletes unconditionally.
 */
export async function dropAgedRetiredProvenance(
  db: Queryable,
  tenant: string,
  memoryIds: readonly string[],
  retainedSeconds: number,
): Promise<void> {
  if (memoryIds.length === 0) return
  const aged = `state = 'retired' AND state_changed_at <= now() - make_interval(secs => $3)`
  await db.query(
    `DELETE FROM memory_provenance
      WHERE tenant = $1 AND ((memory_kind = 'fact' AND memory_id = ANY($2::text[])) OR via_memory_id = ANY($2::text[]))
        AND ${aged}`,
    [tenant, [...memoryIds], retainedSeconds],
  )
  await db.query(
    `DELETE FROM memory_relations r
      WHERE r.tenant = $1 AND (r.memory_id = ANY($2::text[]) OR r.related_memory_id = ANY($2::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM memory_provenance p
           WHERE p.tenant = r.tenant AND p.memory_kind = 'fact'
             AND p.memory_id IN (r.memory_id, r.related_memory_id) AND p.memory_id = ANY($2::text[]))`,
    [tenant, [...memoryIds]],
  )
}

/** Records that `memoryId` stands in `relation` to each of `relatedIds`. Idempotent. */
export async function recordMemoryRelations(
  db: Queryable,
  tenant: string,
  input: { readonly memoryId: string; readonly relatedIds: readonly string[]; readonly relation: MemoryRelation; readonly reason?: string },
): Promise<void> {
  const related = [...new Set(input.relatedIds)].filter((id) => id !== input.memoryId)
  if (related.length === 0) return
  await db.query(
    `INSERT INTO memory_relations (tenant, memory_id, related_memory_id, relation, reason)
     SELECT $1, $2, related.id, $4, $5 FROM unnest($3::text[]) AS related (id)
     ON CONFLICT (tenant, memory_id, related_memory_id, relation) DO NOTHING`,
    [tenant, input.memoryId, related, input.relation, input.reason ?? null],
  )
}

/** Removes the relations in which these memories are the related side (an undo of what recorded them). */
export async function dropMemoryRelationsTo(
  db: Queryable,
  tenant: string,
  relatedIds: readonly string[],
  relation: MemoryRelation,
): Promise<void> {
  if (relatedIds.length === 0) return
  await db.query(
    "DELETE FROM memory_relations WHERE tenant = $1 AND related_memory_id = ANY($2::text[]) AND relation = $3",
    [tenant, [...relatedIds], relation],
  )
}

export type MemoryEvidence = {
  readonly memoryId: string
  /** Distinct source entries that support the memory now (`live` or `stale` rows, inherited ones included). */
  readonly sources: number
  /** Supporting rows: one per source entry and quote, so two quotes in one file count twice. */
  readonly mentions: number
  /** Rows no longer supporting it (`retired`): earlier wordings and withdrawn sources still on record. */
  readonly former: number
}

/**
 * How much evidence stands behind each memory. Not stored: it is the count of rows, so it cannot drift from them.
 * Memories without rows are absent from the result.
 */
export async function readMemoryEvidence(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<readonly MemoryEvidence[]> {
  if (memoryIds.length === 0) return []
  const rows = await db.query<{ readonly memory_id: string; readonly sources: number; readonly mentions: number; readonly former: number }>(
    `SELECT memory_id,
            count(DISTINCT entry_id) FILTER (WHERE state IN ('live', 'stale'))::int AS sources,
            count(*) FILTER (WHERE state IN ('live', 'stale'))::int AS mentions,
            count(*) FILTER (WHERE state = 'retired')::int AS former
       FROM memory_provenance
      WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[])
      GROUP BY memory_id ORDER BY memory_id`,
    [tenant, [...memoryIds]],
  )
  return rows.rows.map((row) => ({ memoryId: row.memory_id, sources: row.sources, mentions: row.mentions, former: row.former }))
}

export type MemoryWriter = {
  readonly memoryId: string
  readonly entryId: string
  /** The version of the source entry whose write produced this support for the memory. */
  readonly versionId: string | null
  /**
   * False for a row written before migration 0140 (or by the previous engine version during a rolling upgrade): the
   * first version is not on record, and `versionId` is the version the quote was last located in, whose writer may be a
   * later editor of the source.
   */
  readonly exact: boolean
  readonly keyId?: string
  readonly client?: string
  readonly clientName?: string
  readonly clientVersion?: string
}

/**
 * Who wrote the sources a memory came from: one row per supporting source entry and quote, oldest first.
 *
 * A memory has no attribution columns of its own. A memory written directly is an entry with a version, and a distilled
 * one is produced by a job from a version of its source; in both cases the write that someone made is that version, and
 * `versions` records its key and client (migration 0140). `memory_provenance.written_version_id` keeps the link to that
 * version while `version_id` follows later versions that still carry the quote. Rows inherited through a merge are
 * included and name the merged memory's sources.
 *
 * Returns identifiers only. The caller decides who may see them (the request log's rule: a tenant admin with
 * `knowledge:manage`); no route exposes this yet.
 */
export async function readMemoryWriters(
  db: Queryable, tenant: string, memoryKind: MemoryKind, memoryIds: readonly string[],
): Promise<readonly MemoryWriter[]> {
  if (memoryIds.length === 0) return []
  const rows = await db.query<{
    readonly memory_id: string; readonly entry_id: string; readonly version_id: string | null; readonly exact: boolean
    readonly key_id: string | null; readonly client: string | null; readonly client_name: string | null; readonly client_version: string | null
  }>(
    `SELECT p.memory_id, p.entry_id, COALESCE(p.written_version_id, p.version_id) AS version_id,
            p.written_version_id IS NOT NULL AS exact, v.key_id, v.client, v.client_name, v.client_version
       FROM memory_provenance p
       LEFT JOIN versions v ON v.id = COALESCE(p.written_version_id, p.version_id) AND v.entry_id = p.entry_id
      WHERE p.tenant = $1 AND p.memory_kind = $2 AND p.memory_id = ANY($3::text[])
      ORDER BY p.memory_id, p.created_at, p.entry_id, p.quote_hash`,
    [tenant, memoryKind, [...new Set(memoryIds)]],
  )
  return rows.rows.map((row) => ({
    memoryId: row.memory_id, entryId: row.entry_id, versionId: row.version_id, exact: row.exact,
    ...(row.key_id === null ? {} : { keyId: row.key_id }),
    ...(row.client === null ? {} : { client: row.client }),
    ...(row.client_name === null ? {} : { clientName: row.client_name }),
    ...(row.client_version === null ? {} : { clientVersion: row.client_version }),
  }))
}

/** The entry was purged: every row that names it goes. Returns the fact memories that had rows on it. */
export async function dropEntryProvenance(db: Queryable, tenant: string, entryId: string): Promise<readonly string[]> {
  const removed = await db.query<{ readonly memory_id: string }>(
    `DELETE FROM memory_provenance WHERE tenant = $1 AND entry_id = $2
     RETURNING CASE WHEN memory_kind = 'fact' THEN memory_id END AS memory_id`,
    [tenant, entryId],
  )
  return [...new Set(removed.rows.flatMap((row) => row.memory_id === null ? [] : [row.memory_id]))]
}

/**
 * A memory was merged into `keepId`: the kept memory inherits the merged memory's supporting rows, so that its support
 * is known independently of its own entry. The merged memory's own rows are retired by the caller.
 */
export async function inheritMergedProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly keepId: string; readonly mergedIds: readonly string[] },
): Promise<void> {
  if (input.mergedIds.length === 0) return
  await db.query(
    `INSERT INTO memory_provenance (
       tenant, memory_kind, memory_id, entry_id, quote_hash, version_id, byte_start, byte_end, state, reason, origin, via_memory_id,
       written_version_id)
     SELECT p.tenant, 'fact', $2, p.entry_id, p.quote_hash, p.version_id, p.byte_start, p.byte_end, p.state, 'merged', 'merge', p.memory_id,
            p.written_version_id
       FROM memory_provenance p
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($3::text[]) AND p.origin = 'source'
        AND p.state IN ${SUPPORTING}
     ON CONFLICT (tenant, memory_kind, memory_id, entry_id, quote_hash) DO NOTHING`,
    [tenant, input.keepId, [...input.mergedIds]],
  )
}

/** Undoes `inheritMergedProvenance` for these merged memories. */
export async function releaseMergedProvenance(db: Queryable, tenant: string, mergedIds: readonly string[]): Promise<void> {
  if (mergedIds.length === 0) return
  await db.query(
    "DELETE FROM memory_provenance WHERE tenant = $1 AND memory_kind = 'fact' AND origin = 'merge' AND via_memory_id = ANY($2::text[])",
    [tenant, [...mergedIds]],
  )
}

export type EntryMemorySupport = {
  readonly memoryId: string
  /** Rows of this memory on the entry, by state. */
  readonly live: number
  readonly stale: number
  readonly trashed: number
  /** Seconds since the most recent of its rows on the entry became `stale`; null without stale rows. */
  readonly staleSeconds: number | null
  /** The status to restore, when a trash tombstoned the memory. */
  readonly memoryStatus: string | null
  /** The memory has a `live` or `stale` own-source row on another entry. */
  readonly supportedElsewhere: boolean
}

/** The fact memories with supporting rows on this entry, and how each is supported. */
export async function readEntryMemorySupport(db: Queryable, tenant: string, entryId: string): Promise<readonly EntryMemorySupport[]> {
  const rows = await db.query<{
    readonly memory_id: string; readonly live: number; readonly stale: number; readonly trashed: number
    readonly memory_status: string | null; readonly supported_elsewhere: boolean; readonly stale_seconds: number | null
  }>(
    `SELECT p.memory_id,
            count(*) FILTER (WHERE p.state = 'live')::int AS live,
            count(*) FILTER (WHERE p.state = 'stale')::int AS stale,
            count(*) FILTER (WHERE p.state = 'trashed')::int AS trashed,
            max(p.memory_status) AS memory_status,
            extract(epoch FROM now() - max(p.state_changed_at) FILTER (WHERE p.state = 'stale'))::float8 AS stale_seconds,
            EXISTS (
              SELECT 1 FROM memory_provenance other
               WHERE other.tenant = p.tenant AND other.memory_kind = 'fact' AND other.memory_id = p.memory_id
                 AND other.entry_id <> $2 AND other.origin = 'source' AND other.state IN ('live', 'stale')
            ) AS supported_elsewhere
       FROM memory_provenance p
      WHERE p.tenant = $1 AND p.entry_id = $2 AND p.memory_kind = 'fact' AND p.origin = 'source' AND p.state IN ${SUPPORTING}
      GROUP BY p.tenant, p.memory_id
      ORDER BY p.memory_id`,
    [tenant, entryId],
  )
  return rows.rows.map((row) => ({
    memoryId: row.memory_id,
    live: row.live,
    stale: row.stale,
    trashed: row.trashed,
    staleSeconds: row.stale_seconds,
    memoryStatus: row.memory_status,
    supportedElsewhere: row.supported_elsewhere,
  }))
}

/**
 * Undo of a request to forget (`cloud-api/forget-requests.ts`), after the memories were written back in effect
 * (`ingestFacts`, which rewrote their own-source rows): the rows still withdrawn at the user's request take the state
 * the entry they name gives them now, as if the request had never been made.
 *
 * - entry in the trash: `trashed` (`entry_trashed`);
 * - a row inherited from a merge: `live` when it still names the entry's current version, else `stale` until the next
 *   distillation of that entry settles it, as a publish leaves it (`reanchorEntryProvenance`);
 * - an own-source row the memory no longer cites: `retired` (`restated`), what `syncFactProvenance` writes for it.
 *
 * The saved status is cleared on every row: the memories are in effect again, nothing waits to be resumed.
 */
export async function restoreWithdrawnProvenance(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<void> {
  if (memoryIds.length === 0) return
  await db.query(
    `UPDATE memory_provenance p
        SET state = CASE WHEN e.deleted THEN 'trashed'
                         WHEN p.origin = 'merge' AND p.version_id IS NOT DISTINCT FROM e.current_version_id THEN 'live'
                         WHEN p.origin = 'merge' THEN 'stale'
                         ELSE 'retired' END,
            reason = CASE WHEN e.deleted THEN 'entry_trashed' WHEN p.origin = 'merge' THEN 'restored' ELSE 'restated' END,
            state_changed_at = now()
       FROM entries e
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = ANY($2::text[])
        AND p.state = 'retired' AND p.reason = 'user_request'
        AND e.tenant = p.tenant AND e.id = p.entry_id`,
    [tenant, [...memoryIds]],
  )
  await db.query(
    `UPDATE memory_provenance SET memory_status = NULL
      WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND memory_status IS NOT NULL`,
    [tenant, [...memoryIds]],
  )
}

/**
 * Undo of a request to forget for memories every source of which is in the trash: they stay tombstoned and their rows
 * become `trashed` with the status to restore, exactly what a trash leaves (`trashEntryProvenance`), so restoring the
 * entry brings them back and a purge removes them.
 */
export async function suspendWithdrawnProvenance(
  db: Queryable,
  tenant: string,
  memories: readonly { readonly id: string; readonly status: string }[],
): Promise<void> {
  if (memories.length === 0) return
  await db.query(
    `UPDATE memory_provenance p
        SET state = 'trashed', reason = 'entry_trashed', memory_status = prior.status, state_changed_at = now()
       FROM unnest($2::text[], $3::text[]) AS prior (id, status)
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = prior.id
        AND p.state = 'retired' AND p.reason = 'user_request'`,
    [tenant, memories.map((memory) => memory.id), memories.map((memory) => memory.status)],
  )
}

/** Clears the saved status once the memories were brought back. */
export async function clearSuspendedStatus(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<void> {
  if (memoryIds.length === 0) return
  await db.query(
    "UPDATE memory_provenance SET memory_status = NULL WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND memory_status IS NOT NULL",
    [tenant, [...memoryIds]],
  )
}

/**
 * SQL for "this fact is withdrawn at the user's request": it has a `retired` row whose reason is `user_request`. The
 * one test every reader and writer uses for it (`consolidation/directive-retirement.ts` writes it,
 * `cloud-api/forget-requests.ts` lists and undoes it, `cloud-api/memory-view.ts` leaves such a fact out when it is not
 * in effect). `fact` is an alias passed as a constant by the caller.
 */
export function withdrawnAtUserRequestSql(fact: string): string {
  return `EXISTS (SELECT 1 FROM memory_provenance withdrawn
                   WHERE withdrawn.tenant = ${fact}.tenant AND withdrawn.memory_kind = 'fact' AND withdrawn.memory_id = ${fact}.id
                     AND withdrawn.state = 'retired' AND withdrawn.reason = 'user_request')`
}

/** `memory_status` of the rows of a candidate withdrawn at the user's request (`withdrawStandingProvenance`). */
export const WITHDRAWN_CANDIDATE_STATUS = "candidate"

/**
 * A request to forget covers facts that are on record without being in effect: closed ones (corrected, rejected, merged
 * away or replaced) and candidates awaiting review. The fact row is left as it is (its `review_state` is what governance
 * reads to undo a correction or to erase it with its replacement); its rows say it is withdrawn:
 *
 * - closed: the rows are already `retired`; only the reason changes. `state_changed_at` stays, it is when the fact was
 *   closed and reads at an earlier moment rely on it once the request is undone.
 * - candidate: the rows become `retired` and remember that the fact was a candidate.
 *
 * Idempotent. `releaseStandingProvenance` is the way back.
 */
export async function withdrawStandingProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly closedIds: readonly string[]; readonly candidateIds: readonly string[] },
): Promise<void> {
  if (input.closedIds.length > 0) {
    await db.query(
      `UPDATE memory_provenance SET reason = 'user_request'
        WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state = 'retired' AND reason <> 'user_request'`,
      [tenant, [...input.closedIds]],
    )
  }
  if (input.candidateIds.length > 0) {
    await db.query(
      `UPDATE memory_provenance
          SET state = 'retired', reason = 'user_request', memory_status = '${WITHDRAWN_CANDIDATE_STATUS}', state_changed_at = now()
        WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state <> 'retired'`,
      [tenant, [...input.candidateIds]],
    )
    // Rows of a candidate that were retired before (a source it no longer cites) are marked too: one unmarked row would
    // not hide it, but a fact is withdrawn as a whole.
    await db.query(
      `UPDATE memory_provenance SET reason = 'user_request'
        WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state = 'retired' AND reason <> 'user_request'`,
      [tenant, [...input.candidateIds]],
    )
  }
}

/**
 * Undo of `withdrawStandingProvenance`: closed facts read as closed again (`closed`), and the rows of candidates are
 * written again from their sources (`syncFactProvenance`), as when the candidate was first stored; rows it leaves
 * withdrawn (a row the candidate no longer cites, a row inherited from a merge) take the state their entry gives them
 * (`restoreWithdrawnProvenance`).
 */
export async function releaseStandingProvenance(
  db: Queryable,
  tenant: string,
  input: { readonly closedIds: readonly string[]; readonly candidateIds: readonly string[] },
): Promise<void> {
  if (input.closedIds.length > 0) {
    await db.query(
      `UPDATE memory_provenance SET reason = 'closed', memory_status = NULL
        WHERE tenant = $1 AND memory_kind = 'fact' AND memory_id = ANY($2::text[]) AND state = 'retired' AND reason = 'user_request'`,
      [tenant, [...input.closedIds]],
    )
  }
  if (input.candidateIds.length > 0) {
    await syncFactProvenance(db, tenant, input.candidateIds)
    await restoreWithdrawnProvenance(db, tenant, input.candidateIds)
  }
}

/** Relation recording a forget made through the API (see `MEMORY_RELATIONS`). */
export const FORGOTTEN_RELATION = "forgotten" as const

const FORGET_HOLDER_PREFIX = "forget:"

/** The `memory_id` under which the forget of this memory is recorded. Not the id of any memory. */
export function forgetHolderId(memoryId: string): string {
  return `${FORGET_HOLDER_PREFIX}${memoryId}`
}

/** The same in SQL, for an expression that yields the memory's id. */
export function forgetHolderIdSql(memoryId: string): string {
  return `('${FORGET_HOLDER_PREFIX}' || ${memoryId})`
}

/** Who forgot a memory through the API: the principal, and the key when the call was made with one. */
export type ForgottenBy = { readonly principal_id: string; readonly key_id?: string }

const FORGOTTEN_REASON = "api"

/**
 * The `reason` of a `forgotten` row: `api`, followed after a colon by who forgot as JSON (`ForgottenBy`). Rows written
 * before it was recorded hold `api` alone. No migration: the column is free text, and nothing else reads it for this
 * relation.
 */
export function forgottenReason(by: ForgottenBy): string {
  return `${FORGOTTEN_REASON}:${JSON.stringify({ principal_id: by.principal_id, ...(by.key_id === undefined ? {} : { key_id: by.key_id }) })}`
}

/** Who forgot, read back from the `reason` of the memory's own `forgotten` row; undefined for rows written before. */
export function forgottenByOf(reason: string | null | undefined): ForgottenBy | undefined {
  if (reason == null || !reason.startsWith(`${FORGOTTEN_REASON}:`)) return undefined
  try {
    const parsed = JSON.parse(reason.slice(FORGOTTEN_REASON.length + 1)) as { principal_id?: unknown; key_id?: unknown }
    if (typeof parsed.principal_id !== "string") return undefined
    return { principal_id: parsed.principal_id, ...(typeof parsed.key_id === "string" ? { key_id: parsed.key_id } : {}) }
  } catch {
    return undefined
  }
}

/**
 * Records that `memoryId` was forgotten through the API together with `relatedIds`, and by whom. The memory itself is
 * always among the related ids: that row is what lists it as forgotten. Idempotent; the first time stands.
 */
export async function recordForgotten(
  db: Queryable,
  tenant: string,
  memoryId: string,
  relatedIds: readonly string[],
  by?: ForgottenBy,
): Promise<void> {
  await db.query(
    `INSERT INTO memory_relations (tenant, memory_id, related_memory_id, relation, reason)
     SELECT $1, $2, related.id, '${FORGOTTEN_RELATION}', $4 FROM unnest($3::text[]) AS related (id)
     ON CONFLICT (tenant, memory_id, related_memory_id, relation) DO NOTHING`,
    [tenant, forgetHolderId(memoryId), [...new Set([memoryId, ...relatedIds])], by === undefined ? FORGOTTEN_REASON : forgottenReason(by)],
  )
}

/** The ids hidden by the forget of `memoryId` (itself included), in id order. Empty when it was not forgotten. */
export async function readForgottenWith(db: Queryable, tenant: string, memoryId: string): Promise<readonly string[]> {
  return (await db.query<{ readonly id: string }>(
    `SELECT related_memory_id AS id FROM memory_relations
      WHERE tenant = $1 AND memory_id = $2 AND relation = '${FORGOTTEN_RELATION}' ORDER BY related_memory_id`,
    [tenant, forgetHolderId(memoryId)],
  )).rows.map((row) => row.id)
}

/**
 * Ends the record of a forget: the memory was restored or erased. `keep` names hidden memories the caller could not
 * read: they stay forgotten under this record (`memory-forgetting.ts`), so a caller who can read them still finds them
 * to restore.
 */
export async function dropForgotten(
  db: Queryable,
  tenant: string,
  memoryId: string,
  options: { readonly keep?: readonly string[] } = {},
): Promise<void> {
  await db.query(
    `DELETE FROM memory_relations WHERE tenant = $1 AND memory_id = $2 AND relation = '${FORGOTTEN_RELATION}'
        AND related_memory_id <> ALL($3::text[])`,
    [tenant, forgetHolderId(memoryId), [...(options.keep ?? [])]],
  )
}

/**
 * SQL for "the forget of another memory hid this one": a `forgotten` link names it under a holder that is not its own.
 * `memory` is an alias with `tenant` and `id` (a fact or an entry), passed as a constant by the caller.
 */
export function forgottenWithAnotherSql(memory: string): string {
  return `EXISTS (SELECT 1 FROM memory_relations api_forgotten
                   WHERE api_forgotten.tenant = ${memory}.tenant AND api_forgotten.related_memory_id = ${memory}.id
                     AND api_forgotten.relation = '${FORGOTTEN_RELATION}' AND api_forgotten.memory_id <> ${forgetHolderIdSql(`${memory}.id`)})`
}

/** SQL join condition for "this memory was forgotten through the API under its own id"; `own` aliases `memory_relations`. */
export function forgottenOwnSql(own: string, memory: string): string {
  return `${own}.tenant = ${memory}.tenant AND ${own}.memory_id = ${forgetHolderIdSql(`${memory}.id`)}
      AND ${own}.related_memory_id = ${memory}.id AND ${own}.relation = '${FORGOTTEN_RELATION}'`
}

/** Whether something forgotten through the API hid this memory (under its own forget or another's). */
export async function isForgottenThroughApi(db: Queryable, tenant: string, memoryId: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM memory_relations WHERE tenant = $1 AND related_memory_id = $2 AND relation = '${FORGOTTEN_RELATION}' LIMIT 1`,
    [tenant, memoryId],
  )
  return rows.rows.length > 0
}
