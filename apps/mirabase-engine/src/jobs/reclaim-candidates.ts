import type { Transaction } from "@mirabase/database"

type CandidateRow = Record<string, unknown> & {
  readonly id: string
  readonly expired_at: string
  readonly skipped_resource: "entry" | "projection" | null
  readonly job_locked: boolean
}

/**
 * Excludes busy resources with SKIP LOCKED first, then locks the job. The scan window advances by an exact database
 * timestamp cursor, so busy resources do not use up the 100 reclaim slots. Each window scans at most the remaining
 * slots, which avoids locking the whole expired queue early.
 */
export async function lockExpiredReclaimCandidates(tx: Transaction, tenants: readonly string[]) {
  const jobs: Record<string, unknown>[] = []
  const skipped = { entry: 0, projection: 0 }
  let cursor: { expiredAt: string; id: string } | undefined
  while (jobs.length < 100) {
    const limit = 100 - jobs.length
    const result = await tx.query<CandidateRow>(
      `WITH candidates AS MATERIALIZED (
         SELECT id, entry_id, version_id, tenant, stage, attempts, lease_token, lease_expires_at,
                cancel_requested_at IS NOT NULL AS cancel_requested
           FROM jobs
          WHERE status = 'running' AND tenant = ANY($1::text[])
            AND lease_token IS NOT NULL AND lease_expires_at <= now()
            AND ($2::timestamptz IS NULL OR (lease_expires_at, id) > ($2::timestamptz, $3::text))
          ORDER BY lease_expires_at, id LIMIT $4
       ), available AS MATERIALIZED (
         SELECT c.*, CASE
           WHEN c.cancel_requested THEN NULL
           WHEN c.stage IN ('parse', 'index', 'publish', 'cleanup', 'purge')
             AND EXISTS (SELECT 1 FROM entries WHERE id = c.entry_id)
             AND NOT EXISTS (SELECT 1 FROM entries WHERE id = c.entry_id FOR NO KEY UPDATE SKIP LOCKED)
             THEN 'entry'
           WHEN c.stage = 'projection'
             AND EXISTS (SELECT 1 FROM search_projection_outbox WHERE work_id = c.version_id)
             AND NOT EXISTS (SELECT 1 FROM search_projection_outbox WHERE work_id = c.version_id FOR UPDATE SKIP LOCKED)
             THEN 'projection'
           ELSE NULL END AS skipped_resource
           FROM candidates c
       ), locked AS MATERIALIZED (
         SELECT j.id, j.attempts, j.cancel_requested_at IS NOT NULL AS cancel_requested
           FROM jobs j JOIN available a ON a.id = j.id
          WHERE a.skipped_resource IS NULL AND j.status = 'running'
            AND j.lease_token = a.lease_token AND j.lease_expires_at <= now()
          ORDER BY j.lease_expires_at, j.id
          FOR UPDATE OF j SKIP LOCKED
       )
       SELECT a.id, a.entry_id, a.version_id, a.tenant, a.stage,
              COALESCE(l.attempts, a.attempts) AS attempts, a.lease_token,
              COALESCE(l.cancel_requested, a.cancel_requested) AS cancel_requested,
              a.lease_expires_at::text AS expired_at, a.skipped_resource, l.id IS NOT NULL AS job_locked
         FROM available a LEFT JOIN locked l ON l.id = a.id
        ORDER BY a.lease_expires_at, a.id`,
      [tenants, cursor?.expiredAt ?? null, cursor?.id ?? null, limit],
    )
    for (const row of result.rows) {
      const { expired_at, skipped_resource, job_locked, ...job } = row
      cursor = { expiredAt: expired_at, id: row.id }
      if (skipped_resource !== null) skipped[skipped_resource] += 1
      else if (job_locked) jobs.push(job)
    }
    if (result.rows.length < limit) break
  }
  return { jobs, skipped }
}
