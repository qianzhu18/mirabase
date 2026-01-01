import type { Engine } from "../../engine.js"
import type { PreviewLimit } from "../../recall/preview-limits.js"
import { contentDigest, log } from "../../observability/logger.js"
import { rehydrateAuthorizedRecallCandidates, type RecallAuthorityBoundary } from "../../recall/recall-authority.js"
import { mayRecallAccountMemory } from "../../recall/account-memory-scope.js"
import { agentGrantBoundary } from "../../entries/agent-memory-policy.js"
import type { AccountMemoryContext } from "../../recall/account-memory-scope.js"
import { buildEvidenceLedger, parseQueryIntent, selectAnswerHits, type EvidenceLedger } from "../../recall/evidence-ledger.js"
import { createRecallStageTimings, resolveRecallPolicy, type RecallPolicy, type RecallSelectionFunnel, type RecallStageObservation } from "@mirabase/retrieval-policy"
import { observeRecallStageSync } from "../../recall/recall-stage-timing.js"
import type { ContextReadSelection } from "../../recall/context-scope.js"
import { evidenceSelection, recentEvidenceCandidates, type EvidenceRead } from "../../recall/evidence-read.js"
import type { CandidateFilter } from "../../recall/recall-scope.js"
import { selectAuthorizedRecallHits, toCandidateRef } from "../../recall/recall-selection.js"
import type { AuthContext } from "../../access/auth/index.js"
import { spaceAccessMode } from "../../access/space-access.js"
import {
  DEFAULT_LOCATOR_TYPES,
  RECALL_DEFAULT_TOP_K,
  type AnswerRequest,
  type RecallEvidence,
  type RecallRequest,
} from "../../contracts/recall-contract.js"
import { createRecallEvidenceProjection } from "./recall-evidence.js"
import { tableEvidenceProjections } from "../../recall/table-evidence.js"
import type { RecencyIntent } from "../../recall/answer-dates.js"
import { loadRecentEntryCandidates, RECENT_ENTRY_PINS } from "./answer-recent-entries.js"
import type { CloudEvidenceAttribution } from "./answer-evidence.js"
import {
  buildCloudRetrievalFilter,
  collectCloudCandidates,
} from "../../recall/retrieval-candidates.js"
import {
  RETRIEVAL_DEADLINE_EXCEEDED,
  retrievalDeadlineError,
  runBeforeRetrievalDeadline,
} from "../../recall/retrieval-deadline.js"
import type { CloudOperationLease } from "./retrieval-concurrency.js"
import type { ExplainRecorder } from "../../recall/retrieval-explain.js"
import type { CandidateAuthority } from "../../recall/candidate-authority.js"
import { capPerEntry, knobsRerank, knobsSemantic, type RetrievalKnobs } from "../../recall/retrieval-profiles.js"
import type { ChunkHit } from "../../recall/chunk-hit.js"

const MIN_RERANK_BUDGET_MS = 500
/** Maximum low-confidence evidence items the answer path keeps when the floor filters out everything. */
export const ANSWER_FLOOR_FALLBACK = 2

type SharedRetrievalInput = Pick<RecallRequest | AnswerRequest, "query" | "profile" | "memory_context" | "scope" | "filters" | "top_k" | "locator_types">

export type CloudRetrievalOutcome = {
  readonly traceId: string
  readonly query: string
  readonly results: readonly RecallEvidence[]
  /**
   * Attribution tags (`event_tags`) per result, keyed by `chunk_id`. In-process only: the answer path uses them to tell
   * the model which evidence the user wrote (`toAnswerContexts`). Not on the wire.
   */
  readonly attributions: ReadonlyMap<string, CloudEvidenceAttribution>
  /**
   * Low-confidence evidence (`chunk_id`) kept by the answer path when the floor filters out everything. In-process
   * only.
   */
  readonly lowConfidence: ReadonlySet<string>
  /**
   * Results that still carry a fact projection after authorized hydration: `chunk_id` to distilled fact id. In-process
   * only, not on the wire: the `/v2` exit uses it to record served facts when dreaming is on. `/v1` does not read it
   * and nothing is written to the database here.
   */
  readonly factIds: ReadonlyMap<string, string>
  readonly partial: boolean
  /** `rerankApplied` from `selectAuthorizedRecallHits`, passed through for traces and logs. */
  readonly rerankApplied: boolean
  readonly policy: RecallPolicy
  readonly evidenceLedger?: EvidenceLedger
  /** Private anchors considered by the ledger; persistence must fence their lifecycle too. */
  readonly accountMemory?: { readonly entryIds: readonly string[]; readonly context?: AccountMemoryContext }
  readonly metrics: {
    readonly selectionFunnel: RecallSelectionFunnel
    readonly stages: readonly RecallStageObservation[]
    readonly vectorCount: number
    readonly entryVectorCount: number
    readonly ftsCount: number
    readonly factProjectionCount: number
    readonly relationProjectionCount: number
    readonly fusedCount: number
    readonly rankedCount: number
    readonly topK: number
    readonly libraryCount: number
    readonly sourceTypes: readonly string[]
    readonly languages: readonly string[]
    readonly embedder: string
    readonly reranker: string
    readonly candidatesDegraded: boolean
    readonly rerankSkipped: boolean
    readonly deadlineMs: number
    readonly durationMs: number
  }
}

export async function runCloudRetrieval(options: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly input: SharedRetrievalInput
  readonly libraryIds: readonly string[]
  readonly deadlineMs: number
  readonly deadlineAtMs: number
  readonly lease: CloudOperationLease
  readonly startedAtMs: number
  readonly traceId: string
  readonly signal?: AbortSignal
  /**
   * Answer path: only strong lexical hits bypass the floor and other chunks of the same entry pass with a relevant
   * chunk (`floorPolicy: "answer"`). When the floor filters out every reranked result, the top `ANSWER_FLOOR_FALLBACK`
   * low-confidence evidence items are kept for the model to judge. Retrieval endpoints do not pass it.
   */
  readonly purpose?: "answer"
  readonly previewLimits?: readonly PreviewLimit[]
  /** The image-question exception looks only at the current question, not the retrieval query with history. */
  readonly answerQuestion?: string
  /**
   * Answer path: when the question is about entries saved just now or in some period, candidates are added by save time
   * (`answer-recent-entries.ts`). They bypass the floor only when `recency.bypassFloor` is set (a reference or a bare
   * listing); a question that names a topic goes through the floor as usual.
   */
  readonly recency?: RecencyIntent
  /**
   * Developer API `path` and `filter` narrowing: intersected with the Space, and candidates and the authoritative
   * re-check use the same descriptor. `/v1` does not pass it.
   */
  readonly subtree?: Pick<CandidateFilter, "pathAncestors" | "readRootScope" | "labels" | "sourceTypes" | "entryTimeFrom" | "entryTimeTo" | "labelExpression">
  /**
   * Developer API `include: ["memory"]`: adds memories to candidates and the authoritative re-check. `/v1` does not
   * pass it.
   */
  readonly contextSelection?: ContextReadSelection
  /**
   * Evidence read path of the developer API (`MIRABASE_MEMORY_EVIDENCE`): fair pool, content-word lexical search, time
   * window and recent candidates. `/v1` does not pass it.
   */
  readonly evidence?: EvidenceRead
  /**
   * Caches the query embedding and shares in-flight requests (same option as in `collectCloudCandidates`). Passed by
   * developer API search only.
   */
  readonly sharedQueryEmbedding?: { readonly partition: string }
  /**
   * Developer API `explain: true`: records candidates, rerank, floor and boosts; see `recall/retrieval-explain.ts`.
   * Nothing runs when omitted.
   */
  readonly explain?: ExplainRecorder
  /**
   * Developer API caller controls and retrieval profile (`recall/retrieval-profiles.ts`). Omitted (`/v1`) or empty
   * changes nothing. `tier: "fast"` skips embedding and rerank; `deep` doubles the candidate and rerank pools; `rerank:
   * false` skips rerank; `min_score` replaces the floor and also drops results whose rerank score is below it;
   * `max_per_entry` is a hard cap per entry.
   */
  readonly knobs?: RetrievalKnobs
  /**
   * Developer API: branch counts, fused counts and funnel candidate counts in the trace include only candidates that
   * passed the authorization re-check. Candidates are fetched by tenant and Space before authorization and include
   * chunks outside the read root and other principals' private memories. Traces can be read back (`GET
   * /v2/retrieval/traces/{id}`), so the stored trace holds only what the caller can read. `/v1` does not pass it.
   */
  readonly readableCounts?: true
  /**
   * Developer API: authorization pushed down into the SQL candidate branches (`recall/candidate-authority.ts`). `/v1`
   * does not pass it.
   */
  readonly candidateAuthority?: CandidateAuthority
}): Promise<CloudRetrievalOutcome> {
  const { engine, auth, input, libraryIds, deadlineMs, deadlineAtMs, lease, startedAtMs, traceId, signal } = options
  signal?.throwIfAborted()
  const remaining = (): number => deadlineAtMs - Date.now()
  // The wire default is part of the public contract; do not read `MIRABASE_TOP_K`, which can drift.
  const topK = input.top_k ?? RECALL_DEFAULT_TOP_K
  // Cloud knowledge keeps its existing projection rules; the source-profiles switch applies to the direct path only.
  const plan = widenedPolicy(resolveRecallPolicy({ topK, profile: input.profile }, engine.env), options.knobs)
  const knobs = options.knobs
  const semantic = knobsSemantic(knobs)
  const filter: CandidateFilter = {
    ...buildCloudRetrievalFilter(auth, libraryIds, input.filters, input.scope?.entry_ids),
    ...options.subtree,
  }
  const contextSelection = options.contextSelection === undefined ? {} : { contextSelection: options.contextSelection }
  const accountMemory = mayRecallAccountMemory(auth, input.profile)
    ? { principalId: auth.principal_id, ...(input.memory_context === undefined ? {} : { context: input.memory_context }) }
    : undefined

  log.info("cloud_retrieval.started", {
    recall_trace_id: traceId,
    query_chars: input.query.length,
    query_sha8: contentDigest(input.query),
    library_count: libraryIds.length,
    top_k: topK,
    deadline_ms: deadlineMs,
  })

  const stageTimings = createRecallStageTimings(() => performance.now())
  const cancellation = signal === undefined ? {} : { signal }
  const recency = options.recency
  const gathered = await runBeforeRetrievalDeadline({
    deadlineAtMs,
    work: () => Promise.all([
      collectCloudCandidates({
        engine,
        traceId,
        query: input.query,
        filter,
        policy: plan,
        ...(options.previewLimits === undefined ? {} : { previewLimits: options.previewLimits }),
        ...(accountMemory === undefined ? {} : { accountMemory }),
        ...contextSelection,
        ...(options.evidence === undefined ? {} : { evidence: options.evidence.candidates }),
        ...(options.sharedQueryEmbedding === undefined ? {} : { sharedQueryEmbedding: options.sharedQueryEmbedding }),
        ...(options.explain === undefined ? {} : { explain: options.explain }),
        ...(semantic ? {} : { semantic: false as const }),
        ...(options.candidateAuthority === undefined ? {} : { authority: options.candidateAuthority }),
        timings: stageTimings,
        ...cancellation,
      }),
      recency === undefined
        ? Promise.resolve([])
        : loadRecentEntryCandidates(engine, filter, recency, Math.min(RECENT_ENTRY_PINS, topK)),
      recentEvidenceCandidates({ engine, evidence: options.evidence, filter, rerankPool: plan.rerankPool, traceId, ...cancellation }),
    ]),
    onDetached: (settled) => lease.holdUntil(settled),
    ...cancellation,
  })
  if (gathered === RETRIEVAL_DEADLINE_EXCEEDED) throw retrievalDeadlineError()
  const [candidates, pinned, recent] = gathered
  options.explain?.branch("recent", recent)

  const boundary: RecallAuthorityBoundary = {
    ...(options.previewLimits === undefined ? {} : { previewLimits: options.previewLimits }),
    durableFilter: filter,
    // The initial Space set only bounds the scope; each text hydration re-checks the live ACL in the same SQL
    // statement.
    spacePrincipalId: auth.principal_id,
    ...agentGrantBoundary(auth),
    spaceAccessMode: spaceAccessMode(auth),
    ...(accountMemory === undefined ? {} : {
      accountMemoryPrincipalId: accountMemory.principalId,
      ...(accountMemory.context === undefined ? {} : { accountMemoryContext: accountMemory.context }),
    }),
    footprintScope: undefined,
    footprintCandidates: new Map(),
    ...(options.contextSelection === undefined ? {} : { context: options.contextSelection }),
  }
  const rerankSkipped = remaining() < MIN_RERANK_BUDGET_MS
  const rerankOff = !knobsRerank(knobs)
  const selection = await runBeforeRetrievalDeadline({
    deadlineAtMs,
    work: () => selectAuthorizedRecallHits({
      engine,
      stageTimings,
      ...(rerankSkipped ? { skipRerank: "budget" } as const : rerankOff ? { skipRerank: "caller" } as const : {}),
      traceId,
      query: input.query,
      ...evidenceSelection(options.evidence, candidates.hits, recent),
      ...(options.answerQuestion === undefined ? {} : { answerQuestion: options.answerQuestion }),
      boundary,
      rerankPool: plan.rerankPool,
      rerankTopN: (poolSize) =>
        Math.min(plan.rerankTopN, poolSize),
      rerankMinScore: knobs?.minScore ?? plan.rerankMinScore ?? undefined,
      topK,
      maxChunksPerEntry: knobs?.maxPerEntry ?? plan.maxChunksPerEntry,
      ...(options.purpose === "answer" ? { floorPolicy: "answer", floorFallback: ANSWER_FLOOR_FALLBACK } as const : {}),
      ...(pinned.length === 0 ? {} : { pinned, pinnedBypassFloor: recency?.bypassFloor === true }),
      ...(options.explain === undefined ? {} : { explain: options.explain }),
      // Same condition as `readableCounts`: only the developer API recomputes scores and order over readable chunks.
      ...(options.readableCounts === true ? { readableFusion: candidates.fusionBranches } : {}),
      ...cancellation,
    }),
    onDetached: (settled) => lease.holdUntil(settled),
    ...cancellation,
  })
  if (selection === RETRIEVAL_DEADLINE_EXCEEDED) throw retrievalDeadlineError()

  // Account memories share the existing qualification policy. A ledger
  // failure fails closed; unqualified claims never reach a model or the wire.
  const evidenceLedger = accountMemory === undefined ? undefined
    : await runBeforeRetrievalDeadline({
      deadlineAtMs,
      work: () => buildEvidenceLedger(engine.db, engine.tenant, parseQueryIntent(input.query), selection.hits),
      onDetached: (settled) => lease.holdUntil(settled),
      ...cancellation,
    })
  if (evidenceLedger === RETRIEVAL_DEADLINE_EXCEEDED) throw retrievalDeadlineError()
  const qualified = evidenceLedger === undefined ? selection.hits : selectAnswerHits(selection.hits, evidenceLedger, true).hits
  // Ledger construction is another asynchronous window. Recheck live account
  // status/validity/sources after it, before exposing any memory text.
  const refreshed = accountMemory === undefined ? qualified : await runBeforeRetrievalDeadline({
    deadlineAtMs,
    work: () => rehydrateAuthorizedRecallCandidates(engine, qualified.map((hit) => ({
      chunkId: hit.chunk_id, entryId: hit.entry_id, score: hit.score,
      ...(hit.projection === undefined ? {} : { projection: hit.projection }),
      ...(hit.sourceQuotes === undefined ? {} : { sourceQuotes: hit.sourceQuotes }),
    })), boundary),
    onDetached: (settled) => lease.holdUntil(settled),
    ...cancellation,
  })
  if (refreshed === RETRIEVAL_DEADLINE_EXCEEDED) throw retrievalDeadlineError()
  const belowFloor = new Set(qualified.filter((hit) => hit.belowFloor === true).map((hit) => hit.chunk_id))
  let hits = applyHitKnobs(refreshed.map((hit) => belowFloor.has(hit.chunk_id) ? { ...hit, belowFloor: true as const } : hit), knobs, selection.rerankApplied)

  // Only declared locator types are emitted; the default is heading only. Merged cells can extend past the visible
  // prefix, so previews project only re-checked chunk text.
  const tables = options.previewLimits === undefined
    ? await runBeforeRetrievalDeadline({ deadlineAtMs, work: () => tableEvidenceProjections(engine, auth, input.query, hits), onDetached: (settled) => lease.holdUntil(settled), ...cancellation })
    : new Map()
  if (tables === RETRIEVAL_DEADLINE_EXCEEDED) throw retrievalDeadlineError()
  // A grid read creates an asynchronous gap for every hit, including non-table
  // memories. Recheck the entire response after the last sidecar read.
  if (tables.size > 0) {
    const current = await runBeforeRetrievalDeadline({ deadlineAtMs,
      work: () => rehydrateAuthorizedRecallCandidates(engine, hits.map(toCandidateRef), boundary),
      onDetached: settled => lease.holdUntil(settled), ...cancellation })
    if (current === RETRIEVAL_DEADLINE_EXCEEDED) throw retrievalDeadlineError()
    hits = current.map(hit => belowFloor.has(hit.chunk_id) ? { ...hit, belowFloor: true as const } : hit)
  }
  const results = observeRecallStageSync(stageTimings, "project", () => hits.map(
    createRecallEvidenceProjection(input.locator_types ?? DEFAULT_LOCATOR_TYPES, tables),
  ))
  // When rerank is not applied (at most one candidate, a reranker error or a noop reranker), a non-empty hit's score is
  // the RRF fusion score, not a calibrated relevance, and callers must not use it for score thresholds, so the response
  // is partial. An empty result has no score to misuse, so it is not partial even when authorization filtered out every
  // fused candidate. Degraded branches and budget skips are still reported.
  const partial = candidates.degraded || rerankSkipped || (results.length > 0 && !selection.rerankApplied)
  const durationMs = Date.now() - startedAtMs
  // `/v1` counts everything; the developer API counts only candidates that passed the authorization re-check.
  const readable = options.readableCounts === true ? selection.authorizedChunkIds : undefined
  const counted = (all: number, ids: readonly string[]): number => readable === undefined ? all : ids.filter((id) => readable.has(id)).length
  const branchIds = candidates.branchChunkIds
  log.info("cloud_retrieval.completed", {
    recall_trace_id: traceId,
    duration_ms: durationMs,
    ...stageLogFields(stageTimings.snapshot()),
    fused_count: candidates.hits.length,
    ranked_count: selection.rankedCount,
    result_count: results.length,
    partial,
    rerank_skipped: rerankSkipped,
    rerank_applied: selection.rerankApplied,
    ...(options.evidence === undefined ? {} : {
      evidence_recent_count: recent.length,
      temporal_boosted_count: selection.temporalBoostedCount,
      recency_boosted_count: selection.recencyBoostedCount,
    }),
  })

  return {
    traceId,
    policy: plan,
    query: input.query,
    results,
    ...(evidenceLedger === undefined ? {} : { evidenceLedger }),
    ...(accountMemory === undefined ? {} : { accountMemory: {
      entryIds: [...new Set(selection.hits.filter((hit) => hit.source_type === "account_memory").map((hit) => hit.entry_id))],
      ...(accountMemory.context === undefined ? {} : { context: accountMemory.context }),
    } }),
    attributions: new Map(hits.map((hit) => [hit.chunk_id, hit.source_type === "account_memory" ? {
      content_role: null,
      user_relation: "personal",
      relation_reason: "当前账号已确认的个人记忆；保留原始出处并按有效时间使用",
    } : {
      content_role: hit.content_role,
      user_relation: hit.user_relation,
      relation_reason: hit.relation_reason,
    }])),
    lowConfidence: new Set(hits.filter((hit) => hit.belowFloor === true).map((hit) => hit.chunk_id)),
    factIds: new Map(hits.flatMap((hit) => hit.projection?.kind === "fact" ? [[hit.chunk_id, hit.projection.fact_id] as const] : [])),
    partial,
    rerankApplied: selection.rerankApplied,
    metrics: {
      selectionFunnel: readable === undefined ? selection.funnel : { ...selection.funnel, candidate_count: selection.funnel.authorized_count },
      stages: stageTimings.snapshot(),
      vectorCount: counted(candidates.vectorCount, branchIds.vector),
      entryVectorCount: counted(candidates.entryVectorCount, branchIds.entryVector),
      ftsCount: counted(candidates.ftsCount, branchIds.fts),
      factProjectionCount: counted(candidates.factProjectionCount, branchIds.facts),
      relationProjectionCount: counted(candidates.relationProjectionCount, branchIds.relations),
      fusedCount: counted(candidates.hits.length, candidates.hits.map((hit) => hit.chunkId)),
      rankedCount: selection.rankedCount,
      topK,
      libraryCount: libraryIds.length,
      sourceTypes: input.filters?.source_types ?? [],
      languages: input.filters?.languages ?? [],
      embedder: engine.embedder.model,
      reranker: rerankSkipped || rerankOff ? "skipped" : engine.reranker.model,
      candidatesDegraded: candidates.degraded,
      rerankSkipped,
      deadlineMs,
      durationMs,
    },
  }
}

/** Applies the profile's widths to the policy; `deep` doubles them. All are clamped to `MAX_POLICY_WIDTH`. */
const MAX_POLICY_WIDTH = 200

export function widenedPolicy(policy: RecallPolicy, knobs: RetrievalKnobs | undefined): RecallPolicy {
  if (knobs === undefined) return policy
  const factor = knobs.tier === "deep" ? 2 : 1
  if (factor === 1 && knobs.candidatesPerBranch === undefined && knobs.rerankPool === undefined) return policy
  const candidatesPerBranch = Math.min(MAX_POLICY_WIDTH, (knobs.candidatesPerBranch ?? policy.candidatesPerBranch) * factor)
  const rerankPool = Math.min(MAX_POLICY_WIDTH, (knobs.rerankPool ?? policy.rerankPool) * factor)
  return Object.freeze({
    ...policy,
    candidatesPerBranch,
    rerankPool,
    // A policy that returned the whole pool still does after widening; a fixed count is kept.
    rerankTopN: policy.rerankTopN === policy.rerankPool ? rerankPool : Math.min(policy.rerankTopN, rerankPool),
  })
}

/**
 * Applies `min_score` and `max_per_entry` just before returning. The minimum score applies only when rerank produced
 * scores: otherwise scores are fusion scores, comparing them is meaningless, and the response is already `partial`.
 */
function applyHitKnobs<T extends ChunkHit>(hits: readonly T[], knobs: RetrievalKnobs | undefined, rerankApplied: boolean): T[] {
  if (knobs === undefined) return [...hits]
  const minScore = knobs.minScore
  const scored = minScore === undefined || !rerankApplied ? hits : hits.filter((hit) => hit.score >= minScore)
  return knobs.maxPerEntry === undefined ? [...scored] : capPerEntry(scored, knobs.maxPerEntry, (hit) => hit.entry_id)
}

/**
 * Flattens per-stage milliseconds into numeric log fields (`embed_ms`, `vector_ms`, `rerank_ms`, `authorize_ms`, ...)
 * so a slow request can be diagnosed from one log line. Repeated stages are summed; skipped stages have no field. Stage
 * names come from `RecallObservedStage`, so the field count is bounded.
 */
function stageLogFields(observations: readonly RecallStageObservation[]): Readonly<Record<string, number>> {
  const totals = new Map<string, number>()
  for (const observation of observations) {
    if (observation.duration_ms === null) continue
    totals.set(observation.stage, (totals.get(observation.stage) ?? 0) + observation.duration_ms)
  }
  return Object.fromEntries([...totals].map(([stage, ms]) => [`${stage}_ms`, Math.round(ms)]))
}
