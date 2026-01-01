// Capacity resolution from explicit deployment configuration; it does not read the process environment or change the
// caller's authorized scope.

export const DEFAULT_CANDIDATES_PER_BRANCH = 24
export const DEFAULT_RERANK_POOL = 24
export const DEFAULT_TOP_K = 8
export const DEFAULT_ANSWER_CONTEXTS = 6

// Upper bound of funnel capacities, a safety limit rather than a recommendation: the candidate pool decides how many
// documents one rerank sends and how many rows the FTS branch ranks with ts_rank_cd.
const MAX_FUNNEL_WIDTH = 200

// Shared parser of the four capacity settings: unset, empty, invalid and out-of-range values all fall back to the
// default, so widening is always explicit (same convention as resolveRerankMinScore). Out-of-range values are not
// clamped: a typo is not read as intent.
function resolveFunnelWidth(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
  max: number,
): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === "") return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isInteger(parsed) || String(parsed) !== raw) return fallback
  if (parsed < 1 || parsed > max) return fallback
  return parsed
}

// Candidates taken by each retrieval branch. The three SQL branches and the footprint branch share one value.
export function resolveCandidatesPerBranch(env: Readonly<Record<string, string | undefined>>): number {
  return resolveFunnelWidth(env, "MIRABASE_CANDIDATES_PER_BRANCH", DEFAULT_CANDIDATES_PER_BRANCH, MAX_FUNNEL_WIDTH)
}

// Size of the pool sent to the reranker after fusion.
//
// With a real reranker this is a hard ceiling for the whole retrieval: when scores exist, ranked is the reranked list
// and the fused tail is not backfilled (see the scoresProvided branch in recall-selection.ts), so the result count is
// at most this value. A noop reranker has no such ceiling because the tail is backfilled. Keep this in mind when
// comparing rerank on and off.
export function resolveRerankPool(env: Readonly<Record<string, string | undefined>>): number {
  return resolveFunnelWidth(env, "MIRABASE_RERANK_POOL", DEFAULT_RERANK_POOL, MAX_FUNNEL_WIDTH)
}

// Default result count when the caller gives no top_k. The cap matches RecallRetrievalSchema.top_k = max(50) in
// contract.ts: the environment must not exceed the HTTP contract.
export function resolveTopK(env: Readonly<Record<string, string | undefined>>): number {
  return resolveFunnelWidth(env, "MIRABASE_TOP_K", DEFAULT_TOP_K, 50)
}

// Number of evidence items in the answer prompt. It spends prompt budget and competes with ephemeral_context for
// attention, so its cap is tighter than the funnel width.
export function resolveAnswerContexts(env: Readonly<Record<string, string | undefined>>): number {
  return resolveFunnelWidth(env, "MIRABASE_ANSWER_CONTEXTS", DEFAULT_ANSWER_CONTEXTS, 50)
}

// Per-entry limit of diversify. Unset, it takes the plan value of the profile (knowledge=2 / memory=1 / experience=1).
//
// Whether it has any effect depends on how many results the caller asks for. diversify can only evict when
// `ranked.length > topK`. The length of `ranked` depends on the profile: with `candidateBreadth="pool"` (memory /
// experience) it is the pool size (default 24), with `"configured"` (knowledge) it is the value of
// `resolveRerankReturn`.
// - Without top_k (resolveTopK default 8): ranked 24 > 8, so it evicts.
// - With top_k=50: ranked 24 < 50, so it does nothing unless MIRABASE_RERANK_POOL raises the pool above topK.
export function resolveMaxChunksPerEntry(
  env: Readonly<Record<string, string | undefined>>,
  planned: number,
): number {
  return resolveFunnelWidth(env, "MIRABASE_MAX_CHUNKS_PER_ENTRY", planned, MAX_FUNNEL_WIDTH)
}

// Relevance floor: a reranker score below this value counts as irrelevant.
//
// The default was calibrated on short entries with a different reranker model. Absolute scores are not comparable
// across models or corpus lengths, so treat the default as kept for compatibility, not as a validated threshold;
// recalibrate after changing the reranker.
//
// On long documents truly relevant hits score far lower, and the floor empties the result instead of degrading it. For
// long-document corpora turn the floor off (MIRABASE_RERANK_MIN_SCORE=off) and rely on rerank order plus topN
// truncation.
//
// Turning it off hands abstention to the answer model. The vector branch has no cosine lower bound and FTS returns on
// any bigram hit, so with a real reranker an empty result on a non-empty library can only come from this floor. Without
// it, "no answer in the library" depends on the model producing the fixed abstain sentence, detected by
// isAbstainAnswer.
//
// Do not add an all-or-nothing abstain gate on the top rerank score: absolute rerank scores cannot be calibrated for
// that.
export const DEFAULT_RERANK_MIN_SCORE = 0.1

// Returns undefined when there is no floor.
export function resolveRerankMinScore(
  env: Readonly<Record<string, string | undefined>>,
): number | undefined {
  const raw = env["MIRABASE_RERANK_MIN_SCORE"]?.trim()
  if (raw === undefined || raw === "") return DEFAULT_RERANK_MIN_SCORE
  if (raw.toLowerCase() === "off" || raw.toLowerCase() === "none") return undefined
  const parsed = Number.parseFloat(raw)
  // An invalid value falls back to the default, not to no floor: turning the floor off must be explicit.
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return DEFAULT_RERANK_MIN_SCORE
  return parsed
}

// Number of results requested from the reranker. The default is the whole pool, so diversify can pick up to top_k under
// the per-entry limit from the full reranked list; a smaller return would cut other entries before diversify runs. The
// reranker receives the same documents either way.
//
// Deliberately not coupled to the floor: the floor is an absolute quality threshold and topN is breadth, with different
// failure modes and calibration.
//
// Unset / "pool" / "all" = whole pool; a number = explicit count (may be below topK), still clamped to the pool size so
// top_n never exceeds the documents sent. Invalid values fall back to the default.
//
// The memory and experience profiles bypass this setting: their `candidateBreadth` is "pool" and the call site uses
// pool.length without calling this function. To widen those paths, change MIRABASE_RERANK_POOL.
export function resolveRerankReturn(
  env: Readonly<Record<string, string | undefined>>,
  poolSize: number,
): number {
  const raw = env["MIRABASE_RERANK_RETURN"]?.trim()
  if (raw === undefined || raw === "") return poolSize
  const lowered = raw.toLowerCase()
  if (lowered === "pool" || lowered === "all") return poolSize
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isInteger(parsed) || String(parsed) !== raw || parsed < 1) return poolSize
  return Math.min(parsed, poolSize)
}
