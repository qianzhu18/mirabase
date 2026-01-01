import type { Queryable } from "@mirabase/database"

import { CONTENT_CHANGE_OPS } from "../change-feed/feed.js"
import { EngineError } from "../engine-error.js"
import { parsePath, type ParsedPath } from "./normalize.js"
import type { PathScope } from "./resolve.js"

/**
 * Where the files of a Space were at an earlier moment (`as_of`), derived from what is already stored: the change feed
 * (`space_change_events`: one event per create, update, move, delete and restore, with the path after the event and
 * the ancestors) and the live tree (`path_nodes`). Nothing is written and no table was added for it.
 *
 * For one entry, let A be its last content event at or before the moment and B its first content event after it.
 *
 * - A exists: A is `delete` means the entry was in the trash; otherwise it was at A's path. Moving or renaming a
 *   directory writes a `move` for every file under it, so a file's own events always carry its full path.
 * - A is gone (older than the feed's retention) and B exists: `update` and `delete` do not change the path, so the
 *   entry was at B's path (`delete` records the path it removed). `create` and `restore` mean it was not in the tree
 *   (not written yet, or in the trash). `move` records where the file went, not where it came from: the entry existed,
 *   but its path at that moment cannot be derived. Such an entry is *unresolved* and is reported as such, never placed
 *   by guessing.
 * - Neither exists: nothing happened to the entry within the retention, so it was where it is now.
 *
 * This holds only while every event after the moment is still retained, so the moment may not be older than the
 * retention (`AS_OF_HISTORY_DAYS`, the constant of the sweep in `lifecycle/change-event-retention.ts`); the caller
 * rejects older moments before calling in here. Events whose path a purge erased place nothing.
 *
 * This module answers "where"; which version a file had is a separate question answered from `versions` (complete,
 * never swept) by the caller, and so is whether the caller may read the entry now.
 */

/** Same number as `CHANGE_EVENT_RETENTION_DAYS`; `as-of.test.ts` keeps the two equal. */
export const AS_OF_HISTORY_DAYS = 90

/**
 * Upper bound on the entries with retained events considered for one Space, and on the files of a listing. Beyond it
 * the answer would be computed over a truncated history, so the request is refused (422 `as_of_history_too_large`)
 * instead.
 */
export const AS_OF_MAX_ENTRIES = 50_000

export function asOfHistoryTooLarge(): EngineError {
  return new EngineError(
    "as_of_history_too_large", 422,
    "this Space has too much recent history to rebuild an earlier tree; read single entries by id with as_of, or use a snapshot",
    "as_of",
  )
}

export type FilePlacement = {
  readonly entryId: string
  readonly path: ParsedPath
  /** Directory nodes above the file at that moment, for read-root checks. Null when the event did not record them. */
  readonly ancestorIds: readonly string[] | null
}

export type UnresolvedPlacement = {
  readonly entryId: string
  /** Ancestors before the move that hides the earlier path, when the event recorded them. */
  readonly priorAncestorIds: readonly string[] | null
}

export type SpaceHistory = {
  /** Entries with a derivable path at the moment. */
  readonly placed: readonly FilePlacement[]
  /** Entries that existed at the moment but whose path then cannot be derived. */
  readonly unresolved: readonly UnresolvedPlacement[]
  /** Every entry with a retained content event in this Space, placed or not. */
  readonly touched: ReadonlySet<string>
}

type HistoryRow = {
  readonly entry_id: string
  readonly before_op: string | null
  readonly before_path: string | null
  readonly before_ancestors: readonly string[] | null
  readonly after_op: string | null
  readonly after_path: string | null
  readonly after_ancestors: readonly string[] | null
  readonly after_prior: readonly string[] | null
  /** The first event after the moment is the `create` of a version written at or before it. */
  readonly after_written: boolean
}

const CONTENT_OPS_SQL = CONTENT_CHANGE_OPS.map((op) => `'${op}'`).join(", ")

function placement(entryId: string, path: string | null, ancestorIds: readonly string[] | null): FilePlacement | undefined {
  if (path === null) return undefined
  try {
    return { entryId, path: parsePath(path), ancestorIds }
  } catch (error) {
    // A stored path the current rules reject places nothing; it is not an error of this request.
    if (error instanceof EngineError) return undefined
    throw error
  }
}

/**
 * Reads the state of every entry of the Space that has a retained content event. `seq` is commit order within a Space
 * and `created_at` is taken under the same row lock, so "at or before" by time and "last" by sequence agree.
 */
export async function readSpaceHistoryAt(db: Queryable, scope: PathScope, asOf: string, readRoot?: string): Promise<SpaceHistory> {
  // With a read root, only entries that were ever under it are considered (every event of such an entry, or its
  // placement would be derived from half a history). The limit below then measures what the caller could see, not
  // the Space: a member confined to a small folder is neither refused for, nor told about, the size of the rest.
  const rows = await db.query<HistoryRow>(
    `WITH ev AS (
       SELECT entry_id, op, path, ancestor_ids, prior_ancestor_ids, version_id, seq, created_at <= $3::timestamptz AS before
         FROM space_change_events
        WHERE tenant = $1 AND space_id = $2 AND op IN (${CONTENT_OPS_SQL})
          AND ($5::text IS NULL OR entry_id IN (
                SELECT under.entry_id FROM space_change_events AS under
                 WHERE under.tenant = $1 AND under.space_id = $2
                   AND (under.ancestor_ids IS NULL OR $5::text = ANY(under.ancestor_ids) OR $5::text = ANY(under.prior_ancestor_ids))))
     ), last_before AS (
       SELECT DISTINCT ON (entry_id) entry_id, op, path, ancestor_ids FROM ev WHERE before ORDER BY entry_id, seq DESC
     ), first_after AS (
       SELECT DISTINCT ON (entry_id) entry_id, op, path, ancestor_ids, prior_ancestor_ids, version_id FROM ev WHERE NOT before ORDER BY entry_id, seq
     )
     SELECT COALESCE(b.entry_id, a.entry_id) AS entry_id,
            b.op AS before_op, b.path AS before_path, b.ancestor_ids AS before_ancestors,
            a.op AS after_op, a.path AS after_path, a.ancestor_ids AS after_ancestors, a.prior_ancestor_ids AS after_prior,
            (a.op = 'create' AND EXISTS (SELECT 1 FROM versions AS written
                                          WHERE written.id = a.version_id AND written.entry_id = a.entry_id
                                            AND written.created_at <= $3::timestamptz)) IS TRUE AS after_written
       FROM last_before AS b FULL JOIN first_after AS a ON a.entry_id = b.entry_id
      LIMIT $4`,
    [scope.tenantId, scope.spaceId, asOf, AS_OF_MAX_ENTRIES + 1, readRoot ?? null],
  )
  if (rows.rows.length > AS_OF_MAX_ENTRIES) throw asOfHistoryTooLarge()
  const placed: FilePlacement[] = []
  const unresolved: UnresolvedPlacement[] = []
  const touched = new Set<string>()
  for (const row of rows.rows) {
    touched.add(row.entry_id)
    if (row.before_op !== null) {
      if (row.before_op === "delete") continue
      const at = placement(row.entry_id, row.before_path, row.before_ancestors)
      if (at !== undefined) placed.push(at)
      continue
    }
    if (row.after_op === "update" || row.after_op === "delete") {
      const at = placement(row.entry_id, row.after_path, row.after_ancestors)
      if (at !== undefined) placed.push(at)
    } else if (row.after_written) {
      // The version row is written before the commit that records the `create`, so its `created_at` (what the versions
      // list gives) falls a little before the event. At that moment the file is read where it was created, as by id.
      const at = placement(row.entry_id, row.after_path, row.after_ancestors)
      if (at !== undefined) placed.push(at)
    } else if (row.after_op === "move") {
      unresolved.push({ entryId: row.entry_id, priorAncestorIds: row.after_prior })
    }
  }
  return { placed, unresolved, touched }
}

/**
 * The position of the change feed at the moment: the sequence number just before the first event written after it, or
 * the head when nothing was written since. `changes` read from there returns exactly what happened after the moment.
 * Every event after a moment within the retention is still there, so the position never falls on a swept event.
 */
export async function readChangeSeqAt(db: Queryable, scope: PathScope, asOf: string): Promise<bigint> {
  const row = (await db.query<{ readonly seq: string }>(
    `SELECT COALESCE(
       (SELECT min(seq) - 1 FROM space_change_events WHERE tenant = $1 AND space_id = $2 AND created_at > $3::timestamptz),
       (SELECT seq FROM space_change_heads WHERE tenant = $1 AND space_id = $2),
       0)::text AS seq`,
    [scope.tenantId, scope.spaceId, asOf],
  )).rows[0]
  return BigInt(row?.seq ?? "0")
}

type NodeRow = { readonly entry_id: string; readonly path: string; readonly ancestor_ids: readonly string[] }

/**
 * File nodes of the live tree, for the entries without a retained event: they were where they are now. Names are joined
 * in ancestor order, written the same way as `paths/tree.ts` and the snapshot materialisation.
 */
export async function readLiveFileNodes(db: Queryable, scope: PathScope, readRoot?: string): Promise<readonly FilePlacement[]> {
  const rows = await db.query<NodeRow>(
    `SELECT n.entry_id, n.ancestor_ids,
            '/' || array_to_string(ARRAY(
              SELECT ancestor.name FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
                JOIN path_nodes AS ancestor ON ancestor.tenant = n.tenant AND ancestor.id = step.id
               ORDER BY step.position) || n.name, '/') AS path
       FROM path_nodes AS n
      WHERE n.tenant = $1 AND n.space_id = $2 AND n.kind = 'file' AND n.entry_id IS NOT NULL
        AND ($4::text IS NULL OR $4::text = ANY(n.ancestor_ids))
      LIMIT $3`,
    [scope.tenantId, scope.spaceId, AS_OF_MAX_ENTRIES + 1, readRoot ?? null],
  )
  if (rows.rows.length > AS_OF_MAX_ENTRIES) throw asOfHistoryTooLarge()
  return rows.rows.flatMap((row) => placement(row.entry_id, row.path, row.ancestor_ids) ?? [])
}

/** Every file with a derivable path at the moment: placed by its events, or untouched and therefore where it is now. */
export function filesAt(history: SpaceHistory, liveNodes: readonly FilePlacement[]): readonly FilePlacement[] {
  return [...history.placed, ...liveNodes.filter((node) => !history.touched.has(node.entryId))]
}

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index])
}

export function placementsAt(files: readonly FilePlacement[], path: ParsedPath): readonly FilePlacement[] {
  return files.filter((file) => sameKeys(file.path.keys, path.keys))
}

/**
 * Unresolved entries that could have been at this path: a file at depth d has exactly d - 1 ancestors, so an entry
 * whose ancestors before the move are known and of another length was elsewhere. With a read root, the root must be
 * among those ancestors.
 */
export function unresolvedCandidates(
  history: SpaceHistory,
  input: { readonly depth?: number; readonly readRoot?: string | undefined },
): readonly UnresolvedPlacement[] {
  return history.unresolved.filter((entry) => {
    if (entry.priorAncestorIds === null) return true
    if (input.depth !== undefined && entry.priorAncestorIds.length !== input.depth - 1) return false
    return input.readRoot === undefined || entry.priorAncestorIds.includes(input.readRoot)
  })
}

export function placementInReadRoot(readRoot: string | undefined, file: FilePlacement): boolean {
  return readRoot === undefined || (file.ancestorIds?.includes(readRoot) ?? false)
}

/**
 * A row of an `as_of` listing. Directories are derived from file paths, as for snapshots: an empty directory leaves no
 * trace in the feed and is not listed.
 */
export type AsOfTreeNode =
  | { readonly kind: "dir"; readonly key: string; readonly path: string; readonly name: string }
  | { readonly kind: "file"; readonly key: string; readonly path: string; readonly name: string; readonly entryId: string }

function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
}

/**
 * Lists directory `path` over the files given (already filtered to what the caller may see). Returns undefined when the
 * path is neither one of the files nor a prefix of any: the caller answers 404. The sort key is the normalised path
 * relative to the directory, in byte order, the same rule as the snapshot listing.
 */
export function listTreeAt(
  files: readonly FilePlacement[],
  query: { readonly path: ParsedPath; readonly recursive: boolean },
): readonly AsOfTreeNode[] | undefined {
  const depth = query.path.keys.length
  if (depth > 0) {
    const [exact] = placementsAt(files, query.path)
    if (exact !== undefined) {
      return [{ kind: "file", key: exact.path.keys.join("/"), path: exact.path.display, name: exact.path.names.at(-1) ?? "", entryId: exact.entryId }]
    }
  }
  const under = files.filter((file) => file.path.keys.length > depth && query.path.keys.every((key, index) => file.path.keys[index] === key))
  if (depth > 0 && under.length === 0) return undefined
  const nodes = new Map<string, AsOfTreeNode>()
  for (const file of under) {
    const { keys, names } = file.path
    const last = query.recursive ? keys.length : depth + 1
    for (let end = depth + 1; end <= last; end += 1) {
      const key = keys.slice(depth, end).join("/")
      const isFile = end === keys.length
      // A file and a directory cannot share a path at one moment; if the history says so, the first one stands.
      if (nodes.has(`${isFile ? "f" : "d"}:${key}`)) continue
      const path = `/${names.slice(0, end).join("/")}`
      const name = names[end - 1] ?? ""
      nodes.set(`${isFile ? "f" : "d"}:${key}`, isFile
        ? { kind: "file", key, path, name, entryId: file.entryId }
        : { kind: "dir", key, path, name })
    }
  }
  return [...nodes.values()].sort((a, b) => byteOrder(a.key, b.key) || (a.kind === b.kind ? 0 : a.kind === "dir" ? -1 : 1))
}

/**
 * SQL for "entries that were in the trash at the moment", as a CTE body yielding `entry_id`. Judged from the events of
 * the Space the entry is in now: its last content event at or before the moment is `delete`, or none is retained and
 * the first one after it is `restore`. `tenant` and `asOf` are positional parameters (`$n`). `only` narrows the scan,
 * which otherwise reads every content event of the tenant: `entryIds` and `spaceIds` are parameters of a `text[]`,
 * `factIds` of a `text[]` of distilled fact ids (`distill:<entry>:<id>`), whose entries are the ones scanned.
 */
export function trashedAtSql(
  tenant: string,
  asOf: string,
  only: { readonly entryIds?: string; readonly spaceIds?: string; readonly factIds?: string } = {},
): string {
  const narrowed = [
    ...(only.entryIds === undefined ? [] : [`AND ev.entry_id = ANY(${only.entryIds}::text[])`]),
    ...(only.spaceIds === undefined ? [] : [`AND ev.space_id = ANY(${only.spaceIds}::text[])`]),
    ...(only.factIds === undefined ? [] : [`AND ev.entry_id IN (SELECT split_part(fact_id, ':', 2) FROM unnest(${only.factIds}::text[]) AS fact_id)`]),
  ].join("\n         ")
  return `SELECT state.entry_id FROM (
      SELECT ev.entry_id, ev.space_id,
             (array_agg(ev.op ORDER BY ev.seq DESC) FILTER (WHERE ev.created_at <= ${asOf}::timestamptz))[1] AS before_op,
             (array_agg(ev.op ORDER BY ev.seq) FILTER (WHERE ev.created_at > ${asOf}::timestamptz))[1] AS after_op
        FROM space_change_events AS ev
       WHERE ev.tenant = ${tenant} AND ev.op IN (${CONTENT_OPS_SQL})
         ${narrowed}
       GROUP BY ev.entry_id, ev.space_id
    ) AS state
    JOIN entries AS placed ON placed.tenant = ${tenant} AND placed.id = state.entry_id AND placed.collection_id = state.space_id
   WHERE state.before_op = 'delete' OR (state.before_op IS NULL AND state.after_op = 'restore')`
}
