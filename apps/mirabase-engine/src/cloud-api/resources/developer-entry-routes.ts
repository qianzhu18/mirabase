import type { Transaction } from "@mirabase/database"
import { queueScopeOf, readEntryPipeline } from "../processing-progress.js"
import { applyPreferWait, applyPreferWaitStatus, parseLenientWait } from "../prefer-wait.js"
import { versionOfJob, withWriteStatus } from "../write-status-response.js"
import { MAX_STATUS_BATCH, readWriteStatus, readWriteStatuses } from "../write-status.js"
import type { Context, Hono } from "hono"
import { z } from "zod"

import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { readMemoryChanges } from "../memory-changes.js"
import { readDistillCoverage } from "../distill-coverage.js"
import { distillAvailability, forAudience, readMemoryProcessing } from "../memory-processing.js"
import { lockEntryWriteTarget } from "../../entries/entry-write-authority.js"
import { assertEntryInWriteRoot } from "../../paths/write-root.js"
import { hasFreshText } from "../../fresh-text/buffer.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { developerSpaceId, querySpaceId } from "../developer-default-space.js"
import { withHeldSpaceWriteSlot, withSpaceWriteSlot } from "../developer-limits.js"
import {
  openEntryWrite, purgeEntryCommand, reprocessEntryCommand, restoreEntryCommand, revertEntry, RevertEntryRequestSchema, trashEntryCommand,
  updateEntryCommand, UpdateEntryRequestSchema, type EntryCommandContext,
} from "../entry-commands.js"
import { parsePreconditions, type EntryPreconditions } from "../file-precondition.js"
import type { ObjectStore } from "../../object-store/index.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { retryWhileRowBusy, spaceWriteTransaction } from "../space-write-transaction.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import { withholdConversationSummaries } from "../conversation-masking.js"
import { contentUrlResponse, parseContentUrlQuery, refuseHead, signContentUrl } from "./developer-content-url.js"
import { withFailureReasons } from "./developer-entry-failure.js"
import { withParsedSummaries } from "./developer-parsed.js"
import { developerProcessing, developerVersions, isKnowledgeState, listDeveloperEntries, readDeveloperEntry, readDeveloperJob, type DeveloperEntry, versionEtag } from "./developer-entry.js"
import { asOfHeaders, asOfReadQuery, entryViewResponse, parseViewQuery, TEXT_WINDOW_QUERY } from "./developer-file-routes.js"
import { entryVersionAt } from "../as-of.js"
import { entryDiff, entryLineage } from "./developer-history.js"
import { readFileCard } from "./file-card.js"
import { assertOnlyQuery, parseDeveloperPage, queryError, singleQuery } from "./developer-page.js"
import { metadataMatchLabels } from "../../entries/entry-metadata.js"
import { entryNotFound, listVisibleVersions, readEntryProcessing, readVisibleEntry, readVisibleVersion } from "../../entries/entry-store.js"
import { updateVersionMetadata } from "../version-message.js"
import { requireVisibleSpace } from "./developer-space-routes.js"

/**
 * Entries purged per request. Each is one transaction plus one cleanup job and shares the Space's write slot, so one
 * request must not hold it for long.
 */
const TRASH_PURGE_BATCH = 100

const PurgeTrashRequestSchema = z.object({ delete_batch_id: z.string().min(1).max(256).optional() }).strict()

/**
 * Entries addressed by id. Read parameters match `files`, and views use the same handler.
 *
 * Processing status and jobs belong to the read path, as in `/v1`: writing through one replica and polling another is a
 * normal topology.
 */
const VERSION_MESSAGE_MAX_CODE_POINTS = 120

const VersionMessageRequestSchema = z.object({
  message: z.string().refine((value) => [...value].length <= VERSION_MESSAGE_MAX_CODE_POINTS, "message is too long"),
}).strict()

function entryIdOf(context: Context<CloudHonoEnv>): string {
  return parseCloudResourceId(context.req.param("entry_id") ?? "", "entry_id")
}

function versionIdOf(context: Context<CloudHonoEnv>): string {
  return parseCloudResourceId(context.req.param("version_id") ?? "", "version_id")
}

const BatchStatusRequestSchema = z.object({
  version_ids: z.array(z.string().min(1).max(256)).min(1).max(MAX_STATUS_BATCH),
}).strict()

function ifMatchOf(context: Context<CloudHonoEnv>): EntryPreconditions {
  return parsePreconditions({ ifMatch: context.req.header("if-match"), ifNoneMatch: undefined })
}

/**
 * Changing a version message uses the function shared with `/v1` (requires the Space owner); only the transaction
 * differs: after its own authorization and write, the write root is checked in the same transaction. An owner has no
 * write root, so the check is empty for it; it runs last so a non-owner still gets the original 403.
 */
function inWriteRoot<T>(
  engine: Engine,
  auth: AuthContext,
  target: { readonly entryId: string; readonly spaceId: string },
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const scoped = scopeEngine(engine, auth)
  return spaceWriteTransaction(scoped, async (tx) => {
    const result = await work(tx)
    const { policy, writer } = await openEntryWrite(tx, scoped, auth, { access: "write", spaceId: target.spaceId })
    const entry = await lockEntryWriteTarget(policy, { entryId: target.entryId, spaceId: target.spaceId })
    if (entry === undefined) throw entryNotFound()
    await assertEntryInWriteRoot(writer, entry, "entry_id")
    return result
  })
}

function versionNotFound(): EngineError {
  return new EngineError("not_found", 404, "Version not found", "version_id")
}

async function requireEntry(engine: Engine, auth: AuthContext, entryId: string, options: { readonly summary?: true } = {}): Promise<DeveloperEntry> {
  const entry = await readDeveloperEntry(engine.db, auth, entryId, options)
  if (entry === undefined) throw entryNotFound()
  return entry
}

function registerEntryReads(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  objectStore: ObjectStore,
  features: { readonly memoryDreaming: boolean },
): void {
  app.get("/v2/entries", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["space_id", "trashed", "metadata", "q", "state", "cursor", "limit"])
    const { space_id: _spaceId, trashed: _trashed, metadata: _metadata, q: _q, state: _state, ...pageQuery } = raw
    const metadata = singleQuery(raw, "metadata")
    const spaceId = singleQuery(raw, "space_id")
    const trashed = singleQuery(raw, "trashed")
    if (trashed !== undefined && trashed !== "true" && trashed !== "false") {
      throw new EngineError("validation_error", 422, "trashed must be true or false", "trashed")
    }
    const q = singleQuery(raw, "q")
    if (q !== undefined && (q.trim() === "" || [...q].length > 200)) {
      throw new EngineError("validation_error", 422, "q must be 1 to 200 characters", "q")
    }
    const state = singleQuery(raw, "state")
    if (state !== undefined && !isKnowledgeState(state)) {
      throw new EngineError("validation_error", 422, "state must be readable, searchable, indexed or failed", "state")
    }
    const page = await listDeveloperEntries(engine.db, auth, {
      ...parseDeveloperPage(pageQuery),
      ...(spaceId === undefined ? {} : { spaceId: await querySpaceId(engine, auth, spaceId) }),
      ...(trashed === "true" ? { trashed: true } : {}),
      ...(metadata === undefined ? {} : { labels: metadataMatchLabels(metadata) }),
      ...(q === undefined ? {} : { q: q.trim() }),
      ...(state === undefined ? {} : { state }),
      summary: true,
    })
    // Parsed summaries are added with one query per page; the list already passed visibility, so this reads only the
    // versions it returned. Failure reasons are added for failed entries only.
    // A conversation with forget requests in effect is listed without its summary (`withholdConversationSummaries`).
    const data = await withholdConversationSummaries(engine, auth, page.data)
    return context.json({ ...page, data: await withFailureReasons(engine.db, auth, await withParsedSummaries(engine.db, data)) })
  })

  app.get("/v2/entries/:entry_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const entry = await readDeveloperEntry(engine.db, auth, entryIdOf(context), { summary: true })
    if (entry === undefined) throw entryNotFound()
    await recordAccessEvent(engine.db, auth, {
      action: "entry.read", resourceKind: "entry", resourceId: entry.id, versionId: entry.latest_version_id, spaceId: entry.space_id,
    })
    const shown = await withholdConversationSummaries(engine, auth, [entry])
    return context.json((await withFailureReasons(engine.db, auth, await withParsedSummaries(engine.db, shown)))[0])
  })

  app.get("/v2/entries/:entry_id/content", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    // Hono dispatches HEAD as GET: the body would be dropped with nobody closing the stream, leaving the original's
    // connection and file handle open, and the audit would record a read of the original. The spec has no HEAD here;
    // use `HEAD files` or `view=meta` for metadata.
    if (context.req.method === "HEAD") return context.body(null, 405, { allow: "GET" })
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["view", "version", "as_of", ...TEXT_WINDOW_QUERY])
    const asOf = asOfReadQuery(raw)
    const query = parseViewQuery(raw)
    // `view=meta` carries `summary`, as `GET /v2/entries/{id}` does, and withholds it the same way.
    const [entry] = await withholdConversationSummaries(engine, auth, [await requireEntry(engine, auth, entryIdOf(context), { summary: true })])
    if (entry === undefined) throw entryNotFound()
    if (asOf !== undefined) {
      // The version this entry had at that moment, read as `?version=` would read it. Works for any moment: versions
      // are never swept. Whether the entry was in the trash then is not judged; one in the trash now is not read.
      if (query.view === "meta") throw new EngineError("view_not_available", 422, "as_of pins content, not metadata; read view=raw or text", "view")
      const version = await entryVersionAt(engine, auth, entry, asOf)
      return entryViewResponse(context, engine, auth, entry, { ...query, version: version.versionId }, { ranges: true, headers: asOfHeaders(asOf) })
    }
    // Reading by id returns the same bytes as reading by path, including `Range` requests.
    return entryViewResponse(context, engine, auth, entry, query, { ranges: true })
  })

  // Short-lived signed URL for the original; same checks as `view=raw`.
  app.get("/v2/entries/:entry_id/content-url", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const head = refuseHead(context)
    if (head !== undefined) return head
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["version", "expires_in", "as_of"])
    const asOf = asOfReadQuery(raw)
    const query = parseContentUrlQuery(raw)
    const entry = await requireEntry(engine, auth, entryIdOf(context))
    if (asOf !== undefined) {
      const version = await entryVersionAt(engine, auth, entry, asOf)
      const signed = await signContentUrl(engine, auth, objectStore, entry, { ...query, version: version.versionId })
      context.header("mirabase-as-of", asOf.iso)
      return contentUrlResponse(context, signed)
    }
    return contentUrlResponse(context, await signContentUrl(engine, auth, objectStore, entry, query))
  })

  app.get("/v2/entries/:entry_id/versions", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const { limit, cursor } = parseDeveloperPage(context.req.queries())
    const page = await listVisibleVersions(engine.db, auth, entryIdOf(context), { limit, ...(cursor === undefined ? {} : { cursor }) })
    return context.json({
      data: await developerVersions(engine.db, page.data),
      ...(page.next_cursor === undefined ? {} : { next_cursor: page.next_cursor }),
    })
  })

  app.get("/v2/entries/:entry_id/versions/:version_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const version = await readVisibleVersion(engine.db, auth, entryIdOf(context), versionIdOf(context))
    if (version === undefined) throw versionNotFound()
    return context.json((await developerVersions(engine.db, [version]))[0])
  })

  app.get("/v2/entries/:entry_id/diff", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const entry = await requireEntry(engine, auth, entryIdOf(context))
    return context.json(await entryDiff(engine, auth, entry, context.req.queries()))
  })

  // The File Card (`file-card.ts`): what an Entry holds, from data processing already stored. Same visibility as the
  // read of the Entry; takes no query parameters.
  app.get("/v2/entries/:entry_id/card", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    assertOnlyQuery(context.req.queries(), [])
    const entry = await requireEntry(engine, auth, entryIdOf(context), { summary: true })
    return context.json(await readFileCard(engine, auth, entry))
  })

  app.get("/v2/entries/:entry_id/lineage", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const entry = await requireEntry(engine, auth, entryIdOf(context))
    return context.json(await entryLineage(engine, auth, entry, context.req.queries()))
  })

  app.get("/v2/entries/:entry_id/processing", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const include = context.req.query("include")
    if (include !== undefined && include !== "memory_changes") throw queryError("include takes memory_changes", "include")
    const processing = await readEntryProcessing(engine.db, auth, entryIdOf(context))
    const searchable = processing !== undefined && await hasFreshText(engine.db, {
      tenant: auth.tenant_id, entryId: processing.entry_id, versionId: processing.version_id,
    })
    const base = processing === undefined ? undefined : developerProcessing(processing, searchable)
    if (base === undefined) throw entryNotFound()
    // Pipeline progress (`processing-progress.ts`) is appended after the existing fields, whose values do not change.
    const view = { ...base, ...await readEntryPipeline(engine.db, { tenant: auth.tenant_id, entryId: base.entry_id, versionStatus: base.status, scope: queueScopeOf(auth) }) }
    const memory = await readMemoryProcessing(engine.db, distillAvailability(engine), {
      tenant: auth.tenant_id, entryId: view.entry_id, versionId: view.version_id,
    })
    // Status pinned to this version, named `write_status` because `status` already means the version status here.
    const writeStatus = await readWriteStatus(engine.db, auth, view.version_id, distillAvailability(engine))
    // What distilling this conversation changed, once it is done: the poll that follows a timed-out `for=memories` wait.
    const changes = include === undefined || memory?.state !== "ready" ? undefined : await readMemoryChanges(engine, auth, view.entry_id)
    // A long text distilled only up to the plan's window limit says so.
    const coverage = await readDistillCoverage(engine.db, engine.env, { tenant: auth.tenant_id, entryId: view.entry_id, versionId: view.version_id })
    return context.json({
      ...(memory === undefined ? view : { ...view, memory: forAudience(memory, auth) }),
      ...(changes === undefined ? {} : { memory_changes: changes }),
      ...(writeStatus === undefined ? {} : { write_status: writeStatus }),
      ...(coverage === undefined ? {} : { distill_coverage: coverage }),
    })
  })

  // Processing status by version. An invisible version gets the same response as a missing one, so existence is not
  // revealed.
  app.get("/v2/versions/:version_id/status", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const versionId = versionIdOf(context)
    const status = await readWriteStatus(engine.db, auth, versionId, distillAvailability(engine))
    if (status === undefined) throw versionNotFound()
    return context.json(status)
  })

  // At most 100 per call. `POST` only because the ids do not fit in a query string; it is rate-classed as a read
  // (`rateClassOf` in `developer-limits.ts`) and not billed.
  app.post("/v2/versions/batch-status", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    const { version_ids: versionIds } = parseCloudInput(BatchStatusRequestSchema, raw)
    const statuses = await readWriteStatuses(engine.db, auth, versionIds, distillAvailability(engine))
    return context.json({
      data: versionIds.map((versionId) => statuses.get(versionId) ?? { version_id: versionId, error: { code: "not_found" } }),
    })
  })

  app.get("/v2/jobs/:job_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const job = await readDeveloperJob(engine.db, auth, parseCloudResourceId(context.req.param("job_id"), "job_id"), distillAvailability(engine), features)
    if (job === undefined) throw new EngineError("not_found", 404, "job not found", "job_id")
    return context.json(job)
  })
}

function registerEntryWrites(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  commands: EntryCommandContext,
): void {
  app.patch("/v2/entries/:entry_id", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const {
      title, memory_exclude: memoryExclude, metadata, metadata_patch: metadataPatch, occurred_at: occurredAt,
    } = parseCloudInput(UpdateEntryRequestSchema, raw)
    return context.json(await updateEntryCommand(engine, auth, commands, {
      entryId: entryIdOf(context),
      ...(title === undefined ? {} : { title }),
      ...(memoryExclude === undefined ? {} : { memoryExclude }),
      ...(metadata === undefined ? {} : { metadata }),
      ...(metadataPatch === undefined ? {} : { metadataPatch }),
      ...(occurredAt === undefined ? {} : { occurredAt }),
    }))
  })

  app.patch("/v2/entries/:entry_id/versions/:version_id/message", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const input = parseCloudInput(VersionMessageRequestSchema, raw)
    const entryId = entryIdOf(context)
    const visible = await readVisibleEntry(engine.db, auth, entryId)
    if (visible === undefined) throw entryNotFound()
    const versionId = versionIdOf(context)
    const version = await withSpaceWriteSlot(commands.limiter, auth, visible.spaceId, () => retryWhileRowBusy(() =>
      updateVersionMetadata(engine, auth, entryId, versionId, input, (work) => inWriteRoot(engine, auth, { entryId, spaceId: visible.spaceId }, work))))
    return context.json((await developerVersions(engine.db, [version]))[0])
  })

  app.post("/v2/entries/:entry_id/revert", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:write")
    const { version_id: versionId } = parseCloudInput(RevertEntryRequestSchema, raw)
    const entry = await revertEntry(engine, auth, commands, {
      entryId: entryIdOf(context), versionId, preconditions: ifMatchOf(context), idempotencyKey: context.req.header("idempotency-key"),
    })
    // `Prefer: wait` is honored only when processing events are enabled; otherwise the header is not read.
    const wait = engine.changeFeed.processingEvents ? parseLenientWait(context.req.header("prefer")) : undefined
    const waited = await applyPreferWait({
      engine, auth, spaceId: entry.space_id, entryId: entry.id, versionId: entry.latest_version_id, seconds: wait?.seconds,
      ...(wait === undefined ? {} : { waitFor: wait.waitFor }), signal: context.req.raw.signal,
    })
    // Carries the new version's ETag, like revert by path (`POST files/revert`), so the next `If-Match` needs no extra
    // read.
    return context.json(waited.entry ?? entry, 200, { etag: versionEtag(entry.latest_version_id), ...waited.headers })
  })

  app.delete("/v2/entries/:entry_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:write")
    return context.json(await trashEntryCommand(engine, auth, commands, { entryId: entryIdOf(context), preconditions: ifMatchOf(context) }))
  })

  app.post("/v2/entries/:entry_id/reprocess", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:write")
    const receipt = await reprocessEntryCommand(engine, auth, commands, {
      entryId: entryIdOf(context), idempotencyKey: context.req.header("idempotency-key"),
    })
    // `status`: the current state of the reprocessed version, read on each response. `Prefer: wait` is honored when
    // processing events are enabled.
    const target = await versionOfJob(engine, auth, receipt.job_id)
    const wait = engine.changeFeed.processingEvents ? parseLenientWait(context.req.header("prefer")) : undefined
    const headers = target === undefined || target.spaceId === undefined ? {} : await applyPreferWaitStatus({
      engine, auth, spaceId: target.spaceId, versionIds: [target.versionId], wait, signal: context.req.raw.signal,
    })
    const body = target === undefined ? receipt : await withWriteStatus(engine, auth, { ...receipt, version_id: target.versionId })
    // Every 202 receipt carries the job URL in `location`.
    return context.json(body, 202, { location: "/v2/jobs/" + receipt.job_id, ...headers })
  })

  app.post("/v2/entries/:entry_id/purge", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    // Purge is a governance action, same level as `/v1`; moving to the trash needs only `knowledge:write`.
    requireCapability(auth, "knowledge:manage")
    const receipt = await purgeEntryCommand(engine, auth, commands, {
      entryId: entryIdOf(context), idempotencyKey: context.req.header("idempotency-key"),
    })
    return context.json(receipt, 202, { location: "/v2/jobs/" + receipt.job_id })
  })

  // Bulk trash purge: every entry in this Space's trash that the caller can see is purged through the by-id purge
  // command, which applies its own checks (owner, `knowledge:manage`, quota refund, one job per entry). With
  // `delete_batch_id`, only files removed by that delete are purged. At most 100 per call: `has_more` is true when more
  // remain. Repeating the call is safe; purged entries are no longer listed.
  app.post("/v2/spaces/:space_id/trash/purge", async (context) => {
    const raw = await readCloudJson(context, { allowEmpty: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:manage")
    const spaceId = developerSpaceId(context)
    const { delete_batch_id: deleteBatchId } = parseCloudInput(PurgeTrashRequestSchema, raw)
    // The whole batch holds one slot and gets 429 at once when busy. Per-entry commands reuse the held slot; otherwise
    // a concurrency limit of 1 would block itself.
    return context.json(await withHeldSpaceWriteSlot(commands.limiter, auth, spaceId, async (held) => {
      await requireVisibleSpace(engine, auth, spaceId)
      const page = await listDeveloperEntries(engine.db, auth, {
        limit: TRASH_PURGE_BATCH, spaceId, trashed: true, ...(deleteBatchId === undefined ? {} : { deleteBatchId }),
      })
      const purged: { entry_id: string; job_id: string }[] = []
      for (const entry of page.data) {
        const receipt = await purgeEntryCommand(engine, auth, { ...commands, limiter: held }, { entryId: entry.id, idempotencyKey: undefined })
        purged.push({ entry_id: entry.id, job_id: receipt.job_id })
      }
      return { purged, has_more: page.next_cursor !== undefined }
    }))
  })

  app.post("/v2/entries/:entry_id/restore", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    // Symmetric with `DELETE files`: whoever can trash can restore (`file:trash`).
    requireCapability(auth, "knowledge:write")
    return context.json(await restoreEntryCommand(engine, auth, commands, {
      entryId: entryIdOf(context), idempotencyKey: context.req.header("idempotency-key"),
    }))
  })
}

export function registerDeveloperEntryRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  commands: EntryCommandContext,
  objectStore: ObjectStore,
  // With dreaming enabled, `GET /v2/jobs/{drm_…}` is routed to dream runs; when off, `drm_` ids fall through to the
  // `jobs` table and return 404.
  features: { readonly memoryDreaming: boolean } = { memoryDreaming: false },
): void {
  if (lanes.servesReads) registerEntryReads(app, engine, authServices, objectStore, features)
  if (lanes.servesWrites) registerEntryWrites(app, engine, authServices, commands)
}
