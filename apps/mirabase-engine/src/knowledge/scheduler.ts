import type { Db } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"

import { developerAccountBlockedSql } from "../developer-api/account-state.js"
import { topicsOnSql } from "./settings.js"

/**
 * Timed scheduling of topics runs: no stage on the write path. Each round (at most once per 10
 * minutes per process) inserts runs for Spaces with changes since their last successful run, at most 50 per round,
 * least recently run first. Concurrent replicas are harmless: the partial unique index allows one unfinished run per
 * Space and kind.
 *
 * A Space is due when it is live, its `topics` setting is not `off`, its tenant is active and its account not blocked,
 * its last run did not fail within the hour, and one of:
 * - its change-feed head (`space_change_heads.seq`) is past the `change_seq` of its last successful run (or it never
 *   ran);
 * - its last successful run left sources without an embedding (`pending_units > 0`) and finished more than 10 minutes
 *   ago: embeddings land after the write's change event, so those sources are picked up without a new change;
 * - its last successful run left topics unnamed (`counts.naming_remaining`, a cost gate or the per-run cap stopped
 *   naming) and finished more than an hour ago;
 * - a forget request taking effect or being undone marked one of its topics for (re)naming after its last successful
 * run. A topic left unnamed by a run has
 *   an `updated_at` no later than that run's end, so this never makes a Space due again by itself;
 * - (0146, topics group facts) a distillation of one of its entries landed after the newest one its last successful
 *   run saw (`counts.distill_mark_ms`, read in the run's snapshot; a run without it compares with its start): facts
 *   land after the write's change event. A distillation whose transaction started before that mark and committed
 *   after the snapshot is missed until the next change (the same window as the dreaming scheduler);
 * - a member fact was closed or withdrawn after its last successful run (`knowledge_topics.stale_at`, set by
 *   `lifecycle/knowledge-erase.ts`; runs never set it, so an undo is not overwritten by the run it would cause);
 * - it still has a topic of the file era (file members from before 0146), so the first run after the upgrade comes
 *   without waiting for a change.
 *
 * Only Spaces written through the developer API have a change head, which is exactly where topics exist.
 */
export const KNOWLEDGE_SCHEDULE_INTERVAL_MS = 10 * 60 * 1000
export const KNOWLEDGE_SCHEDULE_MAX_SPACES = 50
const PENDING_RETRY_MINUTES = 10

export async function scheduleDueTopicRuns(db: Db): Promise<number> {
  const inserted = await runAcrossAllTenants("knowledge-topics-schedule", () =>
    db.query<{ readonly id: string }>(
      `WITH candidates AS (
         SELECT head.tenant, head.space_id, head.seq,
                last.change_seq AS last_seq, last.pending_units, last.finished_at AS last_finished, last.started_at AS last_started,
                to_timestamp((last.counts ->> 'distill_mark_ms')::double precision / 1000) AS distill_mark,
                COALESCE((last.counts ->> 'naming_remaining')::int, 0) AS naming_remaining,
                (SELECT run.created_at FROM knowledge_runs AS run
                  WHERE run.tenant = head.tenant AND run.space_id = head.space_id AND run.kind = 'topics'
                  ORDER BY run.created_at DESC LIMIT 1) AS last_created_at,
                (SELECT run.status = 'failed' AND run.finished_at > now() - interval '1 hour' FROM knowledge_runs AS run
                  WHERE run.tenant = head.tenant AND run.space_id = head.space_id AND run.kind = 'topics'
                  ORDER BY run.created_at DESC LIMIT 1) AS recently_failed
           FROM space_change_heads AS head
           LEFT JOIN LATERAL (
             SELECT run.change_seq, run.pending_units, run.finished_at, run.started_at, run.counts FROM knowledge_runs AS run
              WHERE run.tenant = head.tenant AND run.space_id = head.space_id AND run.kind = 'topics' AND run.status = 'succeeded'
              ORDER BY run.finished_at DESC, run.id DESC LIMIT 1
           ) AS last ON TRUE
       ), due AS (
         SELECT candidates.tenant, candidates.space_id, candidates.last_created_at
           FROM candidates
           JOIN collections AS space ON space.tenant = candidates.tenant AND space.id = candidates.space_id
                                    AND space.deleted = FALSE AND space.state = 'active'
          WHERE ${topicsOnSql("candidates.tenant", "candidates.space_id")}
            AND NOT EXISTS (SELECT 1 FROM tenant_lifecycle_state AS state WHERE state.tenant = candidates.tenant AND state.state <> 'active')
            AND NOT ${developerAccountBlockedSql("candidates.tenant")}
            AND candidates.recently_failed IS NOT TRUE
            AND (candidates.last_seq IS NULL OR candidates.seq > candidates.last_seq
                 OR (candidates.pending_units > 0 AND candidates.last_finished < now() - make_interval(mins => $2))
                 OR (candidates.naming_remaining > 0 AND candidates.last_finished < now() - interval '1 hour')
                 OR EXISTS (SELECT 1 FROM knowledge_topics AS marked
                             WHERE marked.tenant = candidates.tenant AND marked.space_id = candidates.space_id
                               AND marked.retired_at IS NULL AND marked.label_key IS NULL AND (marked.label IS NULL OR marked.label_source = 'model')
                               AND marked.updated_at > candidates.last_finished)
                 OR EXISTS (SELECT 1 FROM knowledge_topics AS stale
                             WHERE stale.tenant = candidates.tenant AND stale.space_id = candidates.space_id
                               AND stale.retired_at IS NULL AND stale.stale_at > candidates.last_finished)
                 OR EXISTS (SELECT 1 FROM knowledge_topics AS old
                             WHERE old.tenant = candidates.tenant AND old.space_id = candidates.space_id AND old.retired_at IS NULL
                               AND EXISTS (SELECT 1 FROM knowledge_topic_members AS member
                                            WHERE member.tenant = old.tenant AND member.topic_id = old.id))
                 OR EXISTS (SELECT 1 FROM entry_distillations AS ledger
                              JOIN entries AS e ON e.tenant = ledger.tenant AND e.id = ledger.entry_id
                             WHERE e.tenant = candidates.tenant AND e.collection_id = candidates.space_id AND e.deleted = FALSE
                               AND ledger.distilled_at > COALESCE(candidates.distill_mark, candidates.last_started, candidates.last_finished)))
          ORDER BY candidates.last_created_at NULLS FIRST, candidates.tenant, candidates.space_id
          LIMIT $1
       )
       INSERT INTO knowledge_runs (tenant, id, space_id, kind, trigger)
       SELECT due.tenant, 'kr_' || substr(md5(random()::text || clock_timestamp()::text || due.space_id), 1, 16),
              due.space_id, 'topics', 'schedule'
         FROM due
       ON CONFLICT (tenant, space_id, kind) WHERE status IN ('queued', 'running') DO NOTHING
       RETURNING id`,
      [KNOWLEDGE_SCHEDULE_MAX_SPACES, PENDING_RETRY_MINUTES],
    ))
  return inserted.rows.length
}
