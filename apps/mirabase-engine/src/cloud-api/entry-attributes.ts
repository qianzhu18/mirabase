import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import type { EntryRow } from "../entries/entry-state.js"
import { applyMemoryExclude } from "../ingest/stage-distill.js"
import { scheduleProjectionRefresh } from "../search-projection/refresh.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { MetadataSchema, metadataLabels, sameLabels, type EntryMetadata } from "../entries/entry-metadata.js"

/**
 * Three entry attributes that do not follow versions: when the source occurred, the caller's metadata, and whether the
 * entry takes part in memory distillation.
 *
 * All three write paths accept them (`ingest`, file writes, `PATCH /v2/entries/{id}`) and store the same columns, so
 * the update logic lives here. Metadata and occurrence time are retrieval filters, so a change triggers one
 * reprojection; a change of `memory_exclude` cleans up existing distilled facts.
 * Only what is given changes: overwriting an existing file does not clear its metadata.
 */
export type EntryAttributes = {
  /** RFC 3339 in UTC; `null` clears it (time filters then use the write time). */
  readonly occurredAt?: string | null
  /** Sorted labels from `metadataLabels`; they replace all of the caller's keys. */
  readonly labels?: readonly string[]
  readonly memoryExclude?: boolean
}

export const OccurredAtSchema = z.iso.datetime({ offset: true })

/**
 * Request body fields: the names and constraints are the same in all three places (each `files/batch` item, upload
 * completion, `ingest`).
 */
export const EntryAttributeFields = {
  occurred_at: OccurredAtSchema.optional(),
  metadata: MetadataSchema.optional(),
  memory_exclude: z.boolean().optional(),
}

type AttributeInput = {
  readonly occurred_at?: string | null | undefined
  readonly metadata?: EntryMetadata | undefined
  readonly memory_exclude?: boolean | undefined
}

/** Normalizes to UTC so that an instant stores, compares and hashes for idempotency the same in any time zone. */
export function normalizedInstant(value: string): string {
  return new Date(value).toISOString()
}

/** Returns the attributes given in the request, or `undefined` when none is given. */
export function entryAttributesOf(input: AttributeInput): EntryAttributes | undefined {
  const attributes: EntryAttributes = {
    ...(input.occurred_at === undefined ? {} : { occurredAt: input.occurred_at === null ? null : normalizedInstant(input.occurred_at) }),
    ...(input.metadata === undefined ? {} : { labels: metadataLabels(input.metadata) }),
    ...(input.memory_exclude === undefined ? {} : { memoryExclude: input.memory_exclude }),
  }
  return Object.keys(attributes).length === 0 ? undefined : attributes
}

/**
 * The part recorded in the idempotency ledger. Keys are added only when given, so existing ledger keys of requests
 * without them still replay.
 */
export function attributesLedgerInput(attributes: EntryAttributes | undefined): Readonly<Record<string, unknown>> {
  if (attributes === undefined) return {}
  return {
    ...(attributes.occurredAt === undefined ? {} : { occurred_at: attributes.occurredAt }),
    ...(attributes.labels === undefined ? {} : { metadata: attributes.labels }),
    ...(attributes.memoryExclude === undefined ? {} : { memory_exclude: attributes.memoryExclude }),
  }
}

/** Name of the first attribute given, for error messages. */
export function firstAttributeField(attributes: EntryAttributes): "occurred_at" | "metadata" | "memory_exclude" {
  if (attributes.occurredAt !== undefined) return "occurred_at"
  return attributes.labels !== undefined ? "metadata" : "memory_exclude"
}

/** These attributes are stored on the entry, and a file on a branch has no entry until it is merged. */
export function attributesNeedMain(attributes: EntryAttributes, prefix = ""): EngineError {
  return new EngineError(
    "validation_error", 422,
    "occurred_at, metadata and memory_exclude are recorded on main only; set them after the branch is merged",
    `${prefix}${firstAttributeField(attributes)}`,
  )
}

/**
 * Stamps a new entry in the same transaction. The projection is materialized after commit and reads these columns, and
 * distillation sees `memory_exclude` before it is queued, so nothing is distilled and then withdrawn. There are no
 * versions or facts yet, so the cleanup of `applyMemoryExclude` is not needed.
 * The occurrence time is not set here: a new entry gets it with `source.occurred_at` in the same row.
 */
export async function stampNewEntry(
  tx: Transaction,
  input: { readonly tenant: string; readonly entryId: string; readonly labels?: readonly string[] | undefined; readonly memoryExclude?: boolean | undefined },
): Promise<void> {
  if (input.labels !== undefined && input.labels.length > 0) {
    await tx.query("UPDATE entries SET labels = $3::text[] WHERE tenant = $1 AND id = $2", [input.tenant, input.entryId, input.labels])
  }
  if (input.memoryExclude === true) {
    await tx.query("UPDATE entries SET memory_exclude = TRUE WHERE tenant = $1 AND id = $2", [input.tenant, input.entryId])
  }
}

async function setMemoryExclude(
  tx: Transaction,
  scoped: Engine,
  auth: AuthContext,
  entry: EntryRow,
  exclude: boolean,
): Promise<void> {
  await tx.query("UPDATE entries SET memory_exclude = $3, updated_at = now() WHERE tenant = $1 AND id = $2", [auth.tenant_id, entry.id, exclude])
  await applyMemoryExclude(tx, scoped, {
    tenant: auth.tenant_id, entryId: entry.id, exclude, versionId: entry.current_version_id,
  })
  await recordGovernanceEvent(tx, scoped, auth, {
    action: "memory.exclude", resourceKind: "entry", resourceId: entry.id, spaceId: entry.collection_id ?? undefined,
  })
}

/**
 * Updates an existing entry; the caller holds its row lock. Unchanged values are not written, and a change of metadata
 * or occurrence time triggers one reprojection.
 * Already distilled memories are not changed: they carry the time at distillation.
 */
export async function applyEntryAttributes(
  tx: Transaction,
  scoped: Engine,
  auth: AuthContext,
  entry: EntryRow,
  attributes: EntryAttributes,
): Promise<void> {
  if (attributes.memoryExclude !== undefined && attributes.memoryExclude !== entry.memory_exclude) {
    await setMemoryExclude(tx, scoped, auth, entry, attributes.memoryExclude)
  }
  if (attributes.labels === undefined && attributes.occurredAt === undefined) return
  const stored = (await tx.query<{ readonly labels: readonly string[]; readonly occurred_at: Date | null }>(
    "SELECT labels, occurred_at FROM entries WHERE tenant = $1 AND id = $2", [auth.tenant_id, entry.id],
  )).rows[0]
  const labels = attributes.labels !== undefined && !sameLabels([...(stored?.labels ?? [])].sort(), attributes.labels) ? attributes.labels : undefined
  const storedInstant = stored?.occurred_at?.toISOString() ?? null
  const retimed = attributes.occurredAt !== undefined && attributes.occurredAt !== storedInstant
  if (labels === undefined && !retimed) return
  if (labels !== undefined) {
    await tx.query("UPDATE entries SET labels = $3::text[], updated_at = now() WHERE tenant = $1 AND id = $2", [auth.tenant_id, entry.id, labels])
  }
  if (retimed) {
    await tx.query(
      "UPDATE entries SET occurred_at = $3::timestamptz, updated_at = now() WHERE tenant = $1 AND id = $2",
      [auth.tenant_id, entry.id, attributes.occurredAt ?? null],
    )
  }
  if (entry.current_version_id !== null) {
    await scheduleProjectionRefresh(tx, scoped, { tenant: auth.tenant_id, entryId: entry.id, versionId: entry.current_version_id })
  }
}
