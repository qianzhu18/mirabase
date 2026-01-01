import type { Db } from "../db/db.js"
import type { Transaction } from "@mirabase/database"

import { knowledgeCurrentView, memoryCurrentView, reduceCurrentView, MEMORY_VIEW_POLICY, KNOWLEDGE_VIEW_POLICY, type ClaimLinkRow } from "../consolidation/claim-links.js"
import type { ChunkHit } from "./chunk-hit.js"
import type { TimeHint } from "../consolidation/timeparse.js"
import type { TemporalContext } from "../consolidation/temporal-intervals.js"
import { queryTemporalIntent, type TemporalMode } from "./query-temporal-intent.js"

// Evidence ledger: for each recall, the list of qualifying and excluded evidence.
//
// Verdicts use only deterministic material: the claim's current view (revision, refutation), the time interval of the
// intent, and deduplication by claim identity. Similarity is never a verdict: it decides whether a candidate arrives
// (retrieval), not whether it counts (this layer).
export const EVIDENCE_LEDGER_VERSION = "evidence-ledger@1"

// Role predicate vocabulary. "Projects I led" and "projects I took part in" are different questions, and conflating
// them causes overcounting. Patterns come in pairs (led/participated, created/used, owned/touched) to avoid bias toward
// one side.
//
// `requiredPredicate` is set only when the question clearly asks for one role; otherwise it stays unset. Strict
// patterns require a first-person subject next to the role verb and are used to assign `requiredPredicate`.
const ROLE_PREDICATE_PATTERNS: readonly { readonly pattern: RegExp; readonly name: string }[] = [
  { pattern: /\b(?:i|we)\s+(?:have\s+)?led\b|\b(?:i|we)\s+(?:am|are)\s+(?:currently\s+)?leading\b|\bled\s+by\s+me\b/i, name: "led" },
  { pattern: /我(?:主导|带队|负责|领导)/, name: "led" },
  { pattern: /\b(?:i|we)\s+(?:have\s+)?participated\s+in\b|\b(?:i|we)\s+(?:have\s+)?worked\s+on\b/i, name: "participated_in" },
  { pattern: /我(?:参与|参加)/, name: "participated_in" },
  { pattern: /\b(?:i|we)\s+(?:have\s+)?(?:created|built|made)\b/i, name: "created" },
  { pattern: /我(?:创建|做了|建了)/, name: "created" },
  { pattern: /\b(?:i|we)\s+(?:have\s+)?(?:bought|purchased)\b/i, name: "bought" },
  { pattern: /我(?:买了|购买|购入)/, name: "bought" },
  { pattern: /\b(?:i|we)\s+(?:have\s+)?(?:owned|own)\b/i, name: "owned" },
  { pattern: /我(?:拥有|有一)/, name: "owned" },
]

// Loose patterns match the role verb alone and are used only to veto. When a question names two roles ("projects I led
// or worked on"), the strict patterns match only one, and filtering by it would exclude the other half. A false
// positive here only makes the filter more conservative.
const ROLE_MENTION_PATTERNS: readonly { readonly pattern: RegExp; readonly name: string }[] = [
  { pattern: /\b(?:led|leading|lead)\b/i, name: "led" },
  { pattern: /主导|带队|领导|负责/, name: "led" },
  { pattern: /\b(?:participated|participating|worked\s+on|working\s+on|involved\s+in|took\s+part)\b/i, name: "participated_in" },
  { pattern: /参与|参加/, name: "participated_in" },
  { pattern: /\b(?:created|creating|built|building|made|making)\b/i, name: "created" },
  { pattern: /创建|做了|建了/, name: "created" },
  { pattern: /\b(?:bought|buying|purchased|purchasing)\b/i, name: "bought" },
  { pattern: /买了|购买|购入/, name: "bought" },
  { pattern: /\b(?:owned|own|owning)\b/i, name: "owned" },
  { pattern: /拥有/, name: "owned" },
]

function distinctMatches(
  patterns: readonly { readonly pattern: RegExp; readonly name: string }[],
  query: string,
): readonly string[] {
  return [...new Set(patterns.filter((entry) => entry.pattern.test(query)).map((entry) => entry.name))]
}

export type QueryIntent = {
  readonly query: string
  // The role predicate the question explicitly asks for. Candidates with a different predicate are excluded as
  // `predicate_mismatch`. When undefined, no predicate filtering is applied.
  readonly requiredPredicate?: string
  // `count`: the question asks for a quantity. The denominator of a count answer must come from deduplicated qualifying
  // items.
  readonly aggregation: "count" | "lookup"
  readonly temporalMode: TemporalMode
  readonly timeInterval?: { readonly from?: string; readonly to?: string; readonly matched: string }
}

const COUNT_PATTERNS = [
  /how many/i,
  /number of/i,
  /count of/i,
  /多少/,
  /几个/,
  /几次/,
  /几家/,
  /几本/,
]

// Parses intent deterministically; anything unrecognized is the most conservative `lookup`. No guessing.
export function parseQueryIntent(query: string, timeHint?: TimeHint, context?: TemporalContext): QueryIntent {
  // When the question mentions two roles ("projects I led or worked on"), `requiredPredicate` stays unset: filtering by
  // a single predicate would exclude evidence that should count. Strict patterns assign, loose patterns veto.
  const assigned = distinctMatches(ROLE_PREDICATE_PATTERNS, query)
  const mentioned = distinctMatches(ROLE_MENTION_PATTERNS, query)
  const requiredPredicate = assigned.length === 1 && mentioned.length <= 1 ? assigned[0] : undefined
  return {
    query,
    aggregation: COUNT_PATTERNS.some((pattern) => pattern.test(query)) ? "count" : "lookup",
    ...queryTemporalIntent(query, timeHint, context),
    ...(requiredPredicate === undefined ? {} : { requiredPredicate }),
  }
}

export type LedgerExclusionReason =
  | "stale_or_superseded"
  | "contradicted"
  | "outside_time"
  | "not_valid_at_time"
  | "duplicate_event"
  | "missing_raw_evidence"
  // The claim's predicate differs from the role the question asks for. Applies to typed claims only: untyped means
  // unknown, not mismatched, and treating unknown as a mismatch would silently exclude most evidence.
  | "predicate_mismatch"
  // A role question requires explicit evidence and the claim's explicitness is `inferred`.
  | "inferred_only"

export type LedgerItem = {
  readonly entryId: string
  readonly chunkId: string
  // The policy plane used to judge this candidate: knowledge-tier hits use the knowledge view, memory and footprint
  // hits use the memory view. The plane follows the candidate, not the request.
  readonly plane: "memory" | "knowledge"
  readonly factId?: string
  readonly claimId?: string
  readonly valid_from?: string
  readonly valid_to?: string
}

export type LedgerExclusion = LedgerItem & { readonly reason: LedgerExclusionReason }

// Cases the ledger cannot decide. The answer must then say it cannot be determined instead of letting the model pick a
// side:
// - `conflict`: two qualifying claims have an unresolved refutes link (a refutation cycle on the memory plane, or a
//   refutation kept for audit on the knowledge plane).
// - `time`: the question has a time bound and all qualifying evidence is derived claims with unknown event time, so
//   none can be placed in the interval.
// - `count`: a count question has candidates excluded because they were not parsed into claims, so the denominator is
//   incomplete.
export type LedgerUndecided = {
  readonly kind: "conflict" | "time" | "count"
  readonly claimIds: readonly string[]
}

export type EvidenceLedger = {
  readonly version: string
  readonly policies: readonly string[]
  readonly intent: QueryIntent
  readonly qualifying: readonly LedgerItem[]
  readonly excluded: readonly LedgerExclusion[]
  readonly duplicateGroups: readonly (readonly string[])[]
  /**
   * Direct refutes links between authorized candidates. Context uses them to build citations within this response;
   * claim ids are not exposed.
   */
  readonly conflictPairs?: readonly (readonly [string, string])[]
  readonly abstention?: string
  readonly undecided?: LedgerUndecided
}

export type AnswerHitSelection = {
  readonly hits: readonly ChunkHit[]
  // `qualifying`: filtered by the ledger. `off`: disabled by configuration. `unavailable`: the ledger failed to build
  // and the answer receives raw hits only, because derived claims cannot be judged for staleness or conflict.
  readonly mode: "qualifying" | "off" | "unavailable"
}

// Selects the hits the answer may use: qualifying evidence only. Excluded candidates (stale, contradicted,
// outside_time, duplicate, missing) do not enter the prompt. When disabled by configuration all hits pass. When the
// ledger is unavailable only raw hits pass: raw text is immutable evidence already verified upstream for access and
// current version, while staleness, conflict and deduplication of derived claims need the ledger.
export function selectAnswerHits(
  finalHits: readonly ChunkHit[],
  ledger: EvidenceLedger | undefined,
  enabled: boolean,
): AnswerHitSelection {
  if (!enabled) return { hits: finalHits, mode: "off" }
  if (ledger === undefined) {
    return { hits: finalHits.filter((hit) => hit.projection === undefined), mode: "unavailable" }
  }
  const qualifying = new Set(ledger.qualifying.map((item) => JSON.stringify([item.chunkId, item.claimId])))
  const qualifyingChunks = new Set(ledger.qualifying.map((item) => item.chunkId))
  return { hits: finalHits.filter((hit) => hit.projection?.claim_id === undefined
    ? qualifyingChunks.has(hit.chunk_id)
    : qualifying.has(JSON.stringify([hit.chunk_id, hit.projection.claim_id]))), mode: "qualifying" }
}

// Questions about the current state or a change ("now", "has it changed"). Answering them needs the ledger's staleness
// and conflict verdicts. The vocabulary is deliberately narrow: generic "change", "current" and "最新" do not count ("How
// do I change my password", "What is electric current").
const STATE_PATTERNS = [
  /\b(?:now|currently|still|any\s?more|no\s+longer|used\s+to)\b|\bmy\s+(?:current|latest)\b|\b(?:switched|changed|moved)\s+to\b/i,
  /现在|目前|如今|还在|仍然|不再|改成|换成|变成|变了|曾经/,
]

// Whether the question needs a ledger verdict to answer: count, time bound, role, or current state or change.
export function requiresLedgerJudgement(intent: QueryIntent): boolean {
  return intent.aggregation === "count" ||
    intent.temporalMode === "as_of" || intent.temporalMode === "current" ||
    intent.timeInterval !== undefined ||
    intent.requiredPredicate !== undefined ||
    STATE_PATTERNS.some((pattern) => pattern.test(intent.query))
}

export type UndeterminedReason = "ledger_unavailable" | LedgerUndecided["kind"]

// Whether the answer must say it cannot be determined, and why. With the ledger unavailable, a question that needs a
// verdict is always undetermined; a plain lookup is answered while raw hits remain and is undetermined when none remain
// (the candidates were found but cannot be verified). With the ledger available only its own `undecided` counts.
export function undeterminedReason(
  selection: AnswerHitSelection,
  finalHits: readonly ChunkHit[],
  ledger: EvidenceLedger | undefined,
  intent: QueryIntent,
): UndeterminedReason | undefined {
  if (selection.mode === "unavailable") {
    if (finalHits.length === 0) return undefined
    if (requiresLedgerJudgement(intent) || selection.hits.length === 0) return "ledger_unavailable"
    return undefined
  }
  if (selection.mode === "qualifying") return ledger?.undecided?.kind
  return undefined
}

type LedgerClaimRow = {
  readonly id: string
  readonly source_fact_id: string
  readonly valid_from: string | null
  readonly recorded_from: string
  readonly recorded_to: string | null
  readonly typing: string
  readonly predicate: { readonly name?: unknown } | null
  readonly explicitness: string | null
}

// Predicate filtering applies only to typed claims and only when the question asks for a role: untyped means unknown,
// and without a required role every predicate qualifies.
function roleExclusion(
  intent: QueryIntent,
  claim: LedgerClaimRow,
): Extract<LedgerExclusionReason, "predicate_mismatch" | "inferred_only"> | undefined {
  if (intent.requiredPredicate === undefined) return undefined
  if (claim.typing !== "typed") return undefined
  const name = claim.predicate?.name
  if (typeof name === "string" && name !== intent.requiredPredicate) return "predicate_mismatch"
  if (claim.explicitness === "inferred") return "inferred_only"
  return undefined
}

function isoTime(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  const time = new Date(value)
  return Number.isNaN(time.getTime()) ? undefined : time.toISOString()
}

type Validity = { readonly from?: string; readonly to?: string; readonly unknown: boolean; readonly withdrawn: boolean }

function claimValidity(claim: LedgerClaimRow, claims: ReadonlyMap<string, LedgerClaimRow>, links: readonly ClaimLinkRow[]): Validity {
  const successors = links.filter((link) => (link.kind === "updates" || link.kind === "supersedes") && link.object_claim_id === claim.id)
  const ends = successors.map((link) => isoTime(claims.get(link.subject_claim_id)?.valid_from))
  const from = isoTime(claim.valid_from)
  const to = ends.filter((end): end is string => end !== undefined).sort()[0]
  return {
    ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }),
    unknown: from === undefined || ends.some((end) => end === undefined) || (to !== undefined && from !== undefined && to < from),
    // A close without a successor is a withdrawal; a historical question must not revive it.
    withdrawn: claim.recorded_to !== null && successors.length === 0,
  }
}

function outsideValidity(validity: Validity, intent: QueryIntent): boolean {
  const interval = intent.timeInterval
  if (interval === undefined || validity.unknown) return false
  // A correction effective at the same instant reduces the old version to an empty interval; it must not be revived for
  // falling inside the question's interval.
  if (validity.from !== undefined && validity.to !== undefined && validity.from === validity.to) return true
  if (intent.temporalMode === "as_of" && interval.to === undefined) {
    const at = isoTime(interval.from)
    return at !== undefined && ((validity.from !== undefined && at < validity.from) || (validity.to !== undefined && at >= validity.to))
  }
  const from = isoTime(interval.from)
  const to = isoTime(interval.to)
  return (from !== undefined && validity.to !== undefined && validity.to <= from)
    || (to !== undefined && validity.from !== undefined && validity.from >= to)
}

// Builds the ledger over the final candidate set, after RRF, rerank and diversification and before answer assembly.
// Read-only and deterministic. The caller downgrades a failure to an error marker in the trace; a ledger failure must
// never affect recall itself.
export async function buildEvidenceLedger(
  db: Db | Transaction,
  tenant: string,
  intent: QueryIntent,
  candidates: readonly ChunkHit[],
): Promise<EvidenceLedger> {
  const factIds = [...new Set(
    candidates.flatMap((hit) => (hit.projection === undefined ? [] : [hit.projection.fact_id])),
  )]
  const claimRows = factIds.length === 0
    ? { rows: [] as LedgerClaimRow[] }
    : await db.query<LedgerClaimRow>(
      `SELECT id, source_fact_id, valid_from, recorded_from, recorded_to, typing, predicate, explicitness
         FROM claims
        WHERE tenant = $1 AND source_fact_id = ANY($2::text[])
        ORDER BY recorded_from, id`,
      [tenant, factIds],
    )
  const openClaimByFact = new Map<string, LedgerClaimRow>()
  const factsWithAnyClaim = new Set<string>()
  for (const row of claimRows.rows) {
    factsWithAnyClaim.add(row.source_fact_id)
    if (row.recorded_to === null) openClaimByFact.set(row.source_fact_id, row)
  }

  // Loads only the seeds' direct links and endpoints, without expanding further. Revision links point from new to old.
  const seedIds = claimRows.rows.map((row) => row.id)
  const links = seedIds.length === 0 ? { rows: [] as ClaimLinkRow[] } : await db.query<ClaimLinkRow>(
    `SELECT id, kind, subject_claim_id, object_claim_id, rule, rule_version FROM claim_links
      WHERE tenant = $1 AND (subject_claim_id = ANY($2::text[]) OR object_claim_id = ANY($2::text[]))
      ORDER BY recorded_at, id`, [tenant, seedIds],
  )
  const endpointIds = [...new Set(links.rows.flatMap((link) => [link.subject_claim_id, link.object_claim_id]))]
    .filter((id) => !seedIds.includes(id))
  const endpoints = endpointIds.length === 0 ? { rows: [] as LedgerClaimRow[] } : await db.query<LedgerClaimRow>(
    `SELECT id, source_fact_id, valid_from, recorded_from, recorded_to, typing, predicate, explicitness FROM claims
      WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY recorded_from, id`, [tenant, endpointIds],
  )
  const allClaims = new Map([...claimRows.rows, ...endpoints.rows].map((claim) => [claim.id, claim]))
  const validity = new Map([...allClaims.values()].map((claim) => [claim.id, claimValidity(claim, allClaims, links.rows)]))
  const historical = intent.temporalMode === "as_of" || intent.temporalMode === "range"
  // The historical view replaces only the staleness criterion; refutes still use the same grounded reducer and both
  // planes keep their rules.
  const temporalClaims = [...allClaims.values()].map((claim) => ({
    ...claim,
    recorded_to: validity.get(claim.id)?.withdrawn === true || outsideValidity(validity.get(claim.id)!, intent) ? "excluded" : null,
  }))
  const temporalLinks = links.rows.filter((link) => link.kind !== "updates" && link.kind !== "supersedes")

  // The plane follows the candidate: one recall can hit both the knowledge and memory tiers, and each claim is judged
  // by its own plane's reducer. The knowledge plane never excludes on refutes.
  const scope = { claimIds: claimRows.rows.map((row) => row.id) }
  const memoryView = historical
    ? reduceCurrentView(MEMORY_VIEW_POLICY, temporalClaims, temporalLinks, { refutesExclude: true })
    : await memoryCurrentView(db, tenant, scope)
  const knowledgeView = historical
    ? reduceCurrentView(KNOWLEDGE_VIEW_POLICY, temporalClaims, temporalLinks, { refutesExclude: false })
    : await knowledgeCurrentView(db, tenant, scope)
  const exclusionByPlane = {
    memory: new Map(memoryView.excluded.map((item) => [item.claimId, item.reason])),
    knowledge: new Map(knowledgeView.excluded.map((item) => [item.claimId, item.reason])),
  } as const

  const qualifying: LedgerItem[] = []
  const excluded: LedgerExclusion[] = []
  const seenClaims = new Map<string, string[]>()
  const timeUnknown = new Set<string>()
  for (const hit of candidates) {
    const plane = hit.tier === "knowledge" ? "knowledge" as const : "memory" as const
    const factId = hit.projection?.fact_id
    const base: LedgerItem = {
      entryId: hit.entry_id,
      chunkId: hit.chunk_id,
      plane,
      ...(factId === undefined ? {} : { factId }),
    }
    if (factId === undefined) {
      // A raw hit is immutable evidence; the claim layer has no reason to exclude it.
      qualifying.push(base)
      continue
    }
    const factClaims = claimRows.rows.filter((claim) => claim.source_fact_id === factId)
    const claim = hit.projection?.claim_id === undefined ? historical
      ? factClaims.find((row) => {
          const time = validity.get(row.id)!
          return !time.withdrawn && !time.unknown && !outsideValidity(time, intent)
        }) ?? factClaims.at(-1)
      : openClaimByFact.get(factId)
      : factClaims.find((row) => row.id === hit.projection?.claim_id)
    if (claim === undefined) {
      const last = factClaims.at(-1)
      const time = last === undefined ? undefined : validity.get(last.id)
      // Claims that all closed without a successor mean withdrawn or deleted information (`stale`); no claims at all
      // means the source was not parsed (`missing`). Do not mix the two: downstream trusts these reason codes
      // literally.
      excluded.push({
        ...base,
        ...(time?.from === undefined ? {} : { valid_from: time.from }),
        ...(time?.to === undefined || time.unknown ? {} : { valid_to: time.to }),
        reason: factsWithAnyClaim.has(factId) ? "stale_or_superseded" : "missing_raw_evidence",
      })
      continue
    }
    const time = validity.get(claim.id)!
    const withClaim: LedgerItem = {
      ...base, claimId: claim.id,
      ...(time.from === undefined ? {} : { valid_from: time.from }),
      ...(time.to === undefined || time.unknown ? {} : { valid_to: time.to }),
    }
    if (historical && outsideValidity(time, intent)) {
      excluded.push({ ...withClaim, reason: intent.temporalMode === "as_of" ? "not_valid_at_time" : "outside_time" })
      continue
    }
    const viewReason = exclusionByPlane[plane].get(claim.id)
    if (viewReason !== undefined) {
      excluded.push({ ...withClaim, reason: viewReason })
      continue
    }
    // The role check runs after the time check and before deduplication: a mismatched candidate must not take a claim's
    // deduplication slot, or a qualifying copy of the same claim would be marked `duplicate_event`.
    const roleReason = roleExclusion(intent, claim)
    if (roleReason !== undefined) {
      excluded.push({ ...withClaim, reason: roleReason })
      continue
    }
    if (intent.temporalMode === "as_of" && (time.unknown || intent.timeInterval?.from === undefined)) {
      timeUnknown.add(claim.id)
      excluded.push({ ...withClaim, reason: "not_valid_at_time" })
      continue
    }
    const duplicates = seenClaims.get(claim.id)
    if (duplicates !== undefined) {
      duplicates.push(hit.chunk_id)
      excluded.push({ ...withClaim, reason: "duplicate_event" })
      continue
    }
    seenClaims.set(claim.id, [hit.chunk_id])
    qualifying.push(withClaim)
  }

  const duplicateGroups = [...seenClaims.values()].filter((group) => group.length > 1)
  const conflictPairs: [string, string][] = []
  const itemsWithClaim = [...qualifying, ...excluded]
  for (const link of links.rows) {
    if (link.kind !== "refutes" || allClaims.get(link.subject_claim_id)?.recorded_to !== null || allClaims.get(link.object_claim_id)?.recorded_to !== null) continue
    const left = itemsWithClaim.filter((item) => item.claimId === link.subject_claim_id)
    const right = itemsWithClaim.filter((item) => item.claimId === link.object_claim_id)
    for (const a of left) for (const b of right) if (a.chunkId !== b.chunkId) conflictPairs.push([a.chunkId, b.chunkId])
  }
  let undecided = await findUndecided(db, tenant, intent, qualifying, excluded, allClaims)
  // Earlier than known history, or missing a validity period or reference anchor: the state at that time cannot be
  // determined, which is different from not found.
  if (undecided?.kind !== "conflict" && intent.temporalMode === "as_of" && factIds.length > 0) {
    const dated = claimRows.rows.filter((claim) => validity.get(claim.id)?.withdrawn !== true && roleExclusion(intent, claim) === undefined)
    const qualified = new Set(qualifying.flatMap((item) => item.claimId === undefined ? [] : [item.claimId]))
    const resolved = new Set(qualified)
    // Once A is selected in a revision chain, a future successor B that starts after T must not cause a false unknown.
    let changed = true
    while (changed) {
      changed = false
      for (const link of links.rows) {
        if (link.kind !== "updates" && link.kind !== "supersedes") continue
        if (resolved.has(link.subject_claim_id) === resolved.has(link.object_claim_id)) continue
        resolved.add(link.subject_claim_id)
        resolved.add(link.object_claim_id)
        changed = true
      }
    }
    if (timeUnknown.size > 0 || dated.some((claim) => {
      if (resolved.has(claim.id)) return false
      const from = validity.get(claim.id)?.from
      const end = isoTime(intent.timeInterval?.to)
      const at = isoTime(intent.timeInterval?.from)
      return from !== undefined && (end === undefined ? at !== undefined && at < from : end <= from)
    })) undecided = { kind: "time", claimIds: dated.map((claim) => claim.id).sort() }
  }
  return {
    version: EVIDENCE_LEDGER_VERSION,
    policies: [memoryView.policy, knowledgeView.policy],
    intent,
    qualifying,
    excluded,
    duplicateGroups,
    ...(conflictPairs.length === 0 ? {} : { conflictPairs }),
    ...(qualifying.length === 0 && candidates.length > 0
      ? { abstention: "no_qualifying_evidence" }
      : {}),
    // An undecided count is kept even with zero qualifying items: all candidates missing from the denominator is not
    // the same as not found. Conflict and time arise only when qualifying items exist.
    ...(undecided === undefined ? {} : { undecided }),
  }
}

// Looks for undecidable cases among qualifying evidence only. The order is fixed (conflict, time, count), so the same
// candidates always give the same result.
async function findUndecided(
  db: Db | Transaction,
  tenant: string,
  intent: QueryIntent,
  qualifying: readonly LedgerItem[],
  excluded: readonly LedgerExclusion[],
  claimsById: ReadonlyMap<string, LedgerClaimRow>,
): Promise<LedgerUndecided | undefined> {
  const qualifyingClaims = [...new Set(qualifying.flatMap((item) => (item.claimId === undefined ? [] : [item.claimId])))]
  if (qualifyingClaims.length >= 2) {
    const refutes = await db.query<{ readonly subject_claim_id: string; readonly object_claim_id: string }>(
      `SELECT subject_claim_id, object_claim_id
         FROM claim_links
        WHERE tenant = $1 AND kind = 'refutes'
          AND subject_claim_id = ANY($2::text[]) AND object_claim_id = ANY($2::text[])
        ORDER BY recorded_at, id`,
      [tenant, qualifyingClaims],
    )
    const first = refutes.rows.find((row) => row.subject_claim_id !== row.object_claim_id)
    if (first !== undefined) {
      return { kind: "conflict", claimIds: [first.subject_claim_id, first.object_claim_id].sort() }
    }
  }
  if (intent.timeInterval !== undefined && qualifying.length > 0) {
    const undated = qualifying.every((item) => {
      if (item.factId === undefined) return false
      return item.claimId !== undefined && claimsById.get(item.claimId)?.valid_from === null
    })
    if (undated) return { kind: "time", claimIds: qualifyingClaims.sort() }
  }
  if (intent.aggregation === "count" && excluded.some((item) => item.reason === "missing_raw_evidence")) {
    return { kind: "count", claimIds: qualifyingClaims.sort() }
  }
  return undefined
}
