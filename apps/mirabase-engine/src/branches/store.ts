import type { Queryable, Transaction } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import type { CaptureOriginRow } from "../entries/capture-origin.js"
import { newId } from "../ids.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { parentPath, pathDigest, type ParsedPath } from "../paths/normalize.js"

/**
 * Reads and writes of the branch tables. Path rules follow `paths/normalize.ts`: a branch is an overlay on main, so the
 * same path must resolve to the same key.
 *
 * No authorization is checked here. A writer must hold the Space write lock and then lock the branch row
 * (`cloud-api/branches/session.ts`), so writes to one branch are serial and read-then-write here needs no race
 * protection.
 */
export type BranchState = "active" | "merged" | "abandoned"

export type BranchScope = { readonly tenantId: string; readonly spaceId: string }

export type BranchRow = {
  readonly id: string
  readonly space_id: string
  readonly name: string
  readonly parent_branch_id: string | null
  readonly base_change_seq: string
  readonly state: BranchState
  readonly created_by: string
  readonly ttl_days: number
  readonly expires_at: string
  readonly closed_at: string | null
  readonly change_seq: string
  readonly reset_seq: string
  readonly created_at: string
  readonly updated_at: string
  /** `expires_at` has passed but the sweep has not reached the branch yet. Writes treat it as `abandoned`. */
  readonly expired: boolean
}

export type BranchNodeOp = "put" | "delete"
export type BranchNodeKind = "file" | "symlink" | "dir"

export type BranchNode = CaptureOriginRow & {
  readonly path_key: string
  readonly parent_key: string
  readonly path: string
  readonly path_norm: string
  readonly op: BranchNodeOp
  readonly kind: BranchNodeKind
  readonly sha256: string | null
  readonly size_bytes: number | null
  readonly mode: string | null
  readonly media_type: string | null
  readonly link_target: string | null
  readonly base_entry_id: string | null
  readonly base_version_id: string | null
  readonly updated_at: string
}

const BRANCH_COLUMNS = `
  b.id, b.space_id, b.name, b.parent_branch_id, b.base_change_seq::text AS base_change_seq, b.state, b.created_by, b.ttl_days,
  ${utcTimestampText("b.expires_at")} AS expires_at,
  CASE WHEN b.closed_at IS NULL THEN NULL ELSE ${utcTimestampText("b.closed_at")} END AS closed_at,
  b.change_seq::text AS change_seq, b.reset_seq::text AS reset_seq,
  ${utcTimestampText("b.created_at")} AS created_at, ${utcTimestampText("b.updated_at")} AS updated_at,
  b.expires_at <= now() AS expired`

const NODE_COPY_COLUMNS = `path_key, parent_key, path, path_norm, op, kind, l0_path, object_ref, sha256, size_bytes, mode,
  media_type, link_target, base_entry_id, base_version_id, updated_by, updated_at`

const NODE_READ_COLUMNS = `path_key, parent_key, path, path_norm, op, kind, l0_path, object_ref, sha256, size_bytes, mode,
  media_type, link_target, base_entry_id, base_version_id, ${utcTimestampText("updated_at")} AS updated_at`

export function pathKeyOf(path: ParsedPath): string {
  return pathDigest(path)
}

/**
 * The normalized path text; subtree ranges are prefix comparisons. A name cannot contain `/`, so `/a/` never matches
 * `/ab`.
 */
export function pathNormOf(path: ParsedPath): string {
  return `/${path.keys.join("/")}`
}

/** Keys of every prefix from the first level below the root to the path itself, in path order. */
export function prefixKeysOf(path: ParsedPath): readonly string[] {
  return path.keys.map((_key, index) => pathDigest({ ...path, keys: path.keys.slice(0, index + 1) }))
}

export function branchNotFound(): EngineError {
  return new EngineError("branch_not_found", 404, "Branch not found", "branch")
}

export function branchNotActive(state: string): EngineError {
  return new EngineError("branch_not_active", 409, `this branch is ${state} and takes no more changes`, "branch")
}

export async function readBranch(db: Queryable, scope: BranchScope, branchId: string): Promise<BranchRow | undefined> {
  const rows = await db.query<BranchRow>(
    `SELECT ${BRANCH_COLUMNS} FROM branches AS b WHERE b.tenant = $1 AND b.space_id = $2 AND b.id = $3`,
    [scope.tenantId, scope.spaceId, branchId],
  )
  return rows.rows[0]
}

export async function requireBranch(db: Queryable, scope: BranchScope, branchId: string): Promise<BranchRow> {
  const branch = await readBranch(db, scope, branchId)
  if (branch === undefined) throw branchNotFound()
  return branch
}

/** The caller already holds the Space write lock; the Space is locked first. */
export async function lockBranch(tx: Transaction, scope: BranchScope, branchId: string): Promise<BranchRow> {
  const rows = await tx.query<BranchRow>(
    `SELECT ${BRANCH_COLUMNS} FROM branches AS b WHERE b.tenant = $1 AND b.space_id = $2 AND b.id = $3 FOR UPDATE OF b`,
    [scope.tenantId, scope.spaceId, branchId],
  )
  const branch = rows.rows[0]
  if (branch === undefined) throw branchNotFound()
  return branch
}

export function assertBranchActive(branch: BranchRow): void {
  if (branch.state !== "active") throw branchNotActive(branch.state)
  if (branch.expired) throw branchNotActive("abandoned")
}

export type BranchListRow = BranchRow & { readonly main_changed_paths: number }

/**
 * `main_changed_paths`: the number of paths changed on main since the base. Events whose path was erased by a purge
 * count once per entry. Events are kept for 90 days, so older drift is not counted and the number can only be too
 * small.
 */
const MAIN_CHANGED_PATHS = `(
  SELECT count(DISTINCT COALESCE(event.path, event.entry_id))::int FROM space_change_events AS event
   WHERE event.tenant = b.tenant AND event.space_id = b.space_id AND event.seq > b.base_change_seq
) AS main_changed_paths`

export async function readBranchWithDrift(db: Queryable, scope: BranchScope, branchId: string): Promise<BranchListRow | undefined> {
  const rows = await db.query<BranchListRow>(
    `SELECT ${BRANCH_COLUMNS}, ${MAIN_CHANGED_PATHS} FROM branches AS b
      WHERE b.tenant = $1 AND b.space_id = $2 AND b.id = $3`,
    [scope.tenantId, scope.spaceId, branchId],
  )
  return rows.rows[0]
}

export async function listBranches(
  db: Queryable,
  scope: BranchScope,
  page: { readonly limit: number; readonly after?: string },
): Promise<readonly BranchListRow[]> {
  const params: unknown[] = [scope.tenantId, scope.spaceId]
  const after = page.after === undefined ? "" : `AND b.id > $${String(params.push(page.after))}`
  const rows = await db.query<BranchListRow>(
    `SELECT ${BRANCH_COLUMNS}, ${MAIN_CHANGED_PATHS} FROM branches AS b
      WHERE b.tenant = $1 AND b.space_id = $2 ${after}
      ORDER BY b.id LIMIT $${String(params.push(page.limit))}`,
    params,
  )
  return rows.rows
}

export async function countActiveBranches(tx: Transaction, scope: BranchScope): Promise<number> {
  const rows = await tx.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM branches WHERE tenant = $1 AND space_id = $2 AND state = 'active'",
    [scope.tenantId, scope.spaceId],
  )
  return rows.rows[0]?.count ?? 0
}

export async function activeNameTaken(tx: Transaction, scope: BranchScope, name: string, exceptId?: string): Promise<boolean> {
  const rows = await tx.query(
    "SELECT 1 FROM branches WHERE tenant = $1 AND space_id = $2 AND name = $3 AND state = 'active' AND id <> $4",
    [scope.tenantId, scope.spaceId, name, exceptId ?? ""],
  )
  return rows.rows.length > 0
}

/** No head row means the Space has no events; the sequence starts at 0. */
export async function currentChangeSeq(tx: Transaction, scope: BranchScope): Promise<string> {
  const rows = await tx.query<{ readonly seq: string }>(
    "SELECT seq::text AS seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2",
    [scope.tenantId, scope.spaceId],
  )
  return rows.rows[0]?.seq ?? "0"
}

export async function insertBranch(tx: Transaction, scope: BranchScope, input: {
  readonly id: string
  readonly name: string
  readonly parentBranchId: string | null
  readonly baseChangeSeq: string
  readonly createdBy: string
  readonly ttlDays: number
}): Promise<void> {
  await tx.query(
    `INSERT INTO branches (tenant, id, space_id, name, parent_branch_id, base_change_seq, created_by, ttl_days, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6::bigint, $7, $8::int, now() + make_interval(days => $8::int))`,
    [scope.tenantId, input.id, scope.spaceId, input.name, input.parentBranchId, input.baseChangeSeq, input.createdBy, input.ttlDays],
  )
}

export async function patchBranch(tx: Transaction, scope: BranchScope, branchId: string, input: {
  readonly name?: string | undefined
  readonly ttlDays?: number | undefined
}): Promise<void> {
  await tx.query(
    `UPDATE branches
        SET name = COALESCE($4, name),
            ttl_days = COALESCE($5::int, ttl_days),
            expires_at = CASE WHEN $5::int IS NULL THEN expires_at ELSE now() + make_interval(days => $5::int) END,
            updated_at = now()
      WHERE tenant = $1 AND space_id = $2 AND id = $3`,
    [scope.tenantId, scope.spaceId, branchId, input.name ?? null, input.ttlDays ?? null],
  )
}

export async function closeBranch(tx: Transaction, scope: BranchScope, branchId: string, state: "merged" | "abandoned"): Promise<void> {
  await tx.query(
    `UPDATE branches SET state = $4, closed_at = now(), updated_at = now()
      WHERE tenant = $1 AND space_id = $2 AND id = $3`,
    [scope.tenantId, scope.spaceId, branchId, state],
  )
}

/**
 * Closes the branches of a deleted Space: open ones become `abandoned`, and every branch's close time is moved before
 * the reclaim period so the next `sweepExpiredBranches` reclaims them. Branch content is not in `versions`, so deleting
 * entries does not remove it.
 */
export async function abandonSpaceBranches(tx: Transaction, scope: BranchScope, reclaimDays: number): Promise<void> {
  await tx.query(
    `UPDATE branches
        SET state = CASE WHEN state = 'active' THEN 'abandoned' ELSE state END,
            closed_at = now() - make_interval(days => $3::int), updated_at = now()
      WHERE tenant = $1 AND space_id = $2`,
    [scope.tenantId, scope.spaceId, reclaimDays],
  )
}

export async function nodesByKeys(
  db: Queryable,
  tenantId: string,
  branchId: string,
  keys: readonly string[],
): Promise<ReadonlyMap<string, BranchNode>> {
  if (keys.length === 0) return new Map()
  const rows = await db.query<BranchNode>(
    `SELECT ${NODE_READ_COLUMNS} FROM branch_nodes WHERE tenant = $1 AND branch_id = $2 AND path_key = ANY($3::text[])`,
    [tenantId, branchId, keys],
  )
  return new Map(rows.rows.map((row) => [row.path_key, row]))
}

export async function childNodes(db: Queryable, tenantId: string, branchId: string, parent: ParsedPath): Promise<readonly BranchNode[]> {
  const rows = await db.query<BranchNode>(
    `SELECT ${NODE_READ_COLUMNS} FROM branch_nodes WHERE tenant = $1 AND branch_id = $2 AND parent_key = $3`,
    [tenantId, branchId, pathKeyOf(parent)],
  )
  return rows.rows
}

/** Rows in the subtree, excluding `base` itself. The path limit per branch keeps this scan cheap. */
export async function nodesUnder(db: Queryable, tenantId: string, branchId: string, base: ParsedPath): Promise<readonly BranchNode[]> {
  const prefix = base.keys.length === 0 ? "/" : `${pathNormOf(base)}/`
  const rows = await db.query<BranchNode>(
    `SELECT ${NODE_READ_COLUMNS} FROM branch_nodes
      WHERE tenant = $1 AND branch_id = $2 AND starts_with(path_norm, $3)
      ORDER BY path_key`,
    [tenantId, branchId, prefix],
  )
  return rows.rows
}

/** Names are unique among active branches; a closed branch can only be found by id. */
export async function activeBranchIdByName(db: Queryable, scope: BranchScope, name: string): Promise<string | undefined> {
  const rows = await db.query<{ readonly id: string }>(
    "SELECT id FROM branches WHERE tenant = $1 AND space_id = $2 AND name = $3 AND state = 'active'",
    [scope.tenantId, scope.spaceId, name],
  )
  return rows.rows[0]?.id
}

export type BranchObject = CaptureOriginRow & { readonly sha256: string; readonly size_bytes: number }

export async function readBranchObject(db: Queryable, tenantId: string, branchId: string, sha256: string): Promise<BranchObject | undefined> {
  const rows = await db.query<BranchObject>(
    `SELECT sha256, l0_path, object_ref, size_bytes FROM branch_objects WHERE tenant = $1 AND branch_id = $2 AND sha256 = $3`,
    [tenantId, branchId, sha256],
  )
  const row = rows.rows[0]
  return row === undefined ? undefined : { ...row, size_bytes: Number(row.size_bytes) }
}

/**
 * Storing an object counts as a write and extends the expiry. The sequence is unchanged: objects are not part of the
 * change feed.
 */
export async function insertBranchObject(tx: Transaction, input: {
  readonly tenantId: string
  readonly branchId: string
  readonly sha256: string
  readonly origin: CaptureOriginRow
  readonly size: number
  readonly createdBy: string
}): Promise<void> {
  await tx.query(
    `INSERT INTO branch_objects (tenant, branch_id, sha256, l0_path, object_ref, size_bytes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [input.tenantId, input.branchId, input.sha256, input.origin.l0_path, input.origin.object_ref, input.size, input.createdBy],
  )
  await tx.query(
    `UPDATE branches SET updated_at = now(), expires_at = GREATEST(expires_at, now() + make_interval(days => ttl_days))
      WHERE tenant = $1 AND id = $2`,
    [input.tenantId, input.branchId],
  )
}

/**
 * A child branch opened from a branch or checkpoint takes the parent's objects so the bundle chain stays connected.
 * Bytes are shared; usage is metered per branch.
 */
export async function copyBranchObjects(tx: Transaction, input: { readonly tenantId: string; readonly fromBranchId: string; readonly targetBranchId: string }): Promise<void> {
  await tx.query(
    `INSERT INTO branch_objects (tenant, branch_id, sha256, l0_path, object_ref, size_bytes, created_by)
     SELECT tenant, $3, sha256, l0_path, object_ref, size_bytes, created_by
       FROM branch_objects WHERE tenant = $1 AND branch_id = $2`,
    [input.tenantId, input.fromBranchId, input.targetBranchId],
  )
}

export async function countNodes(tx: Queryable, tenantId: string, branchId: string): Promise<number> {
  const rows = await tx.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM branch_nodes WHERE tenant = $1 AND branch_id = $2",
    [tenantId, branchId],
  )
  return rows.rows[0]?.count ?? 0
}

export type NodeWrite = {
  readonly path: ParsedPath
  readonly display: string
  readonly op: BranchNodeOp
  readonly kind: BranchNodeKind
  readonly origin?: CaptureOriginRow
  readonly sha256?: string | null
  readonly sizeBytes?: number | null
  readonly mode?: string | null
  readonly mediaType?: string | null
  readonly linkTarget?: string | null
  readonly baseEntryId: string | null
  readonly baseVersionId: string | null
}

/**
 * Writes a row and increments the branch sequence in one statement. This also extends the expiry, which counts from the
 * last write. A repeated write to the same path keeps the base: `base_version_id` is recorded only on the first write
 * and is what merge uses to detect conflicts.
 */
export async function upsertNode(
  tx: Transaction,
  input: { readonly tenantId: string; readonly branchId: string; readonly principalId: string },
  node: NodeWrite,
): Promise<void> {
  await tx.query(
    `WITH seq AS (
       UPDATE branches
          SET change_seq = change_seq + 1, updated_at = now(),
              expires_at = GREATEST(expires_at, now() + make_interval(days => ttl_days))
        WHERE tenant = $1 AND id = $2
        RETURNING change_seq
     )
     INSERT INTO branch_nodes (tenant, branch_id, path_key, parent_key, path, path_norm, op, kind, l0_path, object_ref,
                               sha256, size_bytes, mode, media_type, link_target, base_entry_id, base_version_id,
                               updated_by, change_seq)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::bigint, $13, $14, $15, $16, $17, $18, seq.change_seq FROM seq
     ON CONFLICT (tenant, branch_id, path_key) DO UPDATE
       SET path = EXCLUDED.path, op = EXCLUDED.op, kind = EXCLUDED.kind, l0_path = EXCLUDED.l0_path,
           object_ref = EXCLUDED.object_ref, sha256 = EXCLUDED.sha256, size_bytes = EXCLUDED.size_bytes,
           mode = EXCLUDED.mode, media_type = EXCLUDED.media_type, link_target = EXCLUDED.link_target,
           updated_by = EXCLUDED.updated_by, updated_at = now(), change_seq = EXCLUDED.change_seq`,
    [
      input.tenantId, input.branchId, pathKeyOf(node.path), pathDigest(parentPath(node.path)), node.display, pathNormOf(node.path),
      node.op, node.kind, node.origin?.l0_path ?? null, node.origin?.object_ref ?? null,
      node.sha256 ?? null, node.sizeBytes ?? null, node.mode ?? null, node.mediaType ?? null, node.linkTarget ?? null,
      node.baseEntryId, node.baseVersionId, input.principalId,
    ],
  )
}

export async function deleteNodes(tx: Transaction, tenantId: string, branchId: string, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return
  await tx.query(
    "DELETE FROM branch_nodes WHERE tenant = $1 AND branch_id = $2 AND path_key = ANY($3::text[])",
    [tenantId, branchId, keys],
  )
}

/**
 * Once rows are deleted the compacted log lacks those paths, so older cursors cannot continue and must restart from
 * `tree`.
 */
export async function resetBranchFeed(tx: Queryable, tenantId: string, branchId: string): Promise<void> {
  await tx.query(
    `UPDATE branches SET change_seq = change_seq + 1, reset_seq = change_seq + 1, updated_at = now()
      WHERE tenant = $1 AND id = $2`,
    [tenantId, branchId],
  )
}

export type HeldBlob = CaptureOriginRow & { readonly size_bytes: number }

/**
 * Returns a blob this branch already holds (in a current node or any checkpoint). The same sha256 is neither stored nor
 * metered twice per branch. The content may exist at several locations; only one is returned.
 */
export async function heldBlob(tx: Queryable, tenantId: string, branchId: string, sha256: string): Promise<HeldBlob | undefined> {
  const rows = await tx.query<HeldBlob>(
    `SELECT l0_path, object_ref, size_bytes FROM branch_nodes
      WHERE tenant = $1 AND branch_id = $2 AND sha256 = $3
     UNION ALL
     SELECT node.l0_path, node.object_ref, node.size_bytes
       FROM branch_checkpoint_nodes AS node
       JOIN branch_checkpoints AS checkpoint ON checkpoint.tenant = node.tenant AND checkpoint.id = node.checkpoint_id
      WHERE node.tenant = $1 AND checkpoint.branch_id = $2 AND node.sha256 = $3
     UNION ALL
     SELECT l0_path, object_ref, size_bytes FROM branch_objects
      WHERE tenant = $1 AND branch_id = $2 AND sha256 = $3
     LIMIT 1`,
    [tenantId, branchId, sha256],
  )
  return rows.rows[0]
}

export async function locationHeld(tx: Queryable, tenantId: string, branchId: string, blob: CaptureOriginRow): Promise<boolean> {
  const rows = await tx.query<{ readonly held: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM branch_nodes WHERE tenant = $1 AND branch_id = $2 AND (object_ref = $3 OR l0_path = $4))
       OR EXISTS (SELECT 1 FROM branch_checkpoint_nodes AS node
                    JOIN branch_checkpoints AS checkpoint ON checkpoint.tenant = node.tenant AND checkpoint.id = node.checkpoint_id
                   WHERE node.tenant = $1 AND checkpoint.branch_id = $2 AND (node.object_ref = $3 OR node.l0_path = $4))
       OR EXISTS (SELECT 1 FROM branch_objects WHERE tenant = $1 AND branch_id = $2 AND (object_ref = $3 OR l0_path = $4))
     ) AS held`,
    [tenantId, branchId, blob.object_ref, blob.l0_path],
  )
  return rows.rows[0]?.held === true
}

/** Total bytes held by the branch, counting each sha256 once. Returned to `storage_bytes` on reclaim. */
export async function heldBytes(tx: Queryable, tenantId: string, branchId: string): Promise<number> {
  const rows = await tx.query<{ readonly bytes: number }>(
    `SELECT COALESCE(sum(size_bytes), 0)::bigint AS bytes FROM (
       SELECT sha256, max(size_bytes) AS size_bytes FROM (
         SELECT sha256, size_bytes FROM branch_nodes WHERE tenant = $1 AND branch_id = $2 AND sha256 IS NOT NULL
         UNION ALL
         SELECT node.sha256, node.size_bytes
           FROM branch_checkpoint_nodes AS node
           JOIN branch_checkpoints AS checkpoint ON checkpoint.tenant = node.tenant AND checkpoint.id = node.checkpoint_id
          WHERE node.tenant = $1 AND checkpoint.branch_id = $2 AND node.sha256 IS NOT NULL
         UNION ALL
         SELECT sha256, size_bytes FROM branch_objects WHERE tenant = $1 AND branch_id = $2
       ) AS held GROUP BY sha256
     ) AS distinct_held`,
    [tenantId, branchId],
  )
  return Number(rows.rows[0]?.bytes ?? 0)
}

/**
 * Records locations no longer used by the branch, in the same transaction, for the sweep to delete. Other tables may
 * still use them; the sweep checks again.
 */
export async function recordReleasedBlobs(tx: Queryable, tenantId: string, blobs: readonly CaptureOriginRow[]): Promise<void> {
  if (blobs.length === 0) return
  await tx.query(
    `INSERT INTO branch_released_blobs (tenant, id, l0_path, object_ref)
     SELECT $1, id, l0_path, object_ref
       FROM unnest($2::text[], $3::text[], $4::text[]) AS blob(id, l0_path, object_ref)`,
    [tenantId, blobs.map(() => newId("blb")), blobs.map((blob) => blob.l0_path), blobs.map((blob) => blob.object_ref)],
  )
}

export async function branchBlobs(db: Queryable, tenantId: string, branchId: string): Promise<readonly CaptureOriginRow[]> {
  const rows = await db.query<CaptureOriginRow>(
    `SELECT l0_path, object_ref FROM branch_nodes
      WHERE tenant = $1 AND branch_id = $2 AND (l0_path IS NOT NULL OR object_ref IS NOT NULL)
     UNION
     SELECT node.l0_path, node.object_ref
       FROM branch_checkpoint_nodes AS node
       JOIN branch_checkpoints AS checkpoint ON checkpoint.tenant = node.tenant AND checkpoint.id = node.checkpoint_id
      WHERE node.tenant = $1 AND checkpoint.branch_id = $2 AND (node.l0_path IS NOT NULL OR node.object_ref IS NOT NULL)
     UNION
     SELECT l0_path, object_ref FROM branch_objects WHERE tenant = $1 AND branch_id = $2`,
    [tenantId, branchId],
  )
  return rows.rows
}

export type BranchCheckpointRow = {
  readonly id: string
  readonly branch_id: string
  readonly name: string
  readonly git: unknown
  readonly created_by: string
  readonly created_at: string
  readonly node_count: number
}

const CHECKPOINT_COLUMNS = `c.id, c.branch_id, c.name, c.git, c.created_by, ${utcTimestampText("c.created_at")} AS created_at,
  (SELECT count(*)::int FROM branch_checkpoint_nodes AS node WHERE node.tenant = c.tenant AND node.checkpoint_id = c.id) AS node_count`

export async function insertCheckpoint(tx: Transaction, input: {
  readonly tenantId: string
  readonly branchId: string
  readonly name: string
  readonly git: unknown
  readonly createdBy: string
}): Promise<BranchCheckpointRow> {
  const id = newId("bcp")
  await tx.query(
    `INSERT INTO branch_checkpoints (tenant, id, branch_id, name, git, created_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
    [input.tenantId, id, input.branchId, input.name, input.git === undefined ? null : JSON.stringify(input.git), input.createdBy],
  )
  await tx.query(
    `INSERT INTO branch_checkpoint_nodes (tenant, checkpoint_id, ${NODE_COPY_COLUMNS})
     SELECT tenant, $3, ${NODE_COPY_COLUMNS} FROM branch_nodes WHERE tenant = $1 AND branch_id = $2`,
    [input.tenantId, input.branchId, id],
  )
  const row = await readCheckpoint(tx, input.tenantId, id)
  if (row === undefined) throw new EngineError("internal_error", 500, "checkpoint was not written")
  return row
}

export async function readCheckpoint(db: Queryable, tenantId: string, checkpointId: string): Promise<BranchCheckpointRow | undefined> {
  const rows = await db.query<BranchCheckpointRow>(
    `SELECT ${CHECKPOINT_COLUMNS} FROM branch_checkpoints AS c WHERE c.tenant = $1 AND c.id = $2`,
    [tenantId, checkpointId],
  )
  return rows.rows[0]
}

export async function listCheckpoints(
  db: Queryable,
  tenantId: string,
  branchId: string,
  page: { readonly limit: number; readonly after?: string },
): Promise<readonly BranchCheckpointRow[]> {
  const params: unknown[] = [tenantId, branchId]
  // Newest first: an incremental bundle follows the most recent checkpoint with `git`. The cursor is the id of the last
  // checkpoint on the previous page.
  const after = page.after === undefined ? "" : `AND (c.created_at, c.id) < (
    SELECT last.created_at, last.id FROM branch_checkpoints AS last
     WHERE last.tenant = c.tenant AND last.id = $${String(params.push(page.after))})`
  const rows = await db.query<BranchCheckpointRow>(
    `SELECT ${CHECKPOINT_COLUMNS} FROM branch_checkpoints AS c
      WHERE c.tenant = $1 AND c.branch_id = $2 ${after}
      ORDER BY c.created_at DESC, c.id DESC LIMIT $${String(params.push(page.limit))}`,
    params,
  )
  return rows.rows
}

export async function countCheckpoints(tx: Queryable, tenantId: string, branchId: string): Promise<number> {
  const rows = await tx.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM branch_checkpoints WHERE tenant = $1 AND branch_id = $2",
    [tenantId, branchId],
  )
  return rows.rows[0]?.count ?? 0
}

/**
 * Resets to a checkpoint: the current nodes are replaced by its copy. Sequences are renumbered and `reset_seq` is
 * raised, so old cursors get 410.
 */
export async function replaceNodesFromCheckpoint(tx: Transaction, tenantId: string, branchId: string, checkpointId: string): Promise<void> {
  await tx.query("DELETE FROM branch_nodes WHERE tenant = $1 AND branch_id = $2", [tenantId, branchId])
  await copyCheckpointNodes(tx, { tenantId, checkpointId, targetBranchId: branchId })
  await resetBranchFeed(tx, tenantId, branchId)
}

async function copyCheckpointNodes(tx: Transaction, input: {
  readonly tenantId: string
  readonly checkpointId: string
  readonly targetBranchId: string
}): Promise<void> {
  await tx.query(
    `WITH copied AS (
       INSERT INTO branch_nodes (tenant, branch_id, change_seq, ${NODE_COPY_COLUMNS})
       SELECT node.tenant, $3, head.change_seq + row_number() OVER (ORDER BY node.path_key), ${NODE_COPY_COLUMNS.replaceAll(/\b(\w+)\b/g, "node.$1")}
         FROM branch_checkpoint_nodes AS node
         CROSS JOIN (SELECT change_seq FROM branches WHERE tenant = $1 AND id = $3) AS head
        WHERE node.tenant = $1 AND node.checkpoint_id = $2
       RETURNING 1
     )
     UPDATE branches SET change_seq = change_seq + (SELECT count(*) FROM copied), updated_at = now()
      WHERE tenant = $1 AND id = $3`,
    [input.tenantId, input.checkpointId, input.targetBranchId],
  )
}

/** Opens a child branch by copying all nodes. There is no parent chain: the read path is always overlay plus main. */
export async function copyNodesInto(tx: Transaction, input: {
  readonly tenantId: string
  readonly source: { readonly kind: "branch"; readonly branchId: string } | { readonly kind: "checkpoint"; readonly checkpointId: string }
  readonly targetBranchId: string
}): Promise<void> {
  const { tenantId, source, targetBranchId } = input
  if (source.kind === "checkpoint") {
    await copyCheckpointNodes(tx, { tenantId, checkpointId: source.checkpointId, targetBranchId })
    return
  }
  await tx.query(
    `WITH copied AS (
       INSERT INTO branch_nodes (tenant, branch_id, change_seq, ${NODE_COPY_COLUMNS})
       SELECT tenant, $3, row_number() OVER (ORDER BY path_key), ${NODE_COPY_COLUMNS}
         FROM branch_nodes WHERE tenant = $1 AND branch_id = $2
       RETURNING 1
     )
     UPDATE branches SET change_seq = (SELECT count(*) FROM copied), updated_at = now() WHERE tenant = $1 AND id = $3`,
    [tenantId, source.branchId, targetBranchId],
  )
}

export async function checkpointNodeCount(db: Queryable, tenantId: string, checkpointId: string): Promise<number> {
  const rows = await db.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM branch_checkpoint_nodes WHERE tenant = $1 AND checkpoint_id = $2",
    [tenantId, checkpointId],
  )
  return rows.rows[0]?.count ?? 0
}

export type BranchChangeRow = {
  readonly change_seq: string
  readonly path: string
  readonly op: BranchNodeOp
  readonly kind: BranchNodeKind
  readonly base_version_id: string | null
  readonly sha256: string | null
  readonly updated_by: string
  readonly updated_at: string
}

/** The compacted log: only the latest write per path, in write order. */
export async function readBranchChanges(
  db: Queryable,
  tenantId: string,
  branchId: string,
  input: { readonly after: bigint; readonly limit: number },
): Promise<readonly BranchChangeRow[]> {
  const rows = await db.query<BranchChangeRow>(
    `SELECT change_seq::text AS change_seq, path, op, kind, base_version_id, sha256, updated_by,
            ${utcTimestampText("updated_at")} AS updated_at
       FROM branch_nodes
      WHERE tenant = $1 AND branch_id = $2 AND change_seq > $3::bigint
      ORDER BY change_seq LIMIT $4`,
    [tenantId, branchId, input.after.toString(), input.limit],
  )
  return rows.rows
}
