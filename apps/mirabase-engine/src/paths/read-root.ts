import type { Queryable } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import type { ParsedPath } from "./normalize.js"
import type { PathScope, WalkedNode } from "./resolve.js"

/**
 * The path half of the read root: `tree`, the source of copy and move, and existence checks before nodes are removed by
 * path. Reads by entry are checked by `entryReadScopeSql` in `space-access.ts`. Read-only; never writes `path_nodes`.
 *
 * Inside the read root = the node is the root or its `ancestor_ids` contain the root. The root itself is readable
 * (listing); a file cannot be a root. Outside the root and nonexistent give the same answer (404): the read root hides
 * what exists there. The owner has no root.
 */
/**
 * The fields of the caller identity that the read root needs (same names as `AuthContext`). `cloud-api` is not
 * imported: `paths` is a lower layer.
 */
export type ReadRootCaller = {
  readonly tenant_id: string
  readonly principal_id: string
  readonly path_scoped?: true
}

export type MemberRoots = {
  readonly writeRoot: string | undefined
  readonly readRoot: string | undefined
}

/**
 * Reads the two roots from the caller's own member row. The owner is never constrained, even if the member table has a
 * row for it.
 */
export async function readMemberRoots(db: Queryable, scope: PathScope, principalId: string): Promise<MemberRoots> {
  const rows = await db.query<{ readonly write_root_node_id: string | null; readonly read_root_node_id: string | null }>(
    `SELECT acl.write_root_node_id, acl.read_root_node_id FROM space_acl AS acl
       JOIN collections AS space ON space.tenant = acl.tenant AND space.id = acl.space_id
      WHERE acl.tenant = $1 AND acl.space_id = $2 AND acl.principal_id = $3
        AND (acl.write_root_node_id IS NOT NULL OR acl.read_root_node_id IS NOT NULL)
        AND space.owner_principal_id IS DISTINCT FROM acl.principal_id`,
    [scope.tenantId, scope.spaceId, principalId],
  )
  const row = rows.rows[0]
  return { writeRoot: row?.write_root_node_id ?? undefined, readRoot: row?.read_root_node_id ?? undefined }
}

/** Effective write root: the read root when no write root is set (what cannot be read cannot be written). */
export function effectiveWriteRoot(roots: MemberRoots): string | undefined {
  return roots.writeRoot ?? roots.readRoot
}

/**
 * The root used when both roots exist and the write root is no longer inside the read root: an id that matches no node,
 * so every path check falls outside (403) and only the caller's private memory remains writable. Node ids start with
 * `pn_`, so the empty string cannot collide.
 */
const NO_WRITABLE_ROOT = ""

/**
 * Effective write root at write time. The member API checks that the write root is inside the read root when roots are
 * set, but roots follow their nodes, and a directory move can take the write root outside the read root. So after the
 * Space lock this checks again with the current ancestors and takes the intersection:
 * - the write root is the read root or below it: the write root;
 * - the read root is below the write root: the read root (the read root itself stays unmodifiable, erring on the strict
 *   side);
 * - disjoint: nothing is writable; it is not widened to the read root.
 * The extra statement runs only when both roots exist and differ.
 */
export async function writableRoot(db: Queryable, scope: PathScope, roots: MemberRoots): Promise<string | undefined> {
  const { writeRoot, readRoot } = roots
  if (writeRoot === undefined || readRoot === undefined || writeRoot === readRoot) return effectiveWriteRoot(roots)
  const rows = await db.query<{ readonly id: string; readonly ancestor_ids: readonly string[] }>(
    "SELECT id, ancestor_ids FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND id = ANY($3::text[])",
    [scope.tenantId, scope.spaceId, [writeRoot, readRoot]],
  )
  const write = rows.rows.find((row) => row.id === writeRoot)
  const read = rows.rows.find((row) => row.id === readRoot)
  if (write?.ancestor_ids.includes(readRoot) === true) return writeRoot
  if (read?.ancestor_ids.includes(writeRoot) === true) return readRoot
  return NO_WRITABLE_ROOT
}

/**
 * Returns the caller's read root in this Space for developer API reads. An identity without `path_scoped` causes no
 * query.
 */
export async function readCallerReadRoot(db: Queryable, auth: ReadRootCaller, spaceId: string): Promise<string | undefined> {
  if (auth.path_scoped !== true) return undefined
  return (await readMemberRoots(db, { tenantId: auth.tenant_id, spaceId }, auth.principal_id)).readRoot
}

/**
 * Returns the caller's read root for each Space in a batch, for retrieval pushdown. Spaces without a root are absent.
 */
export async function readCallerReadRoots(
  db: Queryable,
  auth: ReadRootCaller,
  spaceIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (auth.path_scoped !== true || spaceIds.length === 0) return new Map()
  const rows = await db.query<{ readonly space_id: string; readonly read_root_node_id: string }>(
    `SELECT acl.space_id, acl.read_root_node_id FROM space_acl AS acl
       JOIN collections AS space ON space.tenant = acl.tenant AND space.id = acl.space_id
      WHERE acl.tenant = $1 AND acl.space_id = ANY($2::text[]) AND acl.principal_id = $3
        AND acl.read_root_node_id IS NOT NULL
        AND space.owner_principal_id IS DISTINCT FROM acl.principal_id`,
    [auth.tenant_id, [...spaceIds], auth.principal_id],
  )
  return new Map(rows.rows.map((row) => [row.space_id, row.read_root_node_id]))
}

export function pathOutsideReadRoot(field: string): EngineError {
  return new EngineError("not_found", 404, "Path not found", field)
}

type Ancestry = { readonly id: string; readonly ancestor_ids: readonly string[] }

export function nodeInReadRoot(readRoot: string | undefined, node: Ancestry): boolean {
  return readRoot === undefined || node.id === readRoot || node.ancestor_ids.includes(readRoot)
}

export function assertNodeReadable(scope: { readonly readRoot: string | undefined }, node: Ancestry, field: string): void {
  if (!nodeInReadRoot(scope.readRoot, node)) throw pathOutsideReadRoot(field)
}

/**
 * Asserts that a path (which may not exist) is inside the read root: the root appears in the reachable prefix, or the
 * target is the root itself. Otherwise 404 whether or not the path exists, so a copy, move or delete source outside the
 * root looks nonexistent.
 */
export function assertChainReadable(
  scope: { readonly readRoot: string | undefined },
  chain: readonly WalkedNode[],
  path: ParsedPath,
  field: string,
): void {
  const root = scope.readRoot
  if (root === undefined) return
  if (path.keys.length > 0 && chain.some((node) => node.id === root)) return
  throw pathOutsideReadRoot(field)
}

/**
 * A member with a read root cannot use branches in this Space: a branch read falls back to the main line, and the
 * intersection would have to be computed per path.
 */
export function outsideReadRoot(field: string): EngineError {
  return new EngineError("outside_read_root", 403, "this member can only read inside its read root and cannot use branches", field)
}

export async function assertNoReadRootForBranches(db: Queryable, auth: ReadRootCaller, spaceId: string, field: string): Promise<void> {
  if (await readCallerReadRoot(db, auth, spaceId) !== undefined) throw outsideReadRoot(field)
}

function directoryIsReadRoot(field: string): EngineError {
  return new EngineError(
    "directory_is_read_root", 409,
    "a member's read root is in this directory; change that member's read_root first", field,
  )
}

/**
 * The nodes to be removed must not include any member's read root. Same rule as for write roots
 * (`assertNoWriteRootsIn`); it applies to the owner too.
 */
export async function assertNoReadRootsIn(
  writer: { readonly tx: Queryable } & PathScope,
  nodes: readonly { readonly id: string; readonly kind: string }[],
  field: string,
): Promise<void> {
  const directories = nodes.filter((node) => node.kind === "dir").map((node) => node.id)
  if (directories.length === 0) return
  const rows = await writer.tx.query(
    `SELECT 1 FROM space_acl WHERE tenant = $1 AND space_id = $2 AND read_root_node_id = ANY($3::text[]) LIMIT 1`,
    [writer.tenantId, writer.spaceId, directories],
  )
  if (rows.rows.length > 0) throw directoryIsReadRoot(field)
}

/**
 * Checks in one statement whether the subtree contains any member's read root. Used when an asynchronous delete job is
 * created.
 */
export async function assertNoReadRootsUnder(writer: { readonly tx: Queryable } & PathScope, nodeId: string, field: string): Promise<void> {
  const rows = await writer.tx.query(
    `SELECT 1 FROM space_acl AS acl
       JOIN path_nodes AS n ON n.tenant = acl.tenant AND n.space_id = acl.space_id AND n.id = acl.read_root_node_id
      WHERE acl.tenant = $1 AND acl.space_id = $2 AND (n.id = $3 OR n.ancestor_ids @> ARRAY[$3]::text[])
      LIMIT 1`,
    [writer.tenantId, writer.spaceId, nodeId],
  )
  if (rows.rows.length > 0) throw directoryIsReadRoot(field)
}

/**
 * The write root must equal the read root or lie below it, otherwise 422 `write_root_outside_read_root`. The member API
 * checks this after the Space lock, once both roots are known, using the node's `ancestor_ids`.
 */
export async function assertWriteRootInsideReadRoot(
  db: Queryable,
  scope: PathScope,
  roots: MemberRoots,
): Promise<void> {
  const { writeRoot, readRoot } = roots
  if (writeRoot === undefined || readRoot === undefined || writeRoot === readRoot) return
  const rows = await db.query(
    "SELECT 1 FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND id = $3 AND ancestor_ids @> ARRAY[$4]::text[]",
    [scope.tenantId, scope.spaceId, writeRoot, readRoot],
  )
  if (rows.rows.length === 0) {
    throw new EngineError("write_root_outside_read_root", 422, "write_root must be read_root or a directory under it", "write_root")
  }
}

/**
 * Retrieval pushdown: candidates come only from places the caller can read, so `explain`, trace counts and fusion
 * scores never count anything outside the read root. Authorization is still decided by the final check.
 * - Every Space in the request has a read root for the caller: the roots go into `CandidateFilter.pathAncestors` (node
 *   ids are unique across Spaces, so the union equals a per-Space check).
 * - Some do and some do not: `readRootScope`; Spaces without a root are unrestricted, the others are limited to below
 *   their root.
 * - The caller has its own agent private memory (which has no path and would be filtered out), or has no root at all:
 *   no pushdown, only the final check.
 */
export type ReadRootPushdown =
  | { readonly pathAncestors: readonly string[] }
  | { readonly readRootScope: { readonly roots: readonly string[]; readonly openSpaces: readonly string[] } }

export async function readRootPushdown(
  db: Queryable,
  auth: ReadRootCaller,
  spaceIds: readonly string[],
  hasPrivateMemory: boolean,
): Promise<ReadRootPushdown | undefined> {
  return (await readRootCandidateScope(db, auth, spaceIds, hasPrivateMemory)).pushdown
}

/**
 * Reads two things at once: the pushdown for the descriptor (`pushdown`, rules above) and whether the caller has a read
 * root in these Spaces (`scoped`). An agent with private memory cannot use the pushdown, but `scoped` is still true:
 * the SQL candidate branches then add the read root predicate with that exception (`recall/candidate-authority.ts`)
 * instead of skipping it.
 */
export async function readRootCandidateScope(
  db: Queryable,
  auth: ReadRootCaller,
  spaceIds: readonly string[],
  hasPrivateMemory: boolean,
): Promise<{ readonly pushdown: ReadRootPushdown | undefined; readonly scoped: boolean }> {
  if (spaceIds.length === 0) return { pushdown: undefined, scoped: false }
  const roots = await readCallerReadRoots(db, auth, spaceIds)
  if (roots.size === 0) return { pushdown: undefined, scoped: false }
  if (hasPrivateMemory) return { pushdown: undefined, scoped: true }
  const rootIds = [...new Set(roots.values())]
  const openSpaces = spaceIds.filter((id) => !roots.has(id))
  return { pushdown: openSpaces.length === 0 ? { pathAncestors: rootIds } : { readRootScope: { roots: rootIds, openSpaces } }, scoped: true }
}

type PathTarget = { readonly space_id: string; readonly id: string; readonly kind: string; readonly entry_id: string | null }

/**
 * Retrieval with `path`: intersects the nodes the path resolves to with the caller's read roots before they become
 * candidate filters. Nodes outside a root are dropped; a directory that contains the read root is replaced by that
 * root. An empty result is the same answer as an unreachable path and reveals nothing. `roots` maps Space to read root
 * (`readCallerReadRoots`); Spaces without a root are kept as is.
 */
export async function intersectPathTargetsWithReadRoots(
  db: Queryable,
  tenantId: string,
  targets: readonly PathTarget[],
  roots: ReadonlyMap<string, string>,
): Promise<readonly PathTarget[]> {
  const scoped = targets.filter((target) => roots.has(target.space_id))
  if (scoped.length === 0) return targets
  const ids = [...new Set(scoped.flatMap((target) => [target.id, roots.get(target.space_id) ?? target.id]))]
  const ancestry = new Map((await db.query<{ readonly id: string; readonly ancestor_ids: readonly string[] }>(
    "SELECT id, ancestor_ids FROM path_nodes WHERE tenant = $1 AND id = ANY($2::text[])",
    [tenantId, ids],
  )).rows.map((row) => [row.id, row.ancestor_ids]))
  return targets.flatMap((target): PathTarget[] => {
    const root = roots.get(target.space_id)
    if (root === undefined) return [target]
    if (nodeInReadRoot(root, { id: target.id, ancestor_ids: ancestry.get(target.id) ?? [] })) return [target]
    if (target.kind === "dir" && (ancestry.get(root) ?? []).includes(target.id)) {
      return [{ space_id: target.space_id, id: root, kind: "dir", entry_id: null }]
    }
    return []
  })
}
