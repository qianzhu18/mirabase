import { DeletionStatusSchema, EntryStatusSchema, type EntryReceipt } from "../contract.js"
import type { Engine } from "../engine.js"
import { newId } from "../ids.js"
import type { ProcessingTier, WriteIntent } from "../processing-contracts.js"

export type EntryRow = {
  readonly id: string
  readonly tenant: string
  readonly collection_id: string | null
  readonly owner_actor: string
  readonly memory_kind: "preference" | "decision" | "progress" | null
  readonly memory_scope: string | null
  readonly memory_exclude: boolean
  readonly source_id: string | null
  readonly source_type: string
  readonly external_id: string | null
  readonly canonical_url: string | null
  readonly current_version_id: string | null
  readonly latest_version_id: string | null
  readonly deleted: boolean
  readonly deletion_status: string | null
  readonly deletion_mode: string | null
  readonly input_hash: string
  readonly tier: ProcessingTier
  readonly write_intent: WriteIntent
  readonly memory_confirmed: boolean
  readonly memory_pinned: boolean
  readonly superseded_by: string | null
  readonly created_at: string
}

export type VersionRow = {
  readonly id: string
  readonly entry_id: string
  readonly status: string
  readonly error: string | null
}

export function receiptFor(entry: EntryRow, latest: VersionRow | undefined, versionId: string): EntryReceipt {
  const status = entry.deleted ? "deleted" : EntryStatusSchema.parse(latest?.status ?? "accepted")
  return {
    entry_id: entry.id,
    version_id: versionId,
    status,
    effective: !entry.deleted && entry.current_version_id !== null && entry.current_version_id === versionId,
    trace_id: newId("trc"),
    ...(entry.current_version_id === null ? {} : { current_version_id: entry.current_version_id }),
    ...(entry.latest_version_id === null ? {} : { latest_version_id: entry.latest_version_id }),
    ...(latest === undefined ? {} : { latest_version_status: EntryStatusSchema.parse(latest.status) }),
    ...(entry.deletion_status === null
      ? {}
      : { deletion_status: DeletionStatusSchema.parse(entry.deletion_status) }),
  }
}

export async function loadEntry(engine: Engine, entryId: string): Promise<EntryRow | undefined> {
  const result = await engine.db.query<EntryRow>(
    "SELECT * FROM entries WHERE id = $1 AND tenant = $2",
    [entryId, engine.tenant],
  )
  return result.rows[0]
}

export async function loadVersion(engine: Engine, versionId: string | null): Promise<VersionRow | undefined> {
  if (versionId === null) return undefined
  const result = await engine.db.query<VersionRow>("SELECT * FROM versions WHERE id = $1", [versionId])
  return result.rows[0]
}
