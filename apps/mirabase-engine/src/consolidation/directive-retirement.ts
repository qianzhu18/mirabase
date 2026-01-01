import type { Queryable } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { AGENT_CONVERSATION_SOURCE_TYPE } from "../entries/source-types.js"
import { directiveKeywords, directiveTime, keywordNeedle, keywordOccursIn, normalizedForDirectives, transcriptTimeAt } from "../memory/directive-keywords.js"
import { ingestFacts } from "../memory/facts.js"
import { recordMemoryRelations, withdrawnAtUserRequestSql, withdrawStandingProvenance } from "../memory/provenance.js"
import { CANDIDATE_REVIEW_STATE, entryIdOfDistilledFact } from "./entry-distillation.js"
import { entriesInDirectiveReach } from "../memory/directive-reach.js"
import { factsFoldedFrom, factsFoldedInto, isClosedReviewState, standingFactSql } from "./fact-links.js"
import { forgetAnswerReplays } from "../requests/idempotency.js"
import { markTopicsForRenaming } from "../knowledge/topics/forget.js"
import { markTopicsOfFactsStale } from "../lifecycle/knowledge-erase.js"
import { log } from "../observability/logger.js"

/**
 * User directives on the write path (`MIRABASE_MEMORY_DIRECTIVES=apply`, `/v2` conversation batches only).
 *
 * Distillation records "forget X" / "do not bring up X" as a fact of kind `directive` (`DIRECTIVE_EXTRACTION_RULES`).
 * The read path masks the sentences it covers (`recall/directive-masking.ts`); here the memories it covers are retired
 * by the provenance rules, with reason `user_request`:
 *
 * - the fact is marked `deleted` through `ingestFacts` (the dual write closes its claims), it stays in its entry's
 *   ledger and keeps its text, so it can come back;
 * - its provenance rows become `retired` with reason `user_request` and remember the status it had (`memory_status`);
 * - a `forgets` relation from the directive to the fact records which request retired it (`memory_relations`).
 *
 * A fact is covered by a directive of its own Space when its statement or one of its quotes contains the directive's
 * first (identifying) keyword as a word (`keywordOccursIn`), it was said before the request (`saidAt`: the message
 * time, not when the event happened), and its source entry is within the directive's reach
 * (`memory/directive-reach.ts`: the memory scope and label lane of the batch the request was said in, and what the
 * writer of that batch could read): the same test as the read path, so what is masked and what is retired agree. A
 * fact said after the request is left alone (the user may say it again on purpose), and so is a fact the writer of the
 * request could not read: one customer's request in a shared Space does not retire another's memories.
 *
 * The same test reaches facts that are on record without being in effect (`standingFactSql`): a fact corrected,
 * rejected, merged away or replaced before the request, and a candidate awaiting review. They are not in effect, so
 * there is nothing to retire, but their text is readable (`status=superseded|rejected|candidate`, and with `as_of` as
 * they stood earlier). Their rows are marked withdrawn (`withdrawStandingProvenance`) and the request is linked to
 * them; every read leaves a fact so marked out (`cloud-api/memory-view.ts`). And a covered fact takes with it the facts
 * a dreaming approval closed in its favour (`factsFoldedInto`: merged sources and the older wordings it replaced),
 * which need not contain the keyword: they are earlier versions of the same matter.
 *
 * It runs inside the distillation commit of an entry: the facts of that entry are checked against every directive of
 * the Space, and a directive written by this commit is checked against every fact of the Space. A re-distillation that
 * writes a covered fact back in effect is therefore retired again in the same transaction; `user_request` rows are
 * final for the automatic rules (`PROVENANCE_REASONS`). Only `POST /v2/forget-requests/{id}/undo` brings them back
 * (`cloud-api/forget-requests.ts`).
 *
 * Who may give a directive is decided before it is stored (`memory/directive-guard.ts`: the user's own words in a
 * message of role `user`), not here: this module applies every directive on record. A request that covers unusually
 * many memories at once is not held back (the user may mean it) but is logged (`WIDE_DIRECTIVE_MEMORIES`), so a
 * keyword that swallowed a whole topic is seen.
 */

export const FORGETS_RELATION = "forgets" as const
export const USER_REQUEST_REASON = "user_request" as const

/**
 * From this many memories covered by one new request, the commit logs `directive.wide_retirement` (ids and counts, no
 * text). A real "forget X" names one matter and covers a handful of memories; far more means a broad keyword, or a
 * request that should not have been accepted.
 */
export const WIDE_DIRECTIVE_MEMORIES = 25

export type SpaceDirective = {
  readonly id: string
  /** The conversation batch the request was distilled from; decides its reach (`entriesInDirectiveReach`). */
  readonly entryId: string
  readonly keywords: readonly string[]
  /** When the request was made (ms). */
  readonly at: number
}

/** Directives in effect in a Space: live `directive` facts with a current claim and a live source in the Space. */
export async function readSpaceDirectives(db: Queryable, tenant: string, spaceId: string): Promise<readonly SpaceDirective[]> {
  const rows = await db.query<{ readonly id: string; readonly keywords: string | null; readonly said_at: string }>(
    `SELECT DISTINCT f.id, c.predicate ->> 'object' AS keywords, COALESCE(f.valid_from, c.valid_from, f.created_at)::text AS said_at
       FROM facts f
       JOIN claims c ON c.tenant = f.tenant AND c.source_fact_id = f.id AND c.recorded_to IS NULL
       JOIN memory_provenance p ON p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id AND p.state = 'live'
       JOIN entries en ON en.tenant = p.tenant AND en.id = p.entry_id
      WHERE f.tenant = $1 AND en.collection_id = $2 AND en.deleted = FALSE AND f.kind = 'directive' AND f.status = 'active'
      ORDER BY f.id`,
    [tenant, spaceId],
  )
  return rows.rows.flatMap((row) => {
    const keywords = directiveKeywords(row.keywords)
    const at = directiveTime(row.said_at)
    const entryId = entryIdOfDistilledFact(row.id)
    return keywords.length === 0 || Number.isNaN(at) || entryId === undefined ? [] : [{ id: row.id, entryId, keywords, at }]
  })
}

/** The entry a fact is read through: the one its id names, as for every read (`memory-view.ts`). */
function ownerOf(fact: { readonly id: string; readonly supports?: readonly { readonly entry_id: string }[] }): string | undefined {
  return entryIdOfDistilledFact(fact.id) ?? fact.supports?.[0]?.entry_id
}

/** For each directive, which of these entries it may act on (`entriesInDirectiveReach`). */
async function reachOf(
  engine: Engine,
  directives: readonly SpaceDirective[],
  entryIds: readonly string[],
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const reach = new Map<string, ReadonlySet<string>>()
  const owners = [...new Set(entryIds)]
  for (const directive of directives) reach.set(directive.id, await entriesInDirectiveReach(engine.db, engine.tenant, { factId: directive.id, entryId: directive.entryId }, owners))
  return reach
}

function reaches(reach: ReadonlyMap<string, ReadonlySet<string>>, directive: SpaceDirective, fact: { readonly id: string; readonly supports?: readonly { readonly entry_id: string }[] }): boolean {
  const owner = ownerOf(fact)
  return owner !== undefined && reach.get(directive.id)?.has(owner) === true
}

type CandidateRow = {
  readonly id: string
  readonly status: string
  readonly review_state: string | null
  /** Already withdrawn at the user's request (by any request). */
  readonly withdrawn: boolean
  readonly statement: string
  readonly sources: unknown
  /** One element per supporting entry of the Space (see `saidAt`). */
  readonly supports: readonly CandidateSupport[]
}

type CandidateSupport = {
  readonly entry_id: string
  /** Set for a conversation batch: when its earliest message was sent. */
  readonly occurred_ms: number | null
  /** When the entry was written to Mirabase. */
  readonly created_ms: number
  /** Text of the current version, read only for conversation batches (to find the message a quote is in). */
  readonly content: string | null
}

/**
 * Facts in effect in the Space (optionally only those supported by one entry, or only these ids) whose statement or
 * quotes contain one of the keywords' needles. SQL only narrows the rows; `covers` decides with the read path's test.
 */
async function coveredCandidates(
  db: Queryable,
  tenant: string,
  input: {
    readonly spaceId: string
    readonly entryId: string | undefined
    readonly factIds?: readonly string[]
    readonly keywords: readonly string[]
    /**
     * Also memories already retired at the user's request (`user_request` rows), so that every request covering a
     * memory is linked to it, not only the first.
     */
    readonly withdrawn?: boolean
    /** Also facts on record that are not in effect: closed ones and candidates (`standingFactSql`), on any entry of the Space. */
    readonly standing?: boolean
  },
): Promise<readonly CandidateRow[]> {
  return (await db.query<CandidateRow>(
    `SELECT f.id, f.status, f.review_state, f.statement, f.sources, ${withdrawnAtUserRequestSql("f")} AS withdrawn,
            json_agg(json_build_object(
              'entry_id', e.id,
              'occurred_ms', CASE WHEN e.source_type = $6 THEN (extract(epoch FROM e.occurred_at) * 1000)::float8 END,
              'created_ms', (extract(epoch FROM e.created_at) * 1000)::float8,
              'content', CASE WHEN e.source_type = $6 THEN (
                SELECT d.content FROM documents d WHERE d.version_id = e.current_version_id ORDER BY d.created_at DESC LIMIT 1) END
            ) ORDER BY e.id) AS supports
       FROM facts f
       JOIN memory_provenance p ON p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id
        AND (p.state IN ('live', 'stale') OR ($7 AND p.state = 'retired' AND p.reason = '${USER_REQUEST_REASON}')
          OR ($8 AND ${standingFactSql("f")}))
       JOIN entries e ON e.tenant = p.tenant AND e.id = p.entry_id
      WHERE f.tenant = $1 AND e.collection_id = $2 AND (e.deleted = FALSE OR ($8 AND ${standingFactSql("f")}))
        AND ($3::text IS NULL OR e.id = $3)
        AND ($5::text[] IS NULL OR f.id = ANY($5::text[]))
        AND f.kind <> 'directive' AND (f.status <> 'deleted' OR $7 OR ($8 AND ${standingFactSql("f")}))
        AND EXISTS (
          SELECT 1 FROM unnest($4::text[]) AS k (word)
           WHERE strpos(lower(normalize(f.statement || ' ' || f.sources::text, NFKC)), k.word) > 0)
      GROUP BY f.id, f.tenant, f.status, f.review_state, f.statement, f.sources
      ORDER BY f.id`,
    [
      tenant, input.spaceId, input.entryId ?? null, [...new Set(input.keywords.map(keywordNeedle))],
      input.factIds === undefined ? null : [...input.factIds], AGENT_CONVERSATION_SOURCE_TYPE, input.withdrawn === true,
      input.standing === true,
    ],
  )).rows
}

/** The quotes a fact cites, per source entry. */
function quotesBySource(sources: unknown): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, string[]>()
  if (!Array.isArray(sources)) return out
  for (const item of sources as unknown[]) {
    if (item === null || typeof item !== "object") continue
    const record = item as Record<string, unknown>
    const entry = typeof record.rawEventId === "string" ? record.rawEventId : typeof record.entry_id === "string" ? record.entry_id : undefined
    if (entry === undefined || typeof record.quote !== "string" || record.quote === "") continue
    out.set(entry, [...(out.get(entry) ?? []), record.quote])
  }
  return out
}

function allQuotes(sources: unknown): string {
  return [...quotesBySource(sources).values()].flat().join(" ")
}

/**
 * When the fact was said (ms): the earliest of its supporting entries. In a conversation batch it is the stamp of the
 * message its quote is in (the earliest message of the batch when no quote is found); for any other entry it is when the
 * entry was written. Never the fact's `valid_from`: that is when the event happened ("since 2019"), not when the user
 * told it, and the read path compares message times too (`recall/directive-masking.ts`).
 */
function saidAt(fact: CandidateRow): number {
  const quotes = quotesBySource(fact.sources)
  let earliest = Number.POSITIVE_INFINITY
  for (const support of fact.supports) {
    const content = support.content
    const stamped = content === null ? [] : (quotes.get(support.entry_id) ?? []).flatMap((quote) => {
      const index = content.indexOf(quote)
      const at = index < 0 ? undefined : transcriptTimeAt(content, index)
      return at === undefined ? [] : [at]
    })
    earliest = Math.min(earliest, stamped.length > 0 ? Math.min(...stamped) : Number(support.occurred_ms ?? support.created_ms))
  }
  return earliest
}

function covers(directive: SpaceDirective, fact: CandidateRow, said: number): boolean {
  const primary = directive.keywords[0]
  if (primary === undefined) return false
  if (!Number.isFinite(said) || said >= directive.at) return false
  return keywordOccursIn(normalizedForDirectives(`${fact.statement} ${allQuotes(fact.sources)}`), primary)
}

/**
 * Retires the facts the Space's directives cover, after a distillation of `entryId` landed. `written` are the facts
 * that commit wrote in effect: a directive among them is checked against the whole Space. Returns the retired ids.
 */
export async function applyUserDirectives(
  engine: Engine,
  input: {
    readonly spaceId: string
    /** The entry whose distillation landed; omitted with `factIds`. */
    readonly entryId?: string
    readonly written: readonly string[]
    /** Check only directives among `written` (a directive confirmed by review), not the entry's other facts. */
    readonly newDirectivesOnly?: boolean
    /**
     * Check these facts (of any entry of the Space) instead of the entry's facts: memories another path is bringing
     * back in effect, such as the lifecycle sweep reviving the merged twin of a lost keeper.
     */
    readonly factIds?: readonly string[]
    /**
     * Receives the ids of the memories on record (not in effect) that this call marked withdrawn and that were not
     * marked before; for the backfill's report.
     */
    readonly marked?: (ids: readonly string[]) => void
  },
): Promise<readonly string[]> {
  const directives = await readSpaceDirectives(engine.db, engine.tenant, input.spaceId)
  if (directives.length === 0) return []
  const written = new Set(input.written)
  const fresh = directives.filter((directive) => written.has(directive.id))
  const primaries = (list: readonly SpaceDirective[]) => list.flatMap((directive) => directive.keywords.slice(0, 1))
  if (input.newDirectivesOnly === true && fresh.length === 0) return []
  // A request that just took effect hides sentences an answer stored for a retry key may quote: such answers are not
  // replayed (`/v2/retrieval/answer` with `Idempotency-Key`), they are answered again under the request.
  if (fresh.length > 0) await forgetAnswerReplays(engine.db, engine.tenant)
  // A request that just took effect also reaches the generated names of the Space's topics: the read
  // path hides a covered name at once, and the topics are marked so the next run names them from masked material.
  if (fresh.length > 0) await markTopicsForRenaming(engine.db, { tenant: engine.tenant, spaceId: input.spaceId, requests: fresh })
  const own = input.newDirectivesOnly === true ? [] : await coveredCandidates(engine.db, engine.tenant, {
    spaceId: input.spaceId,
    entryId: input.factIds === undefined ? input.entryId : undefined,
    ...(input.factIds === undefined ? {} : { factIds: input.factIds }),
    keywords: primaries(directives), standing: true,
  })
  // A new request is linked to the memories it covers that an earlier request already retired: undoing the earlier one
  // must not bring them back while this one is in effect.
  const wide = fresh.length === 0 ? [] : await coveredCandidates(engine.db, engine.tenant, {
    spaceId: input.spaceId, entryId: undefined, keywords: primaries(fresh), withdrawn: true, standing: true,
  })
  const candidates = new Map([...own, ...wide].map((fact) => [fact.id, fact]))
  const reach = await reachOf(engine, directives, [...candidates.values()].flatMap((fact) => ownerOf(fact) ?? []))
  const pairs = [...candidates.values()].flatMap((fact) => {
    const said = saidAt(fact)
    return directives.filter((directive) => covers(directive, fact, said) && reaches(reach, directive, fact)).map((directive) => ({ directive, fact }))
  })
  if (pairs.length === 0) return []
  const retired = [...new Map(pairs.filter(({ fact }) => fact.status !== "deleted").map(({ fact }) => [fact.id, fact])).values()]
  if (retired.length > 0) await retireForUserRequest(engine, retired.map((fact) => ({ id: fact.id, status: fact.status })))
  // Covered facts that are on record without being in effect, and the earlier versions the covered facts took the
  // place of: marked withdrawn, so no read returns them while a request covers them.
  const covered = new Map<string, Set<string>>()
  for (const { directive, fact } of pairs) covered.set(fact.id, (covered.get(fact.id) ?? new Set<string>()).add(directive.id))
  const standing = [...new Map(pairs.filter(({ fact }) => isStanding(fact)).map(({ fact }) => [fact.id, fact])).values()]
  // An earlier version is taken only by a request that also reaches its own entry.
  const foldedAll = await factsFoldedInto(engine.db, engine.tenant, [...covered.keys()])
  const foldedReach = await reachOf(engine, directives, foldedAll.flatMap((fact) => ownerOf(fact) ?? []))
  const folded = foldedAll.filter((earlier) => {
    const by = covered.get(earlier.id) ?? new Set<string>()
    for (const head of earlier.into) {
      for (const id of covered.get(head) ?? []) {
        const directive = directives.find((each) => each.id === id)
        if (directive !== undefined && reaches(foldedReach, directive, earlier)) by.add(id)
      }
    }
    if (by.size === 0) return false
    covered.set(earlier.id, by)
    return true
  })
  if (input.marked !== undefined) {
    const before = await withdrawnAtUserRequest(engine.db, engine.tenant, [...standing, ...folded].map((fact) => fact.id))
    input.marked([...new Set([...standing, ...folded].map((fact) => fact.id))].filter((id) => !before.has(id)))
  }
  await withdrawStanding(engine, [...standing, ...folded])
  // Knowledge topics holding a fact this request retired or withdrew run again (migration 0146); the read path already
  // leaves those facts out and neutralises a name made from them.
  await markTopicsOfFactsStale(engine.db, engine.tenant, [...new Set([...retired, ...standing, ...folded].map((fact) => fact.id))])
  for (const directive of directives) {
    const ids = [...covered].filter(([, by]) => by.has(directive.id)).map(([id]) => id)
    await recordMemoryRelations(engine.db, engine.tenant, { memoryId: directive.id, relatedIds: ids, relation: FORGETS_RELATION, reason: USER_REQUEST_REASON })
    if (written.has(directive.id) && ids.length >= WIDE_DIRECTIVE_MEMORIES) {
      log.warn("directive.wide_retirement", {
        directive_id: directive.id, space_id: input.spaceId, ...(input.entryId === undefined ? {} : { entry_id: input.entryId }),
        memories: ids.length, threshold: WIDE_DIRECTIVE_MEMORIES,
      })
    }
  }
  return retired.map((fact) => fact.id)
}

function isStanding(fact: { readonly status: string; readonly review_state: string | null }): boolean {
  return fact.status === "deleted" && (fact.review_state === CANDIDATE_REVIEW_STATE || isClosedReviewState(fact.review_state))
}

/** Marks facts on record that are not in effect as withdrawn at the user's request; other facts are left alone. */
async function withdrawStanding(engine: Engine, facts: readonly { readonly id: string; readonly review_state: string | null }[]): Promise<void> {
  await withdrawStandingProvenance(engine.db, engine.tenant, {
    closedIds: facts.filter((fact) => isClosedReviewState(fact.review_state)).map((fact) => fact.id),
    candidateIds: facts.filter((fact) => fact.review_state === CANDIDATE_REVIEW_STATE).map((fact) => fact.id),
  })
}

/**
 * For an undo: which of these memories (retired at the user's request) a request in effect other than `excluding` still
 * covers, by the same test as `applyUserDirectives`, with the requests that cover each. The links are recorded, so the
 * memory is listed under the request that keeps it. Checked at undo time and not only read from the links: links
 * written before every covering request was linked would otherwise bring a memory back too early.
 */
export async function directivesStillCovering(
  engine: Engine,
  input: { readonly spaceId: string; readonly factIds: readonly string[]; readonly excluding: string },
): Promise<ReadonlyMap<string, readonly string[]>> {
  if (input.factIds.length === 0) return new Map()
  const directives = (await readSpaceDirectives(engine.db, engine.tenant, input.spaceId)).filter((directive) => directive.id !== input.excluding)
  if (directives.length === 0) return new Map()
  // A memory closed in favour of another is covered by whatever covers the one that took its place (`factsFoldedInto`),
  // so those are tested too.
  const heads = await factsFoldedFrom(engine.db, engine.tenant, input.factIds)
  const candidates = await coveredCandidates(engine.db, engine.tenant, {
    spaceId: input.spaceId, entryId: undefined, factIds: [...new Set([...input.factIds, ...[...heads.values()].flat()])],
    withdrawn: true, standing: true,
    keywords: directives.flatMap((directive) => directive.keywords.slice(0, 1)),
  })
  const reach = await reachOf(engine, directives, [...candidates.flatMap((fact) => ownerOf(fact) ?? []), ...input.factIds.flatMap((id) => entryIdOfDistilledFact(id) ?? [])])
  const direct = new Map<string, readonly string[]>()
  for (const fact of candidates) {
    const said = saidAt(fact)
    const ids = directives.filter((directive) => covers(directive, fact, said) && reaches(reach, directive, fact)).map((directive) => directive.id)
    if (ids.length > 0) direct.set(fact.id, ids)
  }
  const covering = new Map<string, readonly string[]>()
  for (const id of input.factIds) {
    // Through the head it was folded into, a request covers this memory only if it also reaches the memory's own entry.
    const ids = [...new Set([id, ...(heads.get(id) ?? [])].flatMap((each) => direct.get(each) ?? []))]
      .filter((directiveId) => {
        const directive = directives.find((each) => each.id === directiveId)
        return directive !== undefined && reaches(reach, directive, { id })
      })
    if (ids.length > 0) covering.set(id, ids)
  }
  for (const directive of directives) {
    const ids = [...covering].filter(([, by]) => by.includes(directive.id)).map(([id]) => id)
    await recordMemoryRelations(engine.db, engine.tenant, { memoryId: directive.id, relatedIds: ids, relation: FORGETS_RELATION, reason: USER_REQUEST_REASON })
  }
  return covering
}

/** Among these facts, those withdrawn at the user's request now. Read before a governance undo rewrites their rows. */
export async function withdrawnAtUserRequest(db: Queryable, tenant: string, factIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (factIds.length === 0) return new Set()
  const rows = await db.query<{ readonly id: string }>(
    `SELECT f.id FROM facts f WHERE f.tenant = $1 AND f.id = ANY($2::text[]) AND ${withdrawnAtUserRequestSql("f")}`,
    [tenant, [...new Set(factIds)]],
  )
  return new Set(rows.rows.map((row) => row.id))
}

/**
 * After a governance undo (of a correction, of a dreaming approval) wrote facts back: the ones that were withdrawn at
 * the user's request (`withdrawnAtUserRequest`, read before the undo) stay withdrawn. The undo decides what a fact is
 * (in effect again, a candidate again); only `POST /v2/forget-requests/{id}/undo` decides whether it is read. A fact
 * now in effect is retired like any covered memory, with the status it was given; a candidate is marked. The `forgets`
 * links are untouched, so the request that covers each still lists it and its undo brings it back.
 */
export async function keepWithdrawnAtUserRequest(engine: Engine, withdrawn: ReadonlySet<string>): Promise<void> {
  if (withdrawn.size === 0) return
  const rows = (await engine.db.query<{ readonly id: string; readonly status: string; readonly review_state: string | null }>(
    "SELECT id, status, review_state FROM facts WHERE tenant = $1 AND id = ANY($2::text[]) ORDER BY id",
    [engine.tenant, [...withdrawn]],
  )).rows
  const live = rows.filter((fact) => fact.status !== "deleted")
  if (live.length > 0) await retireForUserRequest(engine, live.map((fact) => ({ id: fact.id, status: fact.status })))
  await withdrawStanding(engine, rows.filter(isStanding))
  // Knowledge topics holding them run again (migration 0146); reads already leave them out.
  await markTopicsOfFactsStale(engine.db, engine.tenant, rows.map((fact) => fact.id))
}

/** Marks the facts deleted and their rows `retired` (`user_request`), keeping the status each had for an undo. */
async function retireForUserRequest(engine: Engine, facts: readonly { readonly id: string; readonly status: string }[]): Promise<void> {
  const rows = await engine.db.query<{
    readonly id: string; readonly kind: string; readonly statement: string; readonly review_state: string | null
    readonly valid_from: string | Date | null; readonly sources: unknown
  }>(
    "SELECT id, kind, statement, review_state, valid_from, sources FROM facts WHERE tenant = $1 AND id = ANY($2::text[]) AND status <> 'deleted' ORDER BY id",
    [engine.tenant, facts.map((fact) => fact.id)],
  )
  await ingestFacts(engine, rows.rows.map((row) => ({
    id: row.id, kind: row.kind, statement: row.statement, status: "deleted" as const,
    ...(row.review_state === null ? {} : { reviewState: row.review_state }),
    ...(row.valid_from === null ? {} : { validFrom: new Date(row.valid_from).toISOString() }),
    ...(Array.isArray(row.sources) ? { sources: row.sources } : {}),
  })), { provenance: "manual" })
  await engine.db.query(
    `UPDATE memory_provenance p
        SET state = 'retired', reason = '${USER_REQUEST_REASON}', state_changed_at = now(),
            memory_status = prior.status
       FROM unnest($2::text[], $3::text[]) AS prior (id, status)
      WHERE p.tenant = $1 AND p.memory_kind = 'fact' AND p.memory_id = prior.id AND p.state <> 'retired'`,
    [engine.tenant, facts.map((fact) => fact.id), facts.map((fact) => fact.status)],
  )
}
