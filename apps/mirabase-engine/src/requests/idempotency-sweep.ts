import type { Db } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import {
  idempotencySweepDuration,
  idempotencySweepRecords,
  idempotencySweepRuns,
} from "../observability/metric-defs.js"

export const IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV = "MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE"

const MIN_BATCH_SIZE = 1
const MAX_BATCH_SIZE = 10_000

export type IdempotencySweepConfig = {
  readonly batchSize: number
}

export type IdempotencySweepReceipt = {
  readonly deleted: number
  readonly stopped: boolean
}

class IdempotencySweepStoppedError extends Error {
  override readonly name = "IdempotencySweepStoppedError"
}

export function resolveIdempotencySweepConfig(
  environment: Readonly<Record<string, string | undefined>>,
): IdempotencySweepConfig {
  const raw = environment[IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV]?.trim()
  if (raw === undefined || raw === "") {
    throw new Error(`${IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV} is required when a cloud worker is enabled`)
  }
  const batchSize = Number(raw)
  if (!Number.isInteger(batchSize) || batchSize < MIN_BATCH_SIZE || batchSize > MAX_BATCH_SIZE) {
    throw new Error(
      `${IDEMPOTENCY_SWEEP_BATCH_SIZE_ENV}=${raw} is invalid; expected an integer from ${MIN_BATCH_SIZE} to ${MAX_BATCH_SIZE}`,
    )
  }
  return { batchSize }
}

/**
 * Physically removes one bounded batch of expired response bodies.
 *
 * The delete is one transaction and selects candidates with `FOR UPDATE SKIP
 * LOCKED`, so replicas split work without a process-wide leader or durable
 * claims. There is no provider I/O to lease: rollback leaves every row intact.
 */
export async function sweepExpiredIdempotencyForWorker(
  db: Db,
  input: { readonly limit: number; readonly signal?: AbortSignal },
): Promise<IdempotencySweepReceipt> {
  if (!Number.isSafeInteger(input.limit) || input.limit < MIN_BATCH_SIZE || input.limit > MAX_BATCH_SIZE) {
    throw new Error(`idempotency sweep limit must be an integer from ${MIN_BATCH_SIZE} to ${MAX_BATCH_SIZE}`)
  }
  const startedAt = performance.now()
  let deleted = 0
  let stopped = input.signal?.aborted === true
  try {
    if (!stopped) {
      deleted = await runAcrossAllTenants("cloud-idempotency-expiry-sweep", () =>
        db.transaction(async (tx) => {
          if (input.signal?.aborted) {
            stopped = true
            return 0
          }
          const result = await tx.query<{ readonly idempotency_key: string }>(
            `WITH candidates AS (
               SELECT tenant, principal_id, idempotency_key
                 FROM cloud_idempotency_ledger
                WHERE expires_at <= clock_timestamp()
                ORDER BY expires_at, tenant, principal_id, idempotency_key
                LIMIT $1
                FOR UPDATE SKIP LOCKED
             )
             DELETE FROM cloud_idempotency_ledger AS ledger
             USING candidates
              WHERE ledger.tenant = candidates.tenant
                AND ledger.principal_id = candidates.principal_id
                AND ledger.idempotency_key = candidates.idempotency_key
                AND ledger.expires_at <= clock_timestamp()
             RETURNING ledger.idempotency_key`,
            [input.limit],
          )
          // Stop arriving during the query must roll the transaction back rather
          // than report a completed batch after shutdown began.
          if (input.signal?.aborted) {
            stopped = true
            throw new IdempotencySweepStoppedError()
          }
          return result.rows.length
        }))
    }
    idempotencySweepRuns.inc({ outcome: stopped ? "stopped" : "succeeded" })
    idempotencySweepRecords.inc({ outcome: "deleted" }, deleted)
    return { deleted, stopped }
  } catch (error) {
    if (error instanceof IdempotencySweepStoppedError) {
      idempotencySweepRuns.inc({ outcome: "stopped" })
      return { deleted: 0, stopped: true }
    }
    idempotencySweepRuns.inc({ outcome: "failed" })
    throw error
  } finally {
    idempotencySweepDuration.observe({}, (performance.now() - startedAt) / 1_000)
  }
}
