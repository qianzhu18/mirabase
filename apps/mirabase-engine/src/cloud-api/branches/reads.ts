import { createHash } from "node:crypto"

import type { Queryable } from "@mirabase/database"
import { z } from "zod"

import { nodesByKeys, nodesUnder, pathKeyOf, readBranchChanges, type BranchNode, type BranchRow, type BranchScope } from "../../branches/store.js"
import { overlayEtagValue } from "../../branches/resolve.js"
import { unifiedDiff } from "../../branches/unified-diff.js"
import { readChanges, type ChangePage, type ChangeRow } from "../../change-feed/read.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { captureOriginOf, type CaptureOriginRow } from "../../entries/capture-origin.js"
import { parsePath, type ParsedPath } from "../../paths/normalize.js"
import { readTextOriginal } from "../text-original.js"
import type { VisibleOriginalCapture } from "../../entries/entry-store.js"

/** Read-only views of a branch: files, diff, change feed. */
export const BranchFileMetaSchema = z.object({
  branch_id: z.string(),
  path: z.string(),
  kind: z.enum(["file", "symlink"]),
  size: z.number().int().nonnegative().optional(),
  media_type: z.string().optional(),
  mode: z.string().optional(),
  sha256: z.string().optional(),
  etag: z.string().optional(),
  link_target: z.string().optional(),
  updated_at: z.string(),
}).strict()

export function branchFileMeta(branchId: string, node: BranchNode): z.infer<typeof BranchFileMetaSchema> {
  return {
    branch_id: branchId,
    path: node.path,
    kind: node.kind === "symlink" ? "symlink" : "file",
    ...(node.size_bytes === null ? {} : { size: Number(node.size_bytes) }),
    ...(node.media_type === null ? {} : { media_type: node.media_type }),
    ...(node.mode === null ? {} : { mode: node.mode }),
    ...(node.sha256 === null ? {} : { sha256: node.sha256, etag: `"${overlayEtagValue(node.sha256)}"` }),
    ...(node.link_target === null ? {} : { link_target: node.link_target }),
    updated_at: node.updated_at,
  }
}

/**
 * Builds the input of `openOriginal`. Branch bytes have no processing state, and the declared length is the one
 * recorded on the node.
 */
export function overlayCapture(node: BranchNode, fileName: string): VisibleOriginalCapture {
  return {
    indexState: "indexed",
    origin: captureOriginOf(node),
    kind: "file",
    mediaType: node.media_type ?? "application/octet-stream",
    fileName,
    declaredLength: Number(node.size_bytes ?? 0),
  }
}

const TEXT_READ_MAX_BYTES = 16 * 1024 * 1024

async function readTextOf(engine: Engine, tenantId: string, origin: CaptureOriginRow, file: { readonly fileName: string; readonly mediaType: string }): Promise<string | undefined> {
  const read = await readTextOriginal(engine, tenantId, captureOriginOf(origin), file, TEXT_READ_MAX_BYTES)
  return read.kind === "text" ? read.text : undefined
}

/** `view=text` accepts only text originals: branch content is not parsed, so a PDF has no text view. */
export async function overlayText(engine: Engine, tenantId: string, node: BranchNode, fileName: string): Promise<string> {
  const text = await readTextOf(engine, tenantId, node, { fileName, mediaType: node.media_type ?? "application/octet-stream" })
  if (text === undefined) {
    throw new EngineError("view_not_available", 422, "branch content is not processed; only text files have view=text", "view")
  }
  return text
}

export const BranchDiffItemSchema = z.object({
  path: z.string(),
  change: z.enum(["added", "modified", "deleted"]),
  kind: z.enum(["file", "symlink", "dir"]),
  size: z.number().int().nonnegative().optional(),
  mode: z.string().optional(),
  sha256: z.string().optional(),
  base_version_id: z.string().optional(),
  unified_diff: z.string().optional(),
  /** Why a text file has no diff. */
  diff_omitted: z.enum(["too_large"]).optional(),
}).strict()

export type BranchDiffItem = z.infer<typeof BranchDiffItemSchema>

/**
 * Only one page is compared, so reads per page are bounded: a 1 MiB file is read twice, and a page has at most a
 * hundred entries.
 */
const DIFF_TEXT_MAX_BYTES = 1024 * 1024

type BaseFile = CaptureOriginRow & { readonly meta: Readonly<Record<string, unknown>>; readonly kind: string }

async function readBaseText(engine: Engine, tenantId: string, versionId: string, fileName: string): Promise<string | undefined> {
  const rows = await engine.db.query<BaseFile>(
    `SELECT cap.l0_path, cap.object_ref, cap.meta, cap.kind FROM captures AS cap
       JOIN versions AS v ON v.id = cap.version_id WHERE v.id = $1`,
    [versionId],
  )
  const base = rows.rows[0]
  if (base === undefined) return undefined
  const declared = typeof base.meta["filename"] === "string" ? base.meta["filename"] : fileName
  const mime = typeof base.meta["mime"] === "string" ? base.meta["mime"] : base.kind === "content" ? "text/plain" : "application/octet-stream"
  const size = base.meta["size"]
  if (typeof size === "number" && size > DIFF_TEXT_MAX_BYTES) return undefined
  return readTextOf(engine, tenantId, base, { fileName: declared, mediaType: mime })
}

function diffChange(node: BranchNode): BranchDiffItem["change"] {
  if (node.op === "delete") return "deleted"
  return node.base_version_id === null ? "added" : "modified"
}

async function textDiff(engine: Engine, tenantId: string, node: BranchNode): Promise<Pick<BranchDiffItem, "unified_diff" | "diff_omitted">> {
  if (node.kind !== "file") return {}
  const fileName = node.path.slice(node.path.lastIndexOf("/") + 1)
  const before = node.base_version_id === null ? "" : await readBaseText(engine, tenantId, node.base_version_id, fileName)
  if (node.op === "delete") {
    if (before === undefined) return {}
    const diff = unifiedDiff(before, "", { before: node.path, after: "/dev/null" })
    return diff === undefined ? { diff_omitted: "too_large" } : { unified_diff: diff }
  }
  if (Number(node.size_bytes ?? 0) > DIFF_TEXT_MAX_BYTES) return {}
  const after = await readTextOf(engine, tenantId, node, { fileName, mediaType: node.media_type ?? "application/octet-stream" })
  if (after === undefined || before === undefined) return {}
  const diff = unifiedDiff(before, after, { before: node.base_version_id === null ? "/dev/null" : node.path, after: node.path })
  return diff === undefined ? { diff_omitted: "too_large" } : { unified_diff: diff }
}

export type BranchDiffPage = { readonly data: readonly BranchDiffItem[]; readonly next_cursor?: string }

/**
 * Reads path-level changes, paged by `path_key`: stable but not alphabetical, the same trade-off as the recursive
 * `tree`. A `path` that names a file selects that file; a directory selects its subtree.
 */
export async function readBranchDiff(
  engine: Engine,
  scope: BranchScope,
  branch: BranchRow,
  query: { readonly path: ParsedPath | undefined; readonly limit: number; readonly cursor: string | undefined },
): Promise<BranchDiffPage> {
  const { tenantId } = scope
  const { path, limit, cursor } = query
  const rows = path === undefined
    ? await nodesUnder(engine.db, tenantId, branch.id, { display: "/", names: [], keys: [] })
    : [
      ...(await nodesByKeys(engine.db, tenantId, branch.id, [pathKeyOf(path)])).values(),
      ...await nodesUnder(engine.db, tenantId, branch.id, path),
    ].sort((a, b) => (a.path_key < b.path_key ? -1 : 1))
  const pending = rows.filter((node) => cursor === undefined || node.path_key > cursor)
  const page = pending.slice(0, limit)
  const data: BranchDiffItem[] = []
  for (const node of page) {
    data.push({
      path: node.path,
      change: diffChange(node),
      kind: node.kind,
      ...(node.size_bytes === null ? {} : { size: Number(node.size_bytes) }),
      ...(node.mode === null ? {} : { mode: node.mode }),
      ...(node.sha256 === null ? {} : { sha256: node.sha256 }),
      ...(node.base_version_id === null ? {} : { base_version_id: node.base_version_id }),
      ...await textDiff(engine, tenantId, node),
    })
  }
  const last = page.at(-1)
  return { data, ...(pending.length > limit && last !== undefined ? { next_cursor: last.path_key } : {}) }
}

type FeedPosition = { readonly main: bigint; readonly branch: bigint }

function feedTag(scope: BranchScope, branchId: string): string {
  return createHash("sha256").update(JSON.stringify([scope.tenantId, scope.spaceId, branchId]), "utf8").digest("hex").slice(0, 16)
}

export function branchChangeCursor(scope: BranchScope, branchId: string, position: FeedPosition): string {
  return `chb1.${feedTag(scope, branchId)}.${position.main.toString()}.${position.branch.toString()}`
}

export function parseBranchChangeCursor(scope: BranchScope, branchId: string, cursor: string): FeedPosition {
  const match = /^chb1\.([0-9a-f]{16})\.(\d{1,19})\.(\d{1,19})$/u.exec(cursor)
  if (match?.[1] !== feedTag(scope, branchId) || match[2] === undefined || match[3] === undefined) {
    throw new EngineError("validation_error", 422, "cursor does not belong to this branch", "cursor")
  }
  return { main: BigInt(match[2]), branch: BigInt(match[3]) }
}

export async function latestBranchPosition(db: Queryable, scope: BranchScope, branch: BranchRow): Promise<FeedPosition> {
  const rows = await db.query<{ readonly seq: string }>(
    "SELECT seq::text AS seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2",
    [scope.tenantId, scope.spaceId],
  )
  return { main: BigInt(rows.rows[0]?.seq ?? "0"), branch: BigInt(branch.change_seq) }
}

export type BranchChange = {
  readonly source: "branch" | "main"
  readonly seq: number
  readonly op: ChangeRow["op"]
  readonly path?: string
  readonly kind?: BranchNode["kind"]
  readonly entry_id?: string
  readonly version_id?: string
  readonly actor_principal_id?: string
  readonly created_at: string
}

export type BranchChangePage = { readonly data: readonly BranchChange[]; readonly cursor: string; readonly has_more: boolean }

function cursorExpired(): EngineError {
  return new EngineError("cursor_expired", 410, "this cursor is older than the branch's last rollback; resync from tree", "cursor")
}

function changePath(row: ChangeRow): ParsedPath | undefined {
  return row.path === undefined ? undefined : parsePath(row.path)
}

/** Events on main for paths hidden by the overlay are omitted: a reader of this branch does not see those changes. */
async function visibleMainChanges(db: Queryable, scope: BranchScope, branchId: string, page: ChangePage): Promise<readonly ChangeRow[]> {
  const keys = page.data.flatMap((row) => {
    const path = changePath(row)
    return path === undefined ? [] : [pathKeyOf(path)]
  })
  const shadowed = await nodesByKeys(db, scope.tenantId, branchId, keys)
  return page.data.filter((row) => {
    const path = changePath(row)
    return path === undefined || !shadowed.has(pathKeyOf(path))
  })
}

/**
 * Change feed from the branch's point of view: the branch's own changes first, then the changes on main that show
 * through. The branch half is a compacted log that keeps only the latest change per path, so the caller learns which
 * paths to re-read, not a full history. The cursor carries two independent sequence numbers.
 *
 * Rollback and purge delete rows, so the compacted log loses those paths; an older cursor gets 410 and the caller
 * restarts from `tree`.
 */
export async function readBranchFeed(
  db: Queryable,
  scope: BranchScope,
  branch: BranchRow,
  input: { readonly after: FeedPosition; readonly limit: number },
): Promise<BranchChangePage> {
  const { after, limit } = input
  if (after.branch < BigInt(branch.reset_seq) || after.branch > BigInt(branch.change_seq)) throw cursorExpired()
  const rows = await readBranchChanges(db, scope.tenantId, branch.id, { after: after.branch, limit: limit + 1 })
  const own = rows.slice(0, limit)
  const lastOwn = own.at(-1)
  const data: BranchChange[] = own.map((row) => ({
    source: "branch",
    seq: Number(row.change_seq),
    op: row.op === "delete" ? "delete" : row.base_version_id === null ? "create" : "update",
    path: row.path,
    kind: row.kind,
    ...(row.sha256 === null ? {} : { version_id: overlayEtagValue(row.sha256) }),
    actor_principal_id: row.updated_by,
    created_at: row.updated_at,
  }))
  const room = limit - data.length
  const main = await readChanges(db, scope, { after: after.main, limit: Math.max(room, 1) })
  const position: FeedPosition = {
    branch: lastOwn === undefined ? after.branch : BigInt(lastOwn.change_seq),
    main: room === 0 ? after.main : BigInt(main.data.at(-1)?.seq ?? after.main),
  }
  if (room > 0) {
    for (const row of await visibleMainChanges(db, scope, branch.id, main)) data.push({ ...row, source: "main" })
  }
  return {
    data,
    cursor: branchChangeCursor(scope, branch.id, position),
    has_more: rows.length > limit || main.has_more || (room === 0 && main.data.length > 0),
  }
}
