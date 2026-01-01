import type { Queryable, Transaction } from "@mirabase/database"

import { recordVersionSettled } from "../change-feed/feed.js"

/**
 * Fresh-text buffer: small text becomes searchable lexically in the same transaction as the write, and leaves the
 * buffer when processing finishes.
 *
 * One row per entry, for its latest version only. Rows have no chunks, so they cannot go through the authoritative
 * `chunk_id` rehydration; the read checks permissions in the same SQL statement (`recall/fresh-text.ts`).
 *
 * Lock order: the Space `FOR UPDATE` first, then this table's row lock, as in `/v2` writes. Deleting the row before
 * waiting for the Space would form a cycle, so every caller runs after the `entries` update (whose
 * `space_transition_write_fence` trigger takes the Space).
 */
export const FRESH_TEXT_MAX_BYTES = 64 * 1024

/** Statuses of a version that is still being processed. */
export const PENDING_VERSION_STATUSES = ["accepted", "processing", "indexed"] as const

export function isPendingVersionStatus(status: string | null): boolean {
  return (PENDING_VERSION_STATUSES as readonly (string | null)[]).includes(status)
}

export type FreshText = {
  readonly text: string
  /**
   * Result of `ftsDocument`: tokenisation happens outside the transaction, which leaves only `to_tsvector` inside it.
   */
  readonly document: string
}

/**
 * Replaces the row with the new version. When this version is not buffered (too large, not text, not in the request
 * body) the old row is removed: it describes the previous version.
 */
export async function replaceFreshText(tx: Transaction, input: {
  readonly tenant: string
  readonly spaceId: string
  readonly entryId: string
  readonly versionId: string
  readonly fresh: FreshText | undefined
}): Promise<void> {
  if (input.fresh === undefined) {
    await eraseFreshTextOfEntry(tx, input.tenant, input.entryId)
    return
  }
  await tx.query(
    `INSERT INTO entry_fresh_text (entry_id, tenant, space_id, version_id, text, fts)
     VALUES ($1, $2, $3, $4, $5, to_tsvector('simple', $6))
     ON CONFLICT (entry_id) DO UPDATE
       SET space_id = EXCLUDED.space_id, version_id = EXCLUDED.version_id, text = EXCLUDED.text,
           fts = EXCLUDED.fts, created_at = now()`,
    [input.entryId, input.tenant, input.spaceId, input.versionId, input.fresh.text, input.fresh.document],
  )
}

/**
 * Removes the row in the publish transaction once this version is fully processed, and wakes `Prefer: wait` callers.
 * Deletes only this version's row, because a newer write may already have replaced it. Sends no statement when the
 * feature is off.
 */
export async function settleFreshText(tx: Transaction, input: {
  readonly tenant: string
  readonly entryId: string
  readonly versionId: string
}): Promise<void> {
  if (!recordVersionSettled(tx, input.entryId)) return
  await tx.query(
    "DELETE FROM entry_fresh_text WHERE tenant = $1 AND entry_id = $2 AND version_id = $3",
    [input.tenant, input.entryId, input.versionId],
  )
}

/**
 * Erases the buffered text on delete and purge. Ignores the feature switch: text must not stay in the database because
 * the switch was turned off later.
 */
export async function eraseFreshTextOfEntry(tx: Queryable, tenant: string, entryId: string): Promise<void> {
  await tx.query("DELETE FROM entry_fresh_text WHERE tenant = $1 AND entry_id = $2", [tenant, entryId])
}

export async function hasFreshText(db: Queryable, input: {
  readonly tenant: string
  readonly entryId: string
  readonly versionId: string
}): Promise<boolean> {
  const rows = await db.query(
    "SELECT 1 FROM entry_fresh_text WHERE tenant = $1 AND entry_id = $2 AND version_id = $3",
    [input.tenant, input.entryId, input.versionId],
  )
  return rows.rows.length > 0
}
