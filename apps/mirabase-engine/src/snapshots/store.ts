import type { Queryable, Transaction } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { pathDigest, type ParsedPath } from "../paths/normalize.js"

/**
 * The only reader and writer of the two Space snapshot tables (migration 0101). It reads and writes snapshot rows only
 * and never touches `path_nodes`: to create a snapshot it reads the tree, and the caller first takes the Space's write
 * lock (`openPathWriter`), so the tree, each entry's latest version and the change sequence are from the same moment.
 */
export type SnapshotScope = { readonly tenantId: string; readonly spaceId: string }

export type SnapshotRow = {
  readonly id: string
  readonly space_id: string
  readonly name: string
  readonly file_count: number
  readonly change_seq: string
  readonly created_by: string
  readonly created_at: string
}

export type SnapshotFileRow = {
  readonly path: string
  readonly entry_id: string
  readonly version_id: string
  readonly ancestor_ids: readonly string[]
  readonly size_bytes: string | number
  readonly media_type: string
  readonly sha256: string | null
  readonly updated_at: string
}

export function snapshotNotFound(field = "snapshot"): EngineError {
  return new EngineError("snapshot_not_found", 404, "Snapshot not found", field)
}

export function isSnapshotId(value: string): boolean {
  return value.startsWith("snp_")
}

/**
 * When the caller has a read root, this counts the files inside it: the file count of the whole Space would reveal how
 * much lies outside. `$3` is the root, or NULL when there is none. The root is matched against the ancestors recorded
 * on the snapshot row at the time, the same rule as reading by snapshot.
 */
function snapshotColumns(rootParam: string): string {
  return `s.id, s.space_id, s.name, s.change_seq::text AS change_seq, s.created_by, ${utcTimestampText("s.created_at")} AS created_at,
    CASE WHEN ${rootParam}::text IS NULL THEN s.file_count
         ELSE (SELECT count(*)::int FROM space_snapshot_files AS f
                WHERE f.tenant = s.tenant AND f.snapshot_id = s.id AND f.ancestor_ids @> ARRAY[${rootParam}::text]) END AS file_count`
}

export async function countSnapshots(tx: Queryable, scope: SnapshotScope): Promise<number> {
  const rows = await tx.query<{ readonly count: number }>(
    "SELECT count(*)::int AS count FROM space_snapshots WHERE tenant = $1 AND space_id = $2",
    [scope.tenantId, scope.spaceId],
  )
  return rows.rows[0]?.count ?? 0
}

export async function snapshotNameTaken(tx: Queryable, scope: SnapshotScope, name: string): Promise<boolean> {
  const rows = await tx.query(
    "SELECT 1 FROM space_snapshots WHERE tenant = $1 AND space_id = $2 AND name = $3",
    [scope.tenantId, scope.spaceId, name],
  )
  return rows.rows.length > 0
}

/**
 * One statement materialises it: the file rows and the snapshot row are written in the same `INSERT … SELECT`, and
 * `change_seq` is read in the same statement. One extra row is fetched to detect the limit; when it is exceeded the
 * caller throws and the whole transaction rolls back. Only file nodes whose entry is still live (not in the trash) and
 * has a latest version are copied: the same set that `tree` lists. Names and normalised keys are joined in ancestor
 * order in the same statement, written the same way as `paths/tree.ts`.
 */
export async function materializeSnapshot(tx: Transaction, scope: SnapshotScope, input: {
  readonly id: string
  readonly name: string
  readonly createdBy: string
  readonly maxFiles: number
}): Promise<number> {
  const rows = await tx.query<{ readonly file_count: number }>(
    `WITH located AS (
       SELECT n.entry_id, e.latest_version_id AS version_id, n.ancestor_ids, n.updated_at,
              cap.meta, cap.kind AS capture_kind, ver.original_sha256,
              ARRAY(SELECT ancestor.name FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
                      JOIN path_nodes AS ancestor ON ancestor.tenant = n.tenant AND ancestor.id = step.id
                     ORDER BY step.position) || n.name AS names,
              ARRAY(SELECT ancestor.name_key::text FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
                      JOIN path_nodes AS ancestor ON ancestor.tenant = n.tenant AND ancestor.id = step.id
                     ORDER BY step.position) || n.name_key::text AS keys
         FROM path_nodes AS n
         JOIN entries AS e ON e.id = n.entry_id AND e.tenant = n.tenant AND e.deleted = FALSE AND e.latest_version_id IS NOT NULL
         JOIN versions AS ver ON ver.id = e.latest_version_id AND ver.entry_id = e.id
         LEFT JOIN captures AS cap ON cap.id = ver.capture_id AND cap.version_id = ver.id
        WHERE n.tenant = $1 AND n.space_id = $2 AND n.kind = 'file'
        LIMIT $6
     ), written AS (
       INSERT INTO space_snapshot_files
         (tenant, snapshot_id, path_key, parent_key, path, path_norm, entry_id, version_id, ancestor_ids,
          size_bytes, media_type, sha256, updated_at)
       SELECT $1, $3,
              encode(sha256(convert_to(array_to_string(keys, '/'), 'UTF8')), 'hex'),
              encode(sha256(convert_to(array_to_string(keys[1:cardinality(keys) - 1], '/'), 'UTF8')), 'hex'),
              '/' || array_to_string(names, '/'), '/' || array_to_string(keys, '/'),
              entry_id, version_id, ancestor_ids,
              CASE WHEN meta ->> 'size' ~ '^[0-9]{1,18}$' THEN (meta ->> 'size')::bigint ELSE 0 END,
              COALESCE(NULLIF(meta ->> 'mime', ''), CASE WHEN capture_kind = 'content' THEN 'text/plain' ELSE 'application/octet-stream' END),
              CASE WHEN original_sha256 ~ '^[0-9a-f]{64}$' THEN original_sha256 END,
              updated_at
         FROM located
       RETURNING 1
     )
     INSERT INTO space_snapshots (tenant, id, space_id, name, file_count, change_seq, created_by)
     SELECT $1, $3, $2, $4, (SELECT count(*)::int FROM written),
            COALESCE((SELECT seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2), 0), $5
     RETURNING file_count`,
    [scope.tenantId, scope.spaceId, input.id, input.name, input.createdBy, input.maxFiles + 1],
  )
  return rows.rows[0]?.file_count ?? 0
}

export async function readSnapshot(
  db: Queryable,
  tenantId: string,
  snapshotId: string,
  readRoot?: string,
): Promise<SnapshotRow | undefined> {
  const rows = await db.query<SnapshotRow>(
    `SELECT ${snapshotColumns("$3")} FROM space_snapshots AS s WHERE s.tenant = $1 AND s.id = $2`,
    [tenantId, snapshotId, readRoot ?? null],
  )
  return rows.rows[0]
}

export async function snapshotIdByName(db: Queryable, scope: SnapshotScope, name: string): Promise<string | undefined> {
  const rows = await db.query<{ readonly id: string }>(
    "SELECT id FROM space_snapshots WHERE tenant = $1 AND space_id = $2 AND name = $3",
    [scope.tenantId, scope.spaceId, name],
  )
  return rows.rows[0]?.id
}

/**
 * Lock before deleting: the deleter must be the creator or the owner, and until that is decided nobody may delete this
 * row and create another with the same id (ids are not reused; the lock makes the check and the delete happen at the
 * same moment).
 */
export async function lockSnapshot(tx: Transaction, tenantId: string, snapshotId: string): Promise<SnapshotRow | undefined> {
  const rows = await tx.query<SnapshotRow>(
    `SELECT ${snapshotColumns("NULL")} FROM space_snapshots AS s WHERE s.tenant = $1 AND s.id = $2 FOR UPDATE`,
    [tenantId, snapshotId],
  )
  return rows.rows[0]
}

export async function deleteSnapshot(tx: Transaction, tenantId: string, snapshotId: string): Promise<void> {
  await tx.query("DELETE FROM space_snapshots WHERE tenant = $1 AND id = $2", [tenantId, snapshotId])
}

/**
 * When a Space is deleted, remove all of its snapshots; their file rows go with them through the foreign key cascade.
 */
export async function deleteSpaceSnapshots(tx: Transaction, tenantId: string, spaceId: string): Promise<void> {
  await tx.query("DELETE FROM space_snapshots WHERE tenant = $1 AND space_id = $2", [tenantId, spaceId])
}

export type SnapshotCursor = { readonly createdAt: string; readonly id: string }

const CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u

export function snapshotCursor(row: Pick<SnapshotRow, "created_at" | "id">): string {
  return Buffer.from(`${row.created_at}|${row.id}`, "utf8").toString("base64url")
}

/** The cursor holds the time as text from SQL (microseconds), never through a JS Date. */
export function parseSnapshotCursor(cursor: string): SnapshotCursor {
  const raw = Buffer.from(cursor, "base64url").toString("utf8")
  const [createdAt = "", id = "", ...rest] = raw.split("|")
  if (rest.length > 0 || !CURSOR_TIMESTAMP.test(createdAt) || !isSnapshotId(id)) {
    throw new EngineError("validation_error", 422, "cursor does not belong to this listing", "cursor")
  }
  return { createdAt, id }
}

/** Newest first. `readRoot` only affects `file_count`. */
export async function listSnapshots(db: Queryable, scope: SnapshotScope, input: {
  readonly limit: number
  readonly cursor?: SnapshotCursor
  readonly readRoot?: string
}): Promise<readonly SnapshotRow[]> {
  const params: unknown[] = [scope.tenantId, scope.spaceId, input.readRoot ?? null]
  const after = input.cursor === undefined
    ? ""
    : `AND (s.created_at, s.id) < ($${String(params.push(input.cursor.createdAt))}::timestamptz, $${String(params.push(input.cursor.id))})`
  const rows = await db.query<SnapshotRow>(
    `SELECT ${snapshotColumns("$3")} FROM space_snapshots AS s
      WHERE s.tenant = $1 AND s.space_id = $2 ${after}
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT $${String(params.push(input.limit))}`,
    params,
  )
  return rows.rows
}

const FILE_COLUMNS = `path, entry_id, version_id, ancestor_ids, size_bytes, media_type, sha256, ${utcTimestampText("updated_at")} AS updated_at`

/**
 * The file at this path in the snapshot. Looked up by the digest of the normalised path on the primary key, so
 * different letter case and full-width forms reach the same row.
 */
export async function readSnapshotFile(
  db: Queryable,
  tenantId: string,
  snapshotId: string,
  path: ParsedPath,
): Promise<SnapshotFileRow | undefined> {
  const rows = await db.query<SnapshotFileRow>(
    `SELECT ${FILE_COLUMNS} FROM space_snapshot_files WHERE tenant = $1 AND snapshot_id = $2 AND path_key = $3`,
    [tenantId, snapshotId, pathDigest(path)],
  )
  return rows.rows[0]
}

/**
 * Purge: the path is the user's text, and the version is gone too. Runs in the same transaction as `erasePathsOfEntry`,
 * after it (the Space lock is already held). `file_count` is not changed: it describes the moment of creation. In
 * databases without the developer API this table is empty, and the statement matches no rows.
 */
export async function eraseSnapshotFilesOfEntry(tx: Transaction, tenantId: string, entryId: string): Promise<void> {
  await tx.query("DELETE FROM space_snapshot_files WHERE tenant = $1 AND entry_id = $2", [tenantId, entryId])
}
