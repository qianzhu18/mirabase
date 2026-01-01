import type { Transaction } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"

/** PostgreSQL `lock_not_available`: `lock_timeout` expired. */
const LOCK_NOT_AVAILABLE = "55P03"

/**
 * PostgreSQL `deadlock_detected`: this transaction was chosen as the victim and wrote nothing, so a retry is enough.
 */
const DEADLOCK_DETECTED = "40P01"

/**
 * How a transaction is run. Functions shared by `/v1` and `/v2` take it: `/v1` passes one without a timeout, `/v2`
 * passes `spaceWriteTransaction`.
 */
export type WriteTransaction = <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>

/**
 * The transaction for `/v2` writes. Writes to a Space are serialized, and a write that cannot get its turn must not
 * hold a connection: after 2 seconds without the lock it is 409 `space_busy`, with `Retry-After` saying when to retry.
 *
 * A `NOWAIT` entry row lock raises the same code, which `lockWriteResourceRow` translates to `conflict`. That means a
 * worker is committing this entry and a short wait suffices, the same answer as a busy Space, so it is translated again
 * here: the `/v1` `conflict` has neither `Retry-After` nor `remediation`. A deadlock gets the same answer: PostgreSQL
 * picks the victim, and the caller only needs to know the write did not happen and may be retried.
 */
function spaceBusy(): EngineError {
  return new EngineError("space_busy", 409, "another write holds this Space; retry shortly", undefined, true)
}

/**
 * Marks the `space_busy` errors caused by a held entry row (`NOWAIT` failed). The response is the same;
 * `retryWhileRowBusy` uses the mark to tell them apart.
 */
const ROW_BUSY = new WeakSet<EngineError>()

function rowBusy(): EngineError {
  const error = spaceBusy()
  ROW_BUSY.add(error)
  return error
}

/**
 * How long a command that hits a held entry row is retried on behalf of the caller.
 *
 * The holder is almost always a worker: in the first hundred milliseconds or so after a write, parse, index and publish
 * each commit once and briefly hold the row. Editing a file right after writing it is a common sequence and should not
 * surface a 409.
 *
 * No lock may be held while waiting, so the whole command is rolled back, paused and rerun, not re-asked inside the
 * transaction: the transaction holding the entry row often needs the Space row next (the publish trigger), and waiting
 * for it while holding the Space would be a mutual wait.
 *
 * Only wrap commands that leave nothing behind after rollback: preparation outside the transaction (originals) must
 * clean itself up on failure.
 */
const ROW_BUSY_PATIENCE_MS = 600
const ROW_BUSY_PAUSE_MS = 25

export async function retryWhileRowBusy<T>(command: () => Promise<T>): Promise<T> {
  const deadline = performance.now() + ROW_BUSY_PATIENCE_MS
  for (;;) {
    try {
      return await command()
    } catch (error) {
      if (!(error instanceof EngineError) || !ROW_BUSY.has(error) || performance.now() >= deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, ROW_BUSY_PAUSE_MS))
    }
  }
}

export async function spaceWriteTransaction<T>(engine: Engine, work: (tx: Transaction) => Promise<T>): Promise<T> {
  try {
    return await engine.db.transaction(async (tx) => {
      await tx.exec("SET LOCAL lock_timeout = '2s'")
      return work(tx)
    })
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error
      && (error.code === LOCK_NOT_AVAILABLE || error.code === DEADLOCK_DETECTED)) {
      throw spaceBusy()
    }
    if (error instanceof EngineError && error.code === "conflict" && error.field === "entry_id") throw rowBusy()
    throw error
  }
}
