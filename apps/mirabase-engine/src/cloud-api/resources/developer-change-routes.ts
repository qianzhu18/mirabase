import type { Hono } from "hono"

import { CONTENT_CHANGE_OPS, PROCESSING_OPS, type ChangeOp } from "../../change-feed/feed.js"
import { latestChangeCursor, parseChangeCursor, readScopedChanges, recentChangeStart, waitForChanges, type ChangePage, type ChangeRow, type ChangeScope } from "../../change-feed/read.js"
import { MAX_WAIT_SECONDS } from "../../change-feed/waiters.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { unknownQueryParameter } from "../../requests/unknown-query.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { developerSpaceId } from "../developer-default-space.js"
import { authenticateCloudRequest, type CloudHonoEnv } from "../http.js"
import { waiterOwner } from "../prefer-wait.js"
import { recheckApiKey } from "../../access/tenant-scope.js"
import { requireBranch } from "../../branches/store.js"
import { latestBranchPosition, parseBranchChangeCursor, readBranchFeed } from "../branches/reads.js"
import { branchQuery } from "./developer-branch-param.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 100
/**
 * Maximum pages of raw events fully filtered out by the read root that one long poll reads in a row before waiting, so
 * a backlog outside the read root cannot hold the request.
 */
const MAX_FILTERED_PAGES = 20

/**
 * Reads the main-line change feed, rewritten and filtered by the caller's read root. The cursor advances with the raw
 * sequence read: a fully filtered page is not returned and a long poll keeps waiting; a non-waiting request still
 * returns a page (possibly empty) whose `cursor` is past those events.
 */
function mainFeedReader(
  engine: Engine, auth: AuthContext, scope: ChangeScope, start: bigint, limit: number, waiting: boolean, ops: ReadonlySet<ChangeOp> | undefined,
): () => Promise<ChangePage> {
  let after = start
  return async () => {
    for (let pages = 1; ; pages += 1) {
      const { page, last } = await readScopedChanges(engine.db, scope, {
        after, limit, principalId: auth.principal_id, ...(ops === undefined ? {} : { ops }),
      })
      after = last
      if (!waiting || page.data.length > 0 || !page.has_more || pages >= MAX_FILTERED_PAGES) return page
    }
  }
}

function validationError(message: string, field: string): EngineError {
  return new EngineError("validation_error", 422, message, field)
}

function single(raw: Readonly<Record<string, readonly string[]>>, key: string): string | undefined {
  const values = raw[key]
  if (values === undefined) return undefined
  if (values.length !== 1) throw validationError("query parameter must be specified once", key)
  return values[0]
}

function integerParameter(value: string | undefined, field: string, range: { readonly min: number; readonly max: number; readonly fallback: number }): number {
  if (value === undefined) return range.fallback
  const parsed = /^\d{1,4}$/u.test(value) ? Number(value) : Number.NaN
  if (!(parsed >= range.min && parsed <= range.max)) {
    throw validationError(`${field} must be an integer from ${String(range.min)} to ${String(range.max)}`, field)
  }
  return parsed
}

const ALL_OPS: ReadonlySet<string> = new Set<string>([...CONTENT_CHANGE_OPS, ...PROCESSING_OPS])

/**
 * `ops=`: comma-separated list of operations to read. Accepted only when processing events are enabled; otherwise it is
 * a 422 like any unknown parameter. Absent means the original five operations.
 */
function parseOps(value: string | undefined): ReadonlySet<ChangeOp> | undefined {
  if (value === undefined) return undefined
  const ops = value.split(",").map((item) => item.trim())
  const known = (op: string): op is ChangeOp => ALL_OPS.has(op)
  if (ops.length === 0 || ops.some((op) => !known(op)) || new Set(ops).size !== ops.length) {
    throw validationError(`ops is a comma-separated list of distinct values from ${[...ALL_OPS].join(", ")}`, "ops")
  }
  return new Set(ops.filter(known))
}

function parseChangesQuery(raw: Readonly<Record<string, readonly string[]>>, processingEvents = false) {
  const allowed = processingEvents ? ["cursor", "wait", "limit", "branch", "ops"] : ["cursor", "wait", "limit", "branch"]
  const unknown = Object.keys(raw).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw unknownQueryParameter(unknown, allowed)
  const cursor = single(raw, "cursor")
  if (cursor === "" || (cursor?.length ?? 0) > 1024) throw validationError("cursor is not valid", "cursor")
  const ops = processingEvents ? parseOps(single(raw, "ops")) : undefined
  return {
    cursor,
    ...(ops === undefined ? {} : { ops }),
    waitSeconds: integerParameter(single(raw, "wait"), "wait", { min: 0, max: MAX_WAIT_SECONDS, fallback: 0 }),
    limit: integerParameter(single(raw, "limit"), "limit", { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT }),
  }
}

/**
 * Branch view: waiting and rechecking are the same as for main, topics are per Space, and pages come from the branch.
 */
async function branchChanges(engine: Engine, auth: AuthContext, input: {
  readonly scope: { readonly tenantId: string; readonly spaceId: string }
  readonly spaceId: string
  readonly branchId: string
  readonly query: ReturnType<typeof parseChangesQuery>
  readonly signal: AbortSignal
}) {
  const { scope, spaceId, branchId, query, signal } = input
  const branch = await requireBranch(engine.db, scope, branchId)
  const after = query.cursor === undefined ? await latestBranchPosition(engine.db, scope, branch) : parseBranchChangeCursor(scope, branchId, query.cursor)
  const page = await waitForChanges({
    read: async () => readBranchFeed(engine.db, scope, await requireBranch(engine.db, scope, branchId), { after, limit: query.limit }),
    reauthorize: async () => {
      await recheckApiKey(engine.db, auth)
      await requireVisibleSpace(engine, auth, spaceId)
    },
    enter: () => engine.changeFeed.waiters.enter({
      owner: waiterOwner(auth), topic: engine.changeFeed.topic(auth.tenant_id, spaceId),
    }),
    waitMs: query.waitSeconds * 1_000,
    signal,
  })
  if (page.data.length > 0) {
    await recordAccessEvent(engine.db, auth, { action: "changes.read", resourceKind: "branch", resourceId: branchId, spaceId })
  }
  return page
}

/** Maximum events an activity summary looks back over and maximum files listed per actor, so the read is bounded. */
const ACTIVITY_MAX_EVENTS = 1000
const ACTIVITY_FILES_PER_ACTOR = 50
const ACTIVITY_DEFAULT_DAYS = 7
const ACTIVITY_MAX_DAYS = 30

type ActivityFile = {
  readonly entry_id: string
  readonly path?: string
  readonly op: ChangeRow["op"]
  readonly version_id?: string
  readonly changed_at: string
  readonly change_count: number
}

type ActivityActor = {
  readonly principal_id?: string
  readonly last_changed_at: string
  readonly change_count: number
  readonly files: readonly ActivityFile[]
  readonly files_truncated?: true
}

/**
 * Summarizes events by actor, then by entry: each entry keeps its latest change (path, op, version, time) and its
 * change count. Actors and files are ordered by latest change. Input is in ascending sequence order, so later events
 * overwrite earlier ones.
 */
function summarizeActivity(events: readonly ChangeRow[]): ActivityActor[] {
  const actors = new Map<string, { last: string; count: number; files: Map<string, ActivityFile> }>()
  for (const event of events) {
    const key = event.actor_principal_id ?? ""
    const actor = actors.get(key) ?? { last: event.created_at, count: 0, files: new Map<string, ActivityFile>() }
    actor.last = event.created_at
    actor.count += 1
    const before = actor.files.get(event.entry_id)
    actor.files.set(event.entry_id, {
      entry_id: event.entry_id,
      ...(event.path === undefined ? {} : { path: event.path }),
      op: event.op,
      ...(event.version_id === undefined ? {} : { version_id: event.version_id }),
      changed_at: event.created_at,
      change_count: (before?.change_count ?? 0) + 1,
    })
    actors.set(key, actor)
  }
  return [...actors].map(([principalId, actor]) => {
    const files = [...actor.files.values()].sort((a, b) => b.changed_at.localeCompare(a.changed_at))
    return {
      ...(principalId === "" ? {} : { principal_id: principalId }),
      last_changed_at: actor.last,
      change_count: actor.count,
      files: files.slice(0, ACTIVITY_FILES_PER_ACTOR),
      ...(files.length > ACTIVITY_FILES_PER_ACTOR ? { files_truncated: true as const } : {}),
    }
  }).sort((a, b) => b.last_changed_at.localeCompare(a.last_changed_at))
}

export function registerDeveloperChangeRoutes(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  // Recent activity: the change feed summarized by actor, for an agent to see what others are doing before it edits. It
  // reads the change feed with the same read-root rewriting, so it sees no more than `changes`.
  app.get("/v2/spaces/:space_id/activity", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const raw = context.req.queries()
    const unknown = Object.keys(raw).find((key) => key !== "days")
    if (unknown !== undefined) throw unknownQueryParameter(unknown, ["days"])
    const days = integerParameter(single(raw, "days"), "days", { min: 1, max: ACTIVITY_MAX_DAYS, fallback: ACTIVITY_DEFAULT_DAYS })
    await requireVisibleSpace(engine, auth, spaceId)
    const scope = { tenantId: auth.tenant_id, spaceId }
    const since = new Date(Date.now() - days * 86_400_000).toISOString()
    const start = await recentChangeStart(engine.db, scope, ACTIVITY_MAX_EVENTS)
    const { page } = await readScopedChanges(engine.db, scope, { after: start.after, limit: ACTIVITY_MAX_EVENTS, principalId: auth.principal_id })
    const recent = page.data.filter((event) => event.created_at >= since)
    if (recent.length > 0) {
      await recordAccessEvent(engine.db, auth, { action: "changes.read", resourceKind: "space", resourceId: spaceId, spaceId })
    }
    return context.json({
      since,
      // The look-back hit its cap and the event at the cap is still inside the window: earlier changes are not counted.
      truncated: start.capped && page.data.length > 0 && (page.data[0]?.created_at ?? "") >= since,
      data: summarizeActivity(recent),
    })
  })

  app.get("/v2/spaces/:space_id/changes", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const spaceId = developerSpaceId(context)
    const query = parseChangesQuery(context.req.queries(), engine.changeFeed.processingEvents)
    await requireVisibleSpace(engine, auth, spaceId)
    const scope = { tenantId: auth.tenant_id, spaceId }
    const branchId = await branchQuery(engine, auth, spaceId, context.req.queries())
    if (branchId !== undefined && query.ops !== undefined) throw validationError("ops applies to the main line only", "ops")
    if (branchId !== undefined) return context.json(await branchChanges(engine, auth, { scope, spaceId, branchId, query, signal: context.req.raw.signal }))
    // No cursor means from now: `tree` gives the full snapshot and its `cursor` continues here.
    const after = parseChangeCursor(scope, query.cursor ?? await latestChangeCursor(engine.db, scope))
    const page = await waitForChanges({
      read: mainFeedReader(engine, auth, scope, after, query.limit, query.waitSeconds > 0, query.ops),
      reauthorize: async () => {
        await recheckApiKey(engine.db, auth)
        await requireVisibleSpace(engine, auth, spaceId)
      },
      enter: () => engine.changeFeed.waiters.enter({
        owner: waiterOwner(auth), topic: engine.changeFeed.topic(auth.tenant_id, spaceId),
      }),
      waitMs: query.waitSeconds * 1_000,
      signal: context.req.raw.signal,
    })
    // An empty page read no content; long-poll callers return every 30 seconds, so it is not recorded.
    if (page.data.length > 0) {
      await recordAccessEvent(engine.db, auth, {
        action: "changes.read", resourceKind: "space", resourceId: spaceId, spaceId,
      })
    }
    return context.json(page)
  })
}
