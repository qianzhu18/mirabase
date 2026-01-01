import type { Engine } from "../engine.js"
import { embedQueryShared } from "./query-embedding-cache.js"
import type { RecallObservedStage, RecallPolicy, RecallStageTimings } from "@mirabase/retrieval-policy"
import { EngineError } from "../engine-error.js"
import { factProjectionBranch, factProjectionBranchWithinScope } from "./fact-projection-recall.js"
import { accountMemoryProfileKinds, accountMemoryScope, type AccountMemoryContext } from "./account-memory-scope.js"
import { episodeRelationProjectionBranch } from "./episode-relation-recall.js"
import { contentDigest, log } from "../observability/logger.js"
import {
  entryVectorBranch,
  ftsBranch,
  rrfFuse,
  vectorBranch,
  type CandidateRef,
} from "./recall-candidates.js"
import { observeRecallStage, observeRecallStageSync } from "./recall-stage-timing.js"
import type { CandidateFilter } from "./recall-scope.js"
import { assertEntriesWithinSpaces } from "./entry-scope.js"
import type { AuthContext } from "../access/auth/index.js"
import { selectVisibleSpaceIds } from "../access/tenant-scope.js"
import type { RecallRequest } from "../contracts/recall-contract.js"
import type { ContextReadSelection } from "./context-scope.js"
import type { EvidenceCandidateOptions } from "./evidence-read.js"
import type { ExplainRecorder } from "./retrieval-explain.js"
import type { CandidateAuthority } from "./candidate-authority.js"
import type { PreviewLimit } from "./preview-limits.js"

export type CandidateSet = {
  readonly hits: readonly CandidateRef[]
  readonly degraded: boolean
  readonly vectorCount: number
  readonly entryVectorCount: number
  readonly ftsCount: number
  readonly factProjectionCount: number
  readonly relationProjectionCount: number
  /**
   * Chunk ids from each branch, in branch order. The developer API trace compares them with the authorization re-check
   * and counts only readable ones.
   */
  readonly branchChunkIds: {
    readonly vector: readonly string[]
    readonly entryVector: readonly string[]
    readonly fts: readonly string[]
    readonly facts: readonly string[]
    readonly relations: readonly string[]
  }
  /**
   * The branches passed to `rrfFuse`, unchanged and in the same order. After the authorization re-check the developer
   * API fuses again over readable chunks only (`readableFusion` in `selectAuthorizedRecallHits`).
   */
  readonly fusionBranches: readonly (readonly CandidateRef[])[]
}

type BranchOutcome = { readonly hits: readonly CandidateRef[]; readonly failed: boolean }

async function runBranch(
  options: {
    readonly branch: RecallObservedStage
    readonly timings?: RecallStageTimings
    readonly traceId: string
    readonly work: () => Promise<readonly CandidateRef[]>
    readonly signal?: AbortSignal
  },
): Promise<BranchOutcome> {
  const { branch, traceId, work, signal, timings } = options
  if (signal?.aborted) {
    timings?.skip(branch, "cancelled")
    return { hits: [], failed: false }
  }
  try {
    const hits = await observeRecallStage(timings, branch, work, signal)
    return { hits, failed: false }
  } catch (error) {
    // Cancellation is thrown once the whole group has settled. `Promise.all` must not reject early and release slots
    // still in use.
    if (!signal?.aborted) log.error("cloud_retrieval.branch_failed", { branch, recall_trace_id: traceId }, error)
    return { hits: [], failed: true }
  }
}

export function buildCloudRetrievalFilter(
  auth: AuthContext,
  libraryIds: readonly string[],
  filters: RecallRequest["filters"],
  entryIds?: readonly string[],
): CandidateFilter {
  return {
    tenant: auth.tenant_id,
    tiers: ["knowledge"],
    // Always pass this set explicitly. An empty set must mean "search nothing", never the whole tenant.
    libraries: { ids: [...libraryIds], includeUncollected: false },
    ...(entryIds === undefined ? {} : { entryIds }),
    ...(filters?.source_types === undefined ? {} : { sourceTypes: filters.source_types }),
    ...(filters?.languages === undefined ? {} : { languages: filters.languages }),
  }
}

export async function collectCloudCandidates(
  options: {
    readonly engine: Engine
    readonly traceId: string
    readonly query: string
    readonly filter: CandidateFilter
    readonly accountMemory?: { readonly principalId: string; readonly context?: AccountMemoryContext }
    readonly policy: RecallPolicy
    readonly contextSelection?: ContextReadSelection
    /**
     * Evidence read path of the developer API: lexical search counts content words only, and when the question has a
     * time window an extra vector and lexical round inside the window joins the fusion. `/v1` does not pass it. The
     * window round is not in stage timings and does not change branch counts.
     */
    readonly evidence?: EvidenceCandidateOptions
    readonly previewLimits?: readonly PreviewLimit[]
    readonly timings?: RecallStageTimings
    readonly signal?: AbortSignal
    /**
     * Uses the in-process query embedding cache and shares one request with identical in-flight queries
     * (`embedQueryShared`) within `partition` (`queryEmbeddingPartition`: tenant, principal and key). Only developer API
     * retrieval passes it; `/v1` embeds every time.
     */
    readonly sharedQueryEmbedding?: { readonly partition: string }
    /**
     * Developer API `explain: true`: records branch ranks, fused ranks and lexical matches. Nothing runs when omitted.
     */
    readonly explain?: ExplainRecorder
    /**
     * `false`: no embedding call, so no dense branch runs (including the time-window one), leaving the lexical, fact
     * and relation branches (developer API `tier: "fast"`). The skip is recorded as `caller`, not as degradation.
     */
    readonly semantic?: false
    /**
     * Developer API: the three SQL branches (lexical, including the time-window round, fact and relation) apply the
     * authoritative read predicate (`candidate-authority.ts`). The account memory branch has its own scope and does not
     * use it. `/v1` does not pass it.
     */
    readonly authority?: CandidateAuthority
  },
): Promise<CandidateSet> {
  const { engine, traceId, query, filter, policy, signal, timings } = options
  // Dense hits carry no byte payload. The widened candidates are still re-checked in the database; a dense hit is not
  // authorization.
  const denseLimit = options.previewLimits === undefined ? policy.candidatesPerBranch : Math.min(200, policy.candidatesPerBranch * 3)
  signal?.throwIfAborted()
  let embeddingFailed = false
  // Both dense branches share one query embedding. The FTS, fact and relation branches do not wait for the model round
  // trip.
  const semantic = options.semantic !== false
  const embedded = (async (): Promise<readonly number[] | undefined> => {
    if (!semantic) {
      timings?.skip("embed", "caller")
      return undefined
    }
    const finish = timings?.start("embed")
    try {
      const embedding = options.sharedQueryEmbedding !== undefined
        ? await embedQueryShared(engine.embedder, query, signal, options.sharedQueryEmbedding.partition)
        : (await engine.embedder.embed([query], "query", signal))[0]
      finish?.(signal?.aborted ? "cancelled" : embedding === undefined ? "failed" : "succeeded")
      if (signal?.aborted) return undefined
      embeddingFailed = embedding === undefined
      return embedding
    } catch (error) {
      finish?.(signal?.aborted ? "cancelled" : "failed")
      if (signal?.aborted) return undefined
      embeddingFailed = true
      log.error(
        "cloud_retrieval.query_embedding_failed",
        { recall_trace_id: traceId, query_chars: query.length, query_sha8: contentDigest(query) },
        error,
      )
      return undefined
    }
  })()

  const observation = { ...(signal === undefined ? {} : { signal }), ...(timings === undefined ? {} : { timings }) }
  const dense = async (
    branch: "vector" | "entry_vector",
    work: (embedding: Promise<readonly number[]>) => Promise<readonly CandidateRef[]>,
  ): Promise<BranchOutcome> => {
    // Waiting for the shared embedding is dependency wait, not dense provider execution time.
    const embedding = await embedded
    if (signal?.aborted || embedding === undefined) {
      timings?.skip(branch, signal?.aborted ? "cancelled" : semantic ? "embedding_unavailable" : "caller")
      return { hits: [], failed: false }
    }
    return runBranch({ branch, traceId, work: () => work(Promise.resolve(embedding)), ...observation })
  }
  const projection = (
    branch: "facts" | "relations", enabled: boolean, work: () => Promise<readonly CandidateRef[]>,
  ): Promise<BranchOutcome> => {
    if (!enabled) {
      timings?.skip(branch, "profile_disabled")
      return Promise.resolve({ hits: [], failed: false })
    }
    return runBranch({ branch, traceId, work, ...observation })
  }
  const contentTerms = options.evidence !== undefined
  const explain = options.explain
  const onLexical = explain === undefined ? undefined : explain.lexical.bind(explain)
  // When the caller set its own time filter, the window from the question is not added: that is a hard filter, this is
  // a soft boost.
  const windowFilter = options.evidence?.window === undefined || filter.entryTimeFrom !== undefined || filter.entryTimeTo !== undefined
    ? undefined
    : { ...filter, ...options.evidence.window }
  const windowed = async (
    branch: string, work: (filter: CandidateFilter) => Promise<readonly CandidateRef[]>,
  ): Promise<BranchOutcome> => {
    if (windowFilter === undefined || signal?.aborted) return { hits: [], failed: false }
    try {
      return { hits: await work(windowFilter), failed: false }
    } catch (error) {
      if (signal?.aborted) return { hits: [], failed: false }
      log.error("cloud_retrieval.branch_failed", { branch, recall_trace_id: traceId }, error)
      return { hits: [], failed: true }
    }
  }
  const [, vector, entryVector, fts, facts, relations, windowVector, windowFts] = await Promise.all([
    // Track its settlement even if the provider cancels synchronously before any candidate branch starts.
    embedded,
    dense("vector", (embedding) => vectorBranch(engine, embedding, filter, denseLimit)),
    dense("entry_vector", (embedding) => entryVectorBranch(engine, embedding, filter, denseLimit)),
    runBranch({ branch: "fts", traceId, work: () => ftsBranch(engine, query, filter, policy.candidatesPerBranch, undefined, options.contextSelection, contentTerms, undefined, onLexical, options.authority, options.previewLimits), ...observation }),
    projection("facts", options.previewLimits === undefined && policy.semanticProjection !== "none",
      async () => {
        if (policy.semanticProjection === "none") return []
        const ordinary = factProjectionBranch(engine, query, filter, policy.semanticProjection, policy.factCandidatesPerBranch, undefined, undefined, contentTerms, options.authority)
        const account = options.accountMemory
        const privateFacts = account === undefined ? Promise.resolve([])
          : factProjectionBranchWithinScope(engine, query,
            accountMemoryScope(engine.tenant, account.principalId, account.context, "f.id", filter),
            "memory-facts", policy.factCandidatesPerBranch, undefined, false, accountMemoryProfileKinds(query), undefined, contentTerms)
        return rrfFuse(await Promise.all([ordinary, privateFacts]))
      }),
    projection("relations", options.previewLimits === undefined && policy.semanticProjection === "memory-facts",
      () => episodeRelationProjectionBranch(engine, query, filter, policy.relationCandidatesPerBranch, undefined, options.authority)),
    windowed("window_vector", async (within) => {
      // Without a dense index the main vector branch has already reported it; do not report again.
      const embedding = engine.candidateIndex === undefined ? undefined : await embedded
      return embedding === undefined ? [] : vectorBranch(engine, Promise.resolve(embedding), within, policy.candidatesPerBranch)
    }),
    windowed("window_fts", (within) => ftsBranch(engine, query, within, policy.candidatesPerBranch, undefined, options.contextSelection, contentTerms, undefined, onLexical, options.authority, options.previewLimits)),
  ])
  signal?.throwIfAborted()
  const fusionBranches = [vector.hits, fts.hits, entryVector.hits, facts.hits, relations.hits, windowVector.hits, windowFts.hits]
  const hits = observeRecallStageSync(timings, "fuse", () => rrfFuse(fusionBranches))
  if (explain !== undefined) {
    explain.query(query, contentTerms)
    explain.branch("lexical", fts.hits)
    explain.branch("dense", vector.hits)
    explain.branch("dense_document", entryVector.hits)
    explain.branch("memory", facts.hits)
    explain.branch("relation", relations.hits)
    explain.branch("window_lexical", windowFts.hits)
    explain.branch("window_dense", windowVector.hits)
    explain.fused(hits)
  }
  return {
    hits,
    fusionBranches,
    degraded: embeddingFailed || vector.failed || entryVector.failed || fts.failed || facts.failed || relations.failed || windowVector.failed || windowFts.failed,
    vectorCount: vector.hits.length,
    entryVectorCount: entryVector.hits.length,
    ftsCount: fts.hits.length,
    factProjectionCount: facts.hits.length,
    relationProjectionCount: relations.hits.length,
    branchChunkIds: {
      vector: vector.hits.map((hit) => hit.chunkId),
      entryVector: entryVector.hits.map((hit) => hit.chunkId),
      fts: fts.hits.map((hit) => hit.chunkId),
      facts: facts.hits.map((hit) => hit.chunkId),
      relations: relations.hits.map((hit) => hit.chunkId),
    },
  }
}

/** Resolves the Space scope. The request scope can only narrow the server-computed set of visible Spaces. */
export async function resolveCloudSpaceScope(
  engine: Engine,
  auth: AuthContext,
  requested: readonly string[] | undefined,
  entryIds?: readonly string[],
): Promise<readonly string[]> {
  const visible = await selectVisibleSpaceIds(engine.db, auth, requested)
  const missing = requested?.find((id) => !visible.includes(id))
  if (missing !== undefined) {
    // Nonexistent and same-tenant-but-invisible are not distinguished, to prevent probing for Space existence.
    throw new EngineError("not_found", 404, "Space not found", "scope.space_ids")
  }
  await assertEntriesWithinSpaces(engine.db, auth.tenant_id, visible, entryIds)
  return visible
}
