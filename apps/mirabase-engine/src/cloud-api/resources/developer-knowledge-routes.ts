import { createHash } from "node:crypto"

import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { maskedMemoryJson, maskedMemoryMarkdown } from "../evidence-masking.js"
import type { Context, Hono } from "hono"

import { recordAccessEvent } from "../../access/access-events.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { ATTENTION_KINDS, parseKnowledgeItemId, type AttentionKind } from "../../knowledge/model.js"
import { renderKnowledgeIndex, INDEX_MAX_TOKENS } from "../../knowledge/index-render.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { assertDelegatedSpaces } from "../delegation-bounds.js"
import { developerSpaceId } from "../developer-default-space.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { aggregateKnowledgeTable, AggregateRequestSchema } from "../knowledge-aggregate.js"
import {
  MAP_DEFAULT_TOKENS, MAP_MAX_TOKENS, WINDOW_DEFAULT_CHARS, WINDOW_MAX_CHARS, cutKnowledgeMap, documentSpaceOf, listKnowledgeItems, readAttentionItem,
  readFactItem, readKnowledgeMap, readTableItem, withFactDetails, type FactGroup, type ItemsQuery, type KnowledgeItem, type KnowledgeMap,
  type MapView,
} from "../knowledge-view.js"
import { matchesEtag } from "./memory-file.js"
import { assertOnlyQuery, queryError, singleQuery, type RawQuery } from "./developer-page.js"
import { requireVisibleSpace } from "./developer-space-routes.js"
import { waitForDeveloperRetrievalLease, type CloudRetrievalLease } from "./retrieval-concurrency.js"
import { knowledgeSemanticItems } from "./knowledge-search.js"
import { fitItems, tokensOf } from "./knowledge-budget.js"

/**
 * The four reads of the knowledge layer (`MIRABASE_KNOWLEDGE_MAP`, spec feature `knowledge-map`): the map, items
 * (literal list or, with `query`, semantic search through the retrieval pipeline), an item by id (`view=evidence` for
 * the quotes), and a server-side table aggregate. No model call, no write except the access event. A console session
 * may read the map, the item list and an item, with the limits at `fromConsole`; the aggregate is key only. Reads in
 * `knowledge-view.ts`.
 */

export const ITEMS_DEFAULT_LIMIT = 5
export const ITEMS_MAX_LIMIT = 50
export const ITEMS_DEFAULT_TOKENS = 2000
export const ITEMS_MAX_TOKENS = 8000
export const GET_DEFAULT_TOKENS = 2000
export const GET_MAX_TOKENS = 8000

function integerQuery(raw: RawQuery, key: string, bounds: { readonly min: number; readonly max: number; readonly fallback: number }): number {
  const value = singleQuery(raw, key)
  if (value === undefined) return bounds.fallback
  const parsed = /^\d{1,5}$/u.test(value) ? Number(value) : Number.NaN
  if (!(parsed >= bounds.min && parsed <= bounds.max)) throw queryError(`${key} must be an integer from ${String(bounds.min)} to ${String(bounds.max)}`, key)
  return parsed
}

function choice<T extends string>(raw: RawQuery, key: string, values: readonly T[], fallback: T): T {
  const value = singleQuery(raw, key)
  if (value === undefined) return fallback
  const known = values.find((candidate) => candidate === value)
  if (known === undefined) throw queryError(`${key} must be one of ${values.join(", ")}`, key)
  return known
}

function textQuery(raw: RawQuery, key: string, max: number): string | undefined {
  const value = singleQuery(raw, key)
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed === "" || [...trimmed].length > max) throw queryError(`${key} must be 1 to ${String(max)} characters`, key)
  return trimmed
}

/**
 * The map within its token budget. Dropped in this order until it fits: tables, the descriptions of topics, folders,
 * topics, kinds. A map that
 * was cut carries the id of what is left (`cutKnowledgeMap`), so its `ETag` never answers 304 to a request for more.
 */
export function mapWithinBudget(map: KnowledgeMap, budget: number): KnowledgeMap & { readonly tokens: number } {
  let { sources, tables, topics } = map
  const cut = (): KnowledgeMap => sources === map.sources && tables === map.tables && topics === map.topics
    ? map : cutKnowledgeMap(map, { sources, tables, ...(topics === undefined ? {} : { topics }) })
  const fits = (): boolean => tokensOf(cut()) <= budget
  while (!fits() && tables.items.length > 0) tables = { ...tables, items: tables.items.slice(0, -1) }
  if (!fits() && topics?.items.some((topic) => topic.description !== undefined) === true) {
    topics = { ...topics, items: topics.items.map(({ description: _description, ...topic }) => topic) }
  }
  while (!fits() && sources.folders.length > 0) sources = { ...sources, folders: sources.folders.slice(0, -1) }
  while (!fits() && topics !== undefined && topics.items.length > 0) topics = { ...topics, items: topics.items.slice(0, -1) }
  if (!fits() && Object.keys(sources.kinds).length > 0) sources = { ...sources, kinds: {} }
  const fitted = cut()
  return { ...fitted, tokens: tokensOf(fitted) }
}

const ITEM_TYPES = ["fact", "table", "attention", ...ATTENTION_KINDS.map((kind) => `attention:${kind}` as const)] as const

function itemsQueryOf(raw: RawQuery): ItemsQuery {
  const type = choice(raw, "type", ITEM_TYPES, "fact")
  const [base, attention] = type.split(":") as ["fact" | "table" | "attention", AttentionKind | undefined]
  const figures = singleQuery(raw, "figures")
  if (figures !== undefined && figures !== "true" && figures !== "false") throw queryError("figures must be true or false", "figures")
  if (base !== "fact" && (figures !== undefined || singleQuery(raw, "kind") !== undefined)) throw queryError("figures and kind apply to type=fact", figures !== undefined ? "figures" : "kind")
  const q = textQuery(raw, "q", 200)
  const kind = textQuery(raw, "kind", 40)
  const topic = singleQuery(raw, "topic")
  if (topic !== undefined && base !== "fact") throw queryError("topic applies to type=fact", "topic")
  if (topic !== undefined && !/^kt_[A-Za-z0-9_-]{1,64}$/u.test(topic)) throw queryError("topic must be a topic id (kt_…)", "topic")
  return {
    type: base, ...(attention === undefined ? {} : { attention }), ...(q === undefined ? {} : { q }),
    ...(figures === "true" ? { figures: true } : {}), ...(kind === undefined ? {} : { kind }), ...(topic === undefined ? {} : { topic }),
    sort: choice(raw, "sort", ["sources", "recent"] as const, "sources"),
  }
}

/** Cursor: an offset bound to the query, so a cursor of another query is refused rather than misread. */
function queryDigest(spaceId: string, query: ItemsQuery): string {
  return createHash("sha256").update(JSON.stringify([spaceId, query])).digest("hex").slice(0, 12)
}

function offsetOf(cursor: string | undefined, digest: string): number {
  if (cursor === undefined) return 0
  const match = /^kc1\.(\d{1,5})\.([0-9a-f]{12})$/u.exec(cursor)
  if (match === null || match[2] !== digest) throw queryError("cursor does not belong to this query", "cursor")
  return Number(match[1])
}

function nextCursor(offset: number, digest: string): string {
  return `kc1.${String(offset)}.${digest}`
}

/**
 * Whether the request came in on a console session (`consoleSessionGate`). Four knowledge reads are open to a session
 * The map, the item list, an item, and the source dossier by id. Two limits apply to it here:
 * the item list refuses `query` (a retrieval, which a session runs only through the retrieval routes), and an item's
 * evidence carries no window of source text (`window` is forced to 0).
 */
function fromConsole(context: Context<CloudHonoEnv>): boolean {
  return context.get("consoleSession") !== undefined
}

/**
 * A retrieval slot for a read that covers a whole Space or a whole table. Under a console session the
 * map and the dossier take one, like the retrieval playground: the session's own bucket is wider than a plan's read
 * rate, and without a slot a script holding the cookie could keep many of these reads (four statements of up to
 * `KNOWLEDGE_STATEMENT_TIMEOUT_MS` each for the map) in flight at once and drain the shared connection pool. A key is
 * held to its plan's read rate and takes none here, as before. Returns undefined when no slot is taken.
 */
export async function sessionReadLease(context: Context<CloudHonoEnv>, engine: Engine, auth: AuthContext): Promise<CloudRetrievalLease | undefined> {
  if (context.get("consoleSession") === undefined) return undefined
  return waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
}

async function visibleSpace(context: Context<CloudHonoEnv>, engine: Engine, auth: AuthContext): Promise<string> {
  const spaceId = developerSpaceId(context)
  assertDelegatedSpaces(auth, [spaceId])
  await requireVisibleSpace(engine, auth, spaceId)
  return spaceId
}

/** The map of a Space for `/.mirabase/knowledge/INDEX.md` and `GET .../knowledge`: one read, one access event. */
export async function knowledgeMapFor(engine: Engine, auth: AuthContext, spaceId: string, view: MapView): Promise<KnowledgeMap> {
  const map = await readKnowledgeMap(engine, auth, spaceId, view)
  await recordAccessEvent(engine.db, auth, { action: "knowledge.map.read", resourceKind: "space", resourceId: spaceId, spaceId })
  return map
}

const MARKDOWN = "text/markdown; charset=utf-8"

/** `/.mirabase/knowledge/INDEX.md`. The caller (`developer-file-routes.ts`) checked the switch and the capability. */
export async function knowledgeIndexFileResponse(context: Context<CloudHonoEnv>, engine: Engine, auth: AuthContext, spaceId: string): Promise<Response> {
  const raw = context.req.queries()
  assertOnlyQuery(raw, context.req.method === "HEAD" ? ["path"] : ["path", "view"])
  const view = singleQuery(raw, "view")
  // 422 `validation_error`, not `view_not_available`, for the reason given at `profileFileResponse`.
  if (view !== undefined && view !== "raw") throw queryError("this file only has view=raw", "view")
  assertDelegatedSpaces(auth, [spaceId])
  await requireVisibleSpace(engine, auth, spaceId)
  const index = renderKnowledgeIndex(await knowledgeMapFor(engine, auth, spaceId, "compact"), INDEX_MAX_TOKENS)
  const headers = { etag: index.etag, "cache-control": "private, no-cache", "x-content-type-options": "nosniff" }
  if (matchesEtag(context.req.header("if-none-match"), index.etag)) return new Response(null, { status: 304, headers })
  const bytes = Buffer.from(maskedMemoryMarkdown(index.markdown, answerMasksSecrets(engine.env)), "utf8")
  return new Response(context.req.method === "HEAD" ? null : bytes, {
    headers: { ...headers, "content-type": MARKDOWN, "content-length": String(bytes.byteLength) },
  })
}

export function registerDeveloperKnowledgeRoutes(app: Hono<CloudHonoEnv>, engine: Engine, authServices: AuthServices): void {
  // Fact text, quotes and windows leave the process with credentials masked, as answers do (`maskedMemoryJson`).
  const masked = <T>(body: T): T => maskedMemoryJson(body, answerMasksSecrets(engine.env))
  app.get("/v2/spaces/:space_id/knowledge", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["view", "budget_tokens"])
    const view = choice(raw, "view", ["compact", "full"] as const, "compact")
    const budget = integerQuery(raw, "budget_tokens", { min: 1, max: MAP_MAX_TOKENS, fallback: MAP_DEFAULT_TOKENS })
    const spaceId = await visibleSpace(context, engine, auth)
    const lease = await sessionReadLease(context, engine, auth)
    let fitted: ReturnType<typeof mapWithinBudget>
    try {
      fitted = mapWithinBudget(await knowledgeMapFor(engine, auth, spaceId, view), budget)
    } finally {
      lease?.release()
    }
    const etag = `"${fitted.map_id}"`
    const headers = { etag, "cache-control": "private, no-cache" }
    if (matchesEtag(context.req.header("if-none-match"), etag)) return new Response(null, { status: 304, headers })
    return context.json(masked({
      ...fitted,
      ...(fitted.truncated ? { next: view === "compact" ? "GET this map with view=full and a larger budget_tokens, or list items" : "list items with GET /v2/spaces/{space_id}/knowledge/items" } : {}),
    }), 200, headers)
  })

  app.get("/v2/spaces/:space_id/knowledge/items", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["type", "q", "query", "figures", "kind", "topic", "sort", "cursor", "limit", "budget_tokens"])
    const limit = integerQuery(raw, "limit", { min: 1, max: ITEMS_MAX_LIMIT, fallback: ITEMS_DEFAULT_LIMIT })
    const budget = integerQuery(raw, "budget_tokens", { min: 1, max: ITEMS_MAX_TOKENS, fallback: ITEMS_DEFAULT_TOKENS })
    const semantic = textQuery(raw, "query", 2000)
    if (semantic !== undefined && fromConsole(context)) {
      throw new EngineError("api_key_required", 403, "searching knowledge items by meaning only accepts an API key; a console session lists them, with q for a literal match")
    }
    if (semantic !== undefined && singleQuery(raw, "q") !== undefined) throw queryError("q and query cannot both be given", "query")
    if (semantic !== undefined && singleQuery(raw, "topic") !== undefined) throw queryError("topic does not apply to query", "topic")
    const query = itemsQueryOf(raw)
    const spaceId = await visibleSpace(context, engine, auth)
    if (semantic !== undefined) {
      if (singleQuery(raw, "cursor") !== undefined) throw queryError("cursor does not apply to query", "cursor")
      if (singleQuery(raw, "sort") !== undefined) throw queryError("sort does not apply to query", "sort")
      // The retrieval pipeline of `POST /v2/retrieval/search`: the same slot, limits, trace and billing.
      const types = singleQuery(raw, "type") === undefined ? ["fact", "table", "passage"] as const
        : query.type === "attention" ? ["attention"] as const : [query.type]
      return knowledgeSemanticItems(context, engine, auth, { spaceId, query: semantic, types, limit, budget })
    }
    const digest = queryDigest(spaceId, query)
    const offset = offsetOf(singleQuery(raw, "cursor"), digest)
    const listed = await listKnowledgeItems(engine, auth, spaceId, query)
    const page = listed.items.slice(offset, offset + limit)
    const items: readonly KnowledgeItem[] = query.type === "fact"
      ? await withFactDetails(engine, auth, spaceId, page as readonly FactGroup[], { files: query.topic !== undefined })
      : page as readonly KnowledgeItem[]
    const fitted = fitItems(items, budget)
    const consumed = offset + (fitted.cut ? fitted.kept.length : page.length)
    await recordAccessEvent(engine.db, auth, { action: "knowledge.items.read", resourceKind: "space", resourceId: spaceId, spaceId })
    return context.json(masked({
      data: fitted.kept,
      ...(consumed < listed.items.length ? { next_cursor: nextCursor(consumed, digest) } : {}),
      truncated: fitted.cut, tokens: fitted.tokens,
      ...(listed.capped ? { capped: true } : {}),
    }))
  })

  app.get("/v2/knowledge/items/:item_id", async (context) => {
    const auth = await authenticateCloudRequest(context, authServices)
    requireCapability(auth, "knowledge:read")
    const raw = context.req.queries()
    assertOnlyQuery(raw, ["view", "window", "budget_tokens"])
    const view = choice(raw, "view", ["summary", "evidence"] as const, "summary")
    // A console session gets the quote and its place, never the text around it: source text stays key only.
    const window = fromConsole(context) ? 0 : integerQuery(raw, "window", { min: 0, max: WINDOW_MAX_CHARS, fallback: WINDOW_DEFAULT_CHARS })
    const budget = integerQuery(raw, "budget_tokens", { min: 1, max: GET_MAX_TOKENS, fallback: GET_DEFAULT_TOKENS })
    const id = parseKnowledgeItemId(parseCloudResourceId(context.req.param("item_id") ?? "", "item_id"))
    if (id === undefined) throw new EngineError("not_found", 404, "Knowledge item not found", "item_id")
    if (id.type !== "fact" && (singleQuery(raw, "view") !== undefined || singleQuery(raw, "window") !== undefined)) {
      throw queryError("view and window apply to fact items", singleQuery(raw, "view") !== undefined ? "view" : "window")
    }
    switch (id.type) {
      case "fact": {
        // Evidence locates every quote in its cited version: a computation over stored text, so it holds one retrieval
        // slot like the table aggregate. The summary view reads rows only and takes none.
        const lease = view === "evidence"
          ? await waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
          : undefined
        try {
          const { item, spaceId } = await readFactItem(engine, auth, id.memoryId, { view, window })
          assertDelegatedSpaces(auth, [spaceId])
          await recordAccessEvent(engine.db, auth, { action: "knowledge.item.read", resourceKind: "memory", resourceId: id.memoryId, spaceId })
          if (item.evidence === undefined) return context.json(masked({ ...item, truncated: false, tokens: tokensOf(item) }))
          const { evidence, ...rest } = item
          const fitted = fitItems(evidence, Math.max(1, budget - tokensOf(rest)))
          return context.json(masked({ ...rest, evidence: fitted.kept, truncated: fitted.cut, tokens: tokensOf(rest) + fitted.tokens }))
        } finally {
          lease?.release()
        }
      }
      case "table": {
        const spaceId = await documentSpaceOf(engine, auth, id.entryId)
        assertDelegatedSpaces(auth, [spaceId])
        // The column profile reads the whole stored table, the computation of the aggregate: one retrieval slot, for a
        // key as for a session.
        const lease = await waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
        try {
          const table = await readTableItem(engine, auth, spaceId, id.entryId, id.sheet)
          const profiled = await aggregateKnowledgeTable(engine, auth, { spaceId, entryId: id.entryId, profileOnly: true, request: { sheet: table.sheet ?? id.sheet } })
          await recordAccessEvent(engine.db, auth, { action: "knowledge.item.read", resourceKind: "entry", resourceId: id.entryId, spaceId })
          const item = { ...table, ...(profiled.kind === "profile" ? { column_types: profiled.columns } : {}) }
          return context.json({ ...item, truncated: false, tokens: tokensOf(item) })
        } finally {
          lease.release()
        }
      }
      case "attention": {
        const spaceId = await documentSpaceOf(engine, auth, id.entryId)
        assertDelegatedSpaces(auth, [spaceId])
        const item = await readAttentionItem(engine, auth, spaceId, id.kind, id.entryId)
        await recordAccessEvent(engine.db, auth, { action: "knowledge.item.read", resourceKind: "entry", resourceId: id.entryId, spaceId })
        return context.json({ ...item, truncated: false, tokens: tokensOf(item) })
      }
    }
  })

  app.post("/v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    const input = parseCloudInput(AggregateRequestSchema, raw)
    const spaceId = await visibleSpace(context, engine, auth)
    const entryId = parseCloudResourceId(context.req.param("entry_id") ?? "", "entry_id")
    // A server computation over a whole table: one retrieval slot, like the memory graph walk.
    const lease = await waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
    try {
      const result = await aggregateKnowledgeTable(engine, auth, { spaceId, entryId, request: input })
      await recordAccessEvent(engine.db, auth, { action: "knowledge.table.aggregate", resourceKind: "entry", resourceId: entryId, spaceId })
      if (result.kind !== "computed") throw new EngineError("not_found", 404, "Knowledge item not found", "entry_id")
      return context.json(result.body)
    } finally {
      lease.release()
    }
  })
}

