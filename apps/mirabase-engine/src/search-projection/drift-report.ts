import type { Queryable } from "@mirabase/database"
import { newId } from "../ids.js"
import { log } from "../observability/logger.js"
import { projectionDrift } from "../observability/metric-defs.js"
import type { ProjectionDrift } from "./reconciliation.js"

export type ProjectionCollection = "chunk" | "centroid"

/**
 * Records the drift observed for one collection in one reconciliation round: counters, a warning log and a persisted
 * snapshot.
 *
 * The warning is logged only when drift is non-zero. The snapshot is written for a zero-drift round too, because the
 * cutover check reads the latest round.
 */
export async function reportProjectionDrift(
  db: Queryable,
  input: {
    readonly tenant: string
    readonly collection: ProjectionCollection
    readonly drift: ProjectionDrift
  },
): Promise<void> {
  const { tenant, collection, drift } = input
  const affectedEntries = drift.affected.size

  for (const [kind, count] of [
    ["missing", drift.missing],
    ["stale", drift.stale],
    ["orphan", drift.orphan],
  ] as const) {
    if (count > 0) projectionDrift.inc({ collection, kind }, count)
  }

  const total = drift.missing + drift.stale + drift.orphan
  if (total > 0) {
    log.warn("projection.drift_detected", {
      tenant,
      collection,
      missing: drift.missing,
      stale: drift.stale,
      orphan: drift.orphan,
      affected_entries: affectedEntries,
    })
  }

  await db.query(
    `INSERT INTO search_projection_drift_snapshots (
       id, tenant, collection, missing_count, stale_count, orphan_count, affected_entries
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [newId("drf"), tenant, collection, drift.missing, drift.stale, drift.orphan, affectedEntries],
  )
}
