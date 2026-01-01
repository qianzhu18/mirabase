import type { Db } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { developerAccountBlockedSql } from "../developer-api/account-state.js"
import { entryCellSql } from "./cells.js"
import { resumeSeedSql } from "./runs-store.js"

/**
 * Timed scheduling: each round the runner schedules timed runs before claiming. A process schedules at most once per 10
 * minutes. Concurrent replicas are harmless: an insert that hits the partial unique index (one unfinished run per cell)
 * does nothing.
 *
 * A cell is due (at most 100 per round, least recently run first) when its Space is live, its setting is not `off`, and
 * one of these holds:
 * - It has never run.
 * - The last successful run reached its limit and left a cursor; the watermark is ignored and verification resumes (see
 *   `resumeSeedSql`).
 * - The cell has ledger rows distilled after the watermark of the last successful run (`fact_watermark`), and either at
 *   least 50 new facts or a last run more than 24 hours ago.
 * A cell whose last run failed is not rescheduled within an hour, so a failing cell does not occupy a runner every 10
 * minutes. All times are compared in SQL. An inserted run resumes from the cursor of the last successful run, as a
 * manual trigger does.
 *
 * Cells derive from `entries.memory_scope`: one project cell, and `agent:<principal id>` cells whose principal exists
 * in the tenant. The scan runs only on deployments with both switches on, so `entry_distillations` gets no index for
 * it.
 *
 * Two scans. `full` groups the whole distillation ledger by cell and runs several subqueries per cell, which is
 * expensive on a large ledger; it runs at process start and every 6 hours as a safety net. A full scan that fills 100
 * cells has backlog, and the next scheduling is a full scan again. Otherwise `recent` runs every 10 minutes over two
 * kinds of candidate cells: those with a distillation in the last 30 minutes and those with a run in the last 26 hours.
 * A cell becomes due only after a new distillation or a run, so `recent` misses cells only when the process was down
 * through the window, and `full` catches those. `recent` still reads `distilled_at` of the ledger sequentially (no
 * index), but grouping, joins and per-cell subqueries touch only candidate cells.
 */
export type DreamScheduleScan = "full" | "recent"
export const DREAM_SCHEDULE_FULL_SCAN_INTERVAL_MS = 6 * 60 * 60 * 1000
/**
 * The two windows of `recent`: 3 scheduling periods for new distillations, and 24 hours plus a 2-hour margin for runs.
 */
const RECENT_LEDGER_MINUTES = 30

export const DREAM_SCHEDULE_INTERVAL_MS = 10 * 60 * 1000
export const DREAM_SCHEDULE_MAX_CELLS = 100
export const DREAM_SCHEDULE_NEW_FACTS = 50
export const DREAM_SCHEDULE_IDLE_HOURS = 24
const RECENT_RUN_HOURS = DREAM_SCHEDULE_IDLE_HOURS + 2

/**
 * Schedules one round and returns the number of runs inserted. Cross-tenant by nature: it asks which cells of which
 * tenants are due.
 */
export async function scheduleDueDreams(db: Db, scan: DreamScheduleScan = "full"): Promise<number> {
  const inserted = await runAcrossAllTenants("memory-dreams-schedule", () =>
    db.query<{ readonly id: string }>(
      `WITH cells AS (
         SELECT e.tenant, e.collection_id AS space_id, ${entryCellSql("e")} AS cell
           FROM entry_distillations AS ledger
           JOIN entries AS e ON e.tenant = ledger.tenant AND e.id = ledger.entry_id
          WHERE e.deleted = FALSE AND e.collection_id IS NOT NULL AND e.source_type <> 'agent_profile'
            AND (e.memory_scope IS NULL OR e.memory_scope = 'project' OR left(e.memory_scope, 6) = 'agent:')
            AND ($4::boolean OR ledger.distilled_at > now() - make_interval(mins => $5))
          GROUP BY 1, 2, 3
         UNION
         SELECT run.tenant, run.space_id, run.cell
           FROM memory_dream_runs AS run
          WHERE NOT $4::boolean AND COALESCE(run.finished_at, run.created_at) > now() - make_interval(hours => $6)
            AND EXISTS (SELECT 1 FROM entry_distillations AS ledger JOIN entries AS e ON e.tenant = ledger.tenant AND e.id = ledger.entry_id
                         WHERE e.tenant = run.tenant AND e.collection_id = run.space_id AND ${entryCellSql("e")} = run.cell
                           AND e.deleted = FALSE AND e.source_type <> 'agent_profile')
       ), last AS (
         SELECT cells.*,
                (SELECT run.fact_watermark FROM memory_dream_runs AS run
                  WHERE run.tenant = cells.tenant AND run.space_id = cells.space_id AND run.cell = cells.cell
                    AND run.status = 'succeeded' AND run.fact_watermark IS NOT NULL
                  ORDER BY run.finished_at DESC LIMIT 1) AS watermark,
                (SELECT run.created_at FROM memory_dream_runs AS run
                  WHERE run.tenant = cells.tenant AND run.space_id = cells.space_id AND run.cell = cells.cell
                  ORDER BY run.created_at DESC LIMIT 1) AS last_created_at,
                (SELECT run.status = 'failed' AND run.finished_at > now() - interval '1 hour' FROM memory_dream_runs AS run
                  WHERE run.tenant = cells.tenant AND run.space_id = cells.space_id AND run.cell = cells.cell
                  ORDER BY run.created_at DESC LIMIT 1) AS recently_failed,
                resume.cursor AS resume_cursor, resume.fact_watermark AS resume_watermark
           FROM cells
           LEFT JOIN LATERAL (${resumeSeedSql("cells.tenant", "cells.space_id", "cells.cell")}) AS resume ON TRUE
       ), due AS (
         SELECT last.tenant, last.space_id, last.cell, last.last_created_at, last.resume_cursor, last.resume_watermark
           FROM last
           JOIN collections AS space ON space.tenant = last.tenant AND space.id = last.space_id
                                    AND space.deleted = FALSE AND space.state = 'active'
          WHERE NOT EXISTS (SELECT 1 FROM memory_dream_settings AS settings
                             WHERE settings.tenant = last.tenant AND settings.space_id = last.space_id AND settings.mode = 'off')
            AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = last.tenant AND state.state <> 'active')
            AND NOT ${developerAccountBlockedSql("last.tenant")}
            AND (last.cell = 'project' OR EXISTS (
                  SELECT 1 FROM principals AS agent WHERE agent.tenant = last.tenant AND 'agent:' || agent.id = last.cell))
            AND last.recently_failed IS NOT TRUE
            AND (
              last.last_created_at IS NULL
              OR last.resume_cursor IS NOT NULL
              OR (
                EXISTS (SELECT 1 FROM entry_distillations AS ledger JOIN entries AS e ON e.tenant = ledger.tenant AND e.id = ledger.entry_id
                         WHERE e.tenant = last.tenant AND e.collection_id = last.space_id AND ${entryCellSql("e")} = last.cell
                           AND e.deleted = FALSE AND e.source_type <> 'agent_profile'
                           AND ledger.distilled_at > COALESCE(last.watermark, '-infinity'::timestamptz))
                AND (
                  last.last_created_at < now() - make_interval(hours => $2)
                  OR (SELECT COALESCE(sum(cardinality(ledger.fact_ids)), 0) FROM entry_distillations AS ledger
                        JOIN entries AS e ON e.tenant = ledger.tenant AND e.id = ledger.entry_id
                       WHERE e.tenant = last.tenant AND e.collection_id = last.space_id AND ${entryCellSql("e")} = last.cell
                         AND e.deleted = FALSE AND e.source_type <> 'agent_profile'
                         AND ledger.distilled_at > COALESCE(last.watermark, '-infinity'::timestamptz)) >= $3
                )
              )
            )
          ORDER BY last.last_created_at NULLS FIRST, last.tenant, last.space_id, last.cell
          LIMIT $1
       )
       INSERT INTO memory_dream_runs (tenant, id, space_id, cell, trigger, cursor, fact_watermark)
       SELECT due.tenant, 'drm_' || substr(md5(random()::text || clock_timestamp()::text || due.space_id || due.cell), 1, 16),
              due.space_id, due.cell, 'schedule', due.resume_cursor, due.resume_watermark
         FROM due
       ON CONFLICT (tenant, space_id, cell) WHERE status IN ('queued', 'running') DO NOTHING
       RETURNING id`,
      [DREAM_SCHEDULE_MAX_CELLS, DREAM_SCHEDULE_IDLE_HOURS, DREAM_SCHEDULE_NEW_FACTS, scan === "full", RECENT_LEDGER_MINUTES, RECENT_RUN_HOURS],
    ))
  return inserted.rows.length
}
