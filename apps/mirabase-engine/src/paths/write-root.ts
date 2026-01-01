import type { Queryable } from "@mirabase/database"

import { EngineError } from "../engine-error.js"
import type { EntryRow } from "../entries/entry-state.js"
import type { ParsedPath } from "./normalize.js"
import { walkPath, type PathScope, type WalkedNode } from "./resolve.js"

/**
 * Write root checks, all defined here; `store.ts` and the writes by id call these functions.
 *
 * Inside the root = the node's `ancestor_ids` contain the root node. The root directory itself does not count:
 * renaming, moving or deleting it would change its parent, which is outside. Creating below it is allowed. Read-only;
 * never writes `path_nodes` (`store-boundary.test.ts`).
 *
 * The write root only restricts writes; reads still see everything, hence 403 rather than 404.
 */
export type WriteRootScope = PathScope & {
  readonly tx: Queryable
  readonly writeRoot: string | undefined
  readonly privateScope?: string | undefined
}

export function outsideWriteRoot(field?: string): EngineError {
  return new EngineError("outside_write_root", 403, "this member can only write inside its write root", field)
}

function directoryIsWriteRoot(field: string): EngineError {
  return new EngineError(
    "directory_is_write_root", 409,
    "a member's write root is in this directory; change that member's write_root first", field,
  )
}

type Ancestry = { readonly ancestor_ids: readonly string[] }

/** A new node goes under `parent`. An empty `parent.id` is the Space root, which no write root contains. */
export function assertParentInWriteRoot(
  writer: Pick<WriteRootScope, "writeRoot">,
  parent: Ancestry & { readonly id: string | null },
  field: string,
): void {
  const root = writer.writeRoot
  if (root === undefined || parent.id === root || parent.ancestor_ids.includes(root)) return
  throw outsideWriteRoot(field)
}

/** Modifying or removing an existing node: it must be below the root; the root itself is not allowed. */
export function assertNodeInWriteRoot(writer: Pick<WriteRootScope, "writeRoot">, node: Ancestry, field: string): void {
  const root = writer.writeRoot
  if (root === undefined || node.ancestor_ids.includes(root)) return
  throw outsideWriteRoot(field)
}

/**
 * Asserts that a path (which may not exist yet) is inside the write root: the root appears among its existing parents.
 * Missing parents would be created and cannot be the root, so only the reachable prefix matters; a target that is the
 * root itself is not its own parent and is outside.
 */
export function assertChainInWriteRoot(
  writer: Pick<WriteRootScope, "writeRoot">,
  chain: readonly WalkedNode[],
  path: ParsedPath,
  field: string,
): void {
  const root = writer.writeRoot
  if (root === undefined) return
  if (chain.slice(0, Math.max(0, path.keys.length - 1)).some((node) => node.id === root)) return
  throw outsideWriteRoot(field)
}

export async function assertPathInWriteRoot(writer: WriteRootScope, path: ParsedPath, field: string): Promise<void> {
  if (writer.writeRoot === undefined) return
  assertChainInWriteRoot(writer, await walkPath(writer.tx, writer, path), path, field)
}

/**
 * Pathless writes (`ingest`, conversations, project memory, corrections and forgetting of distilled facts): always
 * outside the root for a caller with roots. Strict first; loosening later breaks nothing. The only exception is the
 * caller's own private memory scope, which affects only itself.
 */
export function assertPathlessWrite(writer: Pick<WriteRootScope, "writeRoot" | "privateScope">, memoryScope: string | null, field?: string): void {
  if (writer.writeRoot === undefined) return
  if (memoryScope !== null && writer.privateScope !== undefined && memoryScope === writer.privateScope) return
  throw outsideWriteRoot(field)
}

/**
 * Writes by id check the entry's path node. A node whose entry is already a tombstone (deleted by id) is checked by the
 * node too.
 */
export async function assertEntryInWriteRoot(
  writer: WriteRootScope,
  entry: Pick<EntryRow, "id" | "memory_scope">,
  field: string,
): Promise<void> {
  if (writer.writeRoot === undefined) return
  if (writer.privateScope !== undefined && entry.memory_scope === writer.privateScope) return
  const node = (await writer.tx.query<Ancestry>(
    "SELECT ancestor_ids FROM path_nodes WHERE tenant = $1 AND space_id = $2 AND entry_id = $3",
    [writer.tenantId, writer.spaceId, entry.id],
  )).rows[0]
  if (node === undefined) throw outsideWriteRoot(field)
  assertNodeInWriteRoot(writer, node, field)
}

/**
 * The nodes to be removed must not include any member's root (also when an ancestor is deleted). This applies to the
 * owner too: the foreign key is NO ACTION and would fail the transaction at commit, so the error here says what to do.
 * Only directories are checked: a root is always a directory.
 */
export async function assertNoWriteRootsIn(
  writer: Pick<WriteRootScope, "tx" | "tenantId" | "spaceId">,
  nodes: readonly { readonly id: string; readonly kind: string }[],
  field: string,
): Promise<void> {
  const directories = nodes.filter((node) => node.kind === "dir").map((node) => node.id)
  if (directories.length === 0) return
  const rows = await writer.tx.query(
    `SELECT 1 FROM space_acl WHERE tenant = $1 AND space_id = $2 AND write_root_node_id = ANY($3::text[]) LIMIT 1`,
    [writer.tenantId, writer.spaceId, directories],
  )
  if (rows.rows.length > 0) throw directoryIsWriteRoot(field)
}

/**
 * Checks in one statement, without loading nodes, whether the subtree contains any member's root. Used when an
 * asynchronous delete job is created; each chunk still runs `assertNoWriteRootsIn` on its own nodes.
 */
export async function assertNoWriteRootsUnder(
  writer: Pick<WriteRootScope, "tx" | "tenantId" | "spaceId">,
  nodeId: string,
  field: string,
): Promise<void> {
  const rows = await writer.tx.query(
    `SELECT 1 FROM space_acl AS acl
       JOIN path_nodes AS n ON n.tenant = acl.tenant AND n.space_id = acl.space_id AND n.id = acl.write_root_node_id
      WHERE acl.tenant = $1 AND acl.space_id = $2 AND (n.id = $3 OR n.ancestor_ids @> ARRAY[$3]::text[])
      LIMIT 1`,
    [writer.tenantId, writer.spaceId, nodeId],
  )
  if (rows.rows.length > 0) throw directoryIsWriteRoot(field)
}
