import type { Queryable } from "@mirabase/database"

import { DISTILLED_FACT_ID_PREFIX } from "../consolidation/entry-distillation.js"
import { log } from "../observability/logger.js"

/**
 * D3 served counts: each time a distilled fact is actually delivered to a requester, `memory_served` is incremented.
 *
 * Recorded only at the `/v2` exits (retrieval search, context and answer, and `GET /v2/memories/{id}`) and only when
 * dreaming is on; the `/v1` read path gains no write. Lists, `MEMORY.md` and `RECENT.md` do not record: they are index
 * views, not delivery. Served feeds dormancy only.
 *
 * One statement outside the request transaction; a failure is only logged (best-effort, like `recordAccessEvent`). Ids
 * are deduplicated and sorted ascending, so two writes over the same ids take row locks in the same order and cannot
 * deadlock. At most `MAX_SERVED_PER_WRITE` ids per write.
 */
export const MAX_SERVED_PER_WRITE = 100

export function servedBatch(factIds: Iterable<string>): readonly string[] {
  return [...new Set([...factIds].filter((id) => id.startsWith(DISTILLED_FACT_ID_PREFIX)))]
    .toSorted()
    .slice(0, MAX_SERVED_PER_WRITE)
}

/**
 * Records served facts. `db` must carry the requester's tenant scope. Facts that no longer exist or whose source entry
 * is in no Space are skipped (the foreign key needs a Space); an existing row is incremented. Returns the number of
 * rows written, for tests.
 */
export async function recordServedFacts(db: Queryable, tenant: string, factIds: Iterable<string>): Promise<number> {
  const batch = servedBatch(factIds)
  if (batch.length === 0) return 0
  const result = await db.query<{ readonly fact_id: string }>(
    `INSERT INTO memory_served AS served (tenant, fact_id, space_id)
     SELECT f.tenant, f.id, e.collection_id
       FROM unnest($2::text[]) AS requested(id)
       JOIN facts f ON f.tenant = $1 AND f.id = requested.id
       JOIN entries e ON e.tenant = f.tenant AND e.id = split_part(f.id, ':', 2)
      WHERE e.collection_id IS NOT NULL
      ORDER BY f.id
     ON CONFLICT (tenant, fact_id) DO UPDATE
       SET served_count = served.served_count + 1, last_served_at = now(), space_id = EXCLUDED.space_id
     RETURNING served.fact_id`,
    [tenant, batch],
  )
  return result.rows.length
}

/** Variant for the exits: swallows errors and logs only the error code and count, never user text or ids. */
export async function recordServedBestEffort(db: Queryable, tenant: string, factIds: Iterable<string>): Promise<void> {
  try {
    await recordServedFacts(db, tenant, factIds)
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "unknown"
    log.warn("memory_served.failed", { code })
  }
}
