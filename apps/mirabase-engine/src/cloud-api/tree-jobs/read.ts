import type { Queryable } from "@mirabase/database"

import { readTenantQueueState } from "../../jobs/queue-estimate.js"
import { utcTimestampText } from "../../lifecycle/llm-usage-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { authContentNarrowed, spaceAccessMode, spaceAccessPredicate, spaceOwnerExpression } from "../../access/space-access.js"
import { TreeJobResultSchema, type TreeJobKind, type TreeJobResult } from "../../tree-jobs/store.js"

/** Job id prefix; `GET /v2/jobs/{id}` dispatches on it. */
export const TREE_JOB_ID_PREFIX = "tjb_"

export function isTreeJobId(jobId: string): boolean {
  return jobId.startsWith(TREE_JOB_ID_PREFIX)
}

const STAGES: Readonly<Record<TreeJobKind, string>> = {
  move: "tree.move",
  delete: "tree.delete",
  restore: "tree.restore",
  copy: "tree.copy",
  merge: "branch.merge",
  export: "space.export",
  import: "space.import",
}

type TreeJobReadRow = {
  readonly id: string
  readonly space_id: string
  readonly kind: TreeJobKind
  readonly status: "queued" | "running" | "succeeded" | "failed"
  readonly done_count: number
  readonly total_count: number | null
  readonly result: unknown
  readonly error_code: string | null
  readonly error_field: string | null
  readonly created_at: string
  readonly updated_at: string
  readonly artifact_size_bytes: string | null
  readonly artifact_sha256: string | null
  readonly artifact_expires_at: string | null
}

/**
 * The artifact of an export. The object reference never appears in a response. After expiry or invalidation the size
 * and digest are still reported and download returns 410.
 */
export type DeveloperArchive = {
  readonly size_bytes: number
  readonly sha256: string
  readonly media_type: "application/x-tar"
  readonly expires_at: string
}

export type DeveloperTreeJob = {
  readonly id: string
  readonly kind: "tree"
  readonly status: TreeJobReadRow["status"]
  readonly stage: string
  readonly space_id: string
  readonly progress: { readonly done: number; readonly total?: number }
  readonly result?: TreeJobResult & { readonly archive?: DeveloperArchive }
  readonly error?: { readonly code: string; readonly message: string; readonly field?: string }
  /**
   * Import only: how many files with a new version were put on the processing queue, and roughly how long this
   * account's queue will take at the current rate (`jobs/queue-estimate.ts`).
   */
  readonly queue?: { readonly queued_items: number; readonly eta_seconds?: number; readonly paused?: true }
  readonly created_at: string
  readonly updated_at: string
}

/**
 * A job is visible to the initiating principal and the Space owner, provided the Space is visible to the caller
 * (including key narrowing); everything else is the same 404 as a missing job. Only the error code and field are stored
 * and the message is generated from the code, so job errors never contain user text.
 */
export async function readTreeJob(queryable: Queryable, auth: AuthContext, jobId: string): Promise<DeveloperTreeJob | undefined> {
  const rows = await queryable.query<TreeJobReadRow>(
    `SELECT j.id, j.space_id, j.kind, j.status, j.done_count, j.total_count, j.result, j.error_code, j.error_field,
            ${utcTimestampText("j.created_at")} AS created_at, ${utcTimestampText("j.updated_at")} AS updated_at,
            j.artifact_size_bytes::text AS artifact_size_bytes, j.artifact_sha256,
            ${utcTimestampText("j.artifact_expires_at")} AS artifact_expires_at
       FROM tree_jobs AS j
       JOIN collections AS s ON s.tenant = j.tenant AND s.id = j.space_id
      WHERE j.id = $1 AND j.tenant = $2
        AND (j.principal_id = $3 OR ${spaceOwnerExpression("s")} = $3)
        AND s.deleted = FALSE AND ${spaceAccessPredicate("s", "$3", spaceAccessMode(auth))}`,
    [jobId, auth.tenant_id, auth.principal_id],
  )
  const row = rows.rows[0]
  if (row === undefined) return undefined
  const parsed = row.result === null ? undefined : TreeJobResultSchema.parse(row.result)
  const archive: DeveloperArchive | undefined = row.artifact_size_bytes === null || row.artifact_sha256 === null || row.artifact_expires_at === null
    ? undefined
    : { size_bytes: Number(row.artifact_size_bytes), sha256: row.artifact_sha256, media_type: "application/x-tar", expires_at: row.artifact_expires_at }
  const result = archive === undefined ? parsed : { ...parsed, archive }
  const queue = row.kind === "import" && parsed !== undefined ? await importQueue(queryable, auth, parsed) : undefined
  return {
    id: row.id,
    kind: "tree" as const,
    status: row.status,
    stage: STAGES[row.kind],
    space_id: row.space_id,
    progress: { done: row.done_count, ...(row.total_count === null ? {} : { total: row.total_count }) },
    ...(result === undefined ? {} : { result }),
    ...(row.error_code === null ? {} : {
      error: {
        code: row.error_code,
        message: `the job stopped with ${row.error_code}`,
        ...(row.error_field === null ? {} : { field: row.error_field }),
      },
    }),
    ...(queue === undefined ? {} : { queue }),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

/**
 * A narrowed credential (limited to some Spaces, or with a metadata scope) gets only the count queued by this job: the
 * account queue's ETA and paused state describe other Spaces.
 */
async function importQueue(queryable: Queryable, auth: AuthContext, result: TreeJobResult): Promise<DeveloperTreeJob["queue"]> {
  const queued = (result.created ?? 0) + (result.updated ?? 0)
  if (queued === 0 || authContentNarrowed(auth)) return { queued_items: queued }
  const state = await readTenantQueueState(queryable, auth.tenant_id).catch(() => undefined)
  return {
    queued_items: queued,
    ...(state?.eta_seconds === undefined ? {} : { eta_seconds: state.eta_seconds }),
    ...(state?.paused === true ? { paused: true as const } : {}),
  }
}
