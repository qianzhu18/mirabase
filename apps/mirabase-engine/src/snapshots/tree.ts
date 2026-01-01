import type { Queryable } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { pathDigest } from "../paths/normalize.js"
import type { TreeQuery } from "../paths/tree.js"

/**
 * Lists a directory of a snapshot. Snapshots store files only; directories are derived from paths: `path_norm` is the
 * normalised path text, and the rows under directory D are those whose `path_norm` starts with `D/` (a `COLLATE "C"`
 * range scan; the byte after `/` is `0`). A snapshot has at most 10,000 rows, and the `(tenant, snapshot_id)` prefix of
 * the primary key keeps the scan inside one snapshot.
 *
 * The sort key is the normalised key path relative to D. For direct children it is the normalised key of the name, in
 * the same byte order as the live tree's `name_key`; when recursive it is the whole relative path, stable but not
 * depth-first. Cursors start with `s.` and are not interchangeable with the live tree's `c.` and `r.`.
 *
 * The read root is matched against the ancestors recorded on the snapshot rows: only the root and what is under it are
 * listed. D itself must be the root or a descendant of it (some file under D in the snapshot has the root among its
 * first d ancestors); otherwise the result is the same 404 as a missing path, and so is the Space root `/`.
 */
export type SnapshotTreeRow = {
  readonly path: string
  readonly name: string
  readonly kind: "dir" | "file"
  readonly entry_id?: string
  readonly version_id?: string
  readonly size_bytes?: number
  readonly media_type?: string
  readonly sha256?: string
  readonly updated_at: string
}

export type SnapshotTreePage = { readonly rows: readonly SnapshotTreeRow[]; readonly nextCursor?: string }

export function snapshotTreeCursor(key: string): string {
  return `s.${Buffer.from(key, "utf8").toString("base64url")}`
}

function readCursor(cursor: string | undefined): string | undefined {
  if (cursor === undefined) return undefined
  const value = cursor.startsWith("s.") ? Buffer.from(cursor.slice(2), "base64url").toString("utf8") : ""
  if (value === "" || value.includes("\0")) throw new EngineError("validation_error", 422, "cursor does not belong to this listing", "cursor")
  return value
}

type ListedRow = {
  readonly key: string
  readonly kind: "dir" | "file"
  readonly path: string
  readonly name: string
  readonly entry_id: string | null
  readonly version_id: string | null
  readonly size_bytes: string | null
  readonly media_type: string | null
  readonly sha256: string | null
  readonly updated_at: string
}

function treeRow(row: ListedRow): SnapshotTreeRow {
  return {
    path: row.path,
    name: row.name,
    kind: row.kind,
    ...(row.kind === "file" && row.entry_id !== null ? { entry_id: row.entry_id } : {}),
    ...(row.kind === "file" && row.version_id !== null ? { version_id: row.version_id } : {}),
    ...(row.kind === "file" && row.size_bytes !== null ? { size_bytes: Number(row.size_bytes) } : {}),
    ...(row.kind === "file" && row.media_type !== null ? { media_type: row.media_type } : {}),
    ...(row.kind === "file" && row.sha256 !== null ? { sha256: row.sha256 } : {}),
    updated_at: row.updated_at,
  }
}

/**
 * Files with a requested purge are not listed: purge is asynchronous and the snapshot rows are erased only when the job
 * finishes, but the path and `entry_id` must disappear from the moment of the request. A `/v2` purge request erases the
 * snapshot rows in the same transaction; this statement covers the other entry points (`/v1` purge, memory governance).
 */
const NOT_PURGED = `NOT EXISTS (SELECT 1 FROM entries AS purged
  WHERE purged.tenant = space_snapshot_files.tenant AND purged.id = space_snapshot_files.entry_id AND purged.deletion_mode = 'purge')`

/**
 * Returns undefined when the path does not exist (not a file of the snapshot and no files under it) or is outside the
 * read root; the caller answers 404.
 */
export async function listSnapshotTree(
  db: Queryable,
  tenantId: string,
  snapshotId: string,
  query: TreeQuery,
): Promise<SnapshotTreePage | undefined> {
  const { path, recursive, limit, readRoot } = query
  const depth = path.keys.length
  if (depth > 0) {
    const file = await db.query<ListedRow>(
      `SELECT path_key AS key, 'file' AS kind, path, split_part(path, '/', ${String(depth + 1)}) AS name, entry_id, version_id,
              size_bytes::text AS size_bytes, media_type, sha256, ${utcTimestampText("updated_at")} AS updated_at
         FROM space_snapshot_files
        WHERE tenant = $1 AND snapshot_id = $2 AND path_key = $3 AND ($4::text IS NULL OR ancestor_ids @> ARRAY[$4::text])
          AND ${NOT_PURGED}`,
      [tenantId, snapshotId, pathDigest(path), readRoot ?? null],
    )
    const found = file.rows[0]
    if (found !== undefined) return { rows: [treeRow(found)] }
  } else if (readRoot !== undefined) {
    return undefined
  }

  const prefix = depth === 0 ? "/" : `/${path.keys.join("/")}/`
  const upper = `${prefix.slice(0, -1)}0`
  const params: unknown[] = [tenantId, snapshotId, prefix, upper, readRoot ?? null]
  const range = `tenant = $1 AND snapshot_id = $2 AND path_norm >= $3 COLLATE "C" AND path_norm < $4 COLLATE "C" AND ${NOT_PURGED}`
  if (depth > 0) {
    // Whether directory D itself exists: the snapshot has files under it and, with a read root, one of those files has
    // the root among its first d ancestors (D is the root or a descendant of it).
    const present = await db.query<{ readonly present: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM space_snapshot_files WHERE ${range}
         AND ($5::text IS NULL OR $5::text = ANY (ancestor_ids[1:${String(depth)}]))) AS present`,
      params,
    )
    if (present.rows[0]?.present !== true) return undefined
  }
  const cursor = readCursor(query.cursor)
  const after = cursor === undefined ? "" : `WHERE listed.key > $${String(params.push(cursor))} COLLATE "C"`
  const steps = recursive ? "cardinality(f.rel_keys)" : "1"
  const rows = await db.query<ListedRow>(
    `WITH scoped AS (
       SELECT entry_id, version_id, size_bytes, media_type, sha256, updated_at,
              string_to_array(substr(path_norm, char_length($3) + 1), '/') AS rel_keys,
              string_to_array(substr(path, 2), '/') AS names
         FROM space_snapshot_files
        WHERE ${range} AND ($5::text IS NULL OR ancestor_ids @> ARRAY[$5::text])
     ), steps AS (
       SELECT array_to_string(f.rel_keys[1:g.i], '/') AS key,
              CASE WHEN g.i = cardinality(f.rel_keys) THEN 'file' ELSE 'dir' END AS kind,
              '/' || array_to_string(f.names[1:${String(depth)} + g.i], '/') AS path,
              f.names[${String(depth)} + g.i] AS name,
              f.entry_id, f.version_id, f.size_bytes, f.media_type, f.sha256, f.updated_at
         FROM scoped AS f, generate_series(1, ${steps}) AS g(i)
     ), listed AS (
       SELECT key, kind, min(path) AS path, min(name) AS name,
              min(entry_id) FILTER (WHERE kind = 'file') AS entry_id, min(version_id) FILTER (WHERE kind = 'file') AS version_id,
              min(size_bytes) FILTER (WHERE kind = 'file') AS size_bytes, min(media_type) FILTER (WHERE kind = 'file') AS media_type,
              min(sha256) FILTER (WHERE kind = 'file') AS sha256, max(updated_at) AS updated_at
         FROM steps GROUP BY key, kind
     )
     SELECT listed.key, listed.kind, listed.path, listed.name, listed.entry_id, listed.version_id,
            listed.size_bytes::text AS size_bytes, listed.media_type, listed.sha256,
            ${utcTimestampText("listed.updated_at")} AS updated_at
       FROM listed ${after}
      ORDER BY listed.key COLLATE "C"
      LIMIT $${String(params.push(limit + 1))}`,
    params,
  )
  const page = rows.rows.slice(0, limit)
  const last = page.at(-1)
  return {
    rows: page.map(treeRow),
    ...(rows.rows.length > limit && last !== undefined ? { nextCursor: snapshotTreeCursor(last.key) } : {}),
  }
}
