import type { Transaction } from "@mirabase/database"
import { recordChange } from "../change-feed/feed.js"
import type { Engine } from "../engine.js"
import { clearEntryOrganizationBindings } from "../organization/organization.js"
import { resetClassificationForMove } from "../ingest/stage-classify.js"
import { resetDistillationForMove } from "../ingest/stage-distill.js"
import { scheduleProjectionRefresh, scheduleProjectionRestore } from "../search-projection/refresh.js"
import { requiredSpaceId } from "../db/space-truth.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"

export type EntrySpaceMoveOutcome =
  | { readonly kind: "moved" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "not_found" }

type MoveRow = {
  readonly collection_id: string | null
  readonly current_version_id: string | null
  readonly source_type: string
}

/**
 * Detaches supersession links that now cross Spaces and restores the projection of entries that become retrievable
 * again.
 *
 * Supersession is decided within one Space (`stage-relate.ts` compares by collection). After a move, entries it
 * superseded would stay hidden in the old Space, and the entry itself would stay hidden in the new Space if it was the
 * superseded side.
 *
 * The entry's `collection_id` is already the target Space when this runs; links whose other side is also in the target
 * Space are kept. Every write that returns an entry to the retrievable set must enqueue its projection intent in the
 * same transaction. The moved entry's own projection is scheduled by the caller's `scheduleProjectionRefresh`.
 */
export async function detachSupersessionAcrossSpaces(
  tx: Transaction,
  engine: Engine,
  input: { readonly tenant: string; readonly entryId: string; readonly targetCollectionId: string | null },
): Promise<void> {
  const released = await tx.query<{ readonly id: string }>(
    `UPDATE entries other
        SET superseded_by = NULL, updated_at = now()
      WHERE other.tenant = $1 AND other.superseded_by = $2
        AND other.collection_id IS DISTINCT FROM $3
      RETURNING other.id`,
    [input.tenant, input.entryId, input.targetCollectionId],
  )
  await tx.query(
    `UPDATE entries moved
        SET superseded_by = NULL, updated_at = now()
       FROM entries replacer
      WHERE moved.tenant = $1 AND moved.id = $2
        AND replacer.id = moved.superseded_by
        AND replacer.collection_id IS DISTINCT FROM $3`,
    [input.tenant, input.entryId, input.targetCollectionId],
  )
  await scheduleProjectionRestore(tx, engine, {
    tenant: input.tenant,
    entryIds: released.rows.map((row) => row.id),
  })
}

export type EntrySpaceMoveDomain = {
  readonly clearBindings: typeof clearEntryOrganizationBindings
  readonly scheduleProjection: typeof scheduleProjectionRefresh
  readonly detachSupersession: typeof detachSupersessionAcrossSpaces
  readonly resetClassification: typeof resetClassificationForMove
  readonly resetDistillation: typeof resetDistillationForMove
}

const DEFAULT_DOMAIN: EntrySpaceMoveDomain = {
  clearBindings: clearEntryOrganizationBindings,
  scheduleProjection: scheduleProjectionRefresh,
  detachSupersession: detachSupersessionAcrossSpaces,
  resetClassification: resetClassificationForMove,
  resetDistillation: resetDistillationForMove,
}

/**
 * Change an Entry's authoritative Space and remove its old Space-scoped organization bindings in
 * one database transaction. The row lock gives concurrent replays a stable `unchanged` result;
 * any binding or projection-outbox failure rolls the Space update back with the deletes.
 *
 * The same transaction also releases supersede links that now cross Spaces and resets the
 * classification chosen from the old Space's folders.
 */
export async function moveEntryAcrossSpaces(
  engine: Engine,
  input: EntrySpaceMoveInput,
  domain: EntrySpaceMoveDomain = DEFAULT_DOMAIN,
): Promise<EntrySpaceMoveOutcome> {
  return engine.db.transaction(async (tx: Transaction) => {
    await guardTenantLifecycleWrite(tx, engine.tenant)
    return moveEntryAcrossSpacesInTransaction(tx, engine, input, domain)
  })
}

export type EntrySpaceMoveInput = {
  readonly entryId: string
  readonly sourceCollectionId: string | null
  readonly targetCollectionId: string | null
  readonly sourceType?: string
}

/**
 * In-transaction form of `moveEntryAcrossSpaces`, for a write that already has a transaction open and must commit a new
 * version, its parse job, `input_hash` and the Space change together.
 *
 * The caller must take `guardTenantLifecycleWrite` first; it has to precede any tenant row lock. The entry row lock,
 * the supersession detach, the classification reset and the projection intent all happen here, exactly as in the
 * standalone entry point.
 */
export async function moveEntryAcrossSpacesInTransaction(
  tx: Transaction,
  engine: Engine,
  input: EntrySpaceMoveInput,
  domain: EntrySpaceMoveDomain = DEFAULT_DOMAIN,
): Promise<EntrySpaceMoveOutcome> {
  await requiredSpaceId(tx, engine.tenant, input.targetCollectionId)
  const current = await tx.query<MoveRow>(
    `SELECT collection_id, current_version_id, source_type
       FROM entries
      WHERE id = $1 AND tenant = $2 AND deleted = FALSE
      FOR UPDATE`,
    [input.entryId, engine.tenant],
  )
  const row = current.rows[0]
  if (row === undefined) return { kind: "not_found" }
  if (row.collection_id === input.targetCollectionId) return { kind: "unchanged" }
  if (row.collection_id !== input.sourceCollectionId) return { kind: "not_found" }

  await tx.query(
    `UPDATE entries
        SET collection_id = $1,
            source_type = $2,
            updated_at = now()
      WHERE id = $3 AND tenant = $4`,
    [input.targetCollectionId, input.sourceType ?? row.source_type, input.entryId, engine.tenant],
  )
  if (row.collection_id !== null) recordChange(tx, { entryId: input.entryId, op: "delete", spaceId: row.collection_id })
  if (input.targetCollectionId !== null) recordChange(tx, { entryId: input.entryId, op: "create", spaceId: input.targetCollectionId })
  await domain.clearBindings(tx, engine.tenant, input.entryId)
  await domain.detachSupersession(tx, engine, {
    tenant: engine.tenant,
    entryId: input.entryId,
    targetCollectionId: input.targetCollectionId,
  })
  await domain.resetClassification(tx, engine, {
    tenant: engine.tenant,
    entryId: input.entryId,
    versionId: row.current_version_id,
  })
  // Distilled memories likewise: those from the old Space are retired and distillation reruns for the new Space once
  // the new classification is stored.
  await domain.resetDistillation(tx, engine, {
    tenant: engine.tenant,
    entryId: input.entryId,
    versionId: row.current_version_id,
  })
  if (row.current_version_id !== null) {
    await domain.scheduleProjection(tx, engine, {
      tenant: engine.tenant,
      entryId: input.entryId,
      versionId: row.current_version_id,
    })
  }
  return { kind: "moved" }
}
