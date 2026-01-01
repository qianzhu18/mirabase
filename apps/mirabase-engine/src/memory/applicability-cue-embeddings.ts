import type { Queryable } from "@mirabase/database"
import { z } from "zod"

import { vectorLiteral } from "../db/db.js"
import { inBatches } from "../db/sql-batch.js"
import { normalizeApplicabilityCues } from "../memory-model/applicability-cues.js"

/**
 * The stored vectors of memories' "applies when" cues (`memory-model/applicability-cues.ts`), in the table
 * `memory_cue_embeddings` (core migration 2): one row per cue of a version, embedded as a query, since a cue reads like
 * a request, with the model that embedded the entry's text.
 *
 * Writers: the index stage replaces a version's rows with the writer's cues in its transaction
 * (`ingest/stage-index.ts`); when the writer gave none, the cue stage after publish writes the ones the model generated
 * (`ingest/stage-cue.ts`); re-embedding after a model change rewrites them (`ingest/reembed.ts`); soft deletion and
 * purge delete an entry's rows with its other derived vectors. Reader: the memories that apply to a task (`recall/applicable-memory-read.ts`).
 */

const StoredCuesSchema = z.array(z.string())

/** How many versions back `readVersionCues` looks for the write that supplied the cues. */
const CUE_ANCESTRY_LIMIT = 64

/**
 * The cues of a version (`captures.provenance.appliesWhen`), normalized: those its write supplied, or, when its write
 * did not mention them (an edit through a path that does not know cues), those of the version it was edited from, and
 * so on up to `CUE_ANCESTRY_LIMIT` versions back. Only a create (a correction included) supplies cues today, and an
 * empty list is not stored (`versionMetadataProvenance`), so it reads as not mentioned. Empty when the entry
 * is not a memory (account memory evidence: a confirmed memory entry; a Space's agent or project memory: an entry with
 * a memory kind): a cue says when to recall a memory, and nothing else is recalled that way.
 */
export async function readVersionCues(db: Queryable, versionId: string): Promise<readonly string[]> {
  let current: string | null = versionId
  for (let depth = 0; current !== null && depth < CUE_ANCESTRY_LIMIT; depth += 1) {
    const write: VersionCueWrite | undefined = await cueWriteOf(db, current)
    if (write === undefined) return []
    if (write.supplied) {
      const parsed = StoredCuesSchema.safeParse(write.cues)
      return parsed.success ? normalizeApplicabilityCues(parsed.data) : []
    }
    current = write.parent
  }
  return []
}

/**
 * The entries that are memories, as SQL over the `entries` alias: account memory evidence (a confirmed memory entry) and
 * a Space's agent or project memory (an entry with a memory kind). Only these have cues, whoever wrote them.
 */
export function memoryEntrySql(alias: string): string {
  return `((${alias}.tier = 'memory' AND ${alias}.memory_confirmed) OR ${alias}.memory_kind IS NOT NULL)`
}

type VersionCueWrite = { readonly supplied: boolean; readonly cues: unknown; readonly parent: string | null }

/** What the write of a memory version said about cues, and the version it was edited from. Undefined: not a memory. */
async function cueWriteOf(db: Queryable, versionId: string): Promise<VersionCueWrite | undefined> {
  const result = await db.query<VersionCueWrite>(
    `SELECT cap.provenance ? 'appliesWhen' AS supplied, cap.provenance -> 'appliesWhen' AS cues, v.parent_version_ids[1] AS parent
       FROM captures cap
       JOIN versions v ON v.id = cap.version_id
       JOIN entries e ON e.id = v.entry_id
      WHERE cap.version_id = $1 AND ${memoryEntrySql("e")}
      ORDER BY cap.created_at DESC
      LIMIT 1`,
    [versionId],
  )
  return result.rows[0]
}

/**
 * The cues of an entry's current version (`readVersionCues`). A correction writes a new memory and keeps the cues of the
 * one it replaces: it changes what the memory says, not the situations in which it matters.
 */
export async function readEntryCues(db: Queryable, entryId: string): Promise<readonly string[]> {
  const result = await db.query<{ readonly version_id: string | null }>("SELECT current_version_id AS version_id FROM entries WHERE id = $1", [entryId])
  const versionId = result.rows[0]?.version_id
  return versionId === null || versionId === undefined ? [] : readVersionCues(db, versionId)
}

export type EmbeddedCue = { readonly cue: string; readonly vector: readonly number[] }

/** Rows per INSERT: each carries a whole vector as text, as in the index stage's embedding batches. */
const CUE_ROWS_PER_STATEMENT = 100

/**
 * Replaces the cue rows of a version with `cues`, in order (the ordinal is the position). Runs in a fenced
 * transaction: the index commit, which writes the version's chunks and centroid next to it, or the cue stage's.
 */
export async function replaceVersionCueEmbeddings(tx: Queryable, input: {
  readonly tenant: string
  readonly entryId: string
  readonly versionId: string
  readonly model: string
  readonly cues: readonly EmbeddedCue[]
}): Promise<void> {
  await tx.query("DELETE FROM memory_cue_embeddings WHERE version_id = $1", [input.versionId])
  const rows = input.cues.map((cue, ordinal) => ({ ...cue, ordinal }))
  for (const batch of inBatches(rows, CUE_ROWS_PER_STATEMENT)) {
    const params: unknown[] = [input.tenant, input.versionId, input.entryId, input.model]
    const tuples = batch.map((row) => {
      const base = params.length
      params.push(row.ordinal, row.cue, vectorLiteral(row.vector))
      return `($1, $2, $${base + 1}::int, $3, $4, $${base + 2}, string_to_array(trim(both '[]' from $${base + 3}), ',')::real[])`
    })
    await tx.query(
      `INSERT INTO memory_cue_embeddings (tenant, version_id, ordinal, entry_id, model, cue, vec_f32) VALUES ${tuples.join(", ")}`,
      params,
    )
  }
}

/** Deletes the cue rows of an entry, with its other derived vectors (soft deletion, purge). */
export async function deleteEntryCueEmbeddings(tx: Queryable, entryId: string): Promise<void> {
  await tx.query("DELETE FROM memory_cue_embeddings WHERE entry_id = $1", [entryId])
}

/**
 * Deletes the cue rows of every entry that is deleted or gone and whose cleanup already removed its text vectors, across
 * tenants: rows left by an engine from before this table, whose soft deletion and purge do not know it (rolling
 * upgrade). A soft-deleted entry gets its rows back from its capture when it is restored and indexed again. A memory
 * forgotten through the API is deleted without that cleanup (`cloud-api/memory-forgetting.ts`): it keeps its index rows,
 * so a restore is immediate, and keeps its cue rows with them. Returns how many rows it deleted.
 */
export async function sweepDeletedEntryCueEmbeddings(db: Queryable): Promise<number> {
  const result = await db.query<{ readonly n: number }>(
    `WITH gone AS (
       DELETE FROM memory_cue_embeddings m
        WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.id = m.entry_id AND NOT e.deleted)
          AND NOT EXISTS (SELECT 1 FROM doc_embeddings d WHERE d.entry_id = m.entry_id)
       RETURNING 1
     )
     SELECT count(*)::int AS n FROM gone`,
  )
  return result.rows[0]?.n ?? 0
}

/**
 * Deletes the cue rows of an entry's versions that are neither current nor latest, with their chunks and centroids
 * (`pruneSupersededVersionSearchData`, same rule).
 */
export async function pruneReplacedVersionCueEmbeddings(tx: Queryable, entryId: string): Promise<void> {
  await tx.query(
    `DELETE FROM memory_cue_embeddings m
      USING entries e
      WHERE e.id = $1 AND m.entry_id = e.id
        AND m.version_id IS DISTINCT FROM e.current_version_id
        AND m.version_id IS DISTINCT FROM e.latest_version_id`,
    [entryId],
  )
}

const VectorSchema = z.array(z.number())

/** The cue vectors of each version, of `model`, in cue order. Versions without rows of that model are absent. */
export async function readCueVectors(db: Queryable, versionIds: readonly string[], model: string): Promise<ReadonlyMap<string, readonly (readonly number[])[]>> {
  if (versionIds.length === 0) return new Map()
  const result = await db.query<{ readonly version_id: string; readonly vector_json: string }>(
    `SELECT version_id, array_to_json(vec_f32)::text AS vector_json
       FROM memory_cue_embeddings
      WHERE version_id = ANY($1::text[]) AND model = $2
      ORDER BY version_id, ordinal`,
    [versionIds, model],
  )
  const vectors = new Map<string, (readonly number[])[]>()
  for (const row of result.rows) {
    const vector = VectorSchema.safeParse(JSON.parse(row.vector_json))
    if (!vector.success) continue
    const list = vectors.get(row.version_id)
    if (list === undefined) vectors.set(row.version_id, [vector.data])
    else list.push(vector.data)
  }
  return vectors
}
