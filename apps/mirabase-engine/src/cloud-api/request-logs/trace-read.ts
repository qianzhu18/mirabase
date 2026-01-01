import type { Queryable } from "../../db/db-contract.js"
import { utcTimestampText } from "../../lifecycle/llm-usage-events.js"

/**
 * `GET /v2/retrieval/traces/{trace_id}`: the row a retrieval left in `recall_traces`, reduced to what the caller can
 * use.
 *
 * Only curated fields are returned: request kind, time, caller, hit entries, branch and funnel counts, stage durations
 * and the routing decision of context. The policy snapshot and model names in the trace are never returned. The query
 * text exists only in search traces, and only until the retention sweep clears it (`request-logs/trace-retention.ts`);
 * context and answer traces do not store it.
 *
 * Stage durations (`stages[].duration_ms`) are returned only to managers (`stageTimings`): an `embed` of 0 reveals that
 * the query's embedding was cached, and the length of `authorize` follows the number of candidates re-checked for
 * authorization. Other callers get the status of each stage and the total duration.
 *
 * Branch counts (`candidates`) and the fused count (`fused_count`) are returned only for stamped rows
 * (`retrieval.counts`). Unstamped rows counted candidates before authorization, so a member with a read root could
 * learn how many candidates outside it matched a term. Those rows omit the two fields (optional in the specification)
 * and return the rest: `ranked_count` and `final_count` have always been counted after authorization.
 */
/**
 * Value of `retrieval.counts`: the branch counts and the fused count of this row include only candidates the caller
 * could read. Written by `traceCountsStamp` in `retrieval-trace.ts`.
 */
export const TRACE_COUNTS_READABLE = "readable"

type TraceRow = {
  readonly id: string
  readonly mode: string
  readonly question: string
  readonly principal_id: string | null
  readonly key_id: string | null
  readonly client: string | null
  readonly client_name: string | null
  readonly client_version: string | null
  readonly final_count: number | null
  readonly citations: unknown
  readonly retrieval: unknown
  readonly created_text: string
}

const STAGE_NAMES: Readonly<Record<string, string>> = {
  fts: "lexical", vector: "dense", entry_vector: "dense_document", facts: "memory", relations: "relation",
}

type Json = Readonly<Record<string, unknown>>

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

function pick<T extends Record<string, unknown>>(fields: T): Partial<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Partial<T>
}

export async function readRetrievalTrace(db: Queryable, tenantId: string, traceId: string, options: { readonly stageTimings: boolean }) {
  const row = (await db.query<TraceRow>(
    `SELECT id, mode, question, principal_id, key_id, client, client_name, client_version, final_count, citations, retrieval, ${utcTimestampText("created_at")} AS created_text
       FROM recall_traces WHERE tenant = $1 AND id = $2`,
    [tenantId, traceId],
  )).rows[0]
  if (row === undefined) return undefined
  const retrieval = isRecord(row.retrieval) ? row.retrieval : {}
  const kind = row.mode === "retrieve" ? "search" : row.mode === "context" && retrieval["answer"] !== true ? "context" : "answer"
  const citations = (Array.isArray(row.citations) ? row.citations : []).flatMap((item: unknown) => {
    if (!isRecord(item)) return []
    const entryId = str(item["entry_id"])
    const versionId = str(item["version_id"])
    if (entryId === undefined || versionId === undefined) return []
    return [{ entry_id: entryId, version_id: versionId, ...pick({ citation_id: str(item["citation_id"]), source: str(item["source"]) }) }]
  })
  const stages = Array.isArray(retrieval["stages"]) ? retrieval["stages"].flatMap((stage: unknown) => {
    if (!isRecord(stage)) return []
    const name = str(stage["stage"])
    const status = str(stage["status"])
    if (name === undefined || status === undefined) return []
    const duration = options.stageTimings ? num(stage["duration_ms"]) : undefined
    return [{ stage: STAGE_NAMES[name] ?? name, status, ...pick({ duration_ms: duration === undefined ? undefined : Math.round(duration) }) }]
  }) : undefined
  const sources = Array.isArray(retrieval["sources"]) ? retrieval["sources"].flatMap((source: unknown) => {
    if (!isRecord(source) || str(source["source"]) === undefined) return []
    return [{
      source: str(source["source"])!,
      ...pick({ budget: num(source["budget"]), used: num(source["used"]), picked: num(source["picked"]), omitted: num(source["omitted"]), why: str(source["why"]) }),
    }]
  }) : undefined
  const readableCounts = retrieval["counts"] === TRACE_COUNTS_READABLE
  const candidates = kind === "search" && readableCounts ? pick({
    lexical: num(retrieval["fts_count"]), dense: num(retrieval["vector_count"]), dense_document: num(retrieval["entry_vector_count"]),
    memory: num(retrieval["fact_projection_count"]), relation: num(retrieval["episode_relation_projection_count"]),
  }) : undefined
  const rules = Array.isArray(retrieval["rules_fired"]) ? retrieval["rules_fired"].filter((rule): rule is string => typeof rule === "string") : undefined
  return {
    id: row.id,
    kind,
    created_at: row.created_text,
    ...(row.principal_id === null ? {} : { principal_id: row.principal_id }),
    // Who ran it (recorded since migration 0140; older traces have none of the four).
    ...pick({
      key_id: row.key_id ?? undefined, client: row.client ?? undefined,
      client_name: row.client_name ?? undefined, client_version: row.client_version ?? undefined,
    }),
    ...(kind === "search" && row.question !== "" ? { query: row.question } : {}),
    citations,
    summary: pick({
      candidates,
      fused_count: readableCounts ? num(retrieval["fused_count"]) : undefined,
      ranked_count: num(retrieval["ranked_count"]),
      final_count: row.final_count ?? num(retrieval["final_count"]),
      rerank_applied: typeof retrieval["rerank_applied"] === "boolean" ? retrieval["rerank_applied"] : undefined,
      partial: typeof retrieval["partial"] === "boolean" ? retrieval["partial"] : undefined,
      duration_ms: num(retrieval["duration_ms"]),
      stages,
      purpose: str(retrieval["purpose"]),
      tier: str(retrieval["tier"]),
      rules_fired: rules,
      sources,
      tokens_used: num(retrieval["tokens_used"]),
      budget_tokens: num(retrieval["budget_tokens"]),
    }),
  }
}
