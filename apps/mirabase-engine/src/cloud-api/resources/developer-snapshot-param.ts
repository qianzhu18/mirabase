import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { isSnapshotId, readSnapshot, snapshotIdByName, snapshotNotFound, type SnapshotRow } from "../../snapshots/store.js"
import type { AuthContext } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import type { RawQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

/**
 * Resolves `?snapshot=`: an id or a name. Anything starting with `snp_` is an id; names are unique within a Space and
 * may not start with `snp_`. Space visibility is checked first; otherwise the 404 would reveal whether another Space
 * has that name. A snapshot id from another Space is the same 404 as a missing one.
 */
export async function resolveSnapshotRef(
  engine: Engine,
  auth: AuthContext,
  spaceId: string,
  raw: string,
  field: string,
): Promise<SnapshotRow> {
  await requireVisibleSpace(engine, auth, spaceId)
  const scope = { tenantId: auth.tenant_id, spaceId }
  let id: string | undefined
  if (isSnapshotId(raw)) {
    id = parseCloudResourceId(raw, "snapshot")
  } else {
    if (raw === "" || Buffer.byteLength(raw, "utf8") > 255) throw new EngineError("validation_error", 422, "snapshot is not valid", field)
    id = await snapshotIdByName(engine.db, scope, raw)
  }
  const row = id === undefined ? undefined : await readSnapshot(engine.db, auth.tenant_id, id)
  if (row?.space_id !== spaceId) throw snapshotNotFound(field)
  return row
}

/**
 * `?snapshot=` may be given once and excludes `branch` and `version` (422): a snapshot pins versions, while a branch is
 * an overlay on live main. The exclusion is checked before resolution, so a member with a read root who sends both gets
 * 422, not the branch 403.
 */
export async function snapshotQuery(
  engine: Engine,
  auth: AuthContext,
  spaceId: string,
  raw: RawQuery,
): Promise<SnapshotRow | undefined> {
  const values = raw["snapshot"]
  if (values === undefined) return undefined
  if (values.length !== 1) throw new EngineError("validation_error", 422, "query parameter must be specified once", "snapshot")
  if (raw["branch"] !== undefined) throw new EngineError("validation_error", 422, "snapshot and branch cannot be combined", "snapshot")
  if (raw["version"] !== undefined) throw new EngineError("validation_error", 422, "a snapshot already pins the version", "version")
  return resolveSnapshotRef(engine, auth, spaceId, values[0] ?? "", "snapshot")
}
