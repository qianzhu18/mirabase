import { runAcrossAllTenants } from "@mirabase/database"

import {
  RECLAIM_MINUTES,
  claimOperatorNotice,
  markOperatorNoticeSent,
  pruneOperatorNotices,
  releaseOperatorNotice,
  sendOperatorNotice,
  type OperatorNoticeOutcome,
  type OperatorNotifier,
} from "../costs/operator-notifier.js"
import type { Db } from "../db/db.js"
import { log } from "../observability/logger.js"

/**
 * Hourly operator alarm digest (`ops.alarm_digest`), at most one per hour. The watchdog calls it after every scan
 * (`watchdog.ts`).
 *
 * It collects two kinds of problems:
 * - Dead jobs (`jobs.status = 'dead'` with a reason, migration 0123) from the last 25 hours, including purges that
 *   failed for good (`purge_retries_exhausted`). Each job is reported once.
 * - Stuck tenant deletions: still `deleting` after 3 or more attempts or more than 1 hour. Each tenant is reported once
 *   a day.
 *
 * Deduplication lives in `operator_notifications` (migration 0134). A replica first claims the hour
 * (`hour:<UTC hour>`), then each problem (`dead:<job>`, `deletion:<tenant>:<date>`); only claimed problems go into the
 * digest. If sending fails, the hour and its problems are released for the next round. An hour without new problems is
 * still recorded and nothing is sent.
 *
 * Without a channel (`notifier` is undefined) no statement is issued.
 */
export const ALARM_DIGEST_KIND = "ops.alarm_digest" as const

/** Wait two minutes past the hour so jobs marked dead at the end of the previous hour have committed. */
const DIGEST_LAG_MS = 120_000
const DEAD_LOOKBACK_HOURS = 25
const DEAD_LIMIT = 200
const DELETION_LIMIT = 100
/** Maximum problems listed in one digest; the rest are only counted. */
const LISTED = 50

type DeadRow = {
  readonly id: string
  readonly tenant: string
  readonly stage: string
  readonly entry_id: string
  readonly dead_reason: string
  readonly updated_at: Date
}

type DeletionRow = {
  readonly tenant: string
  readonly attempts: number | null
  readonly since: Date
  readonly last_error: string | null
}

export type AlarmDigestOutcome = OperatorNoticeOutcome | "nothing"

/** Returns the UTC hour a digest covers, such as `2026-11-22T10`. */
export function digestHour(now: Date): string {
  return new Date(now.getTime() - DIGEST_LAG_MS).toISOString().slice(0, 13)
}

// `(status = 'failed' OR …)` is the predicate of `jobs_attention_ix`; it is spelled out so the planner can use that
// partial index.
// Jobs already reported, or just claimed by another replica, are excluded inside the query. Filtering after the LIMIT
// would starve every job beyond the first page.
const NOT_YET_REPORTED = `
   AND NOT EXISTS (SELECT 1 FROM operator_notifications n
                    WHERE n.kind = '${ALARM_DIGEST_KIND}' AND n.dedupe_key = 'dead:' || jobs.id
                      AND (n.sent_at IS NOT NULL OR n.claimed_at > now() - make_interval(mins => $2)))`

const DEAD_SQL = `
SELECT id, tenant, stage, entry_id, dead_reason, updated_at FROM jobs
 WHERE (status = 'failed' OR (status = 'dead' AND dead_reason IS NOT NULL))
   AND status = 'dead' AND updated_at > now() - make_interval(hours => $1)${NOT_YET_REPORTED}
 ORDER BY updated_at, id
 LIMIT $3`

/** Counts the dead jobs in the window that are not reported yet. Uses the same partial index. */
const DEAD_COUNT_SQL = `
SELECT count(*)::int AS total FROM jobs
 WHERE (status = 'failed' OR (status = 'dead' AND dead_reason IS NOT NULL))
   AND status = 'dead' AND updated_at > now() - make_interval(hours => $1)${NOT_YET_REPORTED}`

const DELETIONS_SQL = `
SELECT tenant, deletion_attempts AS attempts, COALESCE(deletion_requested_at, updated_at) AS since,
       deletion_last_error AS last_error
  FROM tenant_lifecycle_state
 WHERE state = 'deleting'
   AND (COALESCE(deletion_attempts, 0) >= 3 OR COALESCE(deletion_requested_at, updated_at) < now() - interval '1 hour')
 ORDER BY since, tenant
 LIMIT $1`

/**
 * Returns whether this hour is already sent or claimed by a replica that is sending it. A claim older than
 * `RECLAIM_MINUTES` that was never sent does not count.
 */
async function hourHandled(db: Db, hour: string): Promise<boolean> {
  const rows = await db.query(
    `SELECT 1 FROM operator_notifications WHERE kind = $1 AND dedupe_key = $2
        AND (sent_at IS NOT NULL OR claimed_at > now() - make_interval(mins => $3))`,
    [ALARM_DIGEST_KIND, `hour:${hour}`, RECLAIM_MINUTES],
  )
  return rows.rows.length > 0
}

export async function runAlarmDigest(db: Db, notifier: OperatorNotifier | undefined, now: Date = new Date()): Promise<AlarmDigestOutcome> {
  if (notifier === undefined) return "no_channel"
  if (notifier.kinds !== undefined && !notifier.kinds.has(ALARM_DIGEST_KIND)) return "disabled"
  const hour = digestHour(now)
  if (await hourHandled(db, hour)) return "duplicate"
  const { dead, deadTotal, deletions } = await runAcrossAllTenants("ops-alarm-digest", async () => {
    const fetched = (await db.query<DeadRow>(DEAD_SQL, [DEAD_LOOKBACK_HOURS, RECLAIM_MINUTES, DEAD_LIMIT])).rows
    return {
      dead: fetched,
      deadTotal: fetched.length < DEAD_LIMIT ? fetched.length
        : (await db.query<{ readonly total: number }>(DEAD_COUNT_SQL, [DEAD_LOOKBACK_HOURS, RECLAIM_MINUTES])).rows[0]?.total ?? fetched.length,
      deletions: (await db.query<DeletionRow>(DELETIONS_SQL, [DELETION_LIMIT])).rows,
    }
  })
  const hourClaim = await claimOperatorNotice(db, ALARM_DIGEST_KIND, `hour:${hour}`)
  if (hourClaim === undefined) return "duplicate"
  const claimed: (readonly [key: string, claim: string])[] = [[`hour:${hour}`, hourClaim]]
  const newDead: DeadRow[] = []
  for (const row of dead) {
    const key = `dead:${row.id}`
    const claim = await claimOperatorNotice(db, ALARM_DIGEST_KIND, key)
    if (claim !== undefined) {
      claimed.push([key, claim])
      newDead.push(row)
    }
  }
  const day = now.toISOString().slice(0, 10)
  const newDeletions: DeletionRow[] = []
  for (const row of deletions) {
    const key = `deletion:${row.tenant}:${day}`
    const claim = await claimOperatorNotice(db, ALARM_DIGEST_KIND, key)
    if (claim !== undefined) {
      claimed.push([key, claim])
      newDeletions.push(row)
    }
  }
  await pruneOperatorNotices(db).catch((error: unknown) => log.warn("operator_notify.prune_failed", undefined, error))
  const markSent = async (): Promise<void> => {
    for (const [key] of claimed) await markOperatorNoticeSent(db, ALARM_DIGEST_KIND, key)
  }
  if (newDead.length === 0 && newDeletions.length === 0) {
    await markSent()
    return "nothing"
  }
  // Each channel claims its own delivery (`send:<hour>`, `sendOperatorNotice`), so a failed channel is retried alone
  // and a delivered one is not sent again.
  const unlisted = Math.max(0, deadTotal - dead.length)
  try {
    const outcome = await sendOperatorNotice(db, notifier, ALARM_DIGEST_KIND, `send:${hour}`, digestNotice(hour, newDead, newDeletions, unlisted))
    await markSent()
    return outcome
  } catch (error) {
    for (const [key, claim] of claimed) {
      await releaseOperatorNotice(db, ALARM_DIGEST_KIND, key, claim).catch((releaseError: unknown) => {
        log.error("operator_notify.release_failed", { kind: ALARM_DIGEST_KIND }, releaseError)
      })
    }
    throw error
  }
}

function digestNotice(hour: string, dead: readonly DeadRow[], deletions: readonly DeletionRow[], unlisted = 0) {
  const purges = dead.filter((row) => row.dead_reason === "purge_retries_exhausted").length
  const lines: string[] = [
    `Digest for the hour from ${hour}:00 UTC. Not in an earlier digest: ${String(dead.length)} dead-lettered jobs `
      + `(${String(purges)} permanent deletions), ${String(deletions.length)} stuck account deletions.`,
    ...(unlisted === 0 ? [] : [
      `${String(unlisted)} more dead-lettered jobs are not in this digest. The next digests list up to ${String(DEAD_LIMIT)} each, `
        + `while the jobs are less than ${String(DEAD_LOOKBACK_HOURS)} hours old. The operator queue page lists all of them.`,
    ]),
    "",
  ]
  if (dead.length > 0) {
    lines.push("Dead-lettered jobs. Retry each after fixing the cause: POST /v2/operator/queue/jobs/{job_id}/retry.")
    for (const row of dead.slice(0, LISTED)) {
      lines.push(`- job ${row.id}: stage ${row.stage}, reason ${row.dead_reason}, tenant ${row.tenant}, entry ${row.entry_id}`)
    }
    if (dead.length > LISTED) lines.push(`- and ${String(dead.length - LISTED)} more`)
    if (purges > 0) lines.push("A failed permanent deletion may leave the original in storage until it is retried.")
    lines.push("")
  }
  if (deletions.length > 0) {
    lines.push("Account deletions still running after 1 hour or 3 attempts. Check the tenant_deletion.failed log lines.")
    for (const row of deletions.slice(0, LISTED)) {
      lines.push(`- tenant ${row.tenant}: since ${row.since.toISOString()}, attempts ${String(row.attempts ?? 0)}`
        + `${row.last_error === null ? "" : `, last error ${row.last_error.slice(0, 64)}`}`)
    }
    if (deletions.length > LISTED) lines.push(`- and ${String(deletions.length - LISTED)} more`)
    lines.push("")
  }
  lines.push(
    `Summary for the hour from UTC ${hour}:00. New since the previous digest: ${String(dead.length)} dead-lettered jobs (${String(purges)} of them purges), `
      + `${String(deletions.length)} stuck account deletions`
      + `${unlisted === 0 ? "" : `; ${String(unlisted)} more dead-lettered jobs are not in this message, later digests list at most ${String(DEAD_LIMIT)} each (from the last ${String(DEAD_LOOKBACK_HOURS)} hours)`}. `
      + "Details are above; retry jobs on the operator queue page, and for deletions see the tenant_deletion.failed log lines.",
  )
  return {
    subject: `Alarm digest ${hour}:00 UTC: ${String(dead.length)} dead-lettered jobs, ${String(deletions.length)} stuck deletions`,
    text: lines.join("\n"),
    data: {
      hour,
      dead_letters: dead.slice(0, LISTED).map((row) => ({
        job_id: row.id, stage: row.stage, reason: row.dead_reason, tenant_id: row.tenant, entry_id: row.entry_id,
        at: row.updated_at.toISOString(),
      })),
      dead_letter_count: dead.length,
      dead_letters_not_listed: unlisted,
      stuck_deletions: deletions.slice(0, LISTED).map((row) => ({
        tenant_id: row.tenant, since: row.since.toISOString(), attempts: row.attempts ?? 0,
      })),
      stuck_deletion_count: deletions.length,
    },
  }
}
