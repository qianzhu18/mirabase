import { entrySpacePredicate, type EntrySpaceFilter } from "../entries/entry-space-filter.js"

import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { dualWriteSemanticKernel } from "../consolidation/semantic-kernel.js"
import { ACCOUNT_MEMORY_SOURCE_TYPE } from "../entries/source-types.js"
import { retireProvenance, syncFactProvenance } from "./provenance.js"

import {
  MEMORY_FACT_LIFECYCLE_STATUSES, MemoryFactLifecycleStatusSchema, MemoryFactValidFromSchema,
  type MemoryFactInput, type MemoryFactCandidate, type EvoTask,
} from "../memory-model/facts.js"

const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000

export type IngestFactsOptions = {
  /**
   * `manual`: the caller sets the provenance rows itself (a trash keeps the rows of the facts it tombstones). By default
   * facts in effect get their rows from `sources` and tombstoned facts have their rows retired (`memory/provenance.ts`).
   */
  readonly provenance?: "manual"
  /** Recorded on the rows of the facts this call tombstones; `tombstoned` when the caller gives no reason. */
  readonly retireReason?: string
}

/** A pending candidate is stored as `deleted` but is a current result of its entry (`liveFactSql`). */
function tombstoned(fact: MemoryFactInput): boolean {
  return fact.status === "deleted" && fact.reviewState !== "pending"
}

export async function ingestFacts(
  engine: Engine,
  facts: readonly MemoryFactCandidate[],
  options: IngestFactsOptions = {},
): Promise<number> {
  for (const [index, fact] of facts.entries()) {
    const status = fact?.status
    if (status != null && !MemoryFactLifecycleStatusSchema.safeParse(status).success) {
      throw new EngineError(
        "validation_error",
        422,
        `fact status must be one of: ${MEMORY_FACT_LIFECYCLE_STATUSES.join(", ")}`,
        `memoryFacts.${index}.status`,
      )
    }
    const validFrom = fact?.validFrom
    if (validFrom != null && !MemoryFactValidFromSchema.safeParse(validFrom).success) {
      throw new EngineError(
        "validation_error",
        422,
        "fact validFrom must be a complete ISO datetime with Z or an explicit UTC offset",
        `memoryFacts.${index}.validFrom`,
      )
    }
  }
  // The type guard checks only `id` and `statement`; a missing `kind` falls back to "summary" when stored. Do not
  // tighten it: existing callers depend on it.
  //
  // Sorted by id so every batch takes row locks in the same order. Two overlapping batches in opposite order would
  // deadlock and one would be rolled back. The sort is stable, so the last duplicate id in a batch still wins.
  const valid = facts
    .filter((fact): fact is MemoryFactInput => typeof fact?.id === "string" && typeof fact?.statement === "string")
    .sort((left, right) => left.id.localeCompare(right.id))
  if (valid.length === 0) return 0

  await engine.db.transaction(async (tx) => {
    for (const fact of valid) {
      await tx.query(
        `INSERT INTO facts (id, tenant, kind, statement, status, review_state, valid_from, sources)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO UPDATE
           SET tenant = $2, kind = $3, statement = $4, status = $5,
               review_state = $6, valid_from = $7, sources = $8`,
        [
          fact.id,
          engine.tenant,
          fact.kind ?? "summary",
          fact.statement,
          fact.status ?? "active",
          fact.reviewState ?? null,
          fact.validFrom ?? null,
          JSON.stringify(fact.sources ?? []),
        ],
      )
    }
    // Claims and observations commit in the same transaction as the fact projection that shares their identity. The
    // fact upsert above runs first so the foreign-key targets exist.
    await dualWriteSemanticKernel(tx, engine.tenant, valid)
    if (options.provenance !== "manual") {
      await syncFactProvenance(tx, engine.tenant, valid.filter((fact) => !tombstoned(fact)).map((fact) => fact.id))
      await retireProvenance(tx, engine.tenant, {
        memoryIds: valid.filter(tombstoned).map((fact) => fact.id),
        reason: options.retireReason ?? "tombstoned",
      })
    }
  })
  return valid.length
}

type FactRow = {
  readonly id: string
  readonly kind: string
  readonly statement: string
  readonly valid_from: string | null
  readonly created_at: string
  readonly sources: { rawEventId?: string }[] | null
  readonly state: string | null
  readonly state_updated_at: string | null
}

export async function listTasks(engine: Engine, space?: EntrySpaceFilter): Promise<EvoTask[]> {
  const params: unknown[] = [engine.tenant]
  const scoped = space === undefined
    ? ""
    : `AND EXISTS (
          SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
            ) scoped_source
            JOIN entries scoped_entry
              ON scoped_entry.id = scoped_source->>'rawEventId' AND scoped_entry.tenant = f.tenant
           WHERE scoped_entry.deleted = FALSE
             AND ${entrySpacePredicate(
               "scoped_entry",
               `$${params.push(space.collectionIds)}`,
               `$${params.push(space.includesDefault)}`,
             )}
        )
        AND NOT EXISTS (
          SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
            ) outside_source
            LEFT JOIN entries outside_entry
              ON outside_entry.id = outside_source->>'rawEventId' AND outside_entry.tenant = f.tenant
           WHERE outside_entry.id IS NULL OR outside_entry.deleted = TRUE
              OR NOT ${entrySpacePredicate("outside_entry", "$2", "$3")}
        )`
  const result = await engine.db.query<FactRow>(
    `SELECT f.id, f.kind, f.statement, f.valid_from, f.created_at, f.sources,
            ts.state, ts.updated_at AS state_updated_at
      FROM facts f
       LEFT JOIN task_states ts ON ts.fact_id = f.id
      WHERE f.tenant = $1 AND f.kind IN ('task', 'commitment') AND f.status <> 'deleted'
        AND NOT EXISTS (SELECT 1 FROM account_memory_items private_memory
          WHERE private_memory.tenant = f.tenant AND private_memory.fact_id = f.id)
        AND NOT EXISTS (
          SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
            ) source
            JOIN entries entry
              ON entry.id = source->>'rawEventId' AND entry.tenant = f.tenant
           WHERE entry.deleted = TRUE
        ) ${scoped}
      ORDER BY f.created_at DESC`,
    params,
  )
  const now = Date.now()
  return result.rows.map((row) => {
    const state = row.state ?? "open"
    const createdAt = new Date(row.valid_from ?? row.created_at).toISOString()
    const stale = state === "open" && now - new Date(createdAt).getTime() > STALE_AFTER_MS
    return {
      id: row.id,
      kind: row.kind,
      statement: row.statement,
      state,
      createdAt,
      stale,
      sourceRawEventIds: (row.sources ?? []).map((s) => s.rawEventId).filter((x): x is string => typeof x === "string"),
    }
  })
}

export async function setTaskState(engine: Engine, factId: string, state: string): Promise<void> {
  await engine.db.query(
    `INSERT INTO task_states (fact_id, tenant, state, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (fact_id) DO UPDATE SET state = $3, updated_at = now()`,
    [factId, engine.tenant, state],
  )
}

export async function setTaskStateForSpace(
  engine: Engine,
  factId: string,
  state: string,
  space: EntrySpaceFilter,
): Promise<boolean> {
  const result = await engine.db.query<{ readonly fact_id: string }>(
    `INSERT INTO task_states (fact_id, tenant, state, updated_at)
     SELECT f.id, f.tenant, $3, now()
       FROM facts f
      WHERE f.id = $1 AND f.tenant = $2
        AND f.kind IN ('task', 'commitment') AND f.status <> 'deleted'
        AND NOT EXISTS (SELECT 1 FROM account_memory_items private_memory
          WHERE private_memory.tenant = f.tenant AND private_memory.fact_id = f.id)
        AND EXISTS (
          SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
            ) source
            JOIN entries entry
              ON entry.id = source->>'rawEventId' AND entry.tenant = f.tenant
           WHERE entry.deleted = FALSE
             AND ${entrySpacePredicate("entry", "$4", "$5")}
        )
        AND NOT EXISTS (
          SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
            ) source
            LEFT JOIN entries entry
              ON entry.id = source->>'rawEventId' AND entry.tenant = f.tenant
           WHERE entry.id IS NULL OR entry.deleted = TRUE
              OR NOT ${entrySpacePredicate("entry", "$4", "$5")}
        )
     ON CONFLICT (fact_id) DO UPDATE SET state = $3, updated_at = now()
     RETURNING fact_id`,
    [factId, engine.tenant, state, space.collectionIds, space.includesDefault],
  )
  return result.rows.length === 1
}

export async function memoryOverview(engine: Engine, space?: EntrySpaceFilter): Promise<Record<string, unknown>> {
  const params: unknown[] = [engine.tenant]
  const scopedFact = space === undefined
    ? ""
    : `AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
          ) scoped_source
          JOIN entries scoped_entry
            ON scoped_entry.id = scoped_source->>'rawEventId' AND scoped_entry.tenant = f.tenant
         WHERE scoped_entry.deleted = FALSE
           AND ${entrySpacePredicate(
             "scoped_entry",
             `$${params.push(space.collectionIds)}`,
             `$${params.push(space.includesDefault)}`,
           )}
       )
       AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
          ) outside_source
          LEFT JOIN entries outside_entry
            ON outside_entry.id = outside_source->>'rawEventId' AND outside_entry.tenant = f.tenant
         WHERE outside_entry.id IS NULL OR outside_entry.deleted = TRUE
            OR NOT ${entrySpacePredicate("outside_entry", "$2", "$3")}
       )`
  const facts = await engine.db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
       FROM facts f
      WHERE f.tenant = $1 AND f.status <> 'deleted'
        AND NOT EXISTS (SELECT 1 FROM account_memory_items private_memory
          WHERE private_memory.tenant = f.tenant AND private_memory.fact_id = f.id)
        AND NOT EXISTS (
          SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(f.sources) = 'array' THEN f.sources ELSE '[]'::jsonb END
            ) source
            JOIN entries entry
              ON entry.id = source->>'rawEventId' AND entry.tenant = f.tenant
           WHERE entry.deleted = TRUE
        ) ${scopedFact}`,
    params,
  )
  const entryScope = space === undefined
    ? ""
    : `AND ${entrySpacePredicate("entries", "$2", "$3")}`
  const entries = await engine.db.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM entries WHERE tenant = $1 AND deleted = FALSE
      AND source_type <> '${ACCOUNT_MEMORY_SOURCE_TYPE}' ${entryScope}`,
    params,
  )
  return {
    facts: [],
    entities: [],
    relationships: [],
    duplicateGroups: [],
    rawEventCount: Number.parseInt(entries.rows[0]?.count ?? "0", 10),
    pendingReviewCount: 0,
    processedRawEventIds: [],
    factCount: Number.parseInt(facts.rows[0]?.count ?? "0", 10),
  }
}
