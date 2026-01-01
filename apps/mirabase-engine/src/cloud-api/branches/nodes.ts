import { heldBlob, countNodes, locationHeld, recordReleasedBlobs, upsertNode, type BranchNode, type NodeWrite } from "../../branches/store.js"
import type { ResolvedPath } from "../../branches/resolve.js"
import { EngineError } from "../../engine-error.js"
import type { CaptureOriginRow } from "../../entries/capture-origin.js"
import { readCaptureBytes, captureOriginOf } from "../../entries/capture-origin.js"
import type { ParsedPath } from "../../paths/normalize.js"
import { hashBytes } from "../../processing/lineage-hash.js"
import type { Engine } from "../../engine.js"
import type { Queryable } from "@mirabase/database"
import { pathNotFound } from "../../paths/store.js"
import { assertTenantUsageRoom, chargeSpaceUsage, releaseStoredBytes } from "../usage-counters.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import { branchTooLarge, notifyBranchChange, type BranchSession } from "./session.js"

/** Shared parts of branch writes: parent directories, baseline, path limit, storage metering. */

export function notADirectory(field: string): EngineError {
  return new EngineError("not_a_directory", 409, "a parent in this path is a file", field)
}

type Base = Pick<NodeWrite, "baseEntryId" | "baseVersionId">

/**
 * Returns the latest version of this path on main. `base_version_id` is recorded only on the first write to the branch;
 * `upsertNode` does not change it afterwards.
 */
export async function baseOf(session: BranchSession, resolved: ResolvedPath): Promise<Base> {
  const entryId = resolved.mainNode?.entry_id
  if (entryId == null || resolved.mainNode?.entry_deleted === true) return { baseEntryId: null, baseVersionId: null }
  const rows = await session.tx.query<{ readonly latest_version_id: string | null }>(
    "SELECT latest_version_id FROM entries WHERE tenant = $1 AND id = $2", [session.scope.tenantId, entryId],
  )
  return { baseEntryId: entryId, baseVersionId: rows.rows[0]?.latest_version_id ?? null }
}

async function writeNode(session: BranchSession, node: NodeWrite): Promise<void> {
  await upsertNode(session.tx, {
    tenantId: session.scope.tenantId, branchId: session.branch.id, principalId: session.auth.principal_id,
  }, node)
  if (!session.touched) await notifyBranchChange(session)
  session.touched = true
}

export { writeNode }

/**
 * Checks the path limit before new rows are written. Rewriting an existing row does not use a slot, so the caller first
 * checks whether the target row exists.
 */
export async function assertRoom(session: BranchSession, newRows: number): Promise<void> {
  if (newRows <= 0) return
  const used = await countNodes(session.tx, session.scope.tenantId, session.branch.id)
  if (used + newRows > session.limits.branchPaths) throw branchTooLarge(session.limits.branchPaths)
}

function prefixPath(path: ParsedPath, depth: number): ParsedPath {
  const names = path.names.slice(0, depth)
  return { display: `/${names.join("/")}`, names, keys: path.keys.slice(0, depth) }
}

/**
 * `mkdir -p`. Directories that exist on main need no row. Writing back a hidden directory does not revive the files
 * under it: their own whiteouts remain.
 */
export async function ensureParents(session: BranchSession, path: ParsedPath, resolved: ResolvedPath, field: string): Promise<void> {
  if (resolved.blockedAt !== undefined) throw notADirectory(field)
  const missing = resolved.ancestors.flatMap((kind, level) => (kind === undefined ? [level] : []))
  await assertRoom(session, missing.length)
  for (const level of missing) {
    const parent = prefixPath(path, level + 1)
    await writeNode(session, {
      path: parent, display: parent.display, op: "put", kind: "dir", mode: null, baseEntryId: null, baseVersionId: null,
    })
  }
}

/**
 * Charges storage once per sha256 per branch. Must be called before the new row is written; afterwards the bytes
 * already count as held.
 */
export async function chargeBlob(session: BranchSession, limits: DeveloperApiLimits, blob: { readonly sha256: string; readonly size: number }): Promise<void> {
  if (await heldBlob(session.tx, session.scope.tenantId, session.branch.id, blob.sha256) !== undefined) return
  await assertTenantUsageRoom(session.tx, limits, { tenantId: session.scope.tenantId, metric: "storage_bytes", amount: blob.size })
  await chargeSpaceUsage(session.tx, limits, { ...session.scope, metric: "storage_bytes", amount: blob.size })
}

/**
 * After a row is rewritten or deleted, releases bytes that nothing on the branch uses and records the location for the
 * sweeper. If another location with the same content remains, only this location is collected and no quota is returned:
 * quota is charged once per sha256.
 */
export async function releaseBlob(session: BranchSession, blob: CaptureOriginRow & { readonly sha256: string | null; readonly size: number | null }): Promise<void> {
  if (blob.sha256 === null || blob.size === null) return
  const { tenantId } = session.scope
  const { tx, branch } = session
  if (!await locationHeld(tx, tenantId, branch.id, blob)) await recordReleasedBlobs(tx, tenantId, [blob])
  if (await heldBlob(tx, tenantId, branch.id, blob.sha256) !== undefined) return
  await releaseStoredBytes(tx, { ...session.scope, amount: Number(blob.size) })
}

export type MainFile = CaptureOriginRow & {
  readonly version_id: string
  readonly kind: string
  readonly meta: Readonly<Record<string, unknown>>
  readonly sha256: string | null
}

/**
 * Reads the original of the latest version of a file on main. Rename and chmod copy it into the overlay, and patch
 * reads it.
 */
export async function readMainFile(db: Queryable, tenantId: string, entryId: string, field: string): Promise<MainFile> {
  const rows = await db.query<MainFile>(
    `SELECT v.id AS version_id, cap.kind, cap.meta, cap.l0_path, cap.object_ref, v.original_sha256 AS sha256
       FROM entries AS e
       JOIN versions AS v ON v.id = e.latest_version_id
       JOIN captures AS cap ON cap.version_id = v.id
      WHERE e.tenant = $1 AND e.id = $2 AND e.deleted = FALSE`,
    [tenantId, entryId],
  )
  const row = rows.rows[0]
  if (row === undefined) throw pathNotFound(field)
  return row
}

export type BlobFacts = CaptureOriginRow & {
  readonly sha256: string
  readonly size: number
  readonly mediaType: string
  readonly mode: string
}

function metaText(meta: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = meta[key]
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

/**
 * Byte facts of a file on main. An old entry in `content` form has no `original_sha256`, so it is read once to compute
 * it. The original is not copied: the node points at the capture on main, and `blobStillReferenced` keeps branch
 * reclaim from removing it.
 */
export async function mainBlobFacts(scoped: Engine, tenantId: string, file: MainFile): Promise<BlobFacts> {
  const origin = { l0_path: file.l0_path, object_ref: file.object_ref }
  const size = file.meta["size"]
  if (file.sha256 !== null && typeof size === "number") {
    return {
      ...origin, sha256: file.sha256, size,
      mediaType: metaText(file.meta, "mime") ?? "application/octet-stream",
      mode: metaText(file.meta, "mirabase.mode") ?? "644",
    }
  }
  const bytes = await readCaptureBytes(scoped, tenantId, captureOriginOf(origin))
  return {
    ...origin, sha256: hashBytes(bytes), size: bytes.byteLength,
    mediaType: metaText(file.meta, "mime") ?? (file.kind === "content" ? "text/plain" : "application/octet-stream"),
    mode: metaText(file.meta, "mirabase.mode") ?? "644",
  }
}

export function fileNodeWrite(input: {
  readonly path: ParsedPath
  readonly blob: BlobFacts
  readonly base: Base
}): NodeWrite {
  const { path, blob, base } = input
  return {
    path, display: path.display, op: "put", kind: "file",
    origin: { l0_path: blob.l0_path, object_ref: blob.object_ref },
    sha256: blob.sha256, sizeBytes: blob.size, mode: blob.mode, mediaType: blob.mediaType, ...base,
  }
}

export function nodeBlob(node: BranchNode): BlobFacts {
  if (node.sha256 === null || node.size_bytes === null || node.media_type === null || node.mode === null) {
    throw new EngineError("internal_error", 500, "branch node has no blob")
  }
  return {
    l0_path: node.l0_path, object_ref: node.object_ref, sha256: node.sha256, size: Number(node.size_bytes),
    mediaType: node.media_type, mode: node.mode,
  }
}
