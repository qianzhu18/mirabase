import type { Queryable, Transaction } from "@mirabase/database"
import { readSpaceProcessing } from "../processing-progress.js"
import type { Hono } from "hono"
import { z } from "zod"

import { guardTenantLifecycleWrite } from "../../db/tenant-lifecycle-fence.js"
import { developerAccountRolesSql } from "../../developer-api/account-state.js"
import type { DeveloperApiLimits } from "../../developer-api/config.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { parsePath } from "../../paths/normalize.js"
import { assertWriteRootInsideReadRoot, readCallerReadRoot } from "../../paths/read-root.js"
import { readNodePaths, resolvePath } from "../../paths/resolve.js"
import { recordGovernanceEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { developerSpaceId, externalIdOfSpaceRef, findVisibleSpaceByExternalId } from "../developer-default-space.js"
import { assertDelegatedSpaces, assertNotDelegated } from "../delegation-bounds.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "../developer-limits.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../../requests/idempotency.js"
import { deleteSpaceCommand } from "../space-delete.js"
import { spaceWriteTransaction } from "../space-write-transaction.js"
import { targetPath } from "../tree-operations.js"
import { assertTenantResourceRoom } from "../usage-counters.js"
import { invalidateMemberExports } from "../../tree-jobs/export-store.js"
import { assertOnlyQuery, parseDeveloperPage, type DeveloperPageQuery } from "./developer-page.js"
import { SpaceDescriptionSchema, SpaceNameSchema } from "./space-contract.js"
import { findSpaceByExternalId, readSpaceExternalIds, setSpaceExternalId, SpaceExternalIdSchema, WritableSpaceExternalIdSchema } from "../space-external-id.js"
import {
  deleteSpaceMembership,
  insertSpace,
  listVisibleSpaces,
  lockSpaceForMembershipChange,
  readSpace,
  updateVisibleSpace,
  upsertSpaceMembership,
  type SpaceRow,
} from "../space-statements.js"

const DeveloperSpaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  /** The caller's own id for this Space (migration 0114); the key is absent when unset. */
  external_id: z.string().optional(),
  is_default: z.boolean(),
  access_role: z.enum(["owner", "editor", "viewer"]),
  /**
   * The caller's own read root and write root in this Space, as paths at read time. Omitted for owners and members
   * without roots.
   */
  read_root: z.string().optional(),
  write_root: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict()

type DeveloperSpace = Readonly<z.infer<typeof DeveloperSpaceSchema>>

/**
 * The `/v2` request body adds `external_id`; `/v1` keeps the two schemas in `space-contract.ts`, which do not accept
 * it.
 */
const DeveloperCreateSpaceRequestSchema = z.object({
  name: SpaceNameSchema,
  description: SpaceDescriptionSchema.optional(),
  external_id: WritableSpaceExternalIdSchema.optional(),
}).strict()

/** Body of `PUT /v2/spaces/ext:<external_id>`: both keys and the whole body are optional. Used only on create. */
const DeveloperEnsureSpaceRequestSchema = z.object({
  name: SpaceNameSchema.optional(),
  description: SpaceDescriptionSchema.optional(),
}).strict()

const DeveloperUpdateSpaceRequestSchema = z.object({
  name: SpaceNameSchema.optional(),
  description: SpaceDescriptionSchema.nullable().optional(),
  external_id: WritableSpaceExternalIdSchema.nullable().optional(),
}).strict().refine((input) => Object.keys(input).length > 0, { message: "At least one update field is required" })

const WriteModeSchema = z.enum(["proposal", "direct"])

const DeveloperMemberSchema = z.object({
  principal_id: z.string(),
  role: z.enum(["owner", "editor", "viewer"]),
  write_mode: WriteModeSchema,
  /** Write root, as a path at read time: the stored value is a node id, so it follows renames and moves. */
  write_root: z.string().optional(),
  /** Read root, as above. */
  read_root: z.string().optional(),
}).strict()

/**
 * The `/v1` member request is strict and `write_mode`, `write_root` and `read_root` belong to `/v2` only, so
 * `SetSpaceMembershipRequestSchema` is left unchanged. For both roots, omitted keeps the current value and `null` or
 * `/` clears it.
 */
const DeveloperSetMemberSchema = z.object({
  role: z.enum(["editor", "viewer"]),
  write_mode: WriteModeSchema.optional(),
  write_root: z.string().min(1).max(8192).nullable().optional(),
  read_root: z.string().min(1).max(8192).nullable().optional(),
}).strict()

type DeveloperMember = Readonly<z.infer<typeof DeveloperMemberSchema>>

type MemberRow = {
  readonly principal_id: string
  readonly role: "owner" | "editor" | "viewer"
  readonly write_mode: "proposal" | "direct"
  readonly write_root_node_id: string | null
  readonly read_root_node_id: string | null
}

/**
 * Which roots a member list shows: all of them when the caller has no read root; otherwise only roots inside the
 * caller's read root, plus the caller's own.
 */
type RootFilter = { readonly principalId: string; readonly readRoot: string } | undefined

async function rootFilterOf(db: Queryable, auth: AuthContext, spaceId: string): Promise<RootFilter> {
  const readRoot = await readCallerReadRoot(db, auth, spaceId)
  return readRoot === undefined ? undefined : { principalId: auth.principal_id, readRoot }
}

/** Converts node ids to paths. The `/v1` member API does not read these two columns. */
async function developerMembers(db: Queryable, auth: AuthContext, rows: readonly MemberRow[], filter?: RootFilter): Promise<DeveloperMember[]> {
  const ids = rows.flatMap((row) => [row.write_root_node_id, row.read_root_node_id].flatMap((id) => id ?? []))
  const paths = await readNodePaths(db, auth.tenant_id, ids)
  const visible = filter === undefined ? undefined : await readableNodeIds(db, auth.tenant_id, ids, filter.readRoot)
  const shown = (row: MemberRow, id: string | null): string | undefined => {
    if (id === null) return undefined
    if (filter !== undefined && row.principal_id !== filter.principalId && visible?.has(id) !== true) return undefined
    return paths.get(id)
  }
  return rows.map((row) => {
    const writeRoot = shown(row, row.write_root_node_id)
    const readRoot = shown(row, row.read_root_node_id)
    return {
      principal_id: row.principal_id, role: row.role, write_mode: row.write_mode,
      ...(writeRoot === undefined ? {} : { write_root: writeRoot }),
      ...(readRoot === undefined ? {} : { read_root: readRoot }),
    }
  })
}

/** Returns which of these nodes are the read root or its descendants. */
async function readableNodeIds(db: Queryable, tenantId: string, ids: readonly string[], readRoot: string): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const rows = await db.query<{ readonly id: string }>(
    "SELECT id FROM path_nodes WHERE tenant = $1 AND id = ANY($2::text[]) AND (id = $3 OR ancestor_ids @> ARRAY[$3]::text[])",
    [tenantId, [...new Set(ids)], readRoot],
  )
  return new Set(rows.rows.map((row) => row.id))
}

/**
 * Converts `write_root` or `read_root` to a node id. Resolved after the member API takes the Space lock
 * (`lockOwnedSpace`), the same lock path writes take, so the resolved directory cannot be deleted or replaced by a file
 * before commit. `undefined` means not given (keep the current value); `null` clears.
 */
async function resolveRoot(
  tx: Transaction,
  auth: AuthContext,
  spaceId: string,
  raw: string | null | undefined,
  field: "write_root" | "read_root",
): Promise<string | null | undefined> {
  if (raw === undefined || raw === null) return raw
  if (parsePath(raw, field).keys.length === 0) return null
  // Under `/.mirabase/` only the skills directory is allowed, the same rule as `tree/operations`.
  const path = targetPath(raw, field)
  const node = await resolvePath(tx, { tenantId: auth.tenant_id, spaceId }, path)
  if (node === undefined) throw new EngineError("not_found", 404, `${field} is not an existing directory`, field)
  if (node.kind !== "dir") throw new EngineError("not_a_directory", 409, `${field} must be a directory`, field)
  return node.id
}

function developerSpace(row: SpaceRow, roots?: CallerRoots, externalId?: string): DeveloperSpace {
  return {
    id: row.id,
    name: row.name,
    ...(row.description === null ? {} : { description: row.description }),
    ...(externalId === undefined ? {} : { external_id: externalId }),
    is_default: row.is_default,
    access_role: row.access_role,
    ...(roots?.read_root === undefined ? {} : { read_root: roots.read_root }),
    ...(roots?.write_root === undefined ? {} : { write_root: roots.write_root }),
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  }
}

type CallerRoots = { readonly read_root?: string; readonly write_root?: string }

/**
 * The caller's own two roots in these Spaces, as paths: a caller with a read root starts walking the tree from there.
 * Owners have none. One statement per page; `/v1` Space reads do not call it.
 */
async function readCallerRoots(db: Queryable, auth: AuthContext, spaceIds: readonly string[]): Promise<ReadonlyMap<string, CallerRoots>> {
  if (spaceIds.length === 0) return new Map()
  const rows = (await db.query<{ readonly space_id: string; readonly write_root_node_id: string | null; readonly read_root_node_id: string | null }>(
    `SELECT acl.space_id, acl.write_root_node_id, acl.read_root_node_id FROM space_acl AS acl
       JOIN collections AS space ON space.tenant = acl.tenant AND space.id = acl.space_id
      WHERE acl.tenant = $1 AND acl.space_id = ANY($2::text[]) AND acl.principal_id = $3
        AND (acl.write_root_node_id IS NOT NULL OR acl.read_root_node_id IS NOT NULL)
        AND space.owner_principal_id IS DISTINCT FROM acl.principal_id`,
    [auth.tenant_id, [...spaceIds], auth.principal_id],
  )).rows
  const paths = await readNodePaths(db, auth.tenant_id, rows.flatMap((row) => [row.write_root_node_id, row.read_root_node_id].flatMap((id) => id ?? [])))
  return new Map(rows.map((row) => {
    const readRoot = row.read_root_node_id === null ? undefined : paths.get(row.read_root_node_id)
    const writeRoot = row.write_root_node_id === null ? undefined : paths.get(row.write_root_node_id)
    return [row.space_id, { ...(readRoot === undefined ? {} : { read_root: readRoot }), ...(writeRoot === undefined ? {} : { write_root: writeRoot }) }]
  }))
}

/**
 * The Space with this `external_id` that the caller can see: zero or one. An invisible Space is treated as missing, so
 * existence is not revealed.
 */
async function spaceWithExternalId(engine: { readonly db: Queryable }, auth: AuthContext, raw: readonly string[]): Promise<readonly SpaceRow[]> {
  if (raw.length !== 1) throw new EngineError("validation_error", 422, "query parameter must be specified once", "external_id")
  const parsed = SpaceExternalIdSchema.safeParse(raw[0])
  if (!parsed.success) throw new EngineError("validation_error", 422, "external_id must be 1 to 256 characters", "external_id")
  const id = await findSpaceByExternalId(engine.db, auth.tenant_id, parsed.data)
  const row = id === undefined ? undefined : await readSpace(engine, auth, id)
  return row === undefined ? [] : [row]
}

export async function requireVisibleSpace(engine: { readonly db: Queryable }, auth: AuthContext, spaceId: string): Promise<SpaceRow> {
  const row = await readSpace(engine, auth, spaceId)
  if (row === undefined) throw new EngineError("not_found", 404, "Space not found", "space_id")
  return row
}

/**
 * Does not change `upsertSpaceMembership`: `/v1` uses that statement and spreads its `RETURNING` row into the `/v1`
 * response. Omitted fields keep their current value: setting a role again must not silently turn an agent's `direct`
 * back into `proposal` or clear a root.
 */
async function applyMemberSettings(tx: Transaction, auth: AuthContext, input: {
  readonly spaceId: string
  readonly principalId: string
  readonly writeMode: "proposal" | "direct" | undefined
  readonly writeRoot: string | null | undefined
  readonly readRoot: string | null | undefined
}): Promise<MemberRow> {
  const rows = await tx.query<MemberRow>(
    `UPDATE space_acl SET write_mode = COALESCE($4, write_mode),
            write_root_node_id = CASE WHEN $5::boolean THEN $6::text ELSE write_root_node_id END,
            read_root_node_id = CASE WHEN $7::boolean THEN $8::text ELSE read_root_node_id END,
            updated_at = now()
      WHERE tenant = $1 AND space_id = $2 AND principal_id = $3
      RETURNING principal_id, role, write_mode, write_root_node_id, read_root_node_id`,
    [
      auth.tenant_id, input.spaceId, input.principalId, input.writeMode ?? null,
      input.writeRoot !== undefined, input.writeRoot ?? null, input.readRoot !== undefined, input.readRoot ?? null,
    ],
  )
  const row = rows.rows[0]
  if (row === undefined) throw new EngineError("internal_error", 500, "membership write returned no row")
  return row
}

/**
 * The member's read root before the change; null when there is no member row or no root. Read after the Space lock, in
 * the same transaction as the change.
 */
async function readMemberReadRoot(tx: Transaction, auth: AuthContext, spaceId: string, principalId: string): Promise<string | null> {
  const rows = await tx.query<{ readonly read_root_node_id: string | null }>(
    "SELECT read_root_node_id FROM space_acl WHERE tenant = $1 AND space_id = $2 AND principal_id = $3",
    [auth.tenant_id, spaceId, principalId],
  )
  return rows.rows[0]?.read_root_node_id ?? null
}

/**
 * The owner comes implicitly from `collections` and is not in `space_acl`, so both together form the full member set.
 */
async function listSpaceMembers(engine: Engine, auth: AuthContext, spaceId: string, query: DeveloperPageQuery) {
  const filter = await rootFilterOf(engine.db, auth, spaceId)
  const params: unknown[] = [auth.tenant_id, spaceId]
  const cursor = query.cursor === undefined ? "" : `WHERE member.principal_id > $${params.push(query.cursor)}`
  const rows = (await engine.db.query<MemberRow>(
    `SELECT member.principal_id, member.role, member.write_mode, member.write_root_node_id, member.read_root_node_id FROM (
       SELECT space.owner_principal_id AS principal_id, 'owner'::text AS role, 'direct'::text AS write_mode,
              NULL::text AS write_root_node_id, NULL::text AS read_root_node_id
         FROM collections AS space
        WHERE space.tenant = $1 AND space.id = $2 AND space.owner_principal_id IS NOT NULL
       UNION ALL
       SELECT acl.principal_id, acl.role, acl.write_mode, acl.write_root_node_id, acl.read_root_node_id FROM space_acl AS acl
        WHERE acl.tenant = $1 AND acl.space_id = $2 AND acl.role <> 'owner'
     ) AS member
     ${cursor}
     ORDER BY member.principal_id LIMIT $${params.push(query.limit + 1)}`,
    params,
  )).rows
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  return {
    data: await developerMembers(engine.db, auth, page, filter),
    ...(rows.length > query.limit && last !== undefined ? { next_cursor: last.principal_id } : {}),
  }
}

function registerSpaceReads(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  app.get("/v2/spaces", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    // `?external_id=`: finds the one Space with the caller's own id, at most one. The list SQL is shared with `/v1`;
    // this branch is separate. Checked before `external_id` is taken out, so a 422 names it among the accepted keys.
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["external_id", "limit", "cursor"])
    const { external_id: byExternalId, ...listQuery } = raw
    const query = parseDeveloperPage(listQuery)
    // The page, the caller's roots and the external ids are read in one transaction on one connection. As three
    // top-level statements each one opened and committed its own transaction (three round trips apiece) and the last
    // two held a connection each at the same time.
    const { page, roots, externalIds } = await engine.db.transaction(async (tx) => {
      const read = { db: tx }
      const found = byExternalId === undefined ? await listVisibleSpaces(read, auth, query)
        : { rows: await spaceWithExternalId(read, auth, byExternalId) }
      const ids = found.rows.map((row) => row.id)
      return { page: found, roots: await readCallerRoots(tx, auth, ids), externalIds: await readSpaceExternalIds(tx, auth.tenant_id, ids) }
    })
    return context.json({
      data: page.rows.map((row) => developerSpace(row, roots.get(row.id), externalIds.get(row.id))),
      ...("nextCursor" in page && page.nextCursor !== undefined ? { next_cursor: page.nextCursor } : {}),
    })
  })

  app.get("/v2/spaces/:space_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    // One transaction for the three reads (see the list route above): 5 round trips instead of 9.
    const { row, roots, externalIds } = await engine.db.transaction(async (tx) => {
      const space = await requireVisibleSpace({ db: tx }, auth, spaceId)
      return { row: space, roots: await readCallerRoots(tx, auth, [space.id]), externalIds: await readSpaceExternalIds(tx, auth.tenant_id, [space.id]) }
    })
    return context.json(developerSpace(row, roots.get(row.id), externalIds.get(row.id)))
  })

  // Processing progress of this Space (`processing-progress.ts`): counts of queued, processing, searchable, done and
  // failed entries, and an estimate of the remaining time.
  app.get("/v2/spaces/:space_id/processing", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    assertOnlyQuery(context.req.queries(), [])
    const row = await requireVisibleSpace(engine, auth, developerSpaceId(context))
    return context.json(await readSpaceProcessing(engine.db, auth, row.id, engine.env))
  })

  app.get("/v2/spaces/:space_id/members", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    await requireVisibleSpace(engine, auth, spaceId)
    return context.json(await listSpaceMembers(engine, auth, spaceId, parseDeveloperPage(context.req.queries())))
  })
}

function registerSpaceWrites(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices, limiter: DeveloperLimiter, limits: DeveloperApiLimits): void {
  app.post("/v2/spaces", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:manage")
    assertNotDelegated(auth, "create a Space")
    const input = parseCloudInput(DeveloperCreateSpaceRequestSchema, raw)
    const { external_id: externalId, ...fields } = input
    const body = await engine.db.transaction(async (tx): Promise<DeveloperSpace> => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      const decision = await beginOptionalIdempotentCommand(tx, {
        auth,
        key: context.req.header("idempotency-key"),
        operation: "v2:space:create",
        input,
        responseSchema: DeveloperSpaceSchema,
      })
      if (decision?.kind === "replay") return decision.body
      await assertTenantResourceRoom(tx, limits, auth.tenant_id, "spaces")
      const row = await insertSpace(tx, auth, fields, { defaultWhenFirst: true })
      if (externalId !== undefined) await setSpaceExternalId(tx, auth.tenant_id, row.id, externalId)
      const created = developerSpace(row, undefined, externalId)
      await recordGovernanceEvent(tx, engine, auth, {
        action: "space.create", resourceKind: "space", resourceId: created.id, spaceId: created.id,
      })
      await completeOptionalIdempotentCommand({ tx, decision, status: 201, body: created })
      return created
    })
    return context.json(body, 201)
  })

  /**
   * Get or create: `PUT /v2/spaces/ext:<external_id>`. An integrator with one Space per end user calls this before the
   * first write. Existing: 200, needs only `knowledge:read`, and the body does not change it. Missing: 201, with the
   * same checks as `POST /v2/spaces` (`knowledge:manage`, quota, governance event); the name defaults to the
   * external_id. Two concurrent creates: the later one hits the unique index, reads the earlier Space and also returns
   * 200. If the id is held by a Space the caller cannot see, the response is 409 `space_external_id_taken`, as on
   * create.
   */
  app.put("/v2/spaces/:space_id", async (context) => {
    const raw = await readCloudJson(context, { allowEmpty: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    const externalId = externalIdOfSpaceRef(context.req.param("space_id"))
    if (externalId === undefined) {
      throw new EngineError("validation_error", 422, "PUT creates or returns a Space by your own id: use /v2/spaces/ext:<external_id>. To change a Space, use PATCH", "space_id")
    }
    const input = parseCloudInput(DeveloperEnsureSpaceRequestSchema, raw)
    const existing = async (): Promise<DeveloperSpace | undefined> => {
      const id = await findVisibleSpaceByExternalId(engine.db, auth, externalId)
      const row = id === undefined ? undefined : await readSpace(engine, auth, id)
      if (row === undefined) return undefined
      const roots = await readCallerRoots(engine.db, auth, [row.id])
      return developerSpace(row, roots.get(row.id), externalId)
    }
    const found = await existing()
    if (found !== undefined) return context.json(found, 200)
    requireCapability(auth, "knowledge:manage")
    assertNotDelegated(auth, "create a Space")
    // Creating through the path applies the same `external_id` validation as create and update: an id with `.`, `..`,
    // `%`, `/` or control characters (including ESC) could not be used in an `ext:` path afterwards. An existing Space
    // is still found above.
    const writable = WritableSpaceExternalIdSchema.safeParse(externalId)
    if (!writable.success) throw new EngineError("validation_error", 422, writable.error.issues[0]?.message ?? "external_id is not allowed", "external_id")
    try {
      const created = await engine.db.transaction(async (tx): Promise<DeveloperSpace> => {
        await guardTenantLifecycleWrite(tx, auth.tenant_id)
        await assertTenantResourceRoom(tx, limits, auth.tenant_id, "spaces")
        const row = await insertSpace(tx, auth, { name: input.name ?? externalId, description: input.description }, { defaultWhenFirst: true })
        await setSpaceExternalId(tx, auth.tenant_id, row.id, externalId)
        const space = developerSpace(row, undefined, externalId)
        await recordGovernanceEvent(tx, engine, auth, {
          action: "space.create", resourceKind: "space", resourceId: space.id, spaceId: space.id,
        })
        return space
      })
      return context.json(created, 201)
    } catch (error) {
      // A concurrent call created it first: this is not a failure, and the Space read back is the result. Only if it
      // cannot be read (held by an invisible Space) is it 409.
      if (!(error instanceof EngineError) || error.code !== "space_external_id_taken") throw error
      const raced = await existing()
      if (raced === undefined) throw error
      return context.json(raced, 200)
    }
  })

  // Delete a Space: owner and `knowledge:manage`. The mark takes effect at once and the content is purged in the
  // background; see `space-delete.ts`.
  app.delete("/v2/spaces/:space_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:manage")
    assertNotDelegated(auth, "delete a Space")
    return context.json(await deleteSpaceCommand(engine, auth, { limiter, limits }, {
      spaceId: developerSpaceId(context), idempotencyKey: context.req.header("idempotency-key"),
    }))
  })

  app.patch("/v2/spaces/:space_id", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:manage")
    const input = parseCloudInput(DeveloperUpdateSpaceRequestSchema, raw)
    const { external_id: externalId, ...fields } = input
    const spaceId = developerSpaceId(context)
    assertDelegatedSpaces(auth, [spaceId])
    const body = await withSpaceWriteSlot(limiter, auth, spaceId, () => spaceWriteTransaction(engine, async (tx): Promise<DeveloperSpace> => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      const decision = await beginOptionalIdempotentCommand(tx, {
        auth,
        key: context.req.header("idempotency-key"),
        operation: "v2:space:update",
        input: { space_id: spaceId, ...input },
        responseSchema: DeveloperSpaceSchema,
      })
      if (decision?.kind === "replay") return decision.body
      // The shared checks run first (visible, not a viewer), then `external_id` is written: changing only it leaves
      // name and description as they are and still increments `revision`.
      const row = await updateVisibleSpace(tx, auth, spaceId, fields)
      if (Object.hasOwn(input, "external_id")) await setSpaceExternalId(tx, auth.tenant_id, spaceId, externalId ?? null)
      const updated = developerSpace(row, undefined, (await readSpaceExternalIds(tx, auth.tenant_id, [spaceId])).get(spaceId))
      await recordGovernanceEvent(tx, engine, auth, {
        action: "space.update", resourceKind: "space", resourceId: spaceId, spaceId,
      })
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: updated })
      return updated
    }))
    return context.json(body)
  })

  app.put("/v2/spaces/:space_id/members/:principal_id", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:manage")
    const input = parseCloudInput(DeveloperSetMemberSchema, raw)
    const spaceId = developerSpaceId(context)
    const principalId = parseCloudResourceId(context.req.param("principal_id"), "principal_id")
    const body = await withSpaceWriteSlot(limiter, auth, spaceId, () => spaceWriteTransaction(engine, async (tx): Promise<DeveloperMember> => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      await lockMemberToAdd(tx, auth, principalId)
      await lockSpaceForMembershipChange(tx, auth, spaceId, principalId, "changed")
      const decision = await beginOptionalIdempotentCommand(tx, {
        auth,
        key: context.req.header("idempotency-key"),
        operation: "v2:space:membership:set",
        // Without `write_root` and `read_root` the input is identical to the earlier shape, so existing idempotency
        // keys still replay.
        input: {
          space_id: spaceId, principal_id: principalId, role: input.role, write_mode: input.write_mode ?? null,
          ...(input.write_root === undefined ? {} : { write_root: input.write_root }),
          ...(input.read_root === undefined ? {} : { read_root: input.read_root }),
        },
        responseSchema: DeveloperMemberSchema,
      })
      if (decision?.kind === "replay") return decision.body
      const writeRoot = await resolveRoot(tx, auth, spaceId, input.write_root, "write_root")
      const readRoot = await resolveRoot(tx, auth, spaceId, input.read_root, "read_root")
      const before = await readMemberReadRoot(tx, auth, spaceId, principalId)
      await upsertSpaceMembership(tx, engine, auth, { spaceId, principalId, role: input.role })
      const row = await applyMemberSettings(tx, auth, { spaceId, principalId, writeMode: input.write_mode, writeRoot, readRoot })
      // The read root was narrowed (set or changed): export archives built for this member under the old root can no
      // longer be downloaded. Widening (clearing the root) does not invalidate them.
      if (row.read_root_node_id !== null && row.read_root_node_id !== before) {
        await invalidateMemberExports(tx, { tenantId: auth.tenant_id, spaceId, principalId })
      }
      // Checks the two roots after the change: changing only the read root so that the existing write root falls
      // outside it is also 422; change both together.
      await assertWriteRootInsideReadRoot(tx, { tenantId: auth.tenant_id, spaceId }, {
        writeRoot: row.write_root_node_id ?? undefined, readRoot: row.read_root_node_id ?? undefined,
      })
      const [member] = await developerMembers(tx, auth, [row])
      if (member === undefined) throw new EngineError("internal_error", 500, "membership write returned no row")
      await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: member })
      return member
    }))
    return context.json(body)
  })

  app.delete("/v2/spaces/:space_id/members/:principal_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:manage")
    const spaceId = developerSpaceId(context)
    const principalId = parseCloudResourceId(context.req.param("principal_id"), "principal_id")
    await withSpaceWriteSlot(limiter, auth, spaceId, () => spaceWriteTransaction(engine, async (tx) => {
      await guardTenantLifecycleWrite(tx, auth.tenant_id)
      await lockSpaceForMembershipChange(tx, auth, spaceId, principalId, "removed")
      await deleteSpaceMembership(tx, engine, auth, { spaceId, principalId })
    }))
    return context.body(null, 204)
  })
}

/**
 * The principal being added, `FOR SHARE`, before the Space lock (principal → Space, the order of every Space write).
 * A team member being removed holds this row; waiting here means the add sees the
 * removal and refuses it, instead of slipping a membership in after the removal deleted the others. A removed member is
 * the same 404 as a principal that does not exist. A principal that does not exist is left to `upsertSpaceMembership`.
 */
async function lockMemberToAdd(tx: Transaction, auth: AuthContext, principalId: string): Promise<void> {
  await tx.query("SELECT 1 FROM principals WHERE tenant = $1 AND id = $2 FOR SHARE", [auth.tenant_id, principalId])
  const accounts = (await tx.query<{ readonly status: string | null }>(developerAccountRolesSql(), [auth.tenant_id, [principalId]])).rows
  if (accounts.some((row) => row.status === "removed")) throw new EngineError("not_found", 404, "principal not found")
}

export function registerDeveloperSpaceRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  limiter: DeveloperLimiter,
  limits: DeveloperApiLimits,
): void {
  if (lanes.servesReads) registerSpaceReads(app, engine, authServices)
  if (lanes.servesWrites) registerSpaceWrites(app, engine, authServices, limiter, limits)
}
