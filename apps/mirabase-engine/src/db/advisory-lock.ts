import type { Transaction } from "@mirabase/database"

import { hashParts } from "../processing/lineage-hash.js"

/**
 * Derives the key of a transaction-level advisory lock that serializes concurrent writes to the same logical thing.
 *
 * Prefer a unique constraint with `ON CONFLICT` whenever one can express the rule. Use an advisory lock only when
 * uniqueness is conditional on something outside the table (for example dedup that the caller can turn off), where a
 * unique index would reject valid writes with 23505.
 *
 * The lock is a database guarantee, not an in-process mutex: it holds across connections and processes and is released
 * at commit or rollback.
 *
 * The key space is one int64, so the tuple is hashed. 15 hex digits (60 bits) leave the sign bit free. A collision only
 * makes two unrelated keys wait on each other. Pass the key as `$1::bigint`; never concatenate it into SQL.
 */
export function advisoryLockKey(parts: readonly string[]): string {
  return BigInt(`0x${hashParts(parts).slice(0, 15)}`).toString()
}

export async function acquireAdvisoryXactLock(tx: Transaction, parts: readonly string[]): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock($1::bigint)", [advisoryLockKey(parts)])
}

/**
 * Non-blocking counterpart used by public commands whose callers need to distinguish contention
 * from a slow request. The lock still has transaction lifetime and uses the exact same key space as
 * `acquireAdvisoryXactLock`, so blocking and fail-fast writers serialize with one another.
 */
export async function tryAcquireAdvisoryXactLock(
  tx: Transaction,
  parts: readonly string[],
): Promise<boolean> {
  const result = await tx.query<{ readonly acquired: boolean }>(
    "SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired",
    [advisoryLockKey(parts)],
  )
  return result.rows[0]?.acquired === true
}
