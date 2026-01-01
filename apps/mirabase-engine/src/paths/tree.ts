import type { Queryable } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import type { ParsedPath } from "./normalize.js"
import { nodeInReadRoot } from "./read-root.js"
import { chainTarget, displayOf, PATH_NODE_COLUMNS, walkPath, type PathNode, type PathScope } from "./resolve.js"

/** The file's current version, included in listings so that a syncing client does not need one HEAD per file. */
export type TreeFile = {
  readonly version_id: string
  readonly size_bytes: number
  readonly media_type: string
  /**
   * Last content change, that is, when this version was written. The node's `updated_at` also changes on rename and
   * move.
   */
  readonly modified_at: string
}

export type TreeRow = {
  readonly path: string
  readonly name: string
  readonly kind: PathNode["kind"]
  readonly entry_id: string | null
  readonly updated_at: string
  readonly file?: TreeFile
}

export type TreeQuery = {
  readonly path: ParsedPath
  readonly recursive: boolean
  readonly limit: number
  readonly cursor?: string
  /**
   * The caller's read root. When set, only the root and its descendants are listed: a target outside it (including the
   * root's parents and the Space root `/`) gives the same answer as a nonexistent one. Listed rows are checked against
   * their ancestors in the same statement, so a concurrent move cannot bring in a node from outside.
   */
  readonly readRoot?: string
}

export type TreePage = { readonly rows: readonly TreeRow[]; readonly nextCursor?: string }

/**
 * The cursor is opaque and holds the sort key: `name_key` for direct children (prefix `c.`), node id for recursive
 * listings (prefix `r.`). The modes are not interchangeable: a name key used to page by id would select a different
 * sequence.
 */
export function childrenCursor(nameKey: string): string {
  return `c.${Buffer.from(nameKey, "utf8").toString("base64url")}`
}

export function readTreeCursor(cursor: string | undefined, recursive: boolean): string | undefined {
  if (cursor === undefined) return undefined
  const prefix = recursive ? "r." : "c."
  const raw = cursor.startsWith(prefix) ? cursor.slice(prefix.length) : ""
  const value = recursive ? raw : Buffer.from(raw, "base64url").toString("utf8")
  // NUL cannot be stored in PostgreSQL text and would otherwise cause a 500.
  if (value === "" || value.includes("\0")) {
    throw new EngineError("validation_error", 422, "cursor does not belong to this listing", "cursor")
  }
  return value
}

function isoTime(value: string): string {
  return new Date(value).toISOString()
}

function pageOf<T extends PathNode>(rows: readonly T[], limit: number, toRow: (row: T) => TreeRow, cursorOf: (row: T) => string): TreePage {
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    rows: page.map(toRow),
    ...(rows.length > limit && last !== undefined ? { nextCursor: cursorOf(last) } : {}),
  }
}

const LIVE_ENTRY = "(e.id IS NULL OR e.deleted = FALSE)"

/**
 * Same source as `file` in `developer-entry.ts`: size and type come from the capture of this version; for a directory
 * the columns are NULL.
 */
const FILE_COLUMNS = `e.latest_version_id AS file_version_id, (cap.meta ->> 'size')::bigint AS file_size,
       cap.meta ->> 'mime' AS file_mime, cap.kind AS file_capture_kind, ver.created_at AS file_modified_at`
const FILE_JOINS = `LEFT JOIN versions AS ver ON ver.id = e.latest_version_id
       LEFT JOIN captures AS cap ON cap.version_id = e.latest_version_id`

type FileColumns = {
  readonly file_version_id: string | null
  readonly file_size: string | number | null
  readonly file_mime: string | null
  readonly file_capture_kind: string | null
  readonly file_modified_at: string | Date | null
}

function fileOf(row: FileColumns): TreeFile | undefined {
  if (row.file_version_id === null || row.file_modified_at === null) return undefined
  return {
    version_id: row.file_version_id,
    size_bytes: Number(row.file_size ?? 0),
    media_type: row.file_mime ?? (row.file_capture_kind === "content" ? "text/plain" : "application/octet-stream"),
    modified_at: new Date(row.file_modified_at).toISOString(),
  }
}

function selectColumns(alias: string): string {
  return PATH_NODE_COLUMNS.split(", ").map((column) => `${alias}.${column}`).join(", ")
}

/**
 * Lists a directory, or returns the file itself. Returns undefined for a nonexistent path; the caller answers 404. A
 * node whose entry was tombstoned by id still exists and is filtered out here.
 */
export async function listTree(db: Queryable, scope: PathScope, query: TreeQuery): Promise<TreePage | undefined> {
  const { path, recursive, limit, readRoot } = query
  const chain = await walkPath(db, scope, path)
  const base = chainTarget(chain, path)
  if (path.keys.length > 0 && (base === undefined || base.entry_deleted)) return undefined
  if (readRoot !== undefined && (base === undefined || !nodeInReadRoot(readRoot, base))) return undefined
  const baseDisplay = chain.length === 0 ? "" : displayOf(chain)
  const toRow = (row: PathNode & Partial<FileColumns>, display: string): TreeRow => {
    const file = row.file_version_id === undefined ? undefined : fileOf(row as PathNode & FileColumns)
    return {
      path: display, name: row.name, kind: row.kind, entry_id: row.entry_id, updated_at: isoTime(row.updated_at),
      ...(file === undefined ? {} : { file }),
    }
  }
  if (base?.kind === "file") {
    const detail = await db.query<FileColumns>(
      `SELECT ${FILE_COLUMNS} FROM entries AS e ${FILE_JOINS} WHERE e.id = $1 AND e.tenant = $2 AND e.deleted = FALSE`,
      [base.entry_id, scope.tenantId],
    )
    return { rows: [toRow({ ...base, ...detail.rows[0] }, baseDisplay)] }
  }

  const cursor = readTreeCursor(query.cursor, recursive)
  const params: unknown[] = [scope.tenantId, scope.spaceId]
  const scoped = (): string => (readRoot === undefined ? "" : `AND n.ancestor_ids @> ARRAY[$${String(params.push(readRoot))}]::text[]`)
  if (!recursive) {
    params.push(base?.id ?? "")
    const inRoot = scoped()
    const after = cursor === undefined ? "" : `AND n.name_key > $${String(params.push(cursor))}`
    const rows = await db.query<PathNode & FileColumns>(
      `SELECT ${selectColumns("n")}, ${FILE_COLUMNS} FROM path_nodes AS n LEFT JOIN entries AS e ON e.id = n.entry_id
       ${FILE_JOINS}
        WHERE n.tenant = $1 AND n.space_id = $2 AND COALESCE(n.parent_id, '') = $3 AND ${LIVE_ENTRY} ${inRoot} ${after}
        ORDER BY n.name_key LIMIT $${String(params.push(limit + 1))}`,
      params,
    )
    return pageOf(rows.rows, limit, (row) => toRow(row, `${baseDisplay}/${row.name}`), (row) => childrenCursor(row.name_key))
  }

  // Recursive listings page by id: there is no stored sort key for paths, so ordering by path would require loading and
  // sorting the whole subtree. Ancestor names are read in the same statement and snapshot as the nodes, so a concurrent
  // move cannot produce a half-old path.
  const within = base === undefined ? "" : `AND n.ancestor_ids @> ARRAY[$${String(params.push(base.id))}]::text[]`
  const inRoot = scoped()
  const after = cursor === undefined ? "" : `AND n.id > $${String(params.push(cursor))}`
  const rows = await db.query<PathNode & FileColumns & { readonly ancestor_names: readonly string[] }>(
    `SELECT ${selectColumns("n")}, ${FILE_COLUMNS}, ARRAY(
         SELECT ancestor.name
           FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
           JOIN path_nodes AS ancestor ON ancestor.tenant = n.tenant AND ancestor.id = step.id
          ORDER BY step.position
       ) AS ancestor_names
       FROM path_nodes AS n LEFT JOIN entries AS e ON e.id = n.entry_id
       ${FILE_JOINS}
      WHERE n.tenant = $1 AND n.space_id = $2 AND ${LIVE_ENTRY} ${within} ${inRoot} ${after}
      ORDER BY n.id LIMIT $${String(params.push(limit + 1))}`,
    params,
  )
  return pageOf(
    rows.rows, limit,
    (row) => toRow(row, `/${[...row.ancestor_names, row.name].join("/")}`),
    (row) => `r.${row.id}`,
  )
}
