import type { Transaction } from "@mirabase/database"

import { capturedSize, createEdit } from "../entries/version-edit.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { createEntryWithAuthority } from "../entries/entry-create.js"
import type { EntryRow } from "../entries/entry-state.js"
import type { EntryWritePolicy } from "../entries/entry-write-authority.js"
import type { BytesCaptureInput } from "../entries/entry-version.js"
import { prepareVersionReplay } from "../entries/version-replay.js"
import type { ParsedPath } from "../paths/normalize.js"
import { collectForCopy, linkFile, makeDirectory, type CopyItem, type PathWriter, type SubtreeBudget } from "../paths/store.js"
import type { AuthContext } from "../access/auth/index.js"
import { engineInTransaction } from "../access/tenant-scope.js"
import { assertTenantUsageRoom, chargeSpaceUsage } from "./usage-counters.js"
import { documentReview } from "./document-review.js"
import type { ConversationReview } from "../entries/entry-create.js"

/**
 * Same value as `FILE_SOURCE_TYPE` in `file-write.ts`, which imports `tree-operations.ts`; it is not imported here to
 * avoid a cycle.
 */
const FILE_SOURCE_TYPE = "file"

export type CopyOperation = {
  readonly from: ParsedPath
  readonly to: ParsedPath
  readonly fromField: string
  readonly toField: string
}

export type CopiedFile = { readonly path: string; readonly entry_id: string; readonly source_entry_id: string }

export type CopyRun = {
  readonly tx: Transaction
  readonly scoped: Engine
  readonly auth: AuthContext
  readonly writer: PathWriter
  readonly policy: EntryWritePolicy
  readonly budget: SubtreeBudget
  readonly limits: DeveloperApiLimits
  readonly copies: CopiedFile[]
}

type SourceFile = EntryRow & {
  readonly labels: readonly string[]
  readonly latest: string
  readonly original_sha256: string | null
  readonly content_sha256: string | null
  readonly media_type: string | null
  readonly size_bytes: string
}

/**
 * Reads source entries and their latest versions. Under the Space lock `entries` cannot change (every transaction that
 * modifies it passes the Space trigger of migration 0053), so source rows are not locked. Entries tombstoned by id or
 * being purged are not copied; the read path does not see them either. Size is `meta.size`, measured as in
 * `storedBytesOf`.
 */
async function readSources(tx: Transaction, writer: PathWriter, entryIds: readonly string[]): Promise<ReadonlyMap<string, SourceFile>> {
  if (entryIds.length === 0) return new Map()
  const rows = await tx.query<SourceFile>(
    `SELECT e.*, e.latest_version_id AS latest, v.original_sha256, v.content_sha256, cap.meta ->> 'mime' AS media_type,
            (CASE WHEN cap.meta ->> 'size' ~ '^[0-9]+$' THEN (cap.meta ->> 'size')::bigint ELSE 0 END)::text AS size_bytes
       FROM entries AS e
       JOIN versions AS v ON v.id = e.latest_version_id
       JOIN captures AS cap ON cap.version_id = v.id
      WHERE e.tenant = $1 AND e.collection_id = $2 AND e.id = ANY($3::text[])
        AND e.deleted = FALSE AND e.deletion_mode IS NULL`,
    [writer.tenantId, writer.spaceId, entryIds],
  )
  return new Map(rows.rows.map((row) => [row.id, row]))
}

/**
 * Feeds only the write identity hash (`entries.input_hash`); the identity of the bytes is the digest. The version is
 * prepared by `prepareVersionReplay` and does not go through `prepareVersion`. Same approach as `captureInputOf` for
 * merges.
 */
function identityInput(source: SourceFile, fileName: string): BytesCaptureInput {
  return {
    kind: "bytes", body: new Uint8Array(0), fileName,
    mediaType: source.media_type ?? "application/octet-stream",
    sha256: source.original_sha256 ?? source.content_sha256 ?? source.latest,
  }
}

/**
 * The copier's review decision (`document-review.ts`), once per run: a copy is a new document written by the copier,
 * so memories distilled from it take effect only when a direct write by the same caller would (
 * R3). Without it the copy recorded nothing and the legacy fallback decided from the key at distillation. A copy run
 * as a tree job decides it in the job, whose attribution slot carries the MCP marker of the request that queued it
 * (`tree-jobs/store.ts` `jobColumns`).
 */
const runReviews = new WeakMap<CopyRun, Promise<ConversationReview>>()

function copierReview(run: CopyRun): Promise<ConversationReview> {
  let review = runReviews.get(run)
  if (review === undefined) {
    review = documentReview(run.auth, run.writer, run.policy)
    runReviews.set(run, review)
  }
  return review
}

/**
 * Copies one file: a new entry whose first version replays the latest version of the source, with a new capture
 * pointing to the same original (`ownsOrigin:false`); bytes are not copied. Title and download name are the new name,
 * `owner_actor` is the copier, and `labels` and `memory_exclude` carry over: content excluded from distillation stays
 * excluded in a copy. Version history is not copied. The copy runs the full processing chain like a new file; the fresh
 * buffer is not written because the bytes are not in the request.
 */
async function copyFile(run: CopyRun, source: SourceFile, path: ParsedPath, field: string): Promise<string> {
  const { tx, scoped, writer, policy } = run
  const name = path.names.at(-1) ?? ""
  const replay = await prepareVersionReplay(tx, source.id, source.latest)
  const prepared = {
    ...replay.prepared,
    capture: { ...replay.prepared.capture, meta: { ...replay.prepared.capture.meta, filename: name } },
  }
  const receipt = await createEntryWithAuthority(engineInTransaction(scoped, tx), {
    request: {
      input: identityInput(source, name),
      source: { source_type: FILE_SOURCE_TYPE, collection_id: writer.spaceId, tier: "knowledge" },
      options: { dedupe: false },
    },
    metadata: {
      title: name, operation: "create", lineage: { kind: "copy", entry_id: source.id, version_id: source.latest },
      edit: createEdit(capturedSize(replay.prepared.capture.meta)),
      documentReview: await copierReview(run),
    },
    actor: policy.actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION, preparedVersion: prepared, pathIdentity: true,
  })
  const created = (await tx.query<EntryRow>(
    `UPDATE entries SET labels = $3::text[], memory_exclude = $4, updated_at = now()
      WHERE tenant = $1 AND id = $2 RETURNING *`,
    [writer.tenantId, receipt.entry_id, source.labels, source.memory_exclude],
  )).rows[0]
  if (created === undefined) throw new EngineError("internal_error", 500, "copied entry is not readable")
  await linkFile(writer, path, created, field)
  return created.id
}

/**
 * `copy` in `tree/operations`: a file or a whole directory within one Space. Requires `write` access, and the source
 * only needs to be readable. An agent in `proposal` mode copying a file of someone else is not bound by `write_mode`:
 * it writes a new file and the original is unchanged. The write root is checked against `to`.
 *
 * Metering: each copied file is 1 `writes` plus its logical bytes of `storage_bytes`. The object store holds one copy
 * of the bytes, but they are counted logically so each side returns its own on purge (`storedBytesOf` deduplicates only
 * within one entry). A copy without files (an empty directory) counts 1 `writes`, like other operations.
 */
export async function applyCopy(run: CopyRun, operation: CopyOperation): Promise<void> {
  const plan = await collectForCopy(run.writer, { ...operation, budget: run.budget })
  await copyItems(run, plan, { fromField: operation.fromField, toField: operation.toField, rootMustBeReadable: true })
}

/**
 * Writes a batch of copies: the whole plan of a synchronous copy or one chunk of an asynchronous job. Quota is checked
 * in the transaction for the file count and logical bytes of the batch. Directories are created first (`makeDirectory`
 * writes nothing for an existing directory), then files. Returns the number of files copied.
 */
export async function copyItems(
  run: CopyRun,
  plan: readonly CopyItem[],
  fields: {
    readonly fromField: string
    readonly toField: string
    readonly rootMustBeReadable: boolean
    /**
     * A chunk of an asynchronous job is charged per copied file, and a chunk with only directories is not charged; a
     * synchronous request without files still counts 1.
     */
    readonly chunk?: boolean
  },
): Promise<number> {
  const { tx, auth, writer, limits } = run
  const { fromField, toField } = fields
  const sources = await readSources(tx, writer, plan.flatMap(({ node }) => (node.entry_id === null ? [] : [node.entry_id])))
  const files = plan.flatMap((item) => {
    const source = item.node.entry_id === null ? undefined : sources.get(item.node.entry_id)
    return source === undefined ? [] : [{ ...item, source }]
  })
  // The source root is a file that is no longer visible (a concurrent purge is queued): the same 404 as missing.
  if (fields.rootMustBeReadable && plan[0]?.node.kind === "file" && files.length === 0) {
    throw new EngineError("not_found", 404, "Path not found", fromField)
  }
  const writes = fields.chunk === true ? files.length : Math.max(1, files.length)
  const bytes = files.reduce((sum, file) => sum + Number(file.source.size_bytes), 0)
  await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "writes", amount: writes })
  await assertTenantUsageRoom(tx, limits, { tenantId: auth.tenant_id, metric: "storage_bytes", amount: bytes })
  const usage = { tenantId: auth.tenant_id, spaceId: writer.spaceId }
  await chargeSpaceUsage(tx, limits, { ...usage, metric: "writes", amount: writes })
  await chargeSpaceUsage(tx, limits, { ...usage, metric: "storage_bytes", amount: bytes })
  for (const item of plan) {
    if (item.node.kind === "dir") await makeDirectory(writer, item.path, toField)
  }
  for (const file of files) {
    const entryId = await copyFile(run, file.source, file.path, toField)
    run.copies.push({ path: file.path.display, entry_id: entryId, source_entry_id: file.source.id })
  }
  return files.length
}
