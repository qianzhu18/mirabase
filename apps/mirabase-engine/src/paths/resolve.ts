import type { Queryable } from "@mirabase/database"

import { isTaskRecord, SYSTEM_ROOT_KEY, type ParsedPath } from "./normalize.js"

export type PathScope = { readonly tenantId: string; readonly spaceId: string }

export type PathNodeKind = "dir" | "file"

export type PathNode = {
  readonly id: string
  readonly parent_id: string | null
  readonly name: string
  readonly name_key: string
  readonly kind: PathNodeKind
  readonly entry_id: string | null
  readonly ancestor_ids: readonly string[]
  readonly updated_at: string
}

export const PATH_NODE_COLUMNS = "id, parent_id, name, name_key, kind, entry_id, ancestor_ids, updated_at"

export type WalkedNode = PathNode & {
  /** The node exists but the entry is a tombstone (deleted by id). Reads treat it as nonexistent. */
  readonly entry_deleted: boolean
}

/**
 * Walks down the path and returns the existing prefix, from the first level below the root to the deepest. One
 * statement, using `path_nodes_name_uq`. A result shorter than the path means nothing exists below that level.
 */
export async function walkPath(db: Queryable, scope: PathScope, path: ParsedPath): Promise<readonly WalkedNode[]> {
  if (path.keys.length === 0) return []
  const rows = await db.query<WalkedNode>(
    `WITH RECURSIVE walk AS (
       SELECT n.id, n.parent_id, n.name, n.name_key, n.kind, n.entry_id, n.ancestor_ids, n.updated_at, 1 AS depth
         FROM path_nodes AS n
        WHERE n.tenant = $1 AND n.space_id = $2 AND COALESCE(n.parent_id, '') = ''
          AND n.name_key = ($3::text[])[1]
       UNION ALL
       SELECT c.id, c.parent_id, c.name, c.name_key, c.kind, c.entry_id, c.ancestor_ids, c.updated_at, walk.depth + 1
         FROM walk
         JOIN path_nodes AS c
           ON c.tenant = $1 AND c.space_id = $2 AND COALESCE(c.parent_id, '') = walk.id
          AND c.name_key = ($3::text[])[walk.depth + 1]
        WHERE walk.depth < cardinality($3::text[])
     )
     SELECT walk.id, walk.parent_id, walk.name, walk.name_key, walk.kind, walk.entry_id, walk.ancestor_ids,
            walk.updated_at, COALESCE(e.deleted, FALSE) AS entry_deleted
       FROM walk LEFT JOIN entries AS e ON e.id = walk.entry_id
      ORDER BY walk.depth`,
    [scope.tenantId, scope.spaceId, path.keys],
  )
  return rows.rows
}

export function chainTarget(chain: readonly WalkedNode[], path: ParsedPath): WalkedNode | undefined {
  return chain.length === path.keys.length ? chain.at(-1) : undefined
}

/** Resolves a path to a node. The root has no node: `ROOT_PATH` gives undefined. */
export async function resolvePath(db: Queryable, scope: PathScope, path: ParsedPath): Promise<WalkedNode | undefined> {
  return chainTarget(await walkPath(db, scope, path), path)
}

/** The path built from stored names, not the one the caller wrote: case and byte length can differ. */
export function displayOf(chain: readonly { readonly name: string }[]): string {
  return `/${chain.map((node) => node.name).join("/")}`
}

export type SpacePathTarget = {
  readonly space_id: string
  readonly id: string
  readonly kind: PathNodeKind
  readonly entry_id: string | null
}

/**
 * Resolves one path in a batch of Spaces with one statement. Spaces where the path does not fully resolve are absent.
 */
export async function resolvePathInSpaces(
  db: Queryable,
  tenantId: string,
  spaceIds: readonly string[],
  path: ParsedPath,
): Promise<readonly SpacePathTarget[]> {
  if (path.keys.length === 0 || spaceIds.length === 0) return []
  const rows = await db.query<SpacePathTarget>(
    `WITH RECURSIVE walk AS (
       SELECT n.space_id, n.id, n.kind, n.entry_id, 1 AS depth
         FROM path_nodes AS n
        WHERE n.tenant = $1 AND n.space_id = ANY($2::text[]) AND COALESCE(n.parent_id, '') = ''
          AND n.name_key = ($3::text[])[1]
       UNION ALL
       SELECT c.space_id, c.id, c.kind, c.entry_id, walk.depth + 1
         FROM walk
         JOIN path_nodes AS c
           ON c.tenant = $1 AND c.space_id = walk.space_id AND COALESCE(c.parent_id, '') = walk.id
          AND c.name_key = ($3::text[])[walk.depth + 1]
        WHERE walk.depth < cardinality($3::text[])
     )
     SELECT walk.space_id, walk.id, walk.kind, walk.entry_id
       FROM walk LEFT JOIN entries AS e ON e.id = walk.entry_id
      WHERE walk.depth = cardinality($3::text[]) AND COALESCE(e.deleted, FALSE) = FALSE
      ORDER BY walk.space_id`,
    [tenantId, [...spaceIds], path.keys],
  )
  return rows.rows
}

/**
 * The path of node `n`: its ancestors' names in order, then its own. Each ancestor is looked up by primary key in a
 * scalar subquery. Do not turn it back into a join of `unnest(n.ancestor_ids)` with `path_nodes`: under row-level
 * security the planner hash-joins the two or three ancestor ids against every node of the tenant, once per row
 * (measured on a tenant of 1,000 files: 100 paths took 64 ms and 6,870 buffers; this form 4 ms and 967, and
 * it no longer grows with the tenant). An ancestor that is missing yields NULL, which `array_to_string` leaves out, as
 * the join left the row out: the text is the same.
 */
export const NODE_PATH_SQL = `'/' || array_to_string(ARRAY(
              SELECT (SELECT ancestor.name FROM path_nodes AS ancestor
                       WHERE ancestor.tenant = n.tenant AND ancestor.id = step.id)
                FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
               ORDER BY step.position
            ) || n.name, '/')`

export type EntryPath = {
  readonly path: string
  /** The first segment is the system prefix: skill files live there, not user material. */
  readonly underSystemRoot: boolean
  /**
   * The file is a task record of the experience layer, at the Space root or inside a member's write root, by the one
   * shared rule (`isTaskRecord`): the record's layout (`.mirabase/tasks/<yyyy-mm>/task_<id>.md`) and an entry excluded
   * from distillation, which a record gets when it is written (`file-write.ts`). A file merely moved below a task directory
   * keeps its own setting and so stays knowledge. Read only when `taskDirectories` is asked for, and present only when
   * true.
   */
  readonly taskRecord?: true
}

/** Entry to paths. Reads names only. The ids passed in must already be authorized: paths are user text. */
export async function readEntryPaths(
  db: Queryable,
  tenantId: string,
  entryIds: readonly string[],
  options: { readonly taskDirectories?: boolean } = {},
): Promise<ReadonlyMap<string, EntryPath>> {
  if (entryIds.length === 0) return new Map()
  // `ancestor_keys` are the normalized names of the directories above the file, top first, read the way the path is.
  // Names are user text and may differ in case from their keys, so the task directory is recognized by keys. Without
  // `taskDirectories` the statement is the one sent before the experience layer existed.
  const keys = options.taskDirectories === true ? `,
            n.name_key,
            ARRAY(
              SELECT (SELECT ancestor.name_key FROM path_nodes AS ancestor
                       WHERE ancestor.tenant = n.tenant AND ancestor.id = step.id)
                FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
               ORDER BY step.position
            ) AS ancestor_keys,
            (SELECT e.memory_exclude FROM entries AS e WHERE e.tenant = n.tenant AND e.id = n.entry_id) AS memory_exclude` : ""
  const rows = await db.query<{
    readonly entry_id: string; readonly path: string; readonly root_key: string
    readonly name_key?: string; readonly ancestor_keys?: readonly (string | null)[]; readonly memory_exclude?: boolean | null
  }>(
    `SELECT n.entry_id,
            ${NODE_PATH_SQL} AS path,
            COALESCE((SELECT top.name_key FROM path_nodes AS top
                       WHERE top.tenant = n.tenant AND top.id = n.ancestor_ids[1]), n.name_key) AS root_key${keys}
       FROM path_nodes AS n
      WHERE n.tenant = $1 AND n.entry_id = ANY($2::text[])`,
    [tenantId, [...entryIds]],
  )
  return new Map(rows.rows.map((row) => [row.entry_id, {
    path: row.path,
    underSystemRoot: row.root_key === SYSTEM_ROOT_KEY,
    ...(row.ancestor_keys !== undefined && isTaskRecord([...row.ancestor_keys, row.name_key ?? null], row.memory_exclude)
      ? { taskRecord: true as const } : {}),
  }]))
}

/**
 * Node to paths, built like `readEntryPaths`. A member's write root is stored as a node and converted to a path only
 * when read.
 */
export async function readNodePaths(
  db: Queryable,
  tenantId: string,
  nodeIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (nodeIds.length === 0) return new Map()
  const rows = await db.query<{ readonly id: string; readonly path: string }>(
    `SELECT n.id,
            ${NODE_PATH_SQL} AS path
       FROM path_nodes AS n
      WHERE n.tenant = $1 AND n.id = ANY($2::text[])`,
    [tenantId, [...new Set(nodeIds)]],
  )
  return new Map(rows.rows.map((row) => [row.id, row.path]))
}
