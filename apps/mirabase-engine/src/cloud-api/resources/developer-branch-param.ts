import { activeBranchIdByName, branchNotFound } from "../../branches/store.js"
import { assertNoReadRootForBranches } from "../../paths/read-root.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import type { AuthContext } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

/**
 * A member with a read root cannot use branches on this Space: branch reads fall through to main-line nodes, and the
 * overlay would need a per-path intersection with the read root, so the request is 403 `outside_read_root`. Costs one
 * extra statement for callers without a read root.
 */
export async function assertBranchesReadable(engine: Engine, auth: AuthContext, spaceId: string, field: string): Promise<void> {
  await assertNoReadRootForBranches(engine.db, auth, spaceId, field)
}

/**
 * Resolves a branch reference from a path or `?branch=`: an id or a name. Anything starting with `brn_` is an id and is
 * not looked up. A name matches only an active branch, since names are unique only among active branches.
 *
 * Space visibility is checked before the name lookup; otherwise the 404 would reveal whether another Space has that
 * name.
 */
export async function resolveBranchRef(
  engine: Engine,
  auth: AuthContext,
  spaceId: string,
  raw: string,
  field: "branch" | "branch_id",
): Promise<string> {
  if (raw.startsWith("brn_")) {
    const id = parseCloudResourceId(raw, field)
    await assertBranchesReadable(engine, auth, spaceId, field)
    return id
  }
  if (raw === "" || Buffer.byteLength(raw, "utf8") > 255) throw new EngineError("validation_error", 422, "branch is not valid", field)
  await requireVisibleSpace(engine, auth, spaceId)
  await assertBranchesReadable(engine, auth, spaceId, field)
  const id = await activeBranchIdByName(engine.db, { tenantId: auth.tenant_id, spaceId }, raw)
  if (id === undefined) throw branchNotFound()
  return id
}

/** `?branch=` may be given once. Absent means main, with no database lookup. */
export async function branchQuery(
  engine: Engine,
  auth: AuthContext,
  spaceId: string,
  raw: Readonly<Record<string, readonly string[]>>,
): Promise<string | undefined> {
  const values = raw["branch"]
  if (values === undefined) return undefined
  if (values.length !== 1) throw new EngineError("validation_error", 422, "query parameter must be specified once", "branch")
  return resolveBranchRef(engine, auth, spaceId, values[0] ?? "", "branch")
}
