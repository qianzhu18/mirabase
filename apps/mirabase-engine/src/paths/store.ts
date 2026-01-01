import type { Queryable, Transaction } from "@mirabase/database"

import { lockWriteSpaces, type WritePolicy } from "../authority/write-authority.js"
import { recordChange, rememberPriorAncestors, rememberRetiredPath } from "../change-feed/feed.js"
import { EngineError } from "../engine-error.js"
import type { EntryRow } from "../entries/entry-state.js"
import { newId } from "../ids.js"
import {
  MAX_PATH_BYTES, MAX_PATH_DEPTH, parentPath, parsePath, pathBytes, pathDigest, type ParsedPath,
} from "./normalize.js"
import { pathCanBeLinked } from "./eligibility.js"
import { assertChainInWriteRoot, assertNodeInWriteRoot, assertNoWriteRootsIn, assertParentInWriteRoot } from "./write-root.js"
import {
  assertChainReadable, assertNodeReadable, assertNoReadRootsIn, nodeInReadRoot, readMemberRoots, writableRoot,
} from "./read-root.js"
import {
  chainTarget, displayOf, PATH_NODE_COLUMNS, walkPath,
  type PathNode, type PathNodeKind, type PathScope, type WalkedNode,
} from "./resolve.js"

/**
 * The only writer of `path_nodes` and `path_tombstones` (enforced on the source by `store-boundary.test.ts`).
 *
 * Writing requires a `PathWriter`, obtained only through `openPathWriter`, which takes the Space write lock. No
 * separate advisory lock is taken: `FOR UPDATE` on the `collections` row already serializes all writes in a Space,
 * cycle prevention only needs reads under that lock, and another lock would only add a lock order.
 *
 * All validation finishes before writing, relying on this lock: a unique index violation can only be a bug and is not
 * translated into a business error.
 */
const writerBrand: unique symbol = Symbol("path-writer")

export type PathWriter = PathScope & {
  readonly [writerBrand]: true
  readonly tx: Transaction
  readonly principalId: string
  /**
   * Node id of the effective write root: the member's `write_root`, or its `read_root` when unset (what cannot be read
   * cannot be written). Only members with roots in `space_acl` have one; for the owner, members without roots and
   * delegations it is undefined and no check adds a statement. Read after the Space lock, so it is serialized with the
   * member API: the write after a root change is checked against the new roots. With both roots set it is their
   * intersection (`writableRoot`).
   */
  readonly writeRoot: string | undefined
  /**
   * The read root. When set, a source path (move, copy, delete) outside it gives 404 and a destination outside the
   * write root gives 403, both before any existence check, so the answer does not reveal whether the path exists.
   */
  readonly readRoot: string | undefined
  /** The identity's own private memory scope (`agent:<id>`). With roots, the only pathless entry it can write. */
  readonly privateScope: string | undefined
}

/**
 * Returns the caller's effective write root (`write_root ?? read_root`). The owner is never constrained, even if the
 * member table has a row for it.
 */
export async function readWriteRoot(db: Queryable, scope: PathScope, principalId: string): Promise<string | undefined> {
  return writableRoot(db, scope, await readMemberRoots(db, scope, principalId))
}

export async function openPathWriter(policy: WritePolicy, spaceId: string): Promise<PathWriter> {
  await lockWriteSpaces(policy, [spaceId])
  const { actor } = policy
  const scope = { tenantId: actor.tenantId, spaceId }
  const agent = actor.delegation?.grantId ?? actor.entryDelegation?.grantId ?? actor.agentPrincipalId
  const roots = await readMemberRoots(policy.tx, scope, actor.principalId)
  return {
    [writerBrand]: true, tx: policy.tx, ...scope, principalId: actor.principalId,
    writeRoot: await writableRoot(policy.tx, scope, roots),
    readRoot: roots.readRoot,
    privateScope: agent === undefined ? undefined : `agent:${agent}`,
  }
}

export const DELETE_NODE_LIMIT = 200
export const MOVE_NODE_LIMIT = 1000
/** Node limit of an asynchronous job, equal to the default branch path limit. */
export const ASYNC_NODE_LIMIT = 10_000

export type SubtreeLimits = { readonly delete: number; readonly move: number }

export const SYNC_SUBTREE_LIMITS: SubtreeLimits = { delete: DELETE_NODE_LIMIT, move: MOVE_NODE_LIMIT }

export type SubtreeBudget = {
  /**
   * Nodes this request may still touch. The limit is per request: `operations` allows up to 200 items, so a per-item
   * limit would be no limit.
   */
  readonly remaining: (kind: "delete" | "move") => number
  readonly spend: (kind: "delete" | "move", nodes: number, field: string) => void
}

export function subtreeTooLarge(limit: number, field: string): EngineError {
  return new EngineError("subtree_too_large", 409, `this request is limited to ${String(limit)} nodes`, field)
}

/**
 * Synchronous requests use the default limits; an asynchronous `move` runs in one transaction with `ASYNC_NODE_LIMIT`.
 */
export function createSubtreeBudget(limits: SubtreeLimits = SYNC_SUBTREE_LIMITS): SubtreeBudget {
  const left = { delete: limits.delete, move: limits.move }
  return {
    remaining: (kind) => left[kind],
    spend: (kind, nodes, field) => {
      if (nodes > left[kind]) throw subtreeTooLarge(limits[kind], field)
      left[kind] -= nodes
    },
  }
}

export function pathConflict(field: string): EngineError {
  return new EngineError("path_conflict", 409, "another file or directory is already at this path", field)
}

export function notADirectory(field: string): EngineError {
  return new EngineError("not_a_directory", 409, "a parent in this path is a file", field)
}

function pathTooLong(field: string): EngineError {
  return new EngineError("path_too_long", 422, `a path is limited to ${String(MAX_PATH_DEPTH)} levels and ${String(MAX_PATH_BYTES)} bytes`, field)
}

export function pathNotFound(field: string): EngineError {
  return new EngineError("not_found", 404, "Path not found", field)
}

/**
 * For a writer with a read root: a destination outside the effective write root gives 403 before the 409 for an
 * occupied path; otherwise the difference between 409 and 403 would reveal whether the path exists outside the roots.
 * Without a read root this does nothing; the write root is checked when the node is inserted.
 */
export function assertDestinationInScope(writer: PathWriter, chain: readonly WalkedNode[], path: ParsedPath, field: string): void {
  if (writer.readRoot !== undefined) assertChainInWriteRoot(writer, chain, path, field)
}

type Parent = { readonly id: string | null; readonly ancestor_ids: readonly string[]; readonly display: string }

const ROOT_PARENT: Parent = { id: null, ancestor_ids: [], display: "" }

function childAncestors(parent: Parent): readonly string[] {
  return parent.id === null ? [] : [...parent.ancestor_ids, parent.id]
}

/**
 * The length is checked again here. `parsePath` measures the path the caller wrote, but stored parents use their
 * existing names, which normalize to the same key and can differ in bytes (K and the Kelvin sign). The real path could
 * exceed 4096 bytes and would otherwise fail only at the tombstone CHECK.
 */
async function insertNode(writer: PathWriter, parent: Parent, input: {
  readonly name: string
  readonly key: string
  readonly kind: PathNodeKind
  readonly entryId: string | null
  readonly field: string
}): Promise<Parent> {
  assertParentInWriteRoot(writer, parent, input.field)
  const display = `${parent.display}/${input.name}`
  if (pathBytes(display) > MAX_PATH_BYTES) throw pathTooLong(input.field)
  const id = newId("pnd")
  const ancestors = childAncestors(parent)
  await writer.tx.query(
    `INSERT INTO path_nodes (tenant, id, space_id, parent_id, name, name_key, kind, entry_id, ancestor_ids)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[])`,
    [writer.tenantId, id, writer.spaceId, parent.id, input.name, input.key, input.kind, input.entryId, ancestors],
  )
  return { id, ancestor_ids: ancestors, display }
}

/** `mkdir -p`. Returns the deepest level; a file on the way gives 409. */
async function ensureDirectories(writer: PathWriter, path: ParsedPath, field: string): Promise<Parent> {
  const chain = await walkPath(writer.tx, writer, path)
  if (chain.some((node) => node.kind === "file")) throw notADirectory(field)
  const deepest = chain.at(-1)
  let parent = deepest === undefined ? ROOT_PARENT
    : { id: deepest.id, ancestor_ids: deepest.ancestor_ids, display: displayOf(chain) }
  for (let level = chain.length; level < path.keys.length; level += 1) {
    parent = await insertNode(writer, parent, {
      name: path.names[level] ?? "", key: path.keys[level] ?? "", kind: "dir", entryId: null, field,
    })
  }
  return parent
}

/** An existing directory is a success, so a retry is not an error. */
export async function makeDirectory(writer: PathWriter, path: ParsedPath, field: string): Promise<void> {
  const chain = await walkPath(writer.tx, writer, path)
  assertDestinationInScope(writer, chain, path, field)
  if (chainTarget(chain, path)?.kind === "file") throw pathConflict(field)
  await ensureDirectories(writer, path, field)
}

export type LinkableEntry = Pick<EntryRow, "id" | "collection_id" | "tier" | "memory_scope" | "source_type">

/** Assigns a path to an entry. The caller's authorization does not cover `pathCanBeLinked`, so it is enforced here. */
export async function linkFile(writer: PathWriter, path: ParsedPath, entry: LinkableEntry, field: string): Promise<void> {
  if (entry.collection_id !== writer.spaceId || !pathCanBeLinked(entry)) {
    throw new EngineError("conflict", 409, "This entry cannot have a path", field)
  }
  const linked = await writer.tx.query(
    "SELECT 1 FROM path_nodes WHERE tenant = $1 AND entry_id = $2", [writer.tenantId, entry.id],
  )
  if (linked.rows.length > 0) throw pathConflict(field)
  const parent = await ensureDirectories(writer, parentPath(path), field)
  const occupied = await writer.tx.query(
    `SELECT 1 FROM path_nodes
      WHERE tenant = $1 AND space_id = $2 AND COALESCE(parent_id, '') = $3 AND name_key = $4`,
    [writer.tenantId, writer.spaceId, parent.id ?? "", path.keys.at(-1)],
  )
  if (occupied.rows.length > 0) throw pathConflict(field)
  await insertNode(writer, parent, {
    name: path.names.at(-1) ?? "", key: path.keys.at(-1) ?? "", kind: "file", entryId: entry.id, field,
  })
}

/** Ordered by level: a parent always precedes its children. Relative paths and tombstones rely on this order. */
async function loadDescendants(writer: PathWriter, root: PathNode, limit: number): Promise<readonly PathNode[]> {
  if (root.kind === "file") return []
  const rows = await writer.tx.query<PathNode>(
    `SELECT ${PATH_NODE_COLUMNS} FROM path_nodes
      WHERE tenant = $1 AND space_id = $2 AND ancestor_ids @> ARRAY[$3]::text[]
      ORDER BY cardinality(ancestor_ids), id LIMIT $4`,
    [writer.tenantId, writer.spaceId, root.id, limit],
  )
  return rows.rows
}

function relativeSegments(root: PathNode, rows: readonly PathNode[]): ReadonlyMap<string, ParsedPath> {
  const relative = new Map<string, ParsedPath>([[root.id, { display: "", names: [], keys: [] }]])
  for (const row of rows) {
    const parent = row.parent_id === null ? undefined : relative.get(row.parent_id)
    if (parent === undefined) throw new Error("path subtree is out of order")
    relative.set(row.id, {
      display: `${parent.display}/${row.name}`,
      names: [...parent.names, row.name],
      keys: [...parent.keys, row.name_key],
    })
  }
  return relative
}

function assertSubtreeFits(input: {
  readonly newDisplay: string
  readonly newDepth: number
  readonly rootDepth: number
  readonly rows: readonly PathNode[]
  readonly relative: ReadonlyMap<string, ParsedPath>
  readonly field: string
}): void {
  const prefixBytes = pathBytes(input.newDisplay)
  if (prefixBytes > MAX_PATH_BYTES || input.newDepth > MAX_PATH_DEPTH) throw pathTooLong(input.field)
  for (const row of input.rows) {
    const below = row.ancestor_ids.length + 1 - input.rootDepth
    const bytes = pathBytes(input.relative.get(row.id)?.display ?? "")
    if (prefixBytes + bytes > MAX_PATH_BYTES || input.newDepth + below > MAX_PATH_DEPTH) throw pathTooLong(input.field)
  }
}

/**
 * Moves or renames a node. `to` is the full new path; missing parents are created, and a path occupied by another node
 * gives 409 (never overwrite or merge).
 *
 * Every file in the subtree gets a `move` event, so a rename also loads the subtree and is subject to the node limit;
 * over the limit gives 409. Event paths are computed from the new tree at commit.
 *
 * Returns the files whose ancestors changed, whose projection payload must be refreshed. A plain rename does not count:
 * the payload stores node ids.
 */
export async function moveNode(writer: PathWriter, input: {
  readonly from: ParsedPath
  readonly to: ParsedPath
  readonly budget: SubtreeBudget
  readonly fromField: string
  readonly toField: string
}): Promise<readonly string[]> {
  const { from, to, budget, fromField, toField } = input
  const chain = await walkPath(writer.tx, writer, from)
  assertChainReadable(writer, chain, from, fromField)
  const node = chainTarget(chain, from)
  if (node === undefined) throw pathNotFound(fromField)
  // The root directory itself is not inside the root: renaming or moving it would change its parent, which is outside.
  assertNodeInWriteRoot(writer, node, fromField)
  if (to.keys.length > from.keys.length && from.keys.every((key, index) => to.keys[index] === key)) {
    throw new EngineError("move_into_descendant", 409, "a directory cannot move inside itself", toField)
  }
  const target = await walkPath(writer.tx, writer, to)
  assertDestinationInScope(writer, target, to, toField)
  const occupant = chainTarget(target, to)
  if (occupant !== undefined && occupant.id !== node.id) throw pathConflict(toField)

  const parent = await ensureDirectories(writer, parentPath(to), toField)
  assertParentInWriteRoot(writer, parent, toField)
  const name = to.names.at(-1) ?? ""
  const moved = parent.id !== node.parent_id
  if (!moved && name === node.name) return []

  const ancestors = childAncestors(parent)
  const newDisplay = `${parent.display}/${name}`
  const rows = await loadDescendants(writer, node, budget.remaining("move"))
  budget.spend("move", rows.length + 1, fromField)
  assertSubtreeFits({
    newDisplay, newDepth: ancestors.length + 1, rootDepth: node.ancestor_ids.length + 1,
    rows, relative: relativeSegments(node, rows), field: toField,
  })
  // The change feed rewrites moves into and out of the read root and needs the ancestors from before the move, so they
  // are recorded before the nodes change.
  for (const row of [node, ...rows]) {
    if (row.entry_id !== null) rememberPriorAncestors(writer.tx, row.entry_id, row.ancestor_ids)
  }
  await writer.tx.query(
    `UPDATE path_nodes SET parent_id = $3, name = $4, name_key = $5, ancestor_ids = $6::text[], updated_at = now()
      WHERE tenant = $1 AND id = $2`,
    [writer.tenantId, node.id, parent.id, name, to.keys.at(-1), ancestors],
  )
  if (moved && node.kind === "dir") {
    // The ancestor array is unchanged from the node's own position on; only the prefix is replaced.
    await writer.tx.query(
      `UPDATE path_nodes
          SET ancestor_ids = $4::text[] || ancestor_ids[$5::int:cardinality(ancestor_ids)]
        WHERE tenant = $1 AND space_id = $2 AND ancestor_ids @> ARRAY[$3]::text[]`,
      [writer.tenantId, writer.spaceId, node.id, ancestors, node.ancestor_ids.length + 1],
    )
  }
  const entryIds = [node, ...rows].flatMap(({ entry_id: entryId }) => (entryId === null ? [] : [entryId]))
  for (const entryId of entryIds) recordChange(writer.tx, { entryId, op: "move" })
  return moved ? entryIds : []
}

/**
 * Source and destination checks for a copy, shared by the synchronous copy and the first chunk of the asynchronous job:
 * a missing source (including one tombstoned by id) gives 404; copying into its own subtree, an occupied `to`, or a
 * file among the parents of `to` gives 409.
 */
export async function copySource(writer: PathWriter, input: {
  readonly from: ParsedPath
  readonly to: ParsedPath
  readonly fromField: string
  readonly toField: string
}): Promise<WalkedNode> {
  const { from, to, fromField, toField } = input
  const chain = await walkPath(writer.tx, writer, from)
  // A copy reads its source: the source only needs to be inside the read root, not the write root.
  assertChainReadable(writer, chain, from, fromField)
  const node = chainTarget(chain, from)
  if (node === undefined || node.entry_deleted) throw pathNotFound(fromField)
  if (to.keys.length > from.keys.length && from.keys.every((key, index) => to.keys[index] === key)) {
    throw new EngineError("copy_into_descendant", 409, "a directory cannot be copied inside itself", toField)
  }
  const target = await walkPath(writer.tx, writer, to)
  assertDestinationInScope(writer, target, to, toField)
  if (chainTarget(target, to) !== undefined) throw pathConflict(toField)
  if (target.some((row) => row.kind === "file")) throw notADirectory(toField)
  return node
}

/**
 * Number of nodes in the subtree, including the root. Decides whether a synchronous operation would exceed its limit
 * and whether the asynchronous limit suffices.
 */
export async function countSubtree(writer: PathWriter, node: Pick<PathNode, "id" | "kind">): Promise<number> {
  if (node.kind === "file") return 1
  const rows = await writer.tx.query<{ readonly count: number }>(
    `SELECT count(*)::int AS count FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND ancestor_ids @> ARRAY[$3]::text[]`,
    [writer.tenantId, writer.spaceId, node.id],
  )
  return (rows.rows[0]?.count ?? 0) + 1
}

const QUALIFIED_NODE_COLUMNS = PATH_NODE_COLUMNS.split(", ").map((column) => `n.${column}`).join(", ")

type NodeWithAncestry = PathNode & { readonly above_names: readonly string[]; readonly above_keys: readonly string[] }

/** Ancestor names in root-to-leaf order, from position `from` on. With `from` 0, all parents. */
function ancestryColumns(fromParam: string): string {
  const segment = (column: string): string => `ARRAY(
      SELECT a.${column} FROM unnest(n.ancestor_ids) WITH ORDINALITY AS u(id, ord)
        JOIN path_nodes AS a ON a.tenant = n.tenant AND a.id = u.id
       WHERE u.ord > ${fromParam} ORDER BY u.ord)`
  return `${segment("name")} AS above_names, ${segment("name_key")} AS above_keys`
}

/**
 * One chunk of an asynchronous delete: at most `limit` nodes of the subtree, files before directories and deeper first,
 * so a directory is empty when its turn comes. The root is in the last chunk. The path is the full path built from
 * stored names under the node's current parents; the tombstone records it.
 *
 * The subtree is selected by the root node id fixed when the job was created, not by path: if the root is renamed or
 * moved between chunks and a new directory appears at the old path, a lookup by path would delete that unrelated
 * directory. A missing root returns `{ kind: "gone" }`. A root whose path changed (it or a parent was renamed or moved)
 * returns `{ kind: "moved" }` and deletes nothing. Write root and referenced directories are checked as in a
 * synchronous delete: the root against the write root, the directories in the chunk against member roots.
 */
export async function collectDeletionChunk(writer: PathWriter, input: {
  readonly rootId: string
  readonly path: ParsedPath
  readonly limit: number
  readonly field: string
}): Promise<{ readonly kind: "gone" } | { readonly kind: "moved" } | { readonly kind: "chunk"; readonly nodes: readonly RetiringNode[] }> {
  const { rootId, path, limit, field } = input
  const root = (await writer.tx.query<NodeWithAncestry>(
    `SELECT ${QUALIFIED_NODE_COLUMNS}, ${ancestryColumns("0")}
       FROM path_nodes AS n WHERE n.tenant = $1 AND n.space_id = $2 AND n.id = $3`,
    [writer.tenantId, writer.spaceId, rootId],
  )).rows[0]
  if (root === undefined) return { kind: "gone" }
  const keys = [...root.above_keys, root.name_key]
  if (keys.length !== path.keys.length || keys.some((key, index) => key !== path.keys[index])) return { kind: "moved" }
  assertNodeReadable(writer, root, field)
  assertNodeInWriteRoot(writer, root, field)
  const rows = await writer.tx.query<NodeWithAncestry>(
    `SELECT ${QUALIFIED_NODE_COLUMNS}, ${ancestryColumns("0")}
       FROM path_nodes AS n
      WHERE n.tenant = $1 AND n.space_id = $2 AND (n.id = $3 OR n.ancestor_ids @> ARRAY[$3]::text[])
      ORDER BY (n.kind = 'file') DESC, cardinality(n.ancestor_ids) DESC, n.id
      LIMIT $4`,
    [writer.tenantId, writer.spaceId, rootId, limit],
  )
  await assertNoWriteRootsIn(writer, rows.rows, field)
  await assertNoReadRootsIn(writer, rows.rows, field)
  return {
    kind: "chunk",
    nodes: rows.rows.map(({ above_names: names, above_keys: aboveKeys, ...row }) => ({
      node: row,
      path: {
        display: `/${[...names, row.name].join("/")}`,
        names: [...names, row.name],
        keys: [...aboveKeys, row.name_key],
      },
    })),
  }
}

/**
 * One chunk of an asynchronous copy: at most `limit` nodes below the source root with id after `afterId`, in ascending
 * id order; not a snapshot. The destination is `to` plus the segments relative to the source root. In id order a child
 * can precede its parent directory; `linkFile` and `makeDirectory` create missing parents. Returns undefined when the
 * source root is gone.
 */
export async function collectCopyChunk(writer: PathWriter, input: {
  readonly rootId: string
  readonly afterId: string
  readonly limit: number
  readonly to: ParsedPath
  readonly field: string
}): Promise<readonly CopyItem[] | undefined> {
  const { rootId, afterId, limit, to, field } = input
  const root = await writer.tx.query<{ readonly depth: number; readonly ancestor_ids: readonly string[] }>(
    "SELECT cardinality(ancestor_ids) AS depth, ancestor_ids FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND id = $3",
    [writer.tenantId, writer.spaceId, rootId],
  )
  const row = root.rows[0]
  // The read root was narrowed between chunks and the source root is now outside: same answer as a missing source root.
  if (row === undefined || !nodeInReadRoot(writer.readRoot, { id: rootId, ancestor_ids: row.ancestor_ids })) return undefined
  const depth = row.depth
  const rows = await writer.tx.query<NodeWithAncestry>(
    `SELECT ${QUALIFIED_NODE_COLUMNS}, ${ancestryColumns("$5::int")}
       FROM path_nodes AS n
      WHERE n.tenant = $1 AND n.space_id = $2 AND n.ancestor_ids @> ARRAY[$3]::text[] AND n.id > $4
      ORDER BY n.id
      LIMIT $6`,
    [writer.tenantId, writer.spaceId, rootId, afterId, depth + 1, limit],
  )
  return rows.rows.map(({ above_names: names, above_keys: keys, ...row }) => {
    const below = { names: [...names, row.name], keys: [...keys, row.name_key] }
    if (to.keys.length + below.keys.length > MAX_PATH_DEPTH) throw pathTooLong(field)
    return {
      node: row,
      path: {
        display: `${to.display}/${below.names.join("/")}`,
        names: [...to.names, ...below.names],
        keys: [...to.keys, ...below.keys],
      },
    }
  })
}

export type CopyItem = {
  readonly node: PathNode
  readonly path: ParsedPath
}

/**
 * Plans a copy: loads the source subtree and computes each node's destination. Read-only; the caller writes through
 * `makeDirectory` and `linkFile`, which check the write root, create parents and detect name collisions. A file source
 * yields a plan with only itself.
 *
 * Shares the 200-node budget with delete: each node creates an entry and enqueues processing jobs. Directories come
 * before files, shallower first, so parents exist when files are created. An occupied `to` gives 409 (never overwrite
 * or merge); copying into its own subtree gives 409 `copy_into_descendant`.
 */
export async function collectForCopy(writer: PathWriter, input: {
  readonly from: ParsedPath
  readonly to: ParsedPath
  readonly budget: SubtreeBudget
  readonly fromField: string
  readonly toField: string
}): Promise<readonly CopyItem[]> {
  const { to, budget, fromField, toField } = input
  const node = await copySource(writer, input)
  const rows = await loadDescendants(writer, node, budget.remaining("delete"))
  budget.spend("delete", rows.length + 1, fromField)
  const relative = relativeSegments(node, rows)
  assertSubtreeFits({
    newDisplay: to.display, newDepth: to.keys.length, rootDepth: node.ancestor_ids.length + 1, rows, relative, field: toField,
  })
  const items = [node, ...rows].map((row): CopyItem => {
    const below = relative.get(row.id)
    return {
      node: row,
      path: {
        display: `${to.display}${below?.display ?? ""}`,
        names: [...to.names, ...below?.names ?? []],
        keys: [...to.keys, ...below?.keys ?? []],
      },
    }
  })
  return [...items.filter((item) => item.node.kind === "dir"), ...items.filter((item) => item.node.kind === "file")]
}

export type RetiringNode = {
  readonly node: PathNode
  readonly path: ParsedPath
}

/** First step of a delete: loads the subtree. The caller tombstones each entry; `entries` is not touched here. */
export async function collectForDeletion(writer: PathWriter, input: {
  readonly path: ParsedPath
  readonly recursive: boolean
  readonly budget: SubtreeBudget
  readonly field: string
}): Promise<readonly RetiringNode[]> {
  const { path, recursive, budget, field } = input
  const chain = await walkPath(writer.tx, writer, path)
  assertChainReadable(writer, chain, path, field)
  const node = chainTarget(chain, path)
  if (node === undefined) throw pathNotFound(field)
  assertNodeInWriteRoot(writer, node, field)
  const rows = await loadDescendants(writer, node, recursive ? budget.remaining("delete") : 1)
  if (!recursive && rows.length > 0) {
    throw new EngineError("directory_not_empty", 409, "set recursive to delete a directory that has contents", field)
  }
  budget.spend("delete", rows.length + 1, field)
  await assertNoWriteRootsIn(writer, [node, ...rows], field)
  await assertNoReadRootsIn(writer, [node, ...rows], field)
  const base: ParsedPath = {
    display: displayOf(chain), names: chain.map((row) => row.name), keys: chain.map((row) => row.name_key),
  }
  const relative = relativeSegments(node, rows)
  return [node, ...rows].map((row) => {
    const below = relative.get(row.id)
    return {
      node: row,
      path: {
        display: `${base.display}${below?.display ?? ""}`,
        names: [...base.names, ...below?.names ?? []],
        keys: [...base.keys, ...below?.keys ?? []],
      },
    }
  })
}

/**
 * Reports whether the directory path is a parent of the file path. Both are built from stored names by the same delete,
 * so a byte comparison suffices. Same rule as `dropIdleDirectoryTombstones`.
 */
function isBelow(filePath: string, directoryPath: string): boolean {
  return filePath.startsWith(`${directoryPath}/`)
}

/**
 * Second step of a delete: writes tombstones and removes the nodes. Files other than `restorable` leave no tombstone:
 * they are already being purged and cannot return.
 *
 * When there are such files, directories are kept as they will be after the purge: only those that still have
 * restorable files below. Their entries have no tombstone row, so the purge could not find this batch and the directory
 * names could never be collected.
 */
export async function retireNodes(writer: PathWriter, input: {
  readonly nodes: readonly RetiringNode[]
  readonly restorable: ReadonlySet<string>
  readonly deleteBatchId: string
  /**
   * For an asynchronous delete chunk: when earlier chunks skipped files that are being purged, keep only directories
   * that still have file tombstones of this batch below them, as a single-pass delete would. The files were in earlier
   * chunks, so the tombstones already written for the batch are consulted.
   */
  readonly earlierSkipped?: boolean
}): Promise<void> {
  const files = input.nodes.filter(({ node }) => node.entry_id !== null)
  const restorable = files.filter(({ node }) => node.entry_id !== null && input.restorable.has(node.entry_id))
  const directories = input.nodes.filter(({ node }) => node.entry_id === null)
  const keepAll = restorable.length === files.length && input.earlierSkipped !== true
  // A synchronous delete does not consult the batch: several deletes in one request share a batch id.
  const inBatch = keepAll || input.earlierSkipped === undefined ? new Set<string>()
    : await directoriesWithFileTombstones(writer, input.deleteBatchId, directories.map(({ path }) => path.display))
  const kept = [
    ...restorable,
    ...directories.filter(({ path }) => keepAll || inBatch.has(path.display)
      || restorable.some((file) => isBelow(file.path.display, path.display))),
  ]
  for (const { node, path } of input.nodes) {
    if (node.entry_id !== null) rememberRetiredPath(writer.tx, node.entry_id, path.display, node.ancestor_ids)
  }
  await writer.tx.query(
    `INSERT INTO path_tombstones (tenant, id, space_id, delete_batch_id, kind, entry_id, path, path_digest, deleted_by)
     SELECT $1::text, item.id, $2::text, $3::text, item.kind, item.entry_id, item.path, item.digest, $4::text
       FROM unnest($5::text[], $6::text[], $7::text[], $8::text[], $9::text[]) AS item(id, kind, entry_id, path, digest)`,
    [
      writer.tenantId, writer.spaceId, input.deleteBatchId, writer.principalId,
      kept.map(() => newId("ptb")),
      kept.map(({ node }) => node.kind),
      kept.map(({ node }) => node.entry_id),
      kept.map(({ path }) => path.display),
      kept.map(({ path }) => pathDigest(path)),
    ],
  )
  await writer.tx.query(
    "DELETE FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND id = ANY($3::text[])",
    [writer.tenantId, writer.spaceId, input.nodes.map(({ node }) => node.id)],
  )
}

async function directoriesWithFileTombstones(writer: PathWriter, deleteBatchId: string, paths: readonly string[]): Promise<ReadonlySet<string>> {
  if (paths.length === 0) return new Set()
  const rows = await writer.tx.query<{ readonly path: string }>(
    `SELECT dir.path FROM unnest($4::text[]) AS dir(path)
      WHERE EXISTS (
        SELECT 1 FROM path_tombstones AS file
         WHERE file.tenant = $1 AND file.space_id = $2 AND file.delete_batch_id = $3
           AND file.entry_id IS NOT NULL AND starts_with(file.path, dir.path || '/'))`,
    [writer.tenantId, writer.spaceId, deleteBatchId, paths],
  )
  return new Set(rows.rows.map((row) => row.path))
}

export type PathTombstone = {
  readonly id: string
  readonly kind: PathNodeKind
  readonly entry_id: string | null
  readonly path: string
}

export type TombstoneSelector =
  | { readonly kind: "path"; readonly path: ParsedPath }
  | { readonly kind: "batch"; readonly deleteBatchId: string }

/**
 * Finds tombstones to restore. By path only a file is restored, from its most recent delete; a directory is restored by
 * batch, otherwise `restore /a` would succeed with an empty directory. An entry that is being purged cannot return and
 * is treated as nonexistent while the rest of the batch is restored. The same applies to directories: the result must
 * equal a restore after the purge finishes (`erasePathsOfEntry`). Directories come first, shallower first, so parents
 * exist on restore.
 */
export async function findTombstones(
  tx: Transaction,
  scope: PathScope,
  selector: TombstoneSelector,
): Promise<readonly PathTombstone[]> {
  const params: unknown[] = [scope.tenantId, scope.spaceId]
  const narrow = selector.kind === "path"
    ? `AND t.kind = 'file' AND t.path_digest = $${String(params.push(pathDigest(selector.path)))}
       ORDER BY t.deleted_at DESC, t.id DESC LIMIT 1`
    : `AND t.delete_batch_id = $${String(params.push(selector.deleteBatchId))}
       AND (t.entry_id IS NOT NULL
         OR NOT EXISTS (
           SELECT 1 FROM path_tombstones AS gone JOIN entries AS ge ON ge.id = gone.entry_id
            WHERE gone.tenant = t.tenant AND gone.space_id = t.space_id AND gone.delete_batch_id = t.delete_batch_id
              AND ge.deletion_mode = 'purge')
         OR EXISTS (
           SELECT 1 FROM path_tombstones AS kept JOIN entries AS ke ON ke.id = kept.entry_id
            WHERE kept.tenant = t.tenant AND kept.space_id = t.space_id AND kept.delete_batch_id = t.delete_batch_id
              AND ke.deletion_mode IS DISTINCT FROM 'purge' AND starts_with(kept.path, t.path || '/')))`
  const rows = await tx.query<PathTombstone>(
    `SELECT t.id, t.kind, t.entry_id, t.path FROM path_tombstones AS t
       LEFT JOIN entries AS e ON e.id = t.entry_id
      WHERE t.tenant = $1 AND t.space_id = $2 AND (t.entry_id IS NULL OR e.deletion_mode IS DISTINCT FROM 'purge')
      ${narrow}`,
    params,
  )
  const depth = (row: PathTombstone): number => row.path.split("/").length
  return [...rows.rows].sort((a, b) => Number(a.kind === "file") - Number(b.kind === "file") || depth(a) - depth(b))
}

/**
 * Path tombstones of this entry, newest first, for restore by id. One entry can leave several rows (restored by id and
 * deleted again): restore uses the newest and removes the rest. An entry that is being purged cannot return and is
 * treated as having none.
 */
export async function findEntryTombstones(
  tx: Transaction,
  scope: PathScope,
  entryId: string,
): Promise<readonly PathTombstone[]> {
  const rows = await tx.query<PathTombstone>(
    `SELECT t.id, t.kind, t.entry_id, t.path FROM path_tombstones AS t
       JOIN entries AS e ON e.id = t.entry_id
      WHERE t.tenant = $1 AND t.space_id = $2 AND t.entry_id = $3 AND e.deletion_mode IS DISTINCT FROM 'purge'
      ORDER BY t.deleted_at DESC, t.id DESC`,
    [scope.tenantId, scope.spaceId, entryId],
  )
  return rows.rows
}

export function tombstonePath(tombstone: PathTombstone, field: string): ParsedPath {
  return parsePath(tombstone.path, field)
}

type TombstoneBatchRow = { readonly space_id: string; readonly delete_batch_id: string; readonly path: string; readonly entry_id: string | null }

/**
 * Removes directory tombstones that no longer have file tombstones below them. A directory path holds user text and has
 * no entry whose purge would remove it, so it would stay forever. With `within`, only the parents of those files are
 * considered. Uses `path_tombstones_batch_ix`, so both columns must be passed.
 */
async function dropIdleDirectoryTombstones(
  tx: Transaction,
  tenantId: string,
  batches: readonly TombstoneBatchRow[],
  within?: readonly string[],
): Promise<void> {
  const params: unknown[] = [tenantId, [...new Set(batches.map((row) => row.space_id))], [...new Set(batches.map((row) => row.delete_batch_id))]]
  const ancestors = within === undefined ? ""
    : `AND EXISTS (SELECT 1 FROM unnest($${String(params.push(within))}::text[]) AS item(path) WHERE starts_with(item.path, dir.path || '/'))`
  await tx.query(
    `DELETE FROM path_tombstones AS dir
      WHERE dir.tenant = $1 AND dir.space_id = ANY($2::text[]) AND dir.delete_batch_id = ANY($3::text[])
        AND dir.entry_id IS NULL ${ancestors}
        AND NOT EXISTS (
          SELECT 1 FROM path_tombstones AS file
           WHERE file.tenant = dir.tenant AND file.space_id = dir.space_id AND file.delete_batch_id = dir.delete_batch_id
             AND file.entry_id IS NOT NULL AND starts_with(file.path, dir.path || '/'))`,
    params,
  )
}

/**
 * After a file is restored its parent directories are back in the tree and their directory tombstones are useless. If
 * kept, a later purge of this file would have no tombstone row and could not find the batch. Other empty directories
 * stay: a restore by batch still brings them back.
 */
export async function consumeTombstones(writer: PathWriter, ids: readonly string[]): Promise<void> {
  const consumed = await writer.tx.query<TombstoneBatchRow>(
    `DELETE FROM path_tombstones WHERE tenant = $1 AND space_id = $2 AND id = ANY($3::text[])
     RETURNING space_id, delete_batch_id, path, entry_id`,
    [writer.tenantId, writer.spaceId, ids],
  )
  const files = consumed.rows.filter((row) => row.entry_id !== null)
  if (files.length > 0) await dropIdleDirectoryTombstones(writer.tx, writer.tenantId, files, files.map((row) => row.path))
}

/**
 * One step of a purge. The entry keeps its tombstone row, so the foreign-key cascade does not fire, and the path is
 * user text that a purge must not leave behind.
 *
 * The same holds for the directory tombstones written by a recursive delete: half of `/acme/term-sheet.pdf` is still in
 * the `/acme` row. So directories of these batches without file tombstones below are removed too; those that still have
 * files stay. Unrelated empty directories in the batch are included, since their paths may share the same parents; the
 * cost is that they no longer return with the batch.
 *
 * The caller must already hold `FOR UPDATE` on the Space, in the same order as `/v2` writes: Space first, then nodes.
 * In the purge transaction that lock is taken by `space_transition_write_fence` when `entries` is rewritten, so this
 * step runs after `scrubTombstone`.
 */
export async function erasePathsOfEntry(tx: Transaction, tenantId: string, entryId: string): Promise<void> {
  await tx.query("DELETE FROM path_nodes WHERE tenant = $1 AND entry_id = $2", [tenantId, entryId])
  const erased = await tx.query<TombstoneBatchRow>(
    "DELETE FROM path_tombstones WHERE tenant = $1 AND entry_id = $2 RETURNING space_id, delete_batch_id, path, entry_id",
    [tenantId, entryId],
  )
  if (erased.rows.length > 0) await dropIdleDirectoryTombstones(tx, tenantId, erased.rows)
}

/**
 * After a Space is deleted and all its entries have been requested for purge, removes the remaining path rows of the
 * Space: directory nodes and directory tombstones. File nodes are removed by their own purge (`erasePathsOfEntry`). The
 * caller must delete the Space's member rows first: the foreign keys of read and write roots point at directory nodes.
 */
export async function eraseSpacePaths(tx: Transaction, tenantId: string, spaceId: string): Promise<void> {
  await tx.query("DELETE FROM path_tombstones WHERE tenant = $1 AND space_id = $2", [tenantId, spaceId])
  await tx.query("DELETE FROM path_nodes WHERE tenant = $1 AND space_id = $2", [tenantId, spaceId])
}

/**
 * Reports whether the subtree contains files not owned by this agent. Only agents in `proposal` mode pay for this scan.
 */
export async function hasFilesNotOwnedBy(writer: PathWriter, node: WalkedNode, ownerActor: string): Promise<boolean> {
  const rows = await writer.tx.query(
    `SELECT 1 FROM path_nodes AS n JOIN entries AS e ON e.id = n.entry_id
      WHERE n.tenant = $1 AND n.space_id = $2 AND (n.id = $3 OR n.ancestor_ids @> ARRAY[$3]::text[])
        AND e.owner_actor <> $4 LIMIT 1`,
    [writer.tenantId, writer.spaceId, node.id, ownerActor],
  )
  return rows.rows.length > 0
}
