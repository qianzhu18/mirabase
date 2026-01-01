import type { Context, Hono } from "hono"
import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { maskedMemoryJson } from "../evidence-masking.js"
import { forgetAnswerReplays } from "../../requests/idempotency.js"

import { recordServedBestEffort } from "../../dreaming/served.js"
import type { Engine } from "../../engine.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { querySpaceId } from "../developer-default-space.js"
import type { EntryCommandContext } from "../entry-commands.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import {
  createMemory, CreateMemoryRequestSchema, reviewMemory, ReviewMemoryRequestSchema, undoMemory, updateMemory, UpdateMemoryRequestSchema,
} from "../memory-commands.js"
import { correctMemory } from "../memory-correction.js"
import { listForgetRequests, undoForgetRequest } from "../forget-requests.js"
import { CorrectMemoryRequestSchema, eraseMemory, memoryTargetOf } from "../memory-governance.js"
import { forgetMemoryReversibly, restoreMemory } from "../memory-forgetting.js"
import type { DeveloperMemory } from "../memory-governance.js"
import { withPendingProposals } from "../memory-proposals.js"
import { withDormancy, withGroup, withLastServed, withOrigins, withRevisions } from "../memory-view.js"
import { scopeEngine, selectVisibleSpaceIds } from "../../access/tenant-scope.js"
import { EngineError } from "../../engine-error.js"
import {
  listDeveloperMemories, readDeveloperMemory, readMemoryProvenance, type MemoryListQuery, type MemoryScope, type MemoryStatus,
} from "../memory-view.js"
import { asOfQuery } from "../as-of.js"
import { assertOnlyQuery, parseDeveloperPage, queryError, singleQuery, type RawQuery } from "./developer-page.js"

/**
 * `/v2/memories`. Reads are in `memory-view.ts`, forget and correct in `memory-governance.ts`, other writes in
 * `memory-commands.ts`. The write slot is taken inside the commands, which must read the entry to know the Space.
 *
 * Capabilities: actions that change a memory entry or its source need `knowledge:write`; an editor could delete the
 * source and lose the fact anyway, so this is no wider. Account memories, corrections and reviews record statements
 * confirmed by the user and need `memory:confirm`.
 */
function memoryIdOf(context: Context<CloudHonoEnv>): string {
  return parseCloudResourceId(context.req.param("memory_id") ?? "", "memory_id")
}

function requireWriteCapability(auth: AuthContext, memoryId: string): void {
  requireCapability(auth, memoryTargetOf(memoryId).kind === "account" ? "memory:confirm" : "knowledge:write")
}

const SCOPES: readonly MemoryScope[] = ["project", "agent", "account"]
const STATUSES: readonly MemoryStatus[] = ["candidate", "confirmed", "rejected", "superseded", "forgotten"]
const FORGET_MODES = ["forget", "erase"] as const

function enumQuery<T extends string>(raw: RawQuery, key: string, allowed: readonly T[]): T | undefined {
  const value = singleQuery(raw, key)
  if (value === undefined) return undefined
  const known = allowed.find((candidate) => candidate === value)
  if (known === undefined) throw queryError(`${key} must be one of ${allowed.join(", ")}`, key)
  return known
}

function parseListQuery(raw: RawQuery, spaceId: string | undefined): MemoryListQuery {
  assertOnlyQuery(raw, ["cursor", "limit", "scope", "space_id", "status", "kind", "entry_id", "q", "as_of"])
  const { scope: _scope, space_id: _spaceId, status: _status, kind: _kind, entry_id: _entryId, q: _q, as_of: _asOf, ...page } = raw
  const asOf = asOfQuery(raw)
  const q = singleQuery(raw, "q")
  if (q !== undefined && (q.trim() === "" || [...q].length > 200)) throw queryError("q must be 1 to 200 characters", "q")
  const scope = enumQuery(raw, "scope", SCOPES)
  const status = enumQuery(raw, "status", STATUSES)
  const kind = singleQuery(raw, "kind")
  // Kinds are an open vocabulary (distillation writes new ones); only malformed values are rejected.
  if (kind !== undefined && !MEMORY_KIND.test(kind)) throw queryError("kind must be 1 to 64 lowercase letters, digits or underscores", "kind")
  const entryId = singleQuery(raw, "entry_id")
  return {
    ...parseDeveloperPage(page),
    ...(scope === undefined ? {} : { scope }),
    ...(status === undefined ? {} : { status }),
    ...(spaceId === undefined ? {} : { spaceId }),
    ...(kind === undefined ? {} : { kind }),
    ...(entryId === undefined ? {} : { entryId: parseCloudResourceId(entryId, "entry_id") }),
    ...(q === undefined ? {} : { q: q.trim() }),
    ...(asOf === undefined ? {} : { asOf }),
  }
}

const MEMORY_KIND = /^[a-z][a-z0-9_]{0,63}$/u

/**
 * Marks shared by list and read-by-id when dreaming is enabled: effective `dormant`, `last_served_at` and visible `open`
 * proposals. One statement each for the whole page.
 */
async function withDreamingMarks(engine: Engine, auth: AuthContext, memories: readonly DeveloperMemory[]): Promise<readonly DeveloperMemory[]> {
  return withPendingProposals(scopeEngine(engine, auth).db, auth, await withLastServed(engine, auth, await withDormancy(engine, auth, memories)))
}

/** With dreaming enabled, read-by-id adds `group_id`, `sources`, effective `dormant` and `pending_proposals`. */
async function dreamingView(engine: Engine, auth: AuthContext, memory: DeveloperMemory): Promise<DeveloperMemory> {
  const grouped = await withGroup(engine, auth, memory)
  return (await withDreamingMarks(engine, auth, [grouped]))[0] ?? grouped
}

function registerMemoryReads(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  features: { readonly memoryDreaming: boolean; readonly memoryEvidence: boolean; readonly knowledgeMap?: boolean | undefined },
): void {
  // With the knowledge layer on, every memory read carries `origin`; off, no statement is issued and nothing changes.
  const originOf = async (auth: AuthContext, memories: readonly DeveloperMemory[]): Promise<readonly DeveloperMemory[]> =>
    features.knowledgeMap === true ? withOrigins(engine, auth, memories) : memories
  app.get("/v2/memories", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    const requested = singleQuery(raw, "space_id")
    const query = parseListQuery(raw, requested === undefined ? undefined : await visibleQuerySpaceId(engine, auth, requested))
    // Forgotten memories are hidden from every other read; their text is listed only to a caller who could restore them
    // (write and `memory:confirm`, as `POST /v2/memories/{id}/restore` needs for a project memory). A read-only key or
    // agent must not read back what the user asked to forget.
    if (query.status === "forgotten") {
      requireCapability(auth, "knowledge:write")
      requireCapability(auth, "memory:confirm")
    }
    // Grouped when dreaming is enabled. Listing does not record served facts.
    const listed = await listDeveloperMemories(engine, auth, { ...query, grouped: features.memoryDreaming })
    // Dormant marks and open proposals describe the present; a read at a moment does not carry them.
    const marked = features.memoryDreaming && query.asOf === undefined ? await withDreamingMarks(engine, auth, listed.data) : listed.data
    // With evidence enabled, memories replaced by a newer value are marked (`replaced_by`); otherwise the response is
    // unchanged. At a moment, only replacements known by then.
    const page = {
      ...listed, data: await originOf(auth, features.memoryEvidence ? await withRevisions(engine, auth, marked, query.asOf) : marked),
      ...(query.asOf === undefined ? {} : { as_of: query.asOf.iso }),
    }
    await recordAccessEvent(engine.db, auth, { action: "memory.list", resourceKind: "memory", spaceId: query.spaceId })
    return context.json(maskedMemoryJson(page, answerMasksSecrets(engine.env)))
  })

  app.get("/v2/memories/:memory_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const asOf = asOfQuery(context.req.queries())
    const read = await readDeveloperMemory(engine, auth, memoryIdOf(context), undefined, asOf)
    const viewed = features.memoryDreaming && asOf === undefined ? await dreamingView(engine, auth, read) : read
    const revised = features.memoryEvidence ? (await withRevisions(engine, auth, [viewed], asOf))[0] ?? viewed : viewed
    const memory = (await originOf(auth, [revised]))[0] ?? revised
    await recordAccessEvent(engine.db, auth, {
      action: "memory.read", resourceKind: "memory", resourceId: memory.id, spaceId: memory.space_id,
    })
    // A read at a moment is not a use of the memory now and is not recorded as served.
    if (asOf !== undefined) return context.json(maskedMemoryJson(memory, answerMasksSecrets(engine.env)), 200, { "mirabase-as-of": asOf.iso })
    // Each read of a distilled fact is recorded as served, best effort and outside the request transaction; skipped
    // when dreaming is off. A console session opening the memory's card is a person looking, not a use: not recorded,
    // so the session's read adds no write beyond the access event the list also records.
    if (features.memoryDreaming && context.get("consoleSession") === undefined) await recordServedBestEffort(scopeEngine(engine, auth).db, auth.tenant_id, [memory.id])
    return context.json(maskedMemoryJson(memory, answerMasksSecrets(engine.env)))
  })

  // Requests to forget made in conversations (`MIRABASE_MEMORY_DIRECTIVES`), with the memories each retired.
  app.get("/v2/forget-requests", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["cursor", "limit", "space_id"])
    const { space_id: _spaceId, ...page } = raw
    const requested = singleQuery(raw, "space_id")
    const spaceId = requested === undefined ? undefined : await visibleQuerySpaceId(engine, auth, requested)
    const listed = await listForgetRequests(engine, auth, { ...parseDeveloperPage(page), ...(spaceId === undefined ? {} : { spaceId }) })
    await recordAccessEvent(engine.db, auth, { action: "memory.forget_request.list", resourceKind: "memory", spaceId })
    return context.json(maskedMemoryJson(listed, answerMasksSecrets(engine.env)))
  })

  app.get("/v2/memories/:memory_id/provenance", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const { memory, provenance } = await readMemoryProvenance(engine, auth, memoryIdOf(context), { merged: features.memoryDreaming })
    await recordAccessEvent(engine.db, auth, {
      action: "memory.provenance", resourceKind: "memory", resourceId: memory.id, spaceId: memory.space_id,
    })
    return context.json(maskedMemoryJson(provenance, answerMasksSecrets(engine.env)))
  })
}

/**
 * After any successful memory write (create, update, review, correct, undo, forget), all answer replays of the tenant
 * are invalidated: a replay may cite the memory, and a correction replaces content in place, which a citation-based
 * validity check cannot detect.
 */
function registerMemoryWrites(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices, commands: EntryCommandContext): void {
  app.post("/v2/memories", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    const parsed = parseCloudInput(CreateMemoryRequestSchema, raw)
    // `space_id` in the body means the same as in paths and query strings: `default` is the caller's default Space.
    // Unresolved, it would be an id nobody has and return 404.
    const request = parsed.space_id === undefined ? parsed : { ...parsed, space_id: await querySpaceId(engine, auth, parsed.space_id) }
    const { memory, created } = await createMemory(engine, auth, commands, { request, idempotencyKey: context.req.header("idempotency-key") })
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    // The same statement already exists in this scope: return 200 with the existing memory.
    return context.json(maskedMemoryJson(memory, answerMasksSecrets(engine.env)), created ? 201 : 200)
  })

  app.patch("/v2/memories/:memory_id", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    const memoryId = memoryIdOf(context)
    requireWriteCapability(auth, memoryId)
    const request = parseCloudInput(UpdateMemoryRequestSchema, raw)
    const memory = await updateMemory(engine, auth, commands, { memoryId, request })
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(maskedMemoryJson(memory, answerMasksSecrets(engine.env)))
  })

  app.delete("/v2/memories/:memory_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    const memoryId = memoryIdOf(context)
    requireWriteCapability(auth, memoryId)
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["mode"])
    const mode = enumQuery(raw, "mode", FORGET_MODES) ?? "forget"
    const kind = memoryTargetOf(memoryId).kind
    // Neither a forget nor an erase of a distilled fact touches its source: the text remains and stays searchable. The
    // receipt lists the sources so the caller knows what to delete to remove the original words too. Sources are read
    // first, since provenance is unreadable afterwards. If they cannot be read (invisible, gone, or the memory is
    // already forgotten and is now being erased), the command below reports its own error.
    const sources = kind === "fact"
      ? await readMemoryProvenance(engine, auth, memoryId).then(
        ({ provenance }) => [...new Map(provenance.sources.map((source) => [source.entry_id, { entry_id: source.entry_id, version_id: source.version_id }])).values()],
        () => undefined,
      )
      : undefined
    // `forget` (the default) hides the memory and keeps it restorable; `erase` removes it for good. An account memory
    // has no reversible state: it is erased in both modes, and the default keeps the `forgotten` status clients written
    // before the two modes existed expect, with `restorable: false`.
    const receipt = mode === "erase" ? await eraseMemory(engine, auth, commands, memoryId)
      : kind === "account" ? { ...await eraseMemory(engine, auth, commands, memoryId), status: "forgotten" as const }
        : await forgetMemoryReversibly(engine, auth, commands, memoryId)
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(maskedMemoryJson(sources === undefined || sources.length === 0 ? receipt : { ...receipt, remaining_sources: sources }, answerMasksSecrets(engine.env)))
  })

  // Takes a forget back: the memory, and what was hidden with it, is read and retrieved again.
  app.post("/v2/memories/:memory_id/restore", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    const memoryId = memoryIdOf(context)
    requireWriteCapability(auth, memoryId)
    const receipt = await restoreMemory(engine, auth, commands, memoryId)
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(maskedMemoryJson(receipt, answerMasksSecrets(engine.env)))
  })

  app.post("/v2/memories/:memory_id/review", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "memory:confirm")
    const { decision } = parseCloudInput(ReviewMemoryRequestSchema, raw)
    const memory = await reviewMemory(engine, auth, commands, { memoryId: memoryIdOf(context), decision })
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(maskedMemoryJson(memory, answerMasksSecrets(engine.env)))
  })

  app.post("/v2/memories/:memory_id/correct", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "memory:confirm")
    const { text } = parseCloudInput(CorrectMemoryRequestSchema, raw)
    const memory = await correctMemory(engine, auth, commands, {
      memoryId: memoryIdOf(context), text, idempotencyKey: context.req.header("idempotency-key"),
    })
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(maskedMemoryJson(memory, answerMasksSecrets(engine.env)))
  })

  // Undoes a request to forget: the memories it retired come back and the request is withdrawn.
  app.post("/v2/forget-requests/:request_id/undo", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "memory:confirm")
    const requestId = parseCloudResourceId(context.req.param("request_id") ?? "", "request_id")
    const receipt = await undoForgetRequest(engine, auth, commands, requestId)
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(maskedMemoryJson(receipt, answerMasksSecrets(engine.env)))
  })

  app.post("/v2/memories/:memory_id/undo", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "memory:confirm")
    const receipt = await undoMemory(engine, auth, commands, memoryIdOf(context))
    await forgetAnswerReplays(engine.db, auth.tenant_id)
    return context.json(maskedMemoryJson(receipt, answerMasksSecrets(engine.env)))
  })
}

export function registerDeveloperMemoryRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  lanes: { readonly servesReads: boolean; readonly servesWrites: boolean },
  commands: EntryCommandContext,
  // With dreaming enabled, distilled facts in `GET /v2/memories` and `GET /v2/memories/{id}` carry `dormant`; otherwise
  // the response is unchanged.
  features: { readonly memoryDreaming: boolean; readonly memoryEvidence: boolean; readonly knowledgeMap?: boolean | undefined } = { memoryDreaming: false, memoryEvidence: false },
): void {
  if (lanes.servesReads) registerMemoryReads(app, engine, authServices, features)
  if (lanes.servesWrites) registerMemoryWrites(app, engine, authServices, commands)
}

/**
 * `?space_id=` of a memory list: a Space the caller cannot see is 404, as `/v2/retrieval/*` answers for `space_ids`
 * (`resolveCloudSpaceScope`; before, another tenant's Space listed as 200 with no memories).
 * Nonexistent and invisible are not told apart. `GET /v2/entries?space_id=` still answers 200 with an empty list for
 * such a Space.
 */
async function visibleQuerySpaceId(engine: Engine, auth: AuthContext, requested: string): Promise<string> {
  const spaceId = await querySpaceId(engine, auth, requested)
  const visible = await selectVisibleSpaceIds(engine.db, auth, [spaceId])
  if (!visible.includes(spaceId)) throw new EngineError("not_found", 404, "Space not found", "space_id")
  return spaceId
}
