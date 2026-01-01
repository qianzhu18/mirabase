import type { RecallRerankOutcome, RecallSelectionFunnel, RecallStageTimings } from "@mirabase/retrieval-policy"
import { normalizeForMatch } from "@mirabase/lexical"
import { developerApiEnabled } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import type { RecallAuthorityBoundary } from "./recall-authority.js"
import { rehydrateAuthorizedRecallCandidates } from "./recall-authority.js"
import { rrfFuse, type CandidateRef } from "./recall-candidates.js"
import { observeRecallStage, observeRecallStageSync, timeRecallStage } from "./recall-stage-timing.js"
import type { ChunkHit } from "./chunk-hit.js"
import { answerImageCap, filterAnswerSourceHits, isImageHit } from "./answer-source-quality.js"
import { boostNewestOnTopic, type RecencyBoost } from "./recency.js"
import { boostWindowHits, type TemporalWindow } from "./temporal-window.js"
import { pairedQuoteSpans } from "@mirabase/lexical"
import type { ExplainAdmission, ExplainBoost, ExplainRecorder } from "./retrieval-explain.js"

// The candidates -> authorize -> rerank -> truncate -> final recheck part of the recall funnel.
//
// Authorization must run before rerank. This is a security invariant, and this module keeps both steps in one place: if
// rerank ran first, unauthorized text would be sent to the rerank service.

const MAX_CHUNKS_PER_ENTRY = 2

/**
 * Share of the pool that strong lexical hits take first under `poolPolicy: "fair"`; the remaining slots follow fused
 * order.
 */
const FAIR_POOL_STRONG_LEXICAL_SHARE = 0.5

/** An entire query or an explicitly quoted title identifies an entry, even in a longer request. */
const TITLE_QUOTES = [['"', '"'], ["“", "”"], ["「", "」"], ["『", "』"], ["《", "》"]] as const

function namedTitles(query: string): ReadonlySet<string> {
  const normalized = normalizeForMatch(query).trim().toLowerCase()
  const titles = new Set([normalized])
  // Scans for paired quotes character by character; a regex is quadratic on a long run of unclosed quotes.
  for (const span of pairedQuoteSpans(normalized, TITLE_QUOTES, false)) {
    const title = span.inner.trim()
    if (title) titles.add(title)
  }
  titles.delete("")
  return titles
}

/**
 * The per-entry cap is soft on purpose.
 *
 * Each entry first gets up to `maxChunksPerEntry` chunks in rank order, stopping at `topK`, so breadth wins while other
 * entries remain. Only when every entry is at its cap and slots are still free are excess chunks added in rank order. A
 * hard cap would add no new entry at that point and would only give the model fewer passages of the same one.
 */
export function diversify(
  ranked: readonly ChunkHit[],
  topK: number,
  maxChunksPerEntry = MAX_CHUNKS_PER_ENTRY,
  maxImageChunks?: number,
): ChunkHit[] {
  const perEntry = new Map<string, number>()
  const picked: ChunkHit[] = []
  const overflow: ChunkHit[] = []
  for (const hit of ranked) {
    const used = perEntry.get(hit.entry_id) ?? 0
    if (used < maxChunksPerEntry) {
      perEntry.set(hit.entry_id, used + 1)
      picked.push(hit)
    } else {
      overflow.push(hit)
    }
    if (maxImageChunks === undefined && picked.length >= topK) break
  }
  if (maxImageChunks !== undefined) {
    // Breadth per entry first, then excess images go after text. Images still fill the slots when no text can replace
    // them.
    const withinQuota: ChunkHit[] = []
    const imageOverflow: ChunkHit[] = []
    let images = 0
    for (const hit of [...picked, ...overflow]) {
      if (isImageHit(hit) && ++images > maxImageChunks) imageOverflow.push(hit)
      else withinQuota.push(hit)
    }
    return [...withinQuota, ...imageOverflow].slice(0, topK)
  }
  return picked.length >= topK ? picked.slice(0, topK) : [...picked, ...overflow].slice(0, topK)
}

/**
 * The input is in fused order. Candidates added by name or by time stay first and do not count toward the strong
 * lexical share.
 */
function fairRerankPool(
  authorized: readonly ChunkHit[],
  namedOrPinned: (hit: ChunkHit) => boolean,
  size: number,
): readonly ChunkHit[] {
  const strong = authorized
    .filter((hit) => !namedOrPinned(hit) && hit.ftsStrong === true)
    .slice(0, Math.floor(size * FAIR_POOL_STRONG_LEXICAL_SHARE))
  const reserved = new Set(strong.map((hit) => hit.chunk_id))
  return [
    ...authorized.filter(namedOrPinned),
    ...strong,
    ...authorized.filter((hit) => !namedOrPinned(hit) && !reserved.has(hit.chunk_id)),
  ].slice(0, size)
}

export type RecallSelectionInput = {
  readonly engine: Engine
  readonly traceId: string
  /** The query sent to the reranker, with earlier turns already appended. */
  readonly query: string
  /**
   * The current question. The retrieval query may include history, and a word such as "截图" in history must not relax
   * this turn's filtering.
   */
  readonly answerQuestion?: string
  /**
   * Fused candidates: identity and rank only. Text is rehydrated from the authoritative store; the candidate type has
   * no text field, so an external candidate implementation cannot inject untrusted content.
   */
  readonly candidates: readonly CandidateRef[]
  readonly boundary: RecallAuthorityBoundary
  readonly rerankPool: number
  /** Number of results to request from the reranker, as a function of the pool size. */
  readonly rerankTopN: (poolSize: number) => number
  /** Relevance floor; `undefined` means no floor. */
  readonly rerankMinScore: number | undefined
  readonly topK: number
  readonly maxChunksPerEntry: number
  /** Optional abort signal; behavior is unchanged when omitted. */
  readonly signal?: AbortSignal
  /** Budget owner can skip the provider without substituting a noop implementation. */
  readonly skipRerank?: "budget" | "caller"
  readonly stageTimings?: RecallStageTimings
  /**
   * How the floor lets hits through.
   *
   * - Default (`/v1/retrieval/recall` and the compatibility path): a hit passes the floor or is an FTS lexical hit
   *   (`ftsMatch`). Chinese terms are marked with query coverage at the candidate layer; with low coverage a hit can
   *   still pass on its semantic score.
   * - `"answer"` (answer path): only strong lexical hits (`ftsStrong`) bypass the floor. When one chunk of an entry
   *   passes, its other chunks pass too, because summaries and step-by-step answers need the whole entry.
   *
   * On both paths a document whose title the current question names bypasses the floor. Answer source-quality rules and
   * the final permission recheck still apply.
   */
  readonly floorPolicy?: "answer"
  /**
   * How the rerank pool is filled. Default: candidates with lexical evidence (`lexicalEvidence`) come before all
   * others, then the pool is truncated.
   *
   * `"fair"`: only `ftsStrong` hits get priority, for at most half the pool; the remaining slots go to all candidates
   * in fused order. Without the share limit, a question made of common words can have hundreds of strong hits in a
   * large tenant and push dense-only evidence out of the pool.
   */
  readonly poolPolicy?: "fair"
  /**
   * When the floor removes every reranked result, keeps the top few by rerank score and marks them `belowFloor`. Answer
   * path only: the model sees the low-confidence mark and judges the text itself. Retrieval endpoints do not pass it
   * and return nothing instead.
   */
  readonly floorFallback?: number
  /**
   * Candidates added by save time ("the one I just saved", "what did I save last week"). They are authorized and
   * rehydrated with the others and placed first; final hits carry `recent`. The reranker still scores them.
   */
  readonly pinned?: readonly CandidateRef[]
  /**
   * Whether pinned candidates bypass the floor. Only when the question gives no topic to judge relevance by (see
   * `RecencyIntent.bypassFloor`); by default they pass the floor like other candidates.
   */
  readonly pinnedBypassFloor?: boolean
  /**
   * Rerank scores replace fused scores, so a time signal that only votes in RRF is lost. With a window, hits inside it
   * that passed the floor get a fixed boost on the rerank score before truncation. Applies only when the reranker
   * returned scores; it changes order only, and the floor uses the raw rerank score.
   */
  readonly temporalWindow?: TemporalWindow
  /**
   * Candidates guaranteed a place in the rerank pool. Unlike `pinned`, only pool entry is guaranteed: ranking and the
   * floor apply as usual.
   */
  readonly poolReserved?: ReadonlySet<string>
  /**
   * When set, the newest of the same-topic hits that passed the floor gets a boost. Applies only when the reranker
   * returned scores; the floor uses the raw rerank score.
   */
  readonly recencyBoost?: RecencyBoost
  /**
   * Candidates added only to enter the rerank pool (recency candidates). When the reranker returns no scores (skipped,
   * failed, noop) they are left out of the results: without a relevance score, newest does not mean relevant.
   */
  readonly scoredOnly?: ReadonlySet<string>
  /**
   * `explain: true` of the developer API: records whether a candidate entered the rerank pool, its rerank position and
   * score, why it passed the floor and which boosts it got. Read-only; results are identical without it. `explainPass`
   * distinguishes the whole question (`task`) from sub-questions.
   */
  readonly explain?: ExplainRecorder
  readonly explainPass?: string
  /**
   * Developer API: the branches that `candidates` was fused from, exactly as passed to `rrfFuse`. When set, the
   * readable chunks are fused again after the authorization check, so scores and order are computed from readable
   * chunks only, and the rerank pool, score-less backfill and truncation behave as if unreadable candidates never
   * existed.
   *
   * Otherwise, when the reranker returns no scores, the returned score is the fused score from before authorization,
   * and `1 / score - 60` reveals how many unreadable chunks ranked ahead. When every candidate is readable, scores and
   * order are unchanged bit for bit. `/v1` callers do not pass it.
   */
  readonly readableFusion?: readonly (readonly CandidateRef[])[]
}

/**
 * Fuses again over readable chunks only. The order follows the same construction as the input: pinned first (original
 * order), fused candidates in the new fused order, then candidates in no branch (added for recency only) in original
 * order. Flags, projections and citations stay on the rehydrated hits; only score and order change.
 */
function refuseReadable(
  authorized: readonly ChunkHit[],
  branches: readonly (readonly CandidateRef[])[],
  pinnedIds: ReadonlySet<string>,
): { readonly hits: readonly ChunkHit[]; readonly fused: readonly CandidateRef[] } {
  const readable = new Set(authorized.map((hit) => hit.chunk_id))
  const fused = rrfFuse(branches.map((branch) => branch.filter((ref) => readable.has(ref.chunkId))))
  const position = new Map(fused.map((ref, index) => [ref.chunkId, { index, score: ref.score }]))
  const rescored = authorized.map((hit) => {
    const found = position.get(hit.chunk_id)
    return found === undefined || found.score === hit.score ? hit : { ...hit, score: found.score }
  })
  const free = rescored.filter((hit) => !pinnedIds.has(hit.chunk_id))
  return {
    fused,
    hits: [
      ...rescored.filter((hit) => pinnedIds.has(hit.chunk_id)),
      ...free.filter((hit) => position.has(hit.chunk_id))
        .toSorted((left, right) => (position.get(left.chunk_id)?.index ?? 0) - (position.get(right.chunk_id)?.index ?? 0)),
      ...free.filter((hit) => !position.has(hit.chunk_id)),
    ],
  }
}

/** Records the boosted hits: those whose score changed. Computed only for `explain`. */
function noteBoosted(explain: ExplainRecorder | undefined, before: readonly ChunkHit[], after: readonly ChunkHit[], boost: ExplainBoost): void {
  if (explain === undefined || before === after) return
  const scores = new Map(before.map((hit) => [hit.chunk_id, hit.score]))
  for (const hit of after) if (hit.score !== scores.get(hit.chunk_id)) explain.boost(hit.chunk_id, boost)
}

export type RecallSelection = {
  readonly funnel: RecallSelectionFunnel
  /** Count after rerank and before truncation, used by the trace funnel. */
  readonly rankedCount: number
  /** Final hits: text and identity both come from the final PostgreSQL recheck. */
  readonly hits: readonly ChunkHit[]
  /**
   * True only when the reranker returned per-hit scores and `hit.score` was overwritten with relevance. False when
   * there are too few candidates to rerank (a single lexical candidate with low coverage is still reranked), when the
   * reranker throws (scores keep their value) and for the noop reranker. `hit.score` is then the RRF fused score (about
   * 0.01-0.05) and must not be used as a calibrated relevance.
   */
  readonly rerankApplied: boolean
  /** Number of hits that got the time-window boost; 0 when no window is given. */
  readonly temporalBoostedCount: number
  /** Number of hits that got the recency boost; 0 when no boost is given. */
  readonly recencyBoostedCount: number
  /**
   * Chunks passed by the first authorization check: the candidates the caller can read. Developer API traces count only
   * these.
   */
  readonly authorizedChunkIds: ReadonlySet<string>
}

export async function selectAuthorizedRecallHits(input: RecallSelectionInput): Promise<RecallSelection> {
  const { engine } = input
  const answerPath = input.floorPolicy === "answer"
  const qualityQuestion = input.answerQuestion ?? input.query
  // The screenshot heuristics (image questions, self-reference markers, the image cap) apply only with the developer
  // API off; on the developer API image evidence is evidence like any other (`filterAnswerSourceHits`).
  const appScreenshots = !developerApiEnabled(engine.env)
  const sourceOptions = { appScreenshots }
  const boundary = answerPath && appScreenshots ? { ...input.boundary, answerSourceQuality: true as const } : input.boundary
  input.signal?.throwIfAborted()
  // 1) Authorize and rehydrate before any component that sees text. The production reranker sends documents to an
  // external service (`adapters/rerank.ts`), so only text that PostgreSQL has just authorized may leave.
  //
  // `CandidateRef` has no text field, so an external candidate implementation cannot inject revoked or tombstoned
  // content from a stale projection. The order still must not be reversed: rehydration is the authorization step and
  // rerank runs after it.
  const pinnedIds = new Set((input.pinned ?? []).map((candidate) => candidate.chunkId))
  const candidates = pinnedIds.size === 0
    ? input.candidates
    : [...(input.pinned ?? []), ...input.candidates.filter((candidate) => !pinnedIds.has(candidate.chunkId))]
  const rehydrated = await observeRecallStage(input.stageTimings, "authorize", () =>
    timeRecallStage("rehydrate", () => rehydrateAuthorizedRecallCandidates(engine, candidates, boundary)),
  input.signal)
  input.signal?.throwIfAborted()
  // Developer API: from here on only readable chunks exist, and they alone determine scores and order
  // (`readableFusion`).
  const refused = input.readableFusion === undefined ? undefined : refuseReadable(rehydrated, input.readableFusion, pinnedIds)
  const authorized = refused?.hits ?? rehydrated
  if (refused !== undefined) input.explain?.readableFused(input.explainPass ?? "task", refused.fused)
  // `explain` counts and positions cover only these: candidates the caller cannot read must not appear in any number.
  input.explain?.authorized(authorized.map((hit) => hit.chunk_id))

  // Titles come from the authorized current PG document, never from a dense
  // candidate's payload. A quoted title is stronger evidence than the fraction
  // of bigrams shared with the surrounding request (e.g. "find these two notes").
  const titles = namedTitles(qualityQuestion)
  const namedIds = new Set(authorized.filter((hit) => hit.title !== null
    && titles.has(normalizeForMatch(hit.title).trim().toLowerCase())).map((hit) => hit.chunk_id))

  // 2) Rerank. The pool and the `topN` cut are taken from the authorized set, so rejected candidates take no slots.
  let ranked: readonly ChunkHit[] = authorized
  let rerankApplied = false
  let rerankOutcome: RecallRerankOutcome = {
    status: "skipped", reason: input.skipRerank ?? "insufficient_candidates",
  }
  let rerankPoolCount = 0
  let rerankTopN: number | null = null
  let rerankReturnedCount: number | null = null
  let rerankValidCount: number | null = null
  let scoreFloorRemovedCount = 0
  let scoreFloorFallbackCount = 0
  let unscoredRefillCount = 0
  let temporalBoostedCount = 0
  let recencyBoostedCount = 0
  // A single candidate may match only one Chinese bigram, so it needs a real relevance score to pass the floor. The
  // coverage flag is read from the candidate identity because rehydration keeps only `true` flags. Skipped when the
  // floor is off; the noop reranker gives no score and the score-less backfill keeps the candidate.
  const weakLexicalSingleton = input.rerankMinScore !== undefined && authorized.length === 1 && candidates.some((candidate) =>
    candidate.chunkId === authorized[0]?.chunk_id && candidate.ftsMatch === false)
  if ((authorized.length > 1 || weakLexicalSingleton) && input.skipRerank === undefined) {
    try {
      // A published entry can have a complete PG lexical index while its async
      // Qdrant projection is still pending. The two dense branches give other
      // entries two RRF votes: even the first FTS hit can rank 25th and miss a
      // 24-slot pool. Preserve the lexical evidence that our floor would admit
      // before truncating, after authorization. Keep the pool budget and RRF
      // order within each group; ordinary hits still follow the reranker order.
      const namedOrPinned = (hit: ChunkHit): boolean => pinnedIds.has(hit.chunk_id) || namedIds.has(hit.chunk_id)
        || input.poolReserved?.has(hit.chunk_id) === true
      const lexicalEvidence = (hit: ChunkHit): boolean => answerPath ? hit.ftsStrong === true : hit.ftsMatch === true
      const pool = input.poolPolicy === "fair"
        ? fairRerankPool(authorized, namedOrPinned, input.rerankPool)
        : [
            ...authorized.filter(namedOrPinned),
            ...authorized.filter((hit) => !namedOrPinned(hit) && lexicalEvidence(hit)),
            ...authorized.filter((hit) => !namedOrPinned(hit) && !lexicalEvidence(hit)),
          ].slice(0, input.rerankPool)
      rerankPoolCount = pool.length
      input.explain?.pool(pool.length)
      rerankTopN = input.rerankTopN(pool.length)
      const topN = rerankTopN
      const order = await observeRecallStage(input.stageTimings, "rerank", () => timeRecallStage("rerank", () =>
        engine.reranker.rerank(
          input.query,
          pool.map((hit, index) => ({ index, text: hit.text })),
          topN,
          input.signal,
        ),
      ), input.signal)
      rerankReturnedCount = order.length
      const reranked = order
        .map(({ index, score }) => {
          const hit = pool[index]
          if (hit === undefined) return undefined
          // Surface the reranker's relevance (0–1). Otherwise the tiny RRF
          // fusion score (~0.01–0.03) leaks out and reads as "irrelevant" to
          // agents even when the hit is a near-exact match.
          return score === undefined ? hit : { ...hit, score }
        })
        .filter((hit): hit is ChunkHit => hit !== undefined)
      // With real rerank scores the relevance floor applies and rejected candidates are not backfilled: fewer results
      // are better than irrelevant ones. With the floor off, only the reranker order is kept. The noop reranker gives
      // no scores, so pool order is kept and authorized candidates outside the pool are backfilled.
      //
      // Lexical hits bypass the floor: a semantic reranker scores an exact substring or keyword low by design, and
      // dropping it would be a false negative. Chinese bigram coverage is marked at the candidate layer; English keeps
      // OR lexical hits. On the answer path (`floorPolicy: "answer"`) only strong lexical hits (`ftsStrong`) bypass the
      // floor.
      const scoresProvided = order.some(({ score }) => score !== undefined)
      rerankValidCount = reranked.length
      rerankOutcome = { status: "succeeded", scored: scoresProvided }
      const minScore = input.rerankMinScore
      if (scoresProvided) {
        input.explain?.rerank(input.explainPass ?? "task", reranked.map((hit) => ({ chunkId: hit.chunk_id, score: hit.score })))
        const answerPath = input.floorPolicy === "answer"
        const passes = (hit: ChunkHit): boolean =>
          minScore === undefined || hit.score >= minScore || namedIds.has(hit.chunk_id) ||
          (answerPath ? hit.ftsStrong === true : hit.ftsMatch === true) ||
          (input.pinnedBypassFloor === true && pinnedIds.has(hit.chunk_id))
        // Answer path: when one chunk of an entry passes the floor or is a strong lexical hit, its other chunks pass
        // too. The floor filters irrelevant entries, not low-scoring passages of a relevant one. `diversify` still
        // limits chunks per entry.
        const relevantEntries = answerPath ? new Set(reranked.filter(passes).map((hit) => hit.entry_id)) : new Set<string>()
        const kept = reranked.filter((hit) => passes(hit) || relevantEntries.has(hit.entry_id))
        scoreFloorRemovedCount = reranked.length - kept.length
        const windowed = input.temporalWindow === undefined ? { hits: kept, boosted: 0 } : boostWindowHits(kept, input.temporalWindow)
        temporalBoostedCount = windowed.boosted
        const recent = input.recencyBoost === undefined || windowed.hits.length === 0 ? { hits: windowed.hits, boosted: 0 } : boostNewestOnTopic(windowed.hits, input.recencyBoost)
        recencyBoostedCount = recent.boosted
        // Fallback only when everything is filtered: `reranked` is sorted by rerank score, so the first few are taken.
        const fallback = kept.length === 0 ? reranked.slice(0, Math.max(0, input.floorFallback ?? 0)) : []
        scoreFloorFallbackCount = fallback.length
        if (input.explain !== undefined) {
          const explain = input.explain
          const admission = (hit: ChunkHit): ExplainAdmission =>
            minScore === undefined || hit.score >= minScore ? "score"
              : namedIds.has(hit.chunk_id) ? "title_named"
                : (answerPath ? hit.ftsStrong === true : hit.ftsMatch === true) ? "lexical_match"
                  : input.pinnedBypassFloor === true && pinnedIds.has(hit.chunk_id) ? "pinned" : "same_entry"
          for (const hit of kept) explain.admitted(hit.chunk_id, admission(hit))
          for (const hit of fallback) explain.admitted(hit.chunk_id, "low_confidence_fallback")
          explain.belowFloor(scoreFloorRemovedCount)
          noteBoosted(explain, kept, windowed.hits, "time_window")
          noteBoosted(explain, windowed.hits, recent.hits, "newest_on_topic")
        }
        // Candidates added by save time come first, newest first; the rest follow rerank order.
        ranked = fallback.length > 0 ? fallback : [
          ...[...pinnedIds].flatMap((id) => recent.hits.filter((hit) => hit.chunk_id === id)),
          ...recent.hits.filter((hit) => !pinnedIds.has(hit.chunk_id)),
        ]
        rerankApplied = true
      } else {
        const seen = new Set(reranked.map((hit) => hit.chunk_id))
        const refill = authorized.filter((hit) => !seen.has(hit.chunk_id))
        unscoredRefillCount = refill.length
        ranked = [...reranked, ...refill]
      }
    } catch (error) {
      input.signal?.throwIfAborted()
      rerankOutcome = { status: "failed" }
      // Not a branch failure (no candidate is lost, only the rerank), so `branchFailed` is not incremented.
      log.error("recall.rerank_failed", { recall_trace_id: input.traceId, fused_count: input.candidates.length }, error)
    }
  } else {
    input.stageTimings?.skip("rerank", input.skipRerank ?? "insufficient_candidates")
  }
  input.explain?.rerankApplied(rerankApplied)
  if (!rerankApplied && input.scoredOnly !== undefined) {
    const scoredOnly = input.scoredOnly
    ranked = ranked.filter((hit) => !scoredOnly.has(hit.chunk_id))
  }

  // 3) Diversity: one entry must not monopolize the result list — cap chunks
  //    per entry so top-k spans more entries, overflow refills from the tail
  //    only when no other entry is left (soft cap; see `diversify`).
  const answerRanked = answerPath ? filterAnswerSourceHits(ranked, qualityQuestion, sourceOptions) : ranked
  // Exact title lookup must survive top-k too, even if a semantic reranker
  // prefers another topic. Existing recency pins keep their relative priority.
  const prioritized = namedIds.size === 0 ? answerRanked : [
    ...answerRanked.filter((hit) => pinnedIds.has(hit.chunk_id)),
    ...answerRanked.filter((hit) => !pinnedIds.has(hit.chunk_id) && namedIds.has(hit.chunk_id)),
    ...answerRanked.filter((hit) => !pinnedIds.has(hit.chunk_id) && !namedIds.has(hit.chunk_id)),
  ]
  const imageCap = answerPath && appScreenshots
    ? answerImageCap(answerRanked, qualityQuestion, input.rerankMinScore, rerankApplied, scoreFloorFallbackCount > 0)
    : undefined
  const truncated = observeRecallStageSync(input.stageTimings, "diversify", () =>
    diversify(prioritized, input.topK, input.maxChunksPerEntry, imageCap))

  // 4) Final recheck. Rerank takes hundreds of milliseconds, during which an ACL can be revoked, an entry tombstoned, a
  // version replaced or a session cleared, so the authoritative store is asked again before returning. Revoked slots
  // are not backfilled: that would need another rerank, and returning fewer is cheaper than returning one that must not
  // be returned.
  //
  // The hits are narrowed back to candidate refs first, so the text from the first rehydration is discarded and read
  // again here.
  const authoritative = await observeRecallStage(input.stageTimings, "final_authorize", () =>
    rehydrateAuthorizedRecallCandidates(engine, truncated.map(toCandidateRef), boundary), input.signal)
  input.signal?.throwIfAborted()
  // The low-confidence and added-by-save-time flags are reattached by identity: rehydrated hits are new objects.
  const hits = (answerPath ? filterAnswerSourceHits(authoritative, qualityQuestion, sourceOptions) : authoritative).map((hit) => ({
    ...hit,
    ...(scoreFloorFallbackCount > 0 ? { belowFloor: true as const } : {}),
    ...(pinnedIds.has(hit.chunk_id) ? { recent: true as const } : {}),
  }))
  return {
    rankedCount: ranked.length, hits, rerankApplied, temporalBoostedCount, recencyBoostedCount,
    authorizedChunkIds: new Set(authorized.map((hit) => hit.chunk_id)),
    funnel: {
      candidate_count: candidates.length,
      authorized_count: authorized.length,
      rerank: rerankOutcome,
      rerank_pool_count: rerankPoolCount,
      rerank_top_n: rerankTopN,
      rerank_returned_count: rerankReturnedCount,
      rerank_valid_count: rerankValidCount,
      score_floor_removed_count: scoreFloorRemovedCount,
      score_floor_fallback_count: scoreFloorFallbackCount,
      unscored_refill_count: unscoredRefillCount,
      ranked_count: ranked.length,
      truncated_count: truncated.length,
      final_count: hits.length,
    },
  }
}

export function toCandidateRef(hit: ChunkHit): CandidateRef {
  return {
    chunkId: hit.chunk_id,
    entryId: hit.entry_id,
    score: hit.score,
    ...(hit.projection === undefined ? {} : { projection: hit.projection }),
    ...(hit.ftsMatch === true ? { ftsMatch: true } : {}),
    ...(hit.ftsStrong === true ? { ftsStrong: true } : {}),
    ...(hit.sourceQuotes === undefined ? {} : { sourceQuotes: hit.sourceQuotes }),
  }
}
