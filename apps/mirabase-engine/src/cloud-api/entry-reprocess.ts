// Reprocessing an entry from its stored original. Shared by the `/v1` reprocess route and `/v2`
// (`entry-commands.ts`).
import { queuedJobId, type ActiveJob } from "../entries/entry-retry.js"
import type { Transaction } from "@mirabase/database"
import { assertEmbedderReadyForEntry } from "../entries/embedding-gate.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { reprocessEntry } from "../processing/reprocess.js"
import type { AuthContext } from "../access/auth/index.js"
import { scopedIdempotencyKey } from "../access/tenant-scope.js"
import type { ReprocessEntryReceipt } from "../contracts/entry-contract.js"

/**
 * Public reprocess endpoint.
 *
 * The two reasons are different state transitions, so their preconditions, idempotency and limits are independent:
 *
 * - `retry_failed` touches only the job queue and `versions.status` and never creates a version. Its natural limit is
 *   that the latest version must still be failed: a repeat after recovery is 409, so repeated clicks cannot flood the
 *   queue.
 * - `reprocess` goes through `processing/reprocess.ts`: a new target version plus the fingerprint cache. An ordinary
 *   document with unchanged parameters hits the cache; an explicit audio or video reprocess reruns parse for each new
 *   request key, so recovery after a failed diarization really retries the provider. The same request key still replays
 *   the original receipt.
 *
 * Both are also wrapped in the `Idempotency-Key` ledger (as move and delete are), so a network retry gets the same
 * receipt instead of a second action.
 */

export function jobAlreadyRunning(job: ActiveJob): EngineError {
  return new EngineError(
    "conflict",
    409,
    `Entry already has a ${job.stage} job in flight`,
    "entry_id",
    false,
    job.id,
  )
}

/**
 * `reprocess`: derives a new target version from the same original.
 *
 * A fingerprint cache hit creates no job (`reprocess_jobs` is empty), but that version was produced by an earlier real
 * run (`findCommittedCache` accepts only request rows with `cache_hit = FALSE`), so it always has a job to report and
 * the receipt always carries `job_id`.
 */
export async function reprocessFromCapture(
  scoped: Engine,
  tx: Transaction,
  auth: AuthContext,
  entryId: string,
  idempotencyKey: string,
): Promise<ReprocessEntryReceipt> {
  // Reprocessing runs index: apply the same gate as create and update so the request fails here and not asynchronously
  // in the queue.
  await assertEmbedderReadyForEntry(scoped, entryId)
  // An explicit audio/video reprocess must retry diarization even if model/config did not
  // change. Keep ordinary document reprocess caching and same-key idempotency intact.
  const source = await tx.query<{ modality: string }>(
    `SELECT d.meta ->> 'modality' AS modality FROM entries e
       JOIN documents d ON d.version_id = COALESCE(e.current_version_id, e.latest_version_id)
      WHERE e.tenant = $1 AND e.id = $2`, [auth.tenant_id, entryId],
  )
  const audio = source.rows[0]?.modality === "audio" || source.rows[0]?.modality === "video"
  const identity = await reprocessEntry(scoped, entryId, {
    idempotency_key: scopedIdempotencyKey(auth, idempotencyKey),
    ...(audio ? { normalize: { config: { asr_reprocess: scopedIdempotencyKey(auth, idempotencyKey) } } } : {}),
  })
  const jobId = identity.jobIds[0]
    ?? await queuedJobId(tx, auth.tenant_id, identity.targetVersionId, "parse")
  return {
    entry_id: identity.entryId,
    version_id: identity.targetVersionId,
    job_id: jobId,
    status: "accepted",
  }
}
