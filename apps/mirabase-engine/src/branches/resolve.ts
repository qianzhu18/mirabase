import type { Queryable } from "@mirabase/database"

import type { ParsedPath } from "../paths/normalize.js"
import { walkPath, type WalkedNode } from "../paths/resolve.js"
import { nodesByKeys, prefixKeysOf, type BranchNode, type BranchScope } from "./store.js"

/**
 * Branch read: the overlay first, then fall through to the latest version on main. The read path always has exactly
 * these two steps.
 *
 * Every level of the path is checked: once the overlay turns `/a` from a directory into a file, `/a/b` on main is
 * hidden, and a whiteout on `/a` hides everything below it, including children added to main later.
 */
export type EffectiveKind = "dir" | "file" | "symlink"

export type Effective =
  | { readonly source: "overlay"; readonly kind: EffectiveKind; readonly node: BranchNode }
  | { readonly source: "main"; readonly kind: "dir" | "file"; readonly node: WalkedNode; readonly chain: readonly WalkedNode[] }
  /** Nothing there. `whiteout` is the whiteout row at the target path; a later write reuses its base. */
  | { readonly source: "absent"; readonly kind: undefined; readonly whiteout: BranchNode | undefined }

export type ResolvedPath = {
  readonly target: Effective
  /**
   * The first ancestor that is not a directory (a file or symlink). When set, the path passes through a file and
   * `target` is `absent`.
   */
  readonly blockedAt: number | undefined
  /** State of each ancestor, starting below the root. `undefined` means that level does not exist. */
  readonly ancestors: readonly (EffectiveKind | undefined)[]
  /**
   * The node on main at this path, whether or not the overlay hides it. The first write to the branch takes its base
   * from it.
   */
  readonly mainNode: WalkedNode | undefined
}

export async function resolveEffective(
  db: Queryable,
  scope: BranchScope,
  branchId: string,
  path: ParsedPath,
): Promise<ResolvedPath> {
  const chain = await walkPath(db, scope, path)
  const keys = prefixKeysOf(path)
  const overlay = await nodesByKeys(db, scope.tenantId, branchId, keys)
  const ancestors: (EffectiveKind | undefined)[] = []
  const depth = path.keys.length
  const mainNode = chain.length === depth ? chain.at(-1) : undefined
  let mainVisible = true
  let blockedAt: number | undefined
  let target: Effective = { source: "absent", kind: undefined, whiteout: undefined }
  for (let level = 0; level < depth; level += 1) {
    const row = overlay.get(keys[level] ?? "")
    const main = mainVisible ? chain[level] : undefined
    const live = main !== undefined && !main.entry_deleted ? main : undefined
    const atTarget = level === depth - 1
    if (row?.op === "delete") {
      mainVisible = false
      if (atTarget) target = { source: "absent", kind: undefined, whiteout: row }
      else ancestors.push(undefined)
      continue
    }
    if (row !== undefined) {
      if (row.kind !== "dir" || live?.kind === "file") mainVisible = false
      if (atTarget) target = { source: "overlay", kind: row.kind, node: row }
      else {
        ancestors.push(row.kind)
        if (row.kind !== "dir") blockedAt ??= level
      }
      continue
    }
    if (live === undefined) mainVisible = false
    if (atTarget) {
      if (live !== undefined && blockedAt === undefined) {
        target = { source: "main", kind: live.kind, node: live, chain: chain.slice(0, depth) }
      }
      continue
    }
    ancestors.push(live?.kind)
    if (live?.kind === "file") {
      mainVisible = false
      blockedAt ??= level
    }
  }
  if (blockedAt !== undefined) {
    return { target: { source: "absent", kind: undefined, whiteout: undefined }, blockedAt, ancestors, mainNode }
  }
  return { target, blockedAt, ancestors, mainNode }
}

export function isFileLike(target: Effective): boolean {
  return target.kind === "file" || target.kind === "symlink"
}

/**
 * An overlay ETag is derived from the content, a fall-through ETag from the version. Both are strong validators
 * compared by `If-Match`.
 */
export function overlayEtagValue(sha256: string): string {
  return `sha256:${sha256}`
}
