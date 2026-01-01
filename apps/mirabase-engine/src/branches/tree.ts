import type { Queryable } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import type { ParsedPath } from "../paths/normalize.js"
import { pathDigest } from "../paths/normalize.js"
import { displayOf, PATH_NODE_COLUMNS, type PathNode } from "../paths/resolve.js"
import { childrenCursor, readTreeCursor, type TreeQuery } from "../paths/tree.js"
import { prefixKeysOf, childNodes, nodesUnder, pathKeyOf, type BranchNode, type BranchScope } from "./store.js"
import { overlayEtagValue, resolveEffective, type ResolvedPath } from "./resolve.js"

/**
 * `tree` on a branch: the main tree with the overlay applied. Main can be large and is paged by cursor; the overlay has
 * a path limit and is read into memory.
 *
 * Ordering follows main: direct children by `name_key` in byte order. A recursive listing walks main by node id, then
 * the overlay by `path_key`. The order is stable but not alphabetical. The cursor carries the phase, and the two cursor
 * kinds are not interchangeable.
 */
export type BranchTreeRow = {
  readonly path: string
  readonly name: string
  readonly kind: "dir" | "file" | "symlink"
  readonly entry_id?: string
  readonly size_bytes?: number
  readonly etag?: string
  readonly sha256?: string
  readonly media_type?: string
  readonly mode?: string
  readonly link_target?: string
  readonly updated_at: string
}

export type BranchTreePage = { readonly rows: readonly BranchTreeRow[]; readonly nextCursor?: string }

function isoTime(value: string): string {
  return new Date(value).toISOString()
}

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
}

function nameOf(node: Pick<BranchNode, "path">): string {
  return node.path.slice(node.path.lastIndexOf("/") + 1)
}

function nameKeyOf(node: Pick<BranchNode, "path_norm">): string {
  return node.path_norm.slice(node.path_norm.lastIndexOf("/") + 1)
}

function overlayRow(node: BranchNode): BranchTreeRow {
  return {
    path: node.path,
    name: nameOf(node),
    kind: node.kind,
    ...(node.size_bytes === null ? {} : { size_bytes: Number(node.size_bytes) }),
    ...(node.sha256 === null ? {} : { sha256: node.sha256, etag: `"${overlayEtagValue(node.sha256)}"` }),
    ...(node.media_type === null ? {} : { media_type: node.media_type }),
    ...(node.mode === null ? {} : { mode: node.mode }),
    ...(node.link_target === null ? {} : { link_target: node.link_target }),
    updated_at: isoTime(node.updated_at),
  }
}

function mainRow(node: PathNode, display: string): BranchTreeRow {
  return {
    path: display, name: node.name, kind: node.kind,
    ...(node.entry_id === null ? {} : { entry_id: node.entry_id }),
    updated_at: isoTime(node.updated_at),
  }
}

const LIVE_ENTRY = "(e.id IS NULL OR e.deleted = FALSE)"

function columns(alias: string): string {
  return PATH_NODE_COLUMNS.split(", ").map((column) => `${alias}.${column}`).join(", ")
}

function baseDisplay(resolved: ResolvedPath, path: ParsedPath): string {
  const { target } = resolved
  if (path.keys.length === 0) return ""
  if (target.source === "overlay") return target.node.path
  if (target.source === "main") return displayOf(target.chain)
  return path.display
}

/** The directory node on main at this path, or undefined when the overlay hides it. The root is `""`. */
function mainDirId(resolved: ResolvedPath, path: ParsedPath): string | undefined {
  if (path.keys.length === 0) return ""
  const { target, mainNode } = resolved
  if (target.source === "main") return target.node.kind === "dir" ? target.node.id : undefined
  return target.source === "overlay" && target.kind === "dir" && mainNode?.kind === "dir" ? mainNode.id : undefined
}

async function listChildren(
  db: Queryable,
  scope: BranchScope,
  branchId: string,
  query: TreeQuery,
  resolved: ResolvedPath,
): Promise<BranchTreePage> {
  const { path, limit } = query
  const after = readTreeCursor(query.cursor, false)
  const overlay = [...await childNodes(db, scope.tenantId, branchId, path)]
    .sort((a, b) => compareBytes(nameKeyOf(a), nameKeyOf(b)))
  const shadowed = new Set(overlay.map(nameKeyOf))
  const puts = overlay.filter((node) => node.op === "put" && (after === undefined || compareBytes(nameKeyOf(node), after) > 0))
  const display = baseDisplay(resolved, path)
  const parentId = mainDirId(resolved, path)
  const rows: { readonly key: string; readonly row: BranchTreeRow }[] = []
  let mainAfter = after
  let exhausted = parentId === undefined
  let next = 0
  while (rows.length <= limit) {
    let batch: readonly PathNode[] = []
    if (!exhausted) {
      const params: unknown[] = [scope.tenantId, scope.spaceId, parentId ?? ""]
      const keyset = mainAfter === undefined ? "" : `AND n.name_key > $${String(params.push(mainAfter))}`
      batch = (await db.query<PathNode>(
        `SELECT ${columns("n")} FROM path_nodes AS n LEFT JOIN entries AS e ON e.id = n.entry_id
          WHERE n.tenant = $1 AND n.space_id = $2 AND COALESCE(n.parent_id, '') = $3 AND ${LIVE_ENTRY} ${keyset}
          ORDER BY n.name_key LIMIT $${String(params.push(limit + 1))}`,
        params,
      )).rows
      exhausted = batch.length <= limit
      mainAfter = batch.at(-1)?.name_key ?? mainAfter
    }
    const horizon = exhausted ? undefined : mainAfter
    for (const node of batch) {
      while (puts[next] !== undefined && compareBytes(nameKeyOf(puts[next] as BranchNode), node.name_key) < 0) {
        const put = puts[next] as BranchNode
        rows.push({ key: nameKeyOf(put), row: overlayRow(put) })
        next += 1
      }
      if (!shadowed.has(node.name_key)) rows.push({ key: node.name_key, row: mainRow(node, `${display}/${node.name}`) })
    }
    while (puts[next] !== undefined && (horizon === undefined || compareBytes(nameKeyOf(puts[next] as BranchNode), horizon) <= 0)) {
      const put = puts[next] as BranchNode
      rows.push({ key: nameKeyOf(put), row: overlayRow(put) })
      next += 1
    }
    if (exhausted) break
  }
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    rows: page.map(({ row }) => row),
    ...(rows.length > limit && last !== undefined ? { nextCursor: childrenCursor(last.key) } : {}),
  }
}

type MainDescendant = PathNode & {
  readonly ancestor_names: readonly string[]
  readonly ancestor_keys: readonly string[]
}

async function mainDescendants(
  db: Queryable,
  scope: BranchScope,
  input: { readonly rootId: string; readonly afterId?: string; readonly limit: number },
): Promise<readonly MainDescendant[]> {
  const params: unknown[] = [scope.tenantId, scope.spaceId]
  const within = input.rootId === "" ? "" : `AND n.ancestor_ids @> ARRAY[$${String(params.push(input.rootId))}]::text[]`
  const after = input.afterId === undefined ? "" : `AND n.id > $${String(params.push(input.afterId))}`
  const rows = await db.query<MainDescendant>(
    `SELECT ${columns("n")},
       ARRAY(SELECT a.name FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
              JOIN path_nodes AS a ON a.tenant = n.tenant AND a.id = step.id ORDER BY step.position) AS ancestor_names,
       ARRAY(SELECT a.name_key FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
              JOIN path_nodes AS a ON a.tenant = n.tenant AND a.id = step.id ORDER BY step.position) AS ancestor_keys
       FROM path_nodes AS n LEFT JOIN entries AS e ON e.id = n.entry_id
      WHERE n.tenant = $1 AND n.space_id = $2 AND ${LIVE_ENTRY} ${within} ${after}
      ORDER BY n.id LIMIT $${String(params.push(input.limit))}`,
    params,
  )
  return rows.rows
}

function mainPathOf(row: MainDescendant): ParsedPath {
  const names = [...row.ancestor_names, row.name]
  return { display: `/${names.join("/")}`, names, keys: [...row.ancestor_keys, row.name_key] }
}

/**
 * Whether the overlay hides this main node: a row at the same path, or an ancestor that is a whiteout or was replaced
 * by a file.
 */
function hiddenByOverlay(path: ParsedPath, overlay: ReadonlyMap<string, BranchNode>): boolean {
  const keys = prefixKeysOf(path)
  return keys.some((key, index) => {
    const row = overlay.get(key)
    if (row === undefined) return false
    if (index === keys.length - 1) return true
    return row.op === "delete" || row.kind !== "dir"
  })
}

/**
 * Recursive cursor: `m.<node id>` is still on main, `o.<path_key>` is in the overlay, which comes after main. The main
 * cursor prefix `r.` is not reused, because a main cursor applied to a branch would yield a different sequence.
 */
function readRecursiveCursor(cursor: string | undefined): { readonly phase: "main" | "overlay"; readonly value?: string } {
  if (cursor === undefined) return { phase: "main" }
  const value = cursor.slice(2)
  if (value !== "" && cursor.startsWith("m.")) return { phase: "main", value }
  if (value !== "" && cursor.startsWith("o.")) return { phase: "overlay", value }
  throw new EngineError("validation_error", 422, "cursor does not belong to this listing", "cursor")
}

async function listRecursive(
  db: Queryable,
  scope: BranchScope,
  branchId: string,
  query: TreeQuery,
  resolved: ResolvedPath,
): Promise<BranchTreePage> {
  const { path, limit } = query
  const position = readRecursiveCursor(query.cursor)
  const nodes = await nodesUnder(db, scope.tenantId, branchId, path)
  const overlay = new Map(nodes.map((node) => [node.path_key, node]))
  const rows: BranchTreeRow[] = []
  const rootId = mainDirId(resolved, path)
  if (position.phase === "main" && rootId !== undefined) {
    let afterId = position.value
    let cursor: string | undefined
    for (;;) {
      const batch = await mainDescendants(db, scope, { rootId, limit: limit + 1, ...(afterId === undefined ? {} : { afterId }) })
      for (const row of batch) {
        // The page is full and another row exists, so a cursor is returned. That row may be hidden, which makes the
        // next page shorter; callers rely on `next_cursor` only.
        if (rows.length === limit) return { rows, ...(cursor === undefined ? {} : { nextCursor: cursor }) }
        afterId = row.id
        const mainPath = mainPathOf(row)
        if (hiddenByOverlay(mainPath, overlay)) continue
        rows.push(mainRow(row, mainPath.display))
        cursor = `m.${row.id}`
      }
      if (batch.length <= limit) break
    }
  }
  const after = position.phase === "overlay" ? position.value : undefined
  const puts = nodes.filter((node) => node.op === "put" && (after === undefined || node.path_key > after))
  const take = limit - rows.length
  const page = puts.slice(0, take)
  rows.push(...page.map(overlayRow))
  if (puts.length <= take) return { rows }
  // Digests are hexadecimal and all sort after `0`, so when this page is exactly full the next one starts at the
  // beginning of the overlay.
  return { rows, nextCursor: `o.${page.at(-1)?.path_key ?? "0"}` }
}

/** Returns the file itself when `path` is a file and undefined when it does not exist, like `listTree` on main. */
export async function listBranchTree(
  db: Queryable,
  scope: BranchScope,
  branchId: string,
  query: TreeQuery,
): Promise<BranchTreePage | undefined> {
  const { path } = query
  const resolved = await resolveEffective(db, scope, branchId, path)
  const { target } = resolved
  if (path.keys.length > 0 && target.source === "absent") return undefined
  if (target.source === "overlay" && target.kind !== "dir") return { rows: [overlayRow(target.node)] }
  if (target.source === "main" && target.kind === "file") {
    return { rows: [mainRow(target.node, displayOf(target.chain))] }
  }
  return query.recursive
    ? listRecursive(db, scope, branchId, query, resolved)
    : listChildren(db, scope, branchId, query, resolved)
}

export type SubtreeItem = {
  readonly path: ParsedPath
  readonly kind: "dir" | "file" | "symlink"
  readonly overlay?: BranchNode
  readonly main?: PathNode
}

/**
 * Visible nodes of the subtree, excluding the root, parents before children. Stops at `limit`: callers use it for a
 * node budget and need only one extra row to detect an overflow.
 */
export async function effectiveSubtree(
  db: Queryable,
  scope: BranchScope,
  branchId: string,
  input: { readonly base: ParsedPath; readonly resolved: ResolvedPath; readonly limit: number },
): Promise<readonly SubtreeItem[]> {
  const { base, resolved, limit } = input
  const nodes = await nodesUnder(db, scope.tenantId, branchId, base)
  const overlay = new Map(nodes.map((node) => [node.path_key, node]))
  const items: SubtreeItem[] = []
  const rootId = mainDirId(resolved, base)
  if (rootId !== undefined) {
    let afterId: string | undefined
    for (;;) {
      const batch = await mainDescendants(db, scope, { rootId, limit: 500, ...(afterId === undefined ? {} : { afterId }) })
      for (const row of batch) {
        const path = mainPathOf(row)
        if (!hiddenByOverlay(path, overlay)) items.push({ path, kind: row.kind, main: row })
      }
      afterId = batch.at(-1)?.id
      if (batch.length < 500 || items.length > limit) break
    }
  }
  for (const node of nodes) {
    if (node.op !== "put") continue
    const names = node.path.slice(1).split("/")
    const keys = node.path_norm.slice(1).split("/")
    items.push({ path: { display: node.path, names, keys }, kind: node.kind, overlay: node })
  }
  return items.sort((a, b) => a.path.keys.length - b.path.keys.length).slice(0, limit + 1)
}

/**
 * Moves a path below `from` to the same relative position below `to`. Stored names and comparison keys are carried
 * over.
 */
export function rebase(path: ParsedPath, from: ParsedPath, to: ParsedPath): ParsedPath {
  const names = [...to.names, ...path.names.slice(from.names.length)]
  return { display: `/${names.join("/")}`, names, keys: [...to.keys, ...path.keys.slice(from.keys.length)] }
}

export function samePath(a: ParsedPath, b: ParsedPath): boolean {
  return pathDigest(a) === pathDigest(b)
}

export function overlayKeyOf(path: ParsedPath): string {
  return pathKeyOf(path)
}
