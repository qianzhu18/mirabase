import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import { resolveAnswerTimezone, zonedDayStart } from "./answer-dates.js"
import { recentBranch, type CandidateRef } from "./recall-candidates.js"
import type { CandidateFilter } from "./recall-scope.js"
import type { RecallSelectionInput } from "./recall-selection.js"
import { RECENCY_BOOST, RECENCY_TOPIC_BAND, RECENT_BRANCH_CHUNKS, type RecencyBoost } from "./recency.js"
import { TEMPORAL_WINDOW_BOOST, resolveQuestionTime, temporalWindowOf, type TemporalWindow } from "./temporal-window.js"

// Evidence-based read path for the developer API (`/v2`): fair rerank pool, lexical matching on content words only,
// time windows from the question, and recent candidates for questions about the current state.
// - Candidates are still bounded by the caller's `CandidateFilter` (Space, path, entries) and final authorization is
//   unchanged; there is no second authorization path.
// - The caller decides whether to enable it via `memoryEvidenceEnabled(env)`. This module reads no flags.
// - No attribute timeline and no per-claim history filter: the former is ordered per tenant with no Space dimension,
//   and the latter sees only facts with claims, which are sparse on `/v2` and would lower recall.

/**
 * Maximum share of the rerank pool for recent candidates. They are not selected by relevance, so a larger share would
 * crowd out relevant candidates.
 */
const RECENT_POOL_SHARE = 0.25

export type EvidenceCandidateOptions = {
  /**
   * Time window from the question. When set, an extra candidate pass runs inside the window and is fused with the
   * unwindowed pass; an empty window leaves the result unchanged.
   */
  readonly window?: Pick<CandidateFilter, "entryTimeFrom" | "entryTimeTo">
}

export type EvidenceRead = {
  readonly candidates: EvidenceCandidateOptions
  readonly temporalWindow?: TemporalWindow
  readonly recencyBoost?: RecencyBoost
  /** The question asks about the current state: chunks of the newest entries in scope are added to the rerank pool. */
  readonly current: boolean
}

/**
 * Reads time cues from the question. Relative expressions resolve against `now` and the time zone: a `/v2` request may
 * carry `reference_time` and `timezone`, otherwise the current time and the deployment time zone apply.
 *
 * The window boost falls back to write time for hits without an event time (`writeTimeFallback`): on `/v2` only
 * conversations with a `timestamp` have one, and the candidate filter already uses `COALESCE(occurred_at, created_at)`,
 * so both sides must use the same clock. The recency boost does not fall back; see `boostNewestOnTopic`.
 */
export function planEvidenceRead(
  query: string,
  env: Readonly<Record<string, string | undefined>>,
  now: Date = new Date(),
  timeZone?: string,
): EvidenceRead {
  const { hint, intent } = resolveQuestionTime(query, now, resolveAnswerTimezone(timeZone, env))
  const current = intent.temporalMode === "current"
  return {
    candidates: hint === undefined ? {} : {
      window: {
        ...(hint.from === undefined ? {} : { entryTimeFrom: hint.from }),
        ...(hint.to === undefined ? {} : { entryTimeTo: hint.to }),
      },
    },
    ...(hint === undefined ? {} : { temporalWindow: { ...temporalWindowOf(hint, TEMPORAL_WINDOW_BOOST), writeTimeFallback: true as const } }),
    ...(current ? { recencyBoost: { boost: RECENCY_BOOST, band: RECENCY_TOPIC_BAND } } : {}),
    current,
  }
}

/**
 * Converts a time window from context planning (calendar days in the time zone, `YYYY-MM-DD`, at least one bound) into
 * the same shape as `planEvidenceRead`: an extra candidate pass inside the window, a boost for hits inside it during
 * selection, and a fallback to write time for hits without an event time. Used only for the planned passes, not the
 * whole-sentence pass. The window only decides which extra candidates are fetched; candidates are still bounded by the
 * caller's `CandidateFilter`.
 */
export function plannedWindowEvidence(window: { readonly from?: string; readonly to?: string }, timeZone: string): EvidenceRead {
  const from = window.from === undefined ? undefined : zonedDayStart(window.from, timeZone).toISOString()
  const to = window.to === undefined ? undefined : (() => {
    const next = new Date(Date.parse(`${window.to}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
    return new Date(zonedDayStart(next, timeZone).getTime() - 1).toISOString()
  })()
  const hint = { ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), matched: "" }
  return {
    candidates: { window: { ...(from === undefined ? {} : { entryTimeFrom: from }), ...(to === undefined ? {} : { entryTimeTo: to }) } },
    temporalWindow: { ...temporalWindowOf(hint, TEMPORAL_WINDOW_BOOST), writeTimeFallback: true as const },
    current: false,
  }
}

/**
 * Recent candidates for questions about the current state. Returns identities only; the rerank score decides whether
 * they stay. A failure does not fail the retrieval: only these reserved slots are lost.
 */
export async function recentEvidenceCandidates(options: {
  readonly engine: Engine
  readonly evidence: EvidenceRead | undefined
  readonly filter: CandidateFilter
  readonly rerankPool: number
  readonly traceId: string
  readonly signal?: AbortSignal
}): Promise<readonly CandidateRef[]> {
  const { engine, evidence, filter, rerankPool, traceId, signal } = options
  if (evidence?.current !== true || signal?.aborted) return []
  const limit = Math.min(RECENT_BRANCH_CHUNKS, Math.floor(rerankPool * RECENT_POOL_SHARE))
  if (limit < 1) return []
  try {
    return await recentBranch(engine, filter, limit)
  } catch (error) {
    if (!signal?.aborted) log.error("cloud_retrieval.branch_failed", { branch: "recent", recall_trace_id: traceId }, error)
    return []
  }
}

type EvidenceSelection = Pick<RecallSelectionInput, "candidates" | "poolPolicy" | "temporalWindow" | "recencyBoost" | "poolReserved" | "scoredOnly">

/**
 * Appends recent candidates after the fused result, skipping those already in it. The task-hit set uses the same list.
 */
export function withRecentCandidates(fused: readonly CandidateRef[], recent: readonly CandidateRef[]): readonly CandidateRef[] {
  if (recent.length === 0) return fused
  const fusedIds = new Set(fused.map((ref) => ref.chunkId))
  return [...fused, ...recent.filter((ref) => !fusedIds.has(ref.chunkId))]
}

/**
 * Input for the selection stage. When disabled it holds only `candidates`, identical to bypassing this module.
 *
 * Candidates admitted only for recency are recorded in `scoredOnly`: without a rerank score (no reranker, a failure, or
 * no budget) they are left out of the result, so admission to the pool is not admission to the result.
 */
export function evidenceSelection(
  evidence: EvidenceRead | undefined,
  fused: readonly CandidateRef[],
  recent: readonly CandidateRef[],
): EvidenceSelection {
  if (evidence === undefined) return { candidates: fused }
  const fusedIds = new Set(fused.map((ref) => ref.chunkId))
  return {
    candidates: withRecentCandidates(fused, recent),
    poolPolicy: "fair",
    ...(evidence.temporalWindow === undefined ? {} : { temporalWindow: evidence.temporalWindow }),
    ...(evidence.recencyBoost === undefined ? {} : { recencyBoost: evidence.recencyBoost }),
    ...(recent.length === 0 ? {} : {
      poolReserved: new Set(recent.map((ref) => ref.chunkId)),
      scoredOnly: new Set(recent.flatMap((ref) => fusedIds.has(ref.chunkId) ? [] : [ref.chunkId])),
    }),
  }
}
