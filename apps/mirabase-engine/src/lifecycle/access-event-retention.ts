import { runAcrossAllTenants } from "@mirabase/database"

import { developerApiEnabled } from "../developer-api/config.js"
import type { Engine } from "../engine.js"

export const ACCESS_EVENT_RETENTION_DAYS = 365

const RETENTION_BATCH = 1_000
const RETENTION_MAX_BATCHES = 100

/**
 * Deletes expired access events across tenants. Does nothing when the switch is off: without the developer API there is
 * no retention period for access_events.
 *
 * One transaction per batch; `SKIP LOCKED` lets replicas work on different rows. access_events has no lifecycle write
 * fence, so this takes only row locks and cannot deadlock with tenant deletion (fence, then rows). Each run is capped;
 * the rest waits for the next run.
 */
export async function sweepExpiredAccessEvents(
  engine: Pick<Engine, "db" | "env">,
  input: { readonly signal?: AbortSignal; readonly retentionDays?: number } = {},
): Promise<number> {
  if (!developerApiEnabled(engine.env)) return 0
  const { db } = engine
  const days = input.retentionDays ?? ACCESS_EVENT_RETENTION_DAYS
  let deleted = 0
  for (let batch = 0; batch < RETENTION_MAX_BATCHES; batch += 1) {
    if (input.signal?.aborted === true) break
    const removed = await runAcrossAllTenants("access-events-retention", () =>
      db.transaction(async (tx) => {
        const result = await tx.query<{ readonly id: string }>(
          `WITH expired AS (
             SELECT id FROM access_events
              WHERE created_at < now() - make_interval(days => $1)
              ORDER BY created_at
              LIMIT $2
              FOR UPDATE SKIP LOCKED
           )
           DELETE FROM access_events AS event USING expired
            WHERE event.id = expired.id
           RETURNING event.id`,
          [days, RETENTION_BATCH],
        )
        return result.rows.length
      }))
    deleted += removed
    if (removed < RETENTION_BATCH) break
  }
  return deleted
}
