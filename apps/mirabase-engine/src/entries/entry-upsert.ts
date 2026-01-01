import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { Transaction } from "@mirabase/database"
import { EngineError } from "../engine-error.js"
import type { AuthContext } from "../access/auth/index.js"

/**
 * Same-source rewrite (`upsert_by: "external_id"`): syncers resend the same external document (a Notion page, an email,
 * a bookmark), and the write becomes a new version of the existing entry instead of a duplicate.
 *
 * Identity is `external_id`, not the URL. A URL is not a stable identity (`utm_*` parameters, `#anchor`, session ids,
 * site restructuring): as an upsert key it would either miss the same document or make one document overwrite another.
 * A caller that wants to merge by URL computes its own stable id (as `stableExternalId` in
 * `imports/adapters/bookmarks.ts` does).
 *
 * The match key is `(tenant, space, source_type, external_id)` among live entries only. Two concurrent same-source
 * writes must be serialized, or each misses the other and creates its own entry. A transaction-level advisory lock is
 * used instead of a unique index: uniqueness is conditional (only writes with `upsert_by` require it; plain creates may
 * leave several rows with one external_id), and a unique index would turn valid writes into 23505.
 *
 * A match that is deleted or in another Space is always 409, never a silent restore or a cross-Space overwrite: both
 * are governance actions (restore / move) and must not be hidden inside a content write.
 */

export type UpsertMatch =
  | { readonly kind: "create" }
  | { readonly kind: "update"; readonly entryId: string; readonly baseVersionId: string }

type MatchRow = {
  readonly id: string
  readonly latest_version_id: string | null
  readonly collection_id: string | null
  readonly deleted: boolean
}

function upsertTargetDeleted(): EngineError {
  return new EngineError(
    "upsert_target_deleted",
    409,
    "an Entry with this external_id was deleted; restore it before writing again",
    "upsert_by",
  )
}

function upsertTargetInOtherSpace(): EngineError {
  return new EngineError(
    "upsert_target_in_other_space",
    409,
    "an Entry with this external_id lives in another Space; move it before writing again",
    "upsert_by",
  )
}

function upsertTargetNotPublished(): EngineError {
  return new EngineError(
    "upsert_target_not_ready",
    409,
    "the existing Entry has no version to update yet; retry once its first write finishes",
    "upsert_by",
  )
}

/**
 * Locks the identity, then decides whether this write creates or updates.
 *
 * Lock first, then query: in the other order two concurrent writes both read "missing" and each creates an entry. The
 * lock is transaction-level and released on commit or rollback.
 *
 * The query filters neither deleted entries nor the Space: those cases get their own 409 instead of falling back to
 * create, which would revive a deleted document under a new identity or store one document in two Spaces.
 */
export async function resolveUpsertTarget(
  tx: Transaction,
  auth: AuthContext,
  key: {
    readonly spaceId: string
    readonly sourceType: string
    readonly externalId: string
  },
): Promise<UpsertMatch> {
  // The lock scope matches the query below (no Space): the query checks other Spaces, so with a per-Space lock two
  // writes of one identity into two Spaces would each read missing and each create an entry.
  await acquireAdvisoryXactLock(tx, [
    "entry-upsert",
    auth.tenant_id,
    key.sourceType,
    key.externalId,
  ])
  const result = await tx.query<MatchRow>(
    `SELECT id, latest_version_id, collection_id, deleted
       FROM entries
      WHERE tenant = $1 AND tier = 'knowledge'
        AND source_type = $2 AND external_id = $3
      ORDER BY deleted ASC, created_at DESC, id DESC
      LIMIT 1`,
    [auth.tenant_id, key.sourceType, key.externalId],
  )
  const row = result.rows[0]
  if (row === undefined) return { kind: "create" }
  if (row.deleted) throw upsertTargetDeleted()
  if (row.collection_id !== key.spaceId) throw upsertTargetInOtherSpace()
  // The first write has no version row yet (unreachable by construction: version and entry are written in one
  // transaction). It is a 409, not a 500, so the caller can simply retry.
  if (row.latest_version_id === null) throw upsertTargetNotPublished()
  return { kind: "update", entryId: row.id, baseVersionId: row.latest_version_id }
}
