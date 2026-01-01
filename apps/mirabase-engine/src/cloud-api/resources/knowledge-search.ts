import type { Context } from "hono"

import { answerMasksSecrets } from "../../memory/capability-switches.js"
import { maskedMemoryJson } from "../evidence-masking.js"
import { recordAccessEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { parseCloudInput, type CloudHonoEnv } from "../http.js"
import { listKnowledgeItems, readKnowledgeTables, withFactDetails, type FactGroup, type KnowledgeItem } from "../knowledge-view.js"
import { noteRequestTrace } from "../request-logs/middleware.js"
import { billableReadRetryKey, chargeAndReport } from "../request-charge.js"
import { DeveloperSearchRequestSchema, DeveloperSearchResponseSchema } from "./developer-retrieval-contract.js"
import { runSearch } from "./developer-retrieval-routes.js"
import { waitForDeveloperRetrievalLease } from "./retrieval-concurrency.js"
import { fitItems } from "./knowledge-budget.js"

/**
 * `GET /v2/spaces/{s}/knowledge/items?query=`: semantic search over knowledge items. There is no second retrieval path:
 * this is one run of the `POST /v2/retrieval/search` pipeline (`runSearch`: the same candidates, authorization recheck,
 * trace, retrieval slot, limits and billing as a search), with the memories behind the passages read alongside. The
 * hits are then mapped back to knowledge items in retrieval order: a document fact the passage carries (only facts the
 * map lists: document origin, project cell, through `visibleFactRowsSql`), the table of a hit on a table, and for any
 * other hit the passage itself (`type: "passage"`).
 */

export type PassageItem = {
  readonly id: string
  readonly type: "passage"
  readonly entry_id: string
  readonly version_id: string
  readonly path?: string
  readonly url?: string
  readonly text: string
  readonly citation_id: string
}

type SearchItem = KnowledgeItem | PassageItem

const SEARCH_LIMIT = 20

export async function knowledgeSemanticItems(
  context: Context<CloudHonoEnv>, engine: Engine, auth: AuthContext,
  input: { readonly spaceId: string; readonly query: string; readonly types: readonly SearchItem["type"][]; readonly limit: number; readonly budget: number },
): Promise<Response> {
  if (input.types.includes("attention")) throw new EngineError("validation_error", 422, "query does not apply to type=attention", "type")
  const raw = { query: input.query, space_ids: [input.spaceId], limit: Math.min(SEARCH_LIMIT, Math.max(input.limit * 2, 10)) }
  const search = parseCloudInput(DeveloperSearchRequestSchema, raw)
  const retryKey = billableReadRetryKey(context, auth, "search", raw)
  const lease = await waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
  let found: ReturnType<typeof DeveloperSearchResponseSchema.parse>
  try {
    const { response } = await runSearch({
      engine: scopeEngine(engine, auth), auth, input: search, path: undefined, lease, startedAtMs: Date.now(),
      signal: context.req.raw.signal, memoriesAlongside: true,
    })
    found = DeveloperSearchResponseSchema.parse(response)
  } catch (error) {
    if (context.req.raw.signal.aborted) throw new EngineError("request_aborted", 499, "client closed the request before the search finished")
    throw error
  } finally {
    lease.release()
  }
  noteRequestTrace(context, found.trace_id)

  const memories = found.memories ?? []
  const wantFacts = input.types.includes("fact") && memories.length > 0
  const hitEntries = [...new Set(found.data.map((hit) => hit.entry_id))]
  const [listed, tables] = await Promise.all([
    wantFacts ? listKnowledgeItems(engine, auth, input.spaceId, { type: "fact", sort: "sources" }) : undefined,
    input.types.includes("table") || input.types.includes("passage") ? readKnowledgeTables(engine, auth, input.spaceId, hitEntries) : [],
  ])
  const groupOf = new Map<string, FactGroup>()
  for (const group of (listed?.items ?? []) as readonly FactGroup[]) for (const member of group.member_ids) groupOf.set(member, group)
  const tablesOf = new Map<string, KnowledgeItem[]>()
  for (const table of tables) tablesOf.set(table.entry_id, [...(tablesOf.get(table.entry_id) ?? []), table])

  // Retrieval order: for each hit, the facts it carries, then its table, else the passage.
  const groups: FactGroup[] = []
  const order: ({ readonly fact: string } | { readonly item: SearchItem })[] = []
  const seen = new Set<string>()
  const pushFact = (memoryId: string): boolean => {
    const group = groupOf.get(memoryId)
    if (group === undefined || seen.has(group.id)) return group !== undefined
    seen.add(group.id)
    groups.push(group)
    order.push({ fact: group.id })
    return true
  }
  for (const hit of found.data) {
    const carried = wantFacts ? memories.filter((memory) => memory.entry_id === hit.entry_id).map((memory) => pushFact(memory.id)).some(Boolean) : false
    const table = tablesOf.get(hit.entry_id)
    if (table !== undefined) {
      if (input.types.includes("table")) for (const item of table) if (!seen.has(item.id)) { seen.add(item.id); order.push({ item }) }
      continue
    }
    if (carried || !input.types.includes("passage")) continue
    const id = `passage:${hit.citation_id}`
    if (seen.has(id)) continue
    seen.add(id)
    order.push({ item: {
      id, type: "passage", entry_id: hit.entry_id, version_id: hit.version_id, ...(hit.path === undefined ? {} : { path: hit.path }),
      ...(hit.url === undefined ? {} : { url: hit.url }), text: hit.text, citation_id: hit.citation_id,
    } })
  }
  if (wantFacts) for (const memory of memories) pushFact(memory.id)

  const facts = new Map((await withFactDetails(engine, auth, input.spaceId, groups)).map((item) => [item.memory_id, item]))
  const items = order.flatMap((slot): SearchItem[] => {
    if ("item" in slot) return [slot.item]
    const fact = facts.get(slot.fact)
    return fact === undefined ? [] : [fact]
  }).slice(0, input.limit)
  const fitted = fitItems(items, input.budget)
  await recordAccessEvent(engine.db, auth, { action: "knowledge.items.read", resourceKind: "space", resourceId: input.spaceId, spaceId: input.spaceId })
  context.set("billableRequest", "search")
  const usage = await chargeAndReport(context, "search", { retryKey })
  // Fact items carry memory text: credentials masked as in answers. Passages are file text, as in `POST /v2/retrieval/search`.
  const mask = answerMasksSecrets(engine.env)
  return context.json({
    data: fitted.kept.map((item) => item.type === "fact" ? maskedMemoryJson(item, mask) : item), truncated: fitted.cut, tokens: fitted.tokens, trace_id: found.trace_id,
    ...(found.partial === true ? { partial: true } : {}),
    ...(usage === undefined ? {} : { usage }),
  })
}
