import { lexicalQuery } from "@mirabase/lexical"

/**
 * `explain: true` of the developer API: how each hit was produced.
 *
 * Nothing runs without `explain`. The recorder is created only on request and every record point is `explain?.x(...)`,
 * so candidates, rerank, floor and packing are computed identically (`retrieval-explain.test.ts` compares the same
 * request with and without it). The recorder only observes: it does not mutate the arrays it receives and nothing it
 * returns flows back into recall.
 *
 * It records what recall already computes: branch ranks, fused rank and score, rerank position and score, why a hit
 * passed the floor, which boosts applied and which lexical terms matched. Records are per chunk; results are entries,
 * and the route layer maps chunks back.
 */

/** The branch a candidate came from. Public names; internal branch names and vendors are not exposed. */
export const EXPLAIN_BRANCHES = [
  "lexical", "dense", "dense_document", "memory", "relation", "window_lexical", "window_dense",
  "recent", "fresh_buffer", "named_file", "recent_change", "skill", "agent_profile",
] as const
export type ExplainBranch = (typeof EXPLAIN_BRANCHES)[number]

/** Why a hit passed the floor. Absent when there is no floor (the reranker returned no scores). */
export const EXPLAIN_ADMISSIONS = ["score", "lexical_match", "title_named", "pinned", "same_entry", "low_confidence_fallback"] as const
export type ExplainAdmission = (typeof EXPLAIN_ADMISSIONS)[number]

/** Rules that applied to this hit and changed its rank. */
export const EXPLAIN_BOOSTS = ["time_window", "newest_on_topic", "newest_first"] as const
export type ExplainBoost = (typeof EXPLAIN_BOOSTS)[number]

export type LexicalStrength = "strong" | "covered" | "partial"

export type HitExplain = {
  readonly found_by: readonly { readonly branch: ExplainBranch; readonly rank: number }[]
  readonly fused?: { readonly rank: number; readonly score: number }
  readonly rerank?: { readonly rank: number; readonly score: number; readonly pass?: string }
  readonly matched_terms?: readonly string[]
  readonly lexical?: LexicalStrength
  readonly admitted_by?: ExplainAdmission
  readonly boosts?: readonly ExplainBoost[]
  /**
   * For a question about the present, the date used to move this hit ahead of (or behind) others on the same subject.
   */
  readonly reordered_by_date?: string
  /** Context entry: a summary the server computed over the whole table, not a retrieval hit. */
  readonly computed_table?: true
}

export type ExplainSummary = {
  /** Terms used for lexical retrieval (Chinese is split into bigrams). */
  readonly terms: readonly string[]
  /** Number of candidates per branch. Branches that did not run or returned nothing are absent. */
  readonly candidates: readonly { readonly branch: ExplainBranch; readonly count: number }[]
  readonly fused_count: number
  readonly rerank: { readonly applied: boolean; readonly pool: number; readonly below_floor: number }
  /** Sub-questions searched separately when one sentence asks several things (model tiers of context and answer). */
  readonly clauses?: readonly string[]
  /**
   * The planning step of context and answer (`context-router/planner-run.ts`): whether it planned, why not, and the
   * plan structure.
   */
  readonly plan?: ExplainPlan
}

/**
 * Structure of the plan. Like `clauses`, the `needs` queries are derived from the caller's own task; they are returned
 * in this response only and are not stored in traces or request logs. `reason` is a fixed word.
 */
export type ExplainPlan = {
  readonly status: "planned" | "cached" | "fallback" | "skipped"
  readonly reason?: string
  /** Time spent on the model call (0 on a cache hit). */
  readonly latency_ms: number
  readonly task_kind?: string
  readonly needs?: readonly { readonly query: string; readonly sources: readonly string[]; readonly implicit: boolean }[]
  readonly time_window?: boolean
  readonly aggregate?: boolean
  readonly current?: boolean
  readonly named_files?: number
  /**
   * Coverage check of `deep`: how many needs had no support after the first pass and how many were filled; the reason
   * when it was skipped.
   */
  readonly coverage?: { readonly gaps: number; readonly filled: number; readonly skipped?: string }
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] }
type ChunkRecord = Mutable<Omit<HitExplain, "found_by" | "fused" | "boosts" | "matched_terms">> & {
  boosts: Set<ExplainBoost>
  matched: Set<string>
}

/** The branches that enter RRF fusion: the fused score is computed from their ranks (`rrfFuse`). */
const FUSED_BRANCHES: ReadonlySet<ExplainBranch> = new Set(["lexical", "dense", "dense_document", "memory", "relation", "window_lexical", "window_dense"])
/** Same as `RRF_K` in `recall-candidates.ts`: rank r (from 1) contributes 1 / (RRF_K + r). */
const RRF_K = 60

/** Minimal candidate shape, satisfied by `CandidateRef` and by fresh-buffer hits. */
export type ExplainRef = { readonly chunkId: string; readonly score?: number }

export type ExplainRecorder = {
  /**
   * Candidates of one branch, in its order. When a branch is recorded twice (time window, sub-question) the best rank
   * wins.
   */
  branch(branch: ExplainBranch, refs: readonly ExplainRef[]): void
  /** Order after RRF fusion. */
  fused(refs: readonly ExplainRef[]): void
  /**
   * Chunks that passed the authorization recheck (`rehydrateAuthorizedRecallCandidates`). Counts, ranks and fused
   * scores are computed over these chunks only: candidates are fetched by tenant and Space before authorization, while
   * read roots, other agents' private memory and per-entry permissions are checked in the recheck. A candidate the
   * caller cannot read must not appear in any number, not even as a count of candidates ahead. May be called several
   * times; the union is used.
   */
  authorized(chunkIds: Iterable<string>): void
  /**
   * Order and scores fused again over readable chunks in the selection stage (`readableFusion` of
   * `selectAuthorizedRecallHits`). When recorded, `fused` uses these, which equal the hit's `score` when the reranker
   * returned no scores. The whole-question pass wins; sub-question passes only fill gaps.
   */
  readableFused(pass: string, refs: readonly { readonly chunkId: string; readonly score: number }[]): void
  /** Terms matched by the lexical branch and the match strength. */
  lexical(chunkId: string, terms: readonly string[], strength: LexicalStrength): void
  /** Result of one rerank pass, in rerank order. `pass` distinguishes the whole question from sub-questions. */
  rerank(pass: string, ranked: readonly { readonly chunkId: string; readonly score: number }[]): void
  admitted(chunkId: string, reason: ExplainAdmission): void
  boost(chunkId: string, boost: ExplainBoost): void
  reorderedByDate(chunkId: string, date: string): void
  belowFloor(count: number): void
  pool(size: number): void
  rerankApplied(applied: boolean): void
  clauses(clauses: readonly string[]): void
  /** Structure of the planning step; the last call wins. */
  plan(plan: ExplainPlan): void
  /** Terms of the whole question: the same `lexicalQuery` output the lexical branch uses. */
  query(text: string, contentTermsOnly: boolean): void
  hit(chunkId: string): HitExplain | undefined
  summary(): ExplainSummary
}

export function createExplainRecorder(): ExplainRecorder {
  const chunks = new Map<string, ChunkRecord>()
  // Every record is kept as is (chunk ids and order only): counts and ranks are computed over authorized chunks at
  // output time, because readability is not known when recording.
  const branchRuns = new Map<ExplainBranch, (readonly string[])[]>()
  const fusedRuns: (readonly string[])[] = []
  const readable = new Set<string>()
  const refused = new Map<string, { rank: number; score: number; task: boolean }>()
  let pool = 0
  let belowFloor = 0
  let applied = false
  let terms: readonly string[] = []
  let clauseList: readonly string[] | undefined
  let planned: ExplainPlan | undefined
  const record = (chunkId: string): ChunkRecord => {
    let found = chunks.get(chunkId)
    if (found === undefined) {
      found = { boosts: new Set(), matched: new Set() }
      chunks.set(chunkId, found)
    }
    return found
  }
  /** Number of readable chunks in one record. */
  const readableCount = (run: readonly string[]): number => run.reduce((sum, id) => sum + (readable.has(id) ? 1 : 0), 0)
  /**
   * Rank of the chunk in one record counting only readable chunks (from 1); `undefined` when it is not in the record.
   */
  const readableRank = (run: readonly string[], chunkId: string): number | undefined => {
    let rank = 0
    for (const id of run) {
      if (readable.has(id)) rank += 1
      if (id === chunkId) return readable.has(id) ? rank : undefined
    }
    return undefined
  }
  const bestRank = (runs: readonly (readonly string[])[], chunkId: string): number | undefined => {
    let best: number | undefined
    for (const run of runs) {
      const rank = readableRank(run, chunkId)
      if (rank !== undefined && (best === undefined || rank < best)) best = rank
    }
    return best
  }
  const foundBy = (chunkId: string): { branch: ExplainBranch; rank: number }[] => EXPLAIN_BRANCHES.flatMap((branch) => {
    const rank = bestRank(branchRuns.get(branch) ?? [], chunkId)
    return rank === undefined ? [] : [{ branch, rank }]
  })
  return {
    branch(branch, refs) {
      if (refs.length === 0) return
      const runs = branchRuns.get(branch) ?? []
      runs.push(refs.map((ref) => ref.chunkId))
      branchRuns.set(branch, runs)
    },
    fused(refs) {
      if (refs.length > 0) fusedRuns.push(refs.map((ref) => ref.chunkId))
    },
    authorized(chunkIds) {
      for (const id of chunkIds) readable.add(id)
    },
    readableFused(pass, refs) {
      const task = pass === "task"
      refs.forEach((ref, index) => {
        const known = refused.get(ref.chunkId)
        if (known === undefined || (task && !known.task)) refused.set(ref.chunkId, { rank: index + 1, score: ref.score, task })
      })
    },
    lexical(chunkId, matched, strength) {
      const entry = record(chunkId)
      for (const term of matched) entry.matched.add(term)
      const order: readonly LexicalStrength[] = ["partial", "covered", "strong"]
      if (entry.lexical === undefined || order.indexOf(strength) > order.indexOf(entry.lexical)) entry.lexical = strength
    },
    rerank(pass, ranked) {
      ranked.forEach((hit, index) => {
        const entry = record(hit.chunkId)
        // The whole-question pass wins; sub-question passes only fill chunks it did not score.
        if (entry.rerank === undefined || (entry.rerank.pass !== undefined && pass === "task")) {
          entry.rerank = { rank: index + 1, score: hit.score, ...(pass === "task" ? {} : { pass }) }
        }
      })
    },
    admitted(chunkId, reason) {
      const entry = record(chunkId)
      entry.admitted_by ??= reason
    },
    boost(chunkId, boost) {
      record(chunkId).boosts.add(boost)
    },
    reorderedByDate(chunkId, date) {
      const entry = record(chunkId)
      entry.boosts.add("newest_first")
      entry.reordered_by_date = date
    },
    belowFloor(count) { belowFloor += count },
    pool(size) { pool = Math.max(pool, size) },
    rerankApplied(value) { applied ||= value },
    clauses(list) { if (list.length > 0) clauseList = list },
    plan(value) { planned = value },
    query(text, contentTermsOnly) {
      terms = lexicalQuery(text, undefined, contentTermsOnly ? { dropStopwords: true } : undefined).terms
    },
    hit(chunkId) {
      const entry = chunks.get(chunkId)
      const found = foundBy(chunkId)
      const fusedRank = fusedRuns.reduce<number | undefined>((first, run) => first ?? readableRank(run, chunkId), undefined)
      if (entry === undefined && found.length === 0 && fusedRank === undefined && !refused.has(chunkId)) return undefined
      // The fused score is recomputed from readable ranks (same formula as `rrfFuse`): the original score reflects
      // unreadable candidates ranked ahead.
      const again = refused.get(chunkId)
      const fused = again !== undefined ? { rank: again.rank, score: again.score } : fusedRank === undefined ? undefined
        : { rank: fusedRank, score: found.reduce((sum, item) => sum + (FUSED_BRANCHES.has(item.branch) ? 1 / (RRF_K + item.rank) : 0), 0) }
      return toHitExplain(found, fused, entry ?? { boosts: new Set(), matched: new Set() })
    },
    summary() {
      return {
        terms,
        candidates: EXPLAIN_BRANCHES.flatMap((branch) => {
          const count = Math.max(0, ...(branchRuns.get(branch) ?? []).map(readableCount))
          return count === 0 ? [] : [{ branch, count }]
        }),
        fused_count: Math.max(0, ...fusedRuns.map(readableCount)),
        rerank: { applied, pool, below_floor: belowFloor },
        ...(clauseList === undefined ? {} : { clauses: clauseList }),
        ...(planned === undefined ? {} : { plan: planned }),
      }
    },
  }
}

function toHitExplain(
  found: readonly { readonly branch: ExplainBranch; readonly rank: number }[],
  fused: { readonly rank: number; readonly score: number } | undefined,
  entry: ChunkRecord,
): HitExplain {
  const { boosts, matched, ...rest } = entry
  return {
    found_by: found,
    ...(fused === undefined ? {} : { fused: { rank: fused.rank, score: roundScore(fused.score) } }),
    ...(rest.rerank === undefined ? {} : { rerank: { ...rest.rerank, score: roundScore(rest.rerank.score) } }),
    ...(matched.size === 0 ? {} : { matched_terms: [...matched] }),
    ...(rest.lexical === undefined ? {} : { lexical: rest.lexical }),
    ...(rest.admitted_by === undefined ? {} : { admitted_by: rest.admitted_by }),
    ...(boosts.size === 0 ? {} : { boosts: EXPLAIN_BOOSTS.filter((boost) => boosts.has(boost)) }),
    ...(rest.reordered_by_date === undefined ? {} : { reordered_by_date: rest.reordered_by_date }),
    ...(rest.computed_table === undefined ? {} : { computed_table: rest.computed_table }),
  }
}

/** Rounds scores to six decimals: more is noise, and it makes two responses to the same request comparable. */
function roundScore(score: number): number {
  // Same rounding as the hit's `score` (`recall-evidence.ts`), so the same number is written identically in both
  // places.
  return Number(score.toFixed(6))
}

/**
 * Merges the chunks of one entry: branches are unioned (best rank), rerank and fused take the best-ranked chunk, boosts
 * are unioned.
 */
export function mergeHitExplains(parts: readonly HitExplain[]): HitExplain | undefined {
  if (parts.length === 0) return undefined
  if (parts.length === 1) return parts[0]
  const best = parts.toSorted((left, right) => (left.rerank?.rank ?? left.fused?.rank ?? Infinity) - (right.rerank?.rank ?? right.fused?.rank ?? Infinity))[0]!
  const branches = new Map<ExplainBranch, number>()
  for (const part of parts) {
    for (const found of part.found_by) branches.set(found.branch, Math.min(branches.get(found.branch) ?? Infinity, found.rank))
  }
  const terms = [...new Set(parts.flatMap((part) => part.matched_terms ?? []))]
  const boosts = EXPLAIN_BOOSTS.filter((boost) => parts.some((part) => part.boosts?.includes(boost) === true))
  const strengths: readonly LexicalStrength[] = ["partial", "covered", "strong"]
  const lexical = parts.flatMap((part) => part.lexical ?? []).toSorted((left, right) => strengths.indexOf(right) - strengths.indexOf(left))[0]
  return {
    ...best,
    found_by: EXPLAIN_BRANCHES.flatMap((branch) => {
      const rank = branches.get(branch)
      return rank === undefined ? [] : [{ branch, rank }]
    }),
    ...(terms.length === 0 ? {} : { matched_terms: terms }),
    ...(lexical === undefined ? {} : { lexical }),
    ...(boosts.length === 0 ? {} : { boosts }),
  }
}

/**
 * Maps each sentence of the answer to its citations. A sentence ends at `。！？!?；;` or a line break; an ASCII period must
 * be followed by whitespace, the end or a citation mark, so "3.5" is not split. A `[cN]` right after the end
 * punctuation belongs to that sentence. `Intl.Segmenter` is not used: it breaks after `[`.
 */
export function answerSentences(answer: string): readonly { readonly text: string; readonly citation_ids: readonly string[] }[] {
  const sentences: { text: string; citation_ids: string[] }[] = []
  let start = 0
  const push = (end: number): void => {
    const text = answer.slice(start, end).trim()
    start = end
    if (text !== "") sentences.push({ text, citation_ids: citationIdsIn(text) })
  }
  for (let index = 0; index < answer.length; index += 1) {
    const char = answer[index]!
    if (char === "\n") { push(index + 1); continue }
    const terminal = "。！？!?；;".includes(char) || (char === "." && /^(?:\s|\[|$)/u.test(answer.slice(index + 1, index + 2)))
    if (!terminal) continue
    // Consumes citation marks after the sentence end (spaces allowed in between).
    const trailing = /^(?:\s*\[c[1-9]\d*\])+/u.exec(answer.slice(index + 1))
    const end = index + 1 + (trailing?.[0].length ?? 0)
    push(end)
    index = end - 1
  }
  push(answer.length)
  return sentences
}

function citationIdsIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\[(c[1-9]\d*)\]/gu)].map((match) => match[1]!))]
}
