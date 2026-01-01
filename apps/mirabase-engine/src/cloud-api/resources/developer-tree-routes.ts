import type { Hono } from "hono"

import { changeCursor, latestChangeCursor } from "../../change-feed/read.js"
import { listSnapshotTree } from "../../snapshots/tree.js"
import { snapshotQuery } from "./developer-snapshot-param.js"
import { listTreeAsOf } from "../as-of.js"
import { asOfReadQuery } from "./developer-file-routes.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { parsePath, ROOT_PATH, type ParsedPath } from "../../paths/normalize.js"
import { readCallerReadRoot } from "../../paths/read-root.js"
import { listTree, type TreeQuery, type TreeRow } from "../../paths/tree.js"
import { requireBranch } from "../../branches/store.js"
import { listBranchTree } from "../../branches/tree.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { applyBranchTreeOperations, BranchTreeOperationsRequestSchema } from "../branches/file-ops.js"
import { branchChangeCursor, latestBranchPosition } from "../branches/reads.js"
import { requireCapability, type AuthServices } from "../../access/auth/index.js"
import { developerSpaceId } from "../developer-default-space.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { prefersRespondAsync } from "../prefer-wait.js"
import { treeJobHeaders } from "../tree-jobs/receipt.js"
import { applyTreeOperations, isTreeJobReceipt, TreeOperationsRequestSchema } from "../tree-operations.js"
import { assertOnlyQuery, parseDeveloperPage } from "./developer-page.js"
import { branchQuery } from "./developer-branch-param.js"
import { versionEtag } from "./developer-entry.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

function validationError(message: string, field: string): EngineError {
  return new EngineError("validation_error", 422, message, field)
}

function single(raw: Readonly<Record<string, readonly string[]>>, key: string): string | undefined {
  const values = raw[key]
  if (values === undefined) return undefined
  if (values.length !== 1) throw validationError("query parameter must be specified once", key)
  return values[0]
}

function parseRecursive(value: string | undefined): boolean {
  if (value === undefined || value === "false") return false
  if (value === "true") return true
  throw validationError("recursive must be true or false", "recursive")
}

function parseTreePath(value: string | undefined): ParsedPath {
  return value === undefined ? ROOT_PATH : parsePath(value)
}

export function parseTreeQuery(raw: Readonly<Record<string, readonly string[]>>): TreeQuery {
  // Checked first, so that an unknown parameter (`depth`) is answered with the ones the tree takes (`recursive`) rather
  // than with the page parser's two.
  assertOnlyQuery(raw, ["path", "recursive", "limit", "cursor", "branch", "snapshot", "as_of"])
  // The cursor is validated here: the generic parser limits it to 256 characters as a resource id, but this cursor
  // holds a name_key.
  const { path: _path, recursive: _recursive, cursor: _cursor, branch: _branch, snapshot: _snapshot, as_of: _asOf, ...page } = raw
  const cursor = single(raw, "cursor")
  if (cursor !== undefined && (cursor === "" || cursor.length > 1024)) throw validationError("cursor is not valid", "cursor")
  return {
    path: parseTreePath(single(raw, "path")),
    recursive: parseRecursive(single(raw, "recursive")),
    limit: parseDeveloperPage(page).limit,
    ...(cursor === undefined ? {} : { cursor }),
  }
}

function developerTreeNode(row: TreeRow) {
  return {
    path: row.path,
    name: row.name,
    kind: row.kind,
    ...(row.entry_id === null ? {} : { entry_id: row.entry_id }),
    // A file carries its current version: `etag` is the value `If-Match` expects and can be compared with a local copy
    // to decide whether to download again.
    ...(row.file === undefined ? {} : {
      version_id: row.file.version_id,
      etag: versionEtag(row.file.version_id),
      size_bytes: row.file.size_bytes,
      media_type: row.file.media_type,
      modified_at: row.file.modified_at,
    }),
    updated_at: row.updated_at,
  }
}

function registerTreeReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get("/v2/spaces/:space_id/tree", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const query = parseTreeQuery(context.req.queries())
    await requireVisibleSpace(engine, auth, spaceId)
    const scope = { tenantId: auth.tenant_id, spaceId }
    const asOf = asOfReadQuery(context.req.queries())
    if (asOf !== undefined) {
      // The tree as it was at that moment, rebuilt from the change feed (`cloud-api/as-of.ts`). Its cursor is the
      // feed's position at that moment: `changes` from it returns exactly the later writes, as for a snapshot.
      const page = await listTreeAsOf(engine, auth, spaceId, query, asOf)
      if (page === undefined) throw new EngineError("not_found", 404, "Path not found", "path")
      await recordAccessEvent(engine.db, auth, { action: "tree.read", resourceKind: "space", resourceId: spaceId, spaceId })
      return context.json({
        data: page.rows.map((row) => (row.version_id === undefined ? row : { ...row, etag: versionEtag(row.version_id) })),
        ...(page.nextCursor === undefined ? {} : { next_cursor: page.nextCursor }),
        changes_cursor: page.changeSeq === undefined ? await latestChangeCursor(engine.db, scope) : changeCursor(scope, page.changeSeq),
        as_of: { time: asOf.iso, complete: page.unresolvedEntries === 0, unresolved_entries: page.unresolvedEntries },
      })
    }
    const snapshot = await snapshotQuery(engine, auth, spaceId, context.req.queries())
    if (snapshot !== undefined) {
      // A snapshot tree never changes, so its cursor is the one from snapshot creation: `changes` from it returns
      // exactly the later writes.
      const readRoot = await readCallerReadRoot(engine.db, auth, spaceId)
      const page = await listSnapshotTree(engine.db, auth.tenant_id, snapshot.id, { ...query, ...(readRoot === undefined ? {} : { readRoot }) })
      if (page === undefined) throw new EngineError("not_found", 404, "Path not found", "path")
      await recordAccessEvent(engine.db, auth, { action: "snapshot.read", resourceKind: "snapshot", resourceId: snapshot.id, spaceId })
      return context.json({
        data: page.rows,
        ...(page.nextCursor === undefined ? {} : { next_cursor: page.nextCursor }),
        changes_cursor: changeCursor(scope, BigInt(snapshot.change_seq)),
      })
    }
    const branchId = await branchQuery(engine, auth, spaceId, context.req.queries())
    if (branchId !== undefined) {
      const branch = await requireBranch(engine.db, scope, branchId)
      const position = await latestBranchPosition(engine.db, scope, branch)
      const page = await listBranchTree(engine.db, scope, branchId, query)
      if (page === undefined) throw new EngineError("not_found", 404, "Path not found", "path")
      await recordAccessEvent(engine.db, auth, { action: "tree.read", resourceKind: "branch", resourceId: branchId, spaceId })
      return context.json({
        data: page.rows,
        ...(page.nextCursor === undefined ? {} : { next_cursor: page.nextCursor }),
        changes_cursor: branchChangeCursor(scope, branchId, position),
      })
    }
    // Take the cursor before reading the tree: writes in between then appear again in `changes`; in the other order
    // they would be missed.
    const changesCursor = await latestChangeCursor(engine.db, scope)
    const readRoot = await readCallerReadRoot(engine.db, auth, spaceId)
    const page = await listTree(engine.db, scope, { ...query, ...(readRoot === undefined ? {} : { readRoot }) })
    if (page === undefined) throw new EngineError("not_found", 404, "Path not found", "path")
    // Recorded after the visibility check, as in `GET /v1/entries/:id`: a 404 read nothing. Paths are not audited; the
    // audit stores only ids.
    await recordAccessEvent(engine.db, auth, {
      action: "tree.read", resourceKind: "space", resourceId: spaceId, spaceId,
    })
    return context.json({
      data: page.rows.map(developerTreeNode),
      ...(page.nextCursor === undefined ? {} : { next_cursor: page.nextCursor }),
      changes_cursor: changesCursor,
    })
  })
}

/**
 * A console session may only delete and restore on this route (`session-gate.ts`): allowlisting the route for sessions
 * must not also grant move, copy or mkdir. The same applies to branch operations. Checked after parsing and before any
 * change, with the same code as a route outside the allowlist.
 */
const SESSION_TREE_OPS: ReadonlySet<string> = new Set(["delete", "restore"])

function assertSessionTreeRequest(operations: readonly { readonly op: string }[]): void {
  if (operations.some((operation) => !SESSION_TREE_OPS.has(operation.op))) {
    throw new EngineError("api_key_required", 403, "a console session can only delete and restore paths; other tree operations need an API key", "operations")
  }
}

function registerTreeWrites(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  app.post("/v2/spaces/:space_id/tree/operations", async (context) => {
    const raw = await readCloudJson(context, { content: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const spaceId = developerSpaceId(context)
    // A misspelled `branch` must not be treated as absent: a recursive delete would land on main.
    assertOnlyQuery(context.req.queries(), ["branch"])
    const branchId = await branchQuery(engine, auth, spaceId, context.req.queries())
    const fromConsole = context.get("consoleSession") !== undefined
    if (branchId !== undefined) {
      if (fromConsole) throw new EngineError("api_key_required", 403, "a console session cannot change a branch; use an API key", "branch")
      const request = parseCloudInput(BranchTreeOperationsRequestSchema, raw)
      return context.json(await withSpaceWriteSlot(limiter, auth, spaceId, () => applyBranchTreeOperations(engine, auth, limits, {
        spaceId, branchId, request, idempotencyKey: context.req.header("idempotency-key"),
      })))
    }
    const request = parseCloudInput(TreeOperationsRequestSchema, raw)
    if (fromConsole) assertSessionTreeRequest(request.operations)
    const respondAsync = prefersRespondAsync(context.req.header("prefer"))
    const body = await withSpaceWriteSlot(limiter, auth, spaceId, () => applyTreeOperations(engine, auth, limits, {
      spaceId, request, idempotencyKey: context.req.header("idempotency-key"), respondAsync,
    }))
    return isTreeJobReceipt(body) ? context.json(body, 202, treeJobHeaders(body.job_id)) : context.json(body)
  })
}

export function registerDeveloperTreeRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  if (lanes.servesReads) registerTreeReads(app, engine, authServices)
  if (lanes.servesWrites) registerTreeWrites(app, engine, authServices, limiter, limits)
}
