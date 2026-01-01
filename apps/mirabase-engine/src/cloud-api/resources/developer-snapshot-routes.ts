import type { Context, Hono } from "hono"

import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { readCallerReadRoot } from "../../paths/read-root.js"
import { listSnapshots, parseSnapshotCursor, readSnapshot, snapshotCursor, snapshotNotFound, type SnapshotRow } from "../../snapshots/store.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { developerSpaceId } from "../developer-default-space.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { createSnapshot, CreateSnapshotRequestSchema, deleteSnapshotCommand, developerSnapshot } from "../snapshot-commands.js"
import { parseDeveloperPage } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

/**
 * Space snapshots: `POST/GET /v2/spaces/{s}/snapshots`, `GET/DELETE /v2/snapshots/{id}`. Reading the tree and files at
 * a snapshot uses the `snapshot` parameter of `tree` and `files` (`developer-snapshot-param.ts`). Reading needs
 * `knowledge:read` and a visible Space; creating needs `knowledge:write` and editor; deleting also requires the creator
 * or owner. For a caller with a read root, `file_count` counts only files inside it.
 */

const SNAPSHOTS = "/v2/spaces/:space_id/snapshots"
const SNAPSHOT = "/v2/snapshots/:snapshot_id"

function snapshotIdOf(context: Context<CloudHonoEnv>): string {
  return parseCloudResourceId(context.req.param("snapshot_id") ?? "", "snapshot_id")
}

/**
 * The path has no Space: the snapshot is read first to get its Space, then visibility is checked. A snapshot in an
 * invisible Space is the same 404 as a missing snapshot, not a Space 404.
 */
async function requireVisibleSnapshot(engine: Engine, auth: AuthContext, snapshotId: string): Promise<SnapshotRow> {
  const row = await readSnapshot(engine.db, auth.tenant_id, snapshotId)
  if (row === undefined) throw snapshotNotFound("snapshot_id")
  try {
    await requireVisibleSpace(engine, auth, row.space_id)
  } catch (error) {
    if (error instanceof EngineError && error.status === 404) throw snapshotNotFound("snapshot_id")
    throw error
  }
  return row
}

function registerSnapshotReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get(SNAPSHOTS, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const { limit, cursor } = parseDeveloperPage(context.req.queries())
    await requireVisibleSpace(engine, auth, spaceId)
    const readRoot = await readCallerReadRoot(engine.db, auth, spaceId)
    const rows = await listSnapshots(engine.db, { tenantId: auth.tenant_id, spaceId }, {
      limit: limit + 1,
      ...(cursor === undefined ? {} : { cursor: parseSnapshotCursor(cursor) }),
      ...(readRoot === undefined ? {} : { readRoot }),
    })
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    return context.json({
      data: page.map((row) => developerSnapshot(auth.tenant_id, row)),
      ...(rows.length > limit && last !== undefined ? { next_cursor: snapshotCursor(last) } : {}),
    })
  })

  app.get(SNAPSHOT, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const snapshotId = snapshotIdOf(context)
    const visible = await requireVisibleSnapshot(engine, auth, snapshotId)
    const readRoot = await readCallerReadRoot(engine.db, auth, visible.space_id)
    const row = readRoot === undefined ? visible : await readSnapshot(engine.db, auth.tenant_id, snapshotId, readRoot)
    if (row === undefined) throw snapshotNotFound("snapshot_id")
    await recordAccessEvent(engine.db, auth, {
      action: "snapshot.read", resourceKind: "snapshot", resourceId: snapshotId, spaceId: row.space_id,
    })
    return context.json(developerSnapshot(auth.tenant_id, row))
  })
}

function registerSnapshotWrites(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  app.post(SNAPSHOTS, async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    const { name } = parseCloudInput(CreateSnapshotRequestSchema, raw)
    const body = await withSpaceWriteSlot(limiter, auth, spaceId, () => createSnapshot(engine, auth, limits, {
      spaceId, name, idempotencyKey: context.req.header("idempotency-key"),
    }))
    return context.json(body, 201)
  })

  app.delete(SNAPSHOT, async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:write")
    const snapshotId = snapshotIdOf(context)
    const row = await requireVisibleSnapshot(engine, auth, snapshotId)
    await withSpaceWriteSlot(limiter, auth, row.space_id, () => deleteSnapshotCommand(engine, auth, { spaceId: row.space_id, snapshotId }))
    return context.body(null, 204)
  })
}

export function registerDeveloperSnapshotRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  if (lanes.servesReads) registerSnapshotReads(app, engine, authServices)
  if (lanes.servesWrites) registerSnapshotWrites(app, engine, authServices, limiter, limits)
}
