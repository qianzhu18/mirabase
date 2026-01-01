import type { Hono } from "hono"
import { readPendingProcessing } from "../processing-progress.js"

import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { agentMemoryRef } from "../../entries/agent-memory-policy.js"
import { newId } from "../../ids.js"
import { parsePath, type ParsedPath } from "../../paths/normalize.js"
import { intersectPathTargetsWithReadRoots, readCallerReadRoots, readRootCandidateScope } from "../../paths/read-root.js"
import { passageTimeFields, readDocumentHeads, readPassageTimes, type PassageTimes } from "../../entries/entry-times.js"
import { statedDateFields, statedDateOf } from "../../recall/passage-dates.js"
import { queryEmbeddingPartition, startEarlyQueryEmbedding } from "../../recall/query-embedding-cache.js"
import { readEntryUrls } from "../../entries/entry-urls.js"
import { readEntryPaths, resolvePathInSpaces, type EntryPath } from "../../paths/resolve.js"
import { contextMetrics, observeContextPack } from "../../recall/context-router/metrics.js"
import { routeContext } from "../../recall/context-router/route-context.js"
import { carriedFactMemories, currentValuesFirst } from "../../recall/carried-facts.js"
import { DISTILLED_FACT_ID_PREFIX } from "../../consolidation/entry-distillation.js"
import { readEntryMemoryKinds, searchMemoriesOf } from "./search-memories.js"
import { planEvidenceRead } from "../../recall/evidence-read.js"
import { contextDefaultRender, memoryEvidenceEnabled, resolveDeveloperLimits } from "../../developer-api/config.js"
import type { ContextReadSelection } from "../../recall/context-scope.js"
import { freshKey, freshTextBranch, settledFreshHits, type FreshTextHit } from "../../recall/fresh-text.js"
import { countContextTokens } from "../../adapters/context-tokenizer.js"
import { renderContextText } from "./developer-context-render.js"
import { renderCompactContext } from "../../recall/context-router/compact-render.js"
import { annotateRelativeDates } from "../../recall/relative-dates.js"
import { answerMasksSecrets, directiveMode, timeAnchorsEnabled } from "../../memory/capability-switches.js"
import { maskItemsByDirectives, readDirectives, type Directive } from "../../recall/directive-masking.js"
import { maskedEvidenceText, maskedMemoryJson } from "../evidence-masking.js"
import { noteRequestTrace } from "../request-logs/middleware.js"
import { createExplainRecorder, type ExplainRecorder, type HitExplain } from "../../recall/retrieval-explain.js"
import type { CandidateFilter } from "../../recall/recall-scope.js"
import { recordServedBestEffort } from "../../dreaming/served.js"
import { requireCapability, type AuthContext, type AuthServices } from "../../access/auth/index.js"
import { parseCloudResourceId } from "../../requests/cloud-resource-input.js"
import { retrievalNarrowing } from "../../entries/entry-metadata.js"
import { keyMetadataScope } from "../key-metadata-scope.js"
import { assertDelegatedSpaces } from "../delegation-bounds.js"
import { authenticateCloudRequest, parseCloudInput, readCloudJson, type CloudHonoEnv } from "../http.js"
import { readConfirmedFactMemories } from "../memory-view.js"
import { readContextKnowledgeFacts } from "../knowledge-view.js"
import { contextKnowledgeEnabled, type KnowledgeFactReader } from "../../recall/context-router/knowledge-facts.js"
import { readNotSearchableAt, type AsOf } from "../as-of.js"
import { spaceAccessMode } from "../../access/space-access.js"
import { resolveSpaceRef, SPACE_EXTERNAL_REF_PREFIX } from "../developer-default-space.js"
import { recheckApiKey, scopeEngine } from "../../access/tenant-scope.js"
import { revalidateAnswerEvidence } from "./answer-evidence.js"
import { developerAnswerLeaseWaitMs } from "./answer-lease-wait.js"
import { createDeveloperAnswerEventStream } from "./developer-answer-sse.js"
import { answerNotConfigured, runDeveloperAnswer } from "./developer-answer.js"
import { assertModelBudgetRoom } from "../../developer-api/model-budget.js"
import { recordContextFeedback } from "./context-feedback.js"
import {
  DEFAULT_SEARCH_LIMIT,
  DeveloperAnswerRequestSchema,
  DeveloperAnswerResponseSchema,
  type DeveloperAnswerResponse,
  DeveloperContextFeedbackRequestSchema,
  DeveloperContextRequestSchema,
  DeveloperContextResponseSchema,
  DeveloperSearchRequestSchema,
  DeveloperSearchResponseSchema,
  retrievalMoment, retrievalReferenceTime,
  SEARCH_HIT_OPTIONAL_FIELDS,
  type SearchHitOptionalField,
  type DeveloperContextRequest,
  type DeveloperSearchHit,
  type DeveloperSearchRequest,
} from "./developer-retrieval-contract.js"
import { RECALL_DEFAULT_DEADLINE_MS, type RecallEvidence, type RecallRequest } from "../../contracts/recall-contract.js"
import { buildCloudRetrievalFilter, resolveCloudSpaceScope } from "../../recall/retrieval-candidates.js"
import { contextTierDeadlineMs } from "../../recall/context-router/plan.js"
import { waitForDeveloperAnswerLease, waitForDeveloperRetrievalLease, type CloudOperationLease } from "./retrieval-concurrency.js"
import { RETRIEVAL_DEADLINE_EXCEEDED, retrievalDeadlineError, runBeforeRetrievalDeadline } from "../../recall/retrieval-deadline.js"
import { runCloudRetrieval } from "./retrieval-service.js"
import { answerReplayStillValid, readAnswerReplay, storeAnswerReplay, type AnswerReplayRefs } from "../answer-replay.js"
import { billableReadRetryKey, chargeAndReport } from "../request-charge.js"
import { noteBillingSpace } from "../../observability/provider-calls.js"
import { capPerEntry, knobsSemantic, resolveRetrievalKnobs, type RetrievalKnobs } from "../../recall/retrieval-profiles.js"
import { discardCloudRetrievalTrace, persistCloudRetrievalTrace, persistContextTrace } from "./retrieval-trace.js"

/**
 * Resolves `path` to nodes within the Spaces. The result is node ids, not paths: candidates and revalidation use the
 * same `CandidateFilter`.
 *
 * A directory means its subtree; a file means that file. If the path is a directory in one Space and a file in another,
 * only directories are used: descriptor fields are ANDed and the two narrowings cannot be combined. An unreachable path
 * is the empty set, not unrestricted.
 *
 * For a member with a read root, nodes are intersected with it first (`intersectPathTargetsWithReadRoots`) and
 * candidates come only from inside. A path outside the read root gets the same response as an unreachable one.
 */
async function subtreeScope(
  engine: Engine,
  auth: AuthContext,
  spaces: readonly string[],
  path: ParsedPath | undefined,
): Promise<Pick<CandidateFilter, "pathAncestors" | "entryIds">> {
  if (path === undefined || path.keys.length === 0) return {}
  const resolved = await resolvePathInSpaces(engine.db, auth.tenant_id, spaces, path)
  const roots = await readCallerReadRoots(engine.db, auth, spaces)
  const targets = roots.size === 0 ? resolved : await intersectPathTargetsWithReadRoots(engine.db, auth.tenant_id, resolved, roots)
  const directories = targets.filter((target) => target.kind === "dir").map((target) => target.id)
  if (directories.length > 0) return { pathAncestors: directories }
  const files = targets.flatMap((target) => target.entry_id ?? [])
  return files.length > 0 ? { entryIds: files } : { pathAncestors: [] }
}

/**
 * The delegated Space scope is not part of `selectVisibleSpaceIds`; it is checked at command entry, as in `POST
 * /v1/retrieval/context`. Key narrowing is inside that function.
 */
/** Maximum Spaces searched implicitly when `space_ids` is absent; above this the caller must name them. */
export const MAX_IMPLICIT_SPACES = 200

/**
 * Resolves `space_ids` from the request body. `default` means the same as in paths and query strings; otherwise a
 * caller that writes through `/v2/spaces/default/...` would get 404 here.
 */
async function resolveRequestedSpaces(engine: Engine, auth: AuthContext, spaceIds: readonly string[] | undefined): Promise<readonly string[]> {
  const named = spaceIds?.some((id) => id === "default" || id.startsWith(SPACE_EXTERNAL_REF_PREFIX)) === true
    ? [...new Set(await Promise.all(spaceIds.map((id) => resolveSpaceRef(engine, auth, id))))]
    : spaceIds
  const requested = named ?? auth.delegation?.space_ids
  if (requested !== undefined) assertDelegatedSpaces(auth, requested)
  const spaces = requested?.length === 0 ? [] : await resolveCloudSpaceScope(engine, auth, requested)
  // An integrator with one Space per end user can have thousands of Spaces: searching all of them implicitly is slow
  // and can surface another user's content.
  if (requested === undefined && spaces.length > MAX_IMPLICIT_SPACES) {
    throw new EngineError(
      "validation_error", 422,
      `space_ids is required when the key can read more than ${String(MAX_IMPLICIT_SPACES)} Spaces: name the Spaces to search`,
      "space_ids",
    )
  }
  return spaces
}

/**
 * The date a search hit states: from the hit text first, then from the document head (`readDocumentHeads`). Section
 * headings are visible only to context packs and answers.
 */
function statedOf(text: string, head: string | undefined, times: PassageTimes | undefined): ReturnType<typeof statedDateFields> {
  return statedDateFields(statedDateOf(text, { ...(head === undefined ? {} : { head }), ...(times === undefined ? {} : { notAfter: times.modified_at }) }))
}

function evidenceHit(evidence: RecallEvidence, path: string | undefined, url?: string, times?: PassageTimes, head?: string): DeveloperSearchHit {
  return {
    entry_id: evidence.entry_id,
    version_id: evidence.version_id,
    // Account memories live in a private evidence Space whose id is of no use to the caller.
    ...(evidence.space_id === null || evidence.source_type === "account_memory" ? {} : { space_id: evidence.space_id }),
    title: evidence.title,
    text: evidence.snippet,
    score: evidence.score,
    citation_id: evidence.citation_id,
    source_type: evidence.source_type,
    ...(path === undefined ? {} : { path }),
    ...(url === undefined ? {} : { url }),
    ...passageTimeFields(times),
    ...statedOf(evidence.snippet, head, times),
  }
}

/** The snippet of an index hit with the sentences a forget request covers masked (same rule as `maskItemsByDirectives`). */
function maskedSnippet(hit: RecallEvidence, directives: readonly Directive[], times: PassageTimes | undefined): string {
  if (hit.space_id === null) return hit.snippet
  return maskItemsByDirectives([{ text: hit.snippet, space_id: hit.space_id, entry_id: hit.entry_id, ...passageTimeFields(times) }], directives)[0]?.text ?? hit.snippet
}

/** A fresh-buffer hit has one origin: lexical search in the buffer. Its rank is its position in the buffer result. */
function freshExplain(hit: FreshTextHit, rank: number): HitExplain {
  return { found_by: [{ branch: "fresh_buffer", rank }], lexical: hit.ftsStrong ? "strong" : hit.ftsMatch ? "covered" : "partial" }
}

function freshHit(hit: FreshTextHit, path: string | undefined, url?: string, times?: PassageTimes): DeveloperSearchHit {
  return {
    entry_id: hit.entryId, version_id: hit.versionId, space_id: hit.spaceId, title: hit.title, text: hit.text,
    score: hit.score, citation_id: "c0", source_type: hit.sourceType, ...(path === undefined ? {} : { path }),
    ...(url === undefined ? {} : { url }),
    ...passageTimeFields(times),
    // The fresh buffer returns the start of the content, which includes the document head.
    ...statedOf(hit.text, hit.text, times),
    freshness: hit.freshness,
  }
}

function withoutStrong(hit: DeveloperSearchHit & { readonly strong?: boolean }): DeveloperSearchHit {
  const { strong: _strong, ...wire } = hit
  return wire
}

/**
 * Merges index hits with fresh-buffer hits. For the same entry the fresh hit wins: it is the latest version and the
 * index holds the previous one; it replaces in place and keeps the rank. Other strong lexical fresh hits go first and
 * weak ones last. The two score scales are not comparable, so the merge is by rank, not score. Citation ids are
 * assigned after the merge.
 */
export function mergeFreshHits(indexed: readonly DeveloperSearchHit[], fresh: readonly (DeveloperSearchHit & { readonly strong: boolean })[], limit: number): readonly DeveloperSearchHit[] {
  const byEntry = new Map(fresh.map((hit) => [hit.entry_id, hit]))
  const replaced = new Set<string>()
  const merged = indexed.map((hit): DeveloperSearchHit => {
    const newer = byEntry.get(hit.entry_id)
    if (newer === undefined) return hit
    replaced.add(hit.entry_id)
    return newer
  })
  // Several chunks of one entry may be in the result; after replacement only the first is kept.
  const seen = new Set<string>()
  const unique = merged.filter((hit) => {
    if (hit.freshness === undefined) return true
    if (seen.has(hit.entry_id)) return false
    seen.add(hit.entry_id)
    return true
  })
  const rest = fresh.filter((hit) => !replaced.has(hit.entry_id))
  return [...rest.filter((hit) => hit.strong), ...unique, ...rest.filter((hit) => !hit.strong)]
    .slice(0, limit)
    .map((hit, index) => ({ ...withoutStrong(hit), citation_id: `c${String(index + 1)}` }))
}

/**
 * Caps search hits at `max_per_entry` per entry; later hits fill the gaps and citation ids are renumbered. Unchanged
 * when the knob is absent.
 */
export function cappedSearchHits(hits: readonly DeveloperSearchHit[], knobs: RetrievalKnobs): readonly DeveloperSearchHit[] {
  return knobs.maxPerEntry === undefined ? hits
    : capPerEntry(hits, knobs.maxPerEntry, (hit) => hit.entry_id).map((hit, index) => ({ ...hit, citation_id: `c${String(index + 1)}` }))
}

/**
 * Keeps only the optional fields selected by `fields`; the seven required ones always stay. Unchanged when `fields` is
 * absent.
 */
export function searchHitFields(hits: readonly DeveloperSearchHit[], fields: readonly SearchHitOptionalField[] | undefined): readonly DeveloperSearchHit[] {
  if (fields === undefined) return hits
  const keep = new Set<string>(fields)
  return hits.map((hit) => Object.fromEntries(Object.entries(hit)
    .filter(([name]) => !(SEARCH_HIT_OPTIONAL_FIELDS as readonly string[]).includes(name) || keep.has(name))) as DeveloperSearchHit)
}

export type SearchOptions = {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly input: DeveloperSearchRequest
  readonly path: ParsedPath | undefined
  readonly lease: CloudOperationLease
  readonly startedAtMs: number
  readonly signal: AbortSignal
  /**
   * Also returns the memories behind the passages, as `output: "memories"` reads them, next to the passages. Only the
   * knowledge items search passes it (`knowledge-search.ts`); the public routes never do, so their responses are
   * unchanged.
   */
  readonly memoriesAlongside?: boolean
}

/**
 * The `as_of` field of a retrieval response: the moment, and the entries whose text of that moment the index does not
 * hold. Empty without `as_of`. A memory-only search (`output: "memories"`) reads memories through the same passages, so
 * the same entries are missing from it.
 */
export async function momentReport(
  engine: Engine, auth: AuthContext, spaces: readonly string[], asOf: AsOf | undefined,
): Promise<{ readonly as_of?: { readonly time: string; readonly not_searchable: Awaited<ReturnType<typeof readNotSearchableAt>> } }> {
  if (asOf === undefined) return {}
  return { as_of: { time: asOf.iso, not_searchable: await readNotSearchableAt(engine, auth, spaces, asOf) } }
}

export async function runSearch(options: SearchOptions) {
  const { engine, auth, input, path, lease, startedAtMs, signal } = options
  const explain: ExplainRecorder | undefined = input.explain === true ? createExplainRecorder() : undefined
  const deadlineAtMs = startedAtMs + RECALL_DEFAULT_DEADLINE_MS
  const beforeDeadline = async <T>(work: () => Promise<T>): Promise<T> => {
    const result = await runBeforeRetrievalDeadline({ deadlineAtMs, work, onDetached: (settled) => lease.holdUntil(settled), signal })
    if (result === RETRIEVAL_DEADLINE_EXCEEDED) throw retrievalDeadlineError()
    return result
  }
  const limit = input.limit ?? DEFAULT_SEARCH_LIMIT
  // The search itself does not change with `output`: the same candidates, profile and order, answered differently.
  const memoriesOnly = input.output === "memories"
  const includeMemory = input.include !== undefined
  // `as_of`: the authoritative recheck keeps only chunks of the version each entry had at that moment
  // (`ContextReadSelection.strictAsOf`), so nothing written later can be returned, whichever branch found it.
  const asOf = retrievalMoment(input)
  const contextSelection: ContextReadSelection | undefined = includeMemory || asOf !== undefined ? {
    ...(includeMemory ? { includeKinds: ["passages", "memory"] as const } : {}),
    ...(asOf === undefined ? {} : { strictAsOf: asOf.text }),
  } : undefined
  const spaces = await beforeDeadline(() => resolveRequestedSpaces(engine, auth, input.space_ids))
  // Prepaid token usage detail: attributed to the Space when only one is involved (query embedding, rerank and per-call
  // fees).
  noteBillingSpace(spaces)
  const knobs = resolveRetrievalKnobs(engine.env, auth.tenant_id, spaces, input)
  const subtree = await beforeDeadline(() => subtreeScope(engine, auth, spaces, path))
  // Read-root pushdown: when the path resolved to directories, they were already intersected with the read root in
  // `subtreeScope` and nothing is pushed down. With no path, the root path (`path: "/"`) or a file, the pushdown
  // applies as usual. The root scope is always read: the authorization pushdown of the SQL candidate branch needs to
  // know whether the caller has a read root (`candidateAuthority`).
  const rootScope = await beforeDeadline(() => readRootCandidateScope(engine.db, auth, spaces, agentMemoryRef(auth) !== undefined))
  const rootPushdown = subtree.pathAncestors === undefined ? rootScope.pushdown : undefined
  const { entryIds } = subtree
  const pathScope = subtree.pathAncestors === undefined ? rootPushdown ?? {} : { pathAncestors: subtree.pathAncestors }
  // `filter` goes into the same descriptor as `path`, so index candidates, the fresh buffer and the authoritative
  // recheck all see the same narrowing.
  const narrowing = { ...retrievalNarrowing(input.filter, keyMetadataScope(auth)), ...pathScope }
  const request: RecallRequest = {
    query: input.query, top_k: limit,
    ...(includeMemory ? { profile: "memory" as const } : {}),
    ...(input.space_ids === undefined && entryIds === undefined ? {} : {
      scope: { space_ids: [...spaces], ...(entryIds === undefined ? {} : { entry_ids: [...entryIds] }) },
    }),
  }
  const filter: CandidateFilter = { ...buildCloudRetrievalFilter(auth, spaces, undefined, entryIds), ...narrowing }
  const agentRef = agentMemoryRef(auth)
  const authority = {
    principalId: auth.principal_id, spaceAccessMode: spaceAccessMode(auth), ...(agentRef === undefined ? {} : { agentGrantId: agentRef }),
  }
  // The fresh buffer is read before the main retrieval: versions still in progress come from it, and versions finished
  // before that read are found by the main retrieval. In the other order, a version finishing between the two reads
  // would be missed by both.
  // The query embedding depends only on the question, so it is started while the fresh buffer is read and the main
  // retrieval awaits the same request (`embedQueryShared`). Its failure is ignored here; the main retrieval retries and
  // records it. If the fresh-buffer read fails, the main retrieval never starts and the embedding is cancelled.
  // `tier: "fast"` does not call the embedding model, so nothing is started early.
  const embeddingPartition = queryEmbeddingPartition(auth)
  const earlyEmbedding = knobsSemantic(knobs) ? startEarlyQueryEmbedding(engine.embedder, input.query, signal, embeddingPartition) : { cancel: () => undefined }
  let freshHits: Awaited<ReturnType<typeof freshTextBranch>>
  try {
    // The fresh buffer holds versions still in flight, which are of now: not read at a moment.
    freshHits = asOf !== undefined ? [] : await beforeDeadline(() => freshTextBranch(engine, { query: input.query, filter, authority, limit }))
  } catch (error) {
    earlyEmbedding.cancel()
    throw error
  }
  const fresh = freshHits.filter((hit) => hit.ftsMatch)
  const outcome = await runCloudRetrieval({
    engine, auth, libraryIds: spaces, deadlineMs: RECALL_DEFAULT_DEADLINE_MS, deadlineAtMs, lease, startedAtMs,
    traceId: newId("trc"), signal, sharedQueryEmbedding: { partition: embeddingPartition }, knobs, readableCounts: true,
    candidateAuthority: { ...authority, readScope: rootScope.scoped, ...(contextSelection?.includeKinds === undefined ? {} : { includeKinds: contextSelection.includeKinds }) },
    input: request,
    subtree: narrowing,
    ...(contextSelection === undefined ? {} : { contextSelection }),
    ...(memoryEvidenceEnabled(engine.env) ? { evidence: planEvidenceRead(input.query, engine.env, retrievalReferenceTime(input), input.timezone) } : {}),
    ...(explain === undefined ? {} : { explain }),
  })
  const hitEntryIds = [...new Set([...outcome.results.map((hit) => hit.entry_id), ...fresh.map((hit) => hit.entryId)])]
  // The four closing reads share one transaction and one connection, saving round trips and connections. They load when
  // each hit is from: the source's own time, the write time of the version, and the date stated in the document head
  // (used when `stated_date` is not in the hit text). Do not merge the trace write and the three rechecks into it:
  // their order is part of the security design.
  const noHits = { paths: new Map<string, EntryPath>(), times: new Map<string, PassageTimes>(), heads: new Map<string, string>(), urls: new Map<string, string>() }
  const { paths, times, heads, urls } = hitEntryIds.length === 0 ? noHits : await beforeDeadline(() => engine.db.transaction(async (tx) => {
    const entryPaths = await readEntryPaths(tx, auth.tenant_id, hitEntryIds)
    return {
      paths: entryPaths,
      times: await readPassageTimes(tx, auth.tenant_id, [...outcome.results.map((hit) => hit.version_id), ...fresh.map((hit) => hit.versionId)]),
      heads: await readDocumentHeads(tx, auth.tenant_id, outcome.results.map((hit) => hit.version_id)),
      // Entries written from a URL have no path; the URL is returned so the caller can link to the source.
      urls: await readEntryUrls(tx, auth.tenant_id, hitEntryIds.filter((id) => !entryPaths.has(id))),
    }
  }))
  await beforeDeadline(() => persistCloudRetrievalTrace(engine, auth, outcome, "retrieve"))
  // Persisting the trace is another asynchronous window, as in the `/v1` retrieval route. The recheck here is
  // unconditional: a developer API key can be revoked at any time.
  const revalidated = await beforeDeadline(() => revalidateAnswerEvidence({
    engine, auth, input: request, evidence: outcome.results, signal, narrowing: retrievalNarrowing(input.filter, keyMetadataScope(auth)),
    ...(contextSelection === undefined ? {} : { contextSelection }),
  }))
  if (revalidated.kind === "changed") {
    await discardCloudRetrievalTrace(engine, outcome.traceId)
    throw new EngineError("evidence_changed", 409, "Evidence changed before the search completed.")
  }
  const live = fresh.length === 0 ? [] : await beforeDeadline(() => freshTextBranch(engine, {
    query: input.query, filter: { ...filter, entryIds: fresh.map((hit) => hit.entryId) }, authority, limit,
  }))
  // Distilled memory carried by each hit (evidence read path): the one the projection matched, or the one this chunk
  // carries. Read after the recheck, so a forget or correction that took effect earlier is not returned.
  const memories = memoryEvidenceEnabled(engine.env) && !memoriesOnly
    ? await beforeDeadline(() => carriedFactMemories({
      engine, query: input.query, read: (ids) => readConfirmedFactMemories(engine, auth, ids, asOf),
      hits: outcome.results.map((hit) => ({ chunkId: hit.chunk_id, factId: outcome.factIds.get(hit.chunk_id) })),
    }))
    : undefined
  await beforeDeadline(() => recheckApiKey(engine.db, auth))
  // Forget requests in effect (`MIRABASE_MEMORY_DIRECTIVES=apply`): the sentences they cover are masked in every passage
  // returned, as in context and answer (`recall/directive-masking.ts`); the stored text and the index are unchanged.
  const directives = directiveMode(engine.env) === "apply"
    ? await beforeDeadline(() => readDirectives(engine, filter, [...outcome.results.map((hit) => hit.entry_id), ...live.map((hit) => hit.entryId)]))
    : []
  if (memoriesOnly) {
    // Read after the revalidation and the key recheck, like the memories attached to hits: what was forgotten or
    // corrected before this point is not listed. Text still in the fresh buffer has no memories yet and adds nothing.
    const kinds = await beforeDeadline(() => readEntryMemoryKinds(engine.db, auth.tenant_id, [...new Set(outcome.results.map((hit) => hit.entry_id))]))
    const found = await beforeDeadline(() => searchMemoriesOf({
      engine, query: input.query, limit, read: (ids) => readConfirmedFactMemories(engine, auth, ids, asOf),
      hits: outcome.results.map((hit) => {
        const passageTimes = times.get(hit.version_id)
        return {
          chunkId: hit.chunk_id, entryId: hit.entry_id, text: maskedSnippet(hit, directives, passageTimes), memoryKind: kinds.get(hit.entry_id),
          factId: outcome.factIds.get(hit.chunk_id), path: paths.get(hit.entry_id)?.path, url: urls.get(hit.entry_id),
          occurredAt: passageTimes?.occurred_at, modifiedAt: passageTimes?.modified_at,
        }
      }),
    }))
    const pending = asOf !== undefined ? undefined : await beforeDeadline(() => readPendingProcessing(engine.db, auth, spaces))
    const moment = await beforeDeadline(() => momentReport(engine, auth, spaces, asOf))
    return {
      response: {
        data: [], memories: found, trace_id: outcome.traceId, partial: outcome.partial,
        ...moment,
        ...(pending === undefined ? {} : { pending_processing: pending }),
        ...(explain === undefined ? {} : { explain: explain.summary() }),
      },
      servedFactIds: found.flatMap((memory) => memory.id.startsWith(DISTILLED_FACT_ID_PREFIX) ? [memory.id] : []),
    }
  }
  // Keyed by entry and version: a concurrent edit that leaves a new version in the
  // buffer with the same match must not keep the old version's snippet and version id.
  const stillFresh = new Set(live.filter((hit) => hit.ftsMatch).map((hit) => freshKey(hit.entryId, hit.versionId)))
  // Fresh hits no longer in the buffer at recheck: a version that finished processing and became the current version
  // still counts; anything else (deleted, replaced, no longer authorized) is dropped.
  const settled = await beforeDeadline(() => settledFreshHits(engine, {
    filter, authority, hits: fresh.filter((hit) => !stillFresh.has(freshKey(hit.entryId, hit.versionId))),
  }))
  const liveEntries = new Set(fresh.filter((hit) => stillFresh.has(freshKey(hit.entryId, hit.versionId)) || settled.has(freshKey(hit.entryId, hit.versionId))).map((hit) => hit.entryId))
  const merged = mergeFreshHits(
    outcome.results.map((hit) => {
      const memory = memories?.get(hit.chunk_id)
      return {
        ...evidenceHit(hit, paths.get(hit.entry_id)?.path, urls.get(hit.entry_id), times.get(hit.version_id), heads.get(hit.version_id)), ...(memory === undefined ? {} : { memory }),
        ...(explain === undefined ? {} : { explain: explain.hit(hit.chunk_id) ?? { found_by: [] } }),
      }
    }),
    fresh.flatMap((hit, index) => liveEntries.has(hit.entryId) ? [{
      ...freshHit(hit, paths.get(hit.entryId)?.path, urls.get(hit.entryId), times.get(hit.versionId)), strong: hit.ftsStrong,
      ...(explain === undefined ? {} : { explain: freshExplain(hit, index + 1) }),
    }] : []),
    limit,
  )
  // With evidence enabled, a current value is ordered before the old value it replaced (`currentValuesFirst`); order is
  // unchanged when no hit has `replaced_by`.
  const ordered = memories === undefined ? merged : currentValuesFirst(merged)
  // `max_per_entry` also applies to fresh-buffer hits.
  const delivered = maskItemsByDirectives(cappedSearchHits(ordered, knobs), directives)
  // Served facts are computed from delivered hits, before field selection: it uses `freshness` to tell fresh-buffer
  // hits apart.
  const projectedFacts = servedSearchFacts(outcome.results, outcome.factIds, delivered)
  // Attached memory text is in the response and also counts as served; a projection hit whose memory was not read is
  // still recorded.
  const attachedFacts = memories === undefined ? undefined
    : servedSearchFacts(outcome.results, new Map([...memories].map(([chunkId, memory]) => [chunkId, memory.id])), delivered)
  // Entries in scope are still being processed and may be missing from the result (`processing-progress.ts`).
  const pending = asOf !== undefined ? undefined : await beforeDeadline(() => readPendingProcessing(engine.db, auth, spaces))
  const moment = await beforeDeadline(() => momentReport(engine, auth, spaces, asOf))
  const alongside = options.memoriesAlongside === true ? await beforeDeadline(async () => {
    const kinds = await readEntryMemoryKinds(engine.db, auth.tenant_id, [...new Set(outcome.results.map((hit) => hit.entry_id))])
    return searchMemoriesOf({
      engine, query: input.query, limit, read: (ids) => readConfirmedFactMemories(engine, auth, ids, asOf),
      hits: outcome.results.map((hit) => ({
        chunkId: hit.chunk_id, entryId: hit.entry_id, text: maskedSnippet(hit, directives, times.get(hit.version_id)), memoryKind: kinds.get(hit.entry_id),
        factId: outcome.factIds.get(hit.chunk_id), path: paths.get(hit.entry_id)?.path, url: urls.get(hit.entry_id),
      })),
    })
  }) : undefined
  return {
    response: {
      data: searchHitFields(delivered, input.fields), trace_id: outcome.traceId, partial: outcome.partial,
      ...(alongside === undefined ? {} : { memories: alongside }),
      ...moment,
      ...(pending === undefined ? {} : { pending_processing: pending }),
      ...(explain === undefined ? {} : { explain: explain.summary() }),
    },
    servedFactIds: attachedFacts === undefined ? projectedFacts : [...new Set([...projectedFacts, ...attachedFacts])],
  }
}

/**
 * Distilled facts behind the index hits actually delivered: hits replaced or cut off when merging the fresh buffer do
 * not count. Hits are matched back by entry, version and text.
 */
export function servedSearchFacts(
  results: readonly Pick<RecallEvidence, "entry_id" | "version_id" | "chunk_id" | "snippet">[],
  factIds: ReadonlyMap<string, string>,
  delivered: readonly Pick<DeveloperSearchHit, "entry_id" | "version_id" | "text" | "freshness">[],
): readonly string[] {
  const kept = new Set(delivered.filter((hit) => hit.freshness === undefined)
    .map((hit) => `${hit.entry_id}\u0000${hit.version_id}\u0000${hit.text}`))
  return results.flatMap((hit) => {
    const factId = factIds.get(hit.chunk_id)
    return factId !== undefined && kept.has(`${hit.entry_id}\u0000${hit.version_id}\u0000${hit.snippet}`) ? [factId] : []
  })
}

/** Written only when dreaming is enabled; a failed write does not affect the response. */
async function recordServed(engine: Engine, auth: AuthContext, features: DeveloperRetrievalFeatures, factIds: readonly string[]): Promise<void> {
  if (!features.memoryDreaming || factIds.length === 0) return
  await recordServedBestEffort(scopeEngine(engine, auth).db, auth.tenant_id, factIds)
}

/** The layout a context request gets: its own `render`, otherwise the deployment's default. */
type ContextRender = NonNullable<DeveloperContextRequest["render"]>

async function runContext(
  engine: Engine, auth: AuthContext, input: DeveloperContextRequest, render: ContextRender, spaces: readonly string[], knobs: RetrievalKnobs, signal: AbortSignal,
) {
  const traceId = newId("trc")
  const explain = input.explain === true ? createExplainRecorder() : undefined
  const asOf = retrievalMoment(input)
  const routed = await routeContext(engine, auth, {
    task: input.task,
    // A duplicate is another entry with the same bytes now; at a moment it is not reported.
    ...(asOf === undefined ? { flagDuplicates: true as const } : { asOf: asOf.text }),
    ...(explain === undefined ? {} : { explain }),
    ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
    ...(input.weights === undefined ? {} : { weights: input.weights }),
    ...(knobs.tier === undefined ? {} : { tier: knobs.tier }),
    knobs,
    clock: { now: retrievalReferenceTime(input), ...(input.timezone === undefined ? {} : { timeZone: input.timezone }) },
    ...(input.budget_tokens === undefined ? {} : { budgetTokens: input.budget_tokens }),
    ...(render === "compact" ? { metering: "compact" as const } : {}),
    ...(input.detail === undefined ? {} : { detail: input.detail }),
    ...(input.have_memory_etag === undefined ? {} : { haveMemoryEtag: input.have_memory_etag }),
    ...(input.filter === undefined && keyMetadataScope(auth) === undefined ? {} : { narrowing: retrievalNarrowing(input.filter, keyMetadataScope(auth)) }),
    ...(memoryEvidenceEnabled(engine.env) ? {
      evidence: planEvidenceRead(input.task, engine.env, retrievalReferenceTime(input), input.timezone),
      factMemories: (ids: readonly string[]) => readConfirmedFactMemories(engine, auth, ids, asOf),
      // Knowledge items (`MIRABASE_CONTEXT_KNOWLEDGE`): document facts with the knowledge layer's visibility and counts.
      ...(contextKnowledgeEnabled(engine.env) ? { knowledgeFacts: (facts: Parameters<KnowledgeFactReader>[0]) => readContextKnowledgeFacts(engine, auth, facts) } : {}),
    } : {}),
  }, spaces, traceId, signal)
  const { context, plan } = routed
  await persistContextTrace(engine, auth, {
    traceId,
    citations: context.items.map((item) => ({ entry_id: item.entry_id, version_id: item.version_id, citation_id: item.citation_id, source: item.source })),
    retrieval: {
      purpose: plan.purpose, tier: plan.tier, rules_fired: context.route.rules_fired, sources: context.route.sources,
      tokens_used: context.tokens_used, budget_tokens: context.budget_tokens, partial: context.partial,
    },
  })
  try {
    await routed.finalCheck()
    await recheckApiKey(engine.db, auth)
  } catch (error) {
    await discardCloudRetrievalTrace(engine, traceId)
    throw error
  }
  observeContextPack({
    tier: plan.tier, purpose: plan.purpose, itemSources: context.items.map((item) => item.source),
    tokensUsed: context.tokens_used, budgetTokens: context.budget_tokens,
    maxOmittedScore: context.omitted.max_score, partial: context.partial,
  })
  // Explain data is attached after packing: it does not count toward `tokens_used` or affect packing.
  const explained = explain === undefined || routed.explainItems === undefined ? context : {
    ...context,
    items: ((explanations) => context.items.map((item, index) => ({ ...item, explain: explanations[index] ?? { found_by: [] } })))(routed.explainItems(context.items)),
    explain: explain.summary(),
  }
  const pending = asOf !== undefined ? undefined : await readPendingProcessing(engine.db, auth, spaces)
  const moment = await momentReport(engine, auth, spaces, asOf)
  return {
    response: { pack_id: routed.packId, ...explained, ...moment, ...(pending === undefined ? {} : { pending_processing: pending }) },
    servedFactIds: routed.servedFactIds(context.items),
  }
}

/**
 * Redoes the work once when the final recheck finds the evidence changed (a file in the pack got a new version or was
 * deleted, or the memory view changed); a second change returns 409 `evidence_changed`. The caller could only retry the
 * whole request on 409, so doing it here saves a round trip and backoff. The redo runs within the same deadline and
 * slot.
 *
 * The window is wide under concurrent writes: it spans reading the text, packing and persisting the trace.
 */
export async function redoOnceIfEvidenceChanged<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (!(error instanceof EngineError) || error.code !== "evidence_changed" || signal.aborted) throw error
  }
  const redos = contextMetrics().evidenceRedos
  try {
    const result = await work()
    redos.inc({ outcome: "recovered" })
    return result
  } catch (error) {
    if (error instanceof EngineError && error.code === "evidence_changed") redos.inc({ outcome: "changed_again" })
    throw error
  }
}

/** Features of the developer API with their own switches; see `DeveloperFeatures`. */
export type DeveloperRetrievalFeatures = { readonly memoryDreaming: boolean }

/**
 * All reads: `POST` only because the parameters do not fit in a query string; same lane as `/v1/retrieval/*`. Feedback
 * is on this path too: the `pack_id` was issued by retrieval, and feedback writes a row beside the trace without
 * changing the knowledge base, so it takes no Space write slot.
 */
/**
 * References a replay must record: resolved Spaces, cited entries and versions, and distilled facts used
 * (`answer-replay.ts`).
 */
function replayRefs(spaces: readonly string[], body: DeveloperAnswerResponse, facts: readonly string[]): AnswerReplayRefs {
  const cited = [...body.citations, ...(body.evidence ?? [])]
  const versions = new Map(cited.map((item) => [`${item.entry_id}\u0000${item.version_id}`, { entry_id: item.entry_id, version_id: item.version_id }]))
  return { spaces: [...spaces], versions: [...versions.values()], facts: [...facts] }
}

const ANSWER_STREAM_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  // Disables proxy buffering at the application level instead of relying on deployment proxy configuration.
  "x-accel-buffering": "no",
} as const

export function registerDeveloperRetrievalRoutes(
  app: Hono<CloudHonoEnv>,
  engine: Engine,
  authServices: AuthServices,
  // With dreaming enabled, all three routes record served facts before responding; when off, no write statement is
  // issued.
  features: DeveloperRetrievalFeatures = { memoryDreaming: false },
): void {
  app.post("/v2/retrieval/search", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    const input = parseCloudInput(DeveloperSearchRequestSchema, raw)
    retrievalMoment(input)
    const retryKey = billableReadRetryKey(context, auth, "search", raw)
    const path = input.path === undefined ? undefined : parsePath(input.path, "path")
    // A busy slot is waited for briefly (bounded) before 429; see `waitForCloudRetrievalLease`.
    const lease = await waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
    try {
      // The retrieval deadline starts once the slot is held, as on the context route: time spent queued behind the
      // caller's own requests is not retrieval time and must not turn into a 504.
      const startedAtMs = Date.now()
      const scoped = scopeEngine(engine, auth)
      const { response, servedFactIds } = await runSearch({
        engine: scoped, auth, input, path, lease, startedAtMs, signal: context.req.raw.signal,
      })
      const body = DeveloperSearchResponseSchema.parse(response)
      noteRequestTrace(context, body.trace_id)
      await recordServed(engine, auth, features, servedFactIds)
      context.set("billableRequest", "search")
      // Prepaid accounts: the response carries the cost of this request (`usage`) and the per-call fee is charged here.
      // Other accounts are unchanged. A retry with the same `Idempotency-Key` is charged once within 24 hours.
      const usage = await chargeAndReport(context, "search", { retryKey })
      const shown = maskedSearchMemories(body, answerMasksSecrets(engine.env))
      return context.json(usage === undefined ? shown : { ...shown, usage })
    } catch (error) {
      if (context.req.raw.signal.aborted) throw new EngineError("request_aborted", 499, "client closed the request before the search finished")
      throw error
    } finally {
      lease.release()
    }
  })

  app.post("/v2/retrieval/context", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    const input = parseCloudInput(DeveloperContextRequestSchema, raw)
    retrievalMoment(input)
    const retryKey = billableReadRetryKey(context, auth, "context", raw)
    const scoped = scopeEngine(engine, auth)
    // A busy slot is waited for briefly (bounded) before 429; see `waitForCloudRetrievalLease`.
    const lease = await waitForDeveloperRetrievalLease(engine.env, auth, context.req.raw.signal, context.get("developerPlanLimits"))
    const cancellation = new AbortController()
    const signal = AbortSignal.any([context.req.raw.signal, cancellation.signal])
    try {
      // The deadline starts here and includes Space resolution. Profiles are chosen per Space, so Spaces are resolved
      // first and the deadline follows the effective tier.
      const startedAtMs = Date.now()
      const spaces = await resolveRequestedSpaces(scoped, auth, input.space_ids)
      noteBillingSpace(spaces)
      const knobs = resolveRetrievalKnobs(engine.env, auth.tenant_id, spaces, input)
      const render = input.render ?? contextDefaultRender(engine.env)
      const result = await runBeforeRetrievalDeadline({
        deadlineAtMs: startedAtMs + contextTierDeadlineMs(knobs.tier), signal,
        onDetached: (settled) => lease.holdUntil(settled),
        work: () => redoOnceIfEvidenceChanged(() => runContext(scoped, auth, input, render, spaces, knobs, signal), signal),
      })
      if (result === RETRIEVAL_DEADLINE_EXCEEDED) {
        cancellation.abort(new DOMException("context retrieval deadline", "TimeoutError"))
        throw retrievalDeadlineError()
      }
      // Memory text (the memory attached to an item, the memory view) is masked like every memory read, in the JSON and
      // so in the rendered text (`maskedContextMemories`).
      const pack = maskedContextMemories(DeveloperContextResponseSchema.parse(result.response), answerMasksSecrets(engine.env))
      noteRequestTrace(context, pack.pack_id)
      // The text is rendered from the validated pack: it only changes form, so it runs after every check.
      // Time anchors and secret masking of the passages change only the rendered text (`memory/capability-switches.ts`);
      // `items[].text` in the JSON stays the stored text of the file.
      const shown = renderedEvidence(pack, engine.env)
      const text = render === "json" ? undefined : render === "compact" ? renderCompactContext(shown) : renderContextText(shown)
      const body = text === undefined ? pack : { ...pack, rendered: { text, tokens: countContextTokens(text) } }
      await recordServed(engine, auth, features, result.servedFactIds)
      const operation = `context.${knobs.tier ?? "standard"}` as const
      context.set("billableRequest", operation)
      const usage = await chargeAndReport(context, operation, { retryKey })
      return context.json(usage === undefined ? body : { ...body, usage })
    } catch (error) {
      if (context.req.raw.signal.aborted) throw new EngineError("request_aborted", 499, "client closed the request before the context pack finished")
      throw error
    } finally {
      lease.release()
    }
  })

  // A read (`rateClassOf` recognizes this path), with the same two capabilities as `/v1`. It uses the answer slots (3
  // in flight per principal for keys, configurable; queueing up to 10 seconds), not per-agent tiers: the limit prevents
  // burning tokens in parallel. A missing model is checked first, before any retrieval or trace.
  app.post("/v2/retrieval/answer", async (context) => {
    const raw = await readCloudJson(context, { content: true })
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    requireCapability(auth, "knowledge:answer")
    const input = parseCloudInput(DeveloperAnswerRequestSchema, raw)
    retrievalMoment(input)
    const retryKey = billableReadRetryKey(context, auth, "answer", raw)
    if (engine.answerer.configured === false) throw answerNotConfigured()
    const scoped = scopeEngine(engine, auth)
    // Free-plan monthly model quota (tokens and spend, `model-budget.ts`): when exhausted, no retrieval or model call
    // runs. Checked before the stream opens, so it is a plain 429 `quota_exceeded`. Each model call is additionally
    // admitted against a reservation of its estimated usage (the recorder's `admit`).
    await assertModelBudgetRoom(scoped.db, resolveDeveloperLimits(engine.env), auth.tenant_id)
    const signal = context.req.raw.signal
    const spaces = await resolveRequestedSpaces(scoped, auth, input.space_ids)
    noteBillingSpace(spaces)
    // The same retry key replays the first answer for 24 hours: no retrieval, no model call, and model tokens are
    // settled once. The replay runs after Spaces are resolved with current permissions, and only if every cited Space,
    // entry, version and memory is still visible to this caller (`answer-replay.ts`); otherwise the request is answered
    // again.
    const record = retryKey === undefined ? undefined : await readAnswerReplay(scoped.db, auth, retryKey)
    const replayed = record === undefined ? undefined : DeveloperAnswerResponseSchema.safeParse(record.body)
    if (record !== undefined && replayed?.success === true && await answerReplayStillValid(scoped.db, auth, record.refs, spaces)) {
      const stored = replayed.data
      context.set("billableRequest", "answer")
      const usage = await chargeAndReport(context, "answer", { retryKey })
      const body = usage === undefined ? stored : { ...stored, usage }
      if (input.stream !== true) return context.json(body)
      const stream = createDeveloperAnswerEventStream({
        requestSignal: context.req.raw.signal,
        requestId: context.get("requestId") ?? newId("req"),
        onSettled: () => undefined,
        run: (writer) => {
          writer.start({
            pack_id: stored.pack_id, evidence_count: stored.evidence_count, partial: stored.partial,
            ...(stored.evidence === undefined ? {} : { evidence: stored.evidence }),
          })
          if (stored.answer !== "") writer.delta(stored.answer)
          writer.final(body)
          return Promise.resolve()
        },
      })
      return new Response(stream, { status: 200, headers: ANSWER_STREAM_HEADERS })
    }
    // Knobs and profiles are resolved before the stream opens: an invalid combination is a plain 422, not an `error`
    // frame.
    const knobs = resolveRetrievalKnobs(engine.env, auth.tenant_id, spaces, input)
    const lease = await waitForDeveloperAnswerLease(engine.env, auth, {
      maxWaitMs: developerAnswerLeaseWaitMs(engine.env), signal, planLimits: context.get("developerPlanLimits"),
    })
    if (input.stream === true) {
      // The stream opens only after authentication, validation and slot queueing; those errors are plain HTTP
      // responses. Retrieval and generation run inside the stream, where a failure is an `error` frame. The request log
      // is written when the stream settles, so the duration covers the last frame and the stream's error code is
      // recorded (the status code stays 200).
      const logged = context.get("requestLog")
      const settleLog = logged?.defer()
      // Prepaid accounts: the stream, not the handler, says how the request ended (an answer that ends in a
      // server-side `error` frame is not charged, its model calls included).
      const settleBilling = context.get("billing")?.defer()
      let streamError: string | undefined
      let serverFailure = false
      const stream = createDeveloperAnswerEventStream({
        requestSignal: signal,
        requestId: context.get("requestId") ?? newId("req"),
        onSettled: () => {
          lease.release()
          settleLog?.(streamError === undefined ? undefined : { errorCode: streamError })
          settleBilling?.(serverFailure)
        },
        run: async (writer, running) => {
          let generated = false
          try {
            const { response, servedFactIds } = await runDeveloperAnswer({
              engine: scoped, auth, input, spaces, knobs, lease, signal: running, emit: (text) => writer.delta(text),
              onGenerated: () => { generated = true },
              onEvidence: (start) => {
                if (logged !== undefined) logged.traceId = start.pack_id
                writer.start(start)
              },
            })
            const pending = await readPendingProcessing(scoped.db, auth, spaces)
            const body = DeveloperAnswerResponseSchema.parse(pending === undefined ? response : { ...response, pending_processing: pending })
            await recordServed(engine, auth, features, servedFactIds)
            // The per-call fee is charged when the answer is complete, and the final frame carries the usage of this
            // request; model calls still settling are reported as `tokens_reserved`. It is charged once the model
            // output is complete, even if the client disconnects afterwards; a disconnect during generation makes
            // `runDeveloperAnswer` throw and nothing is charged.
            // Stored before the charge: a failure storing it is a server error, and nothing is charged for it.
            // A deadline result is not replayed: the same key retried should try the model again.
            // Nor is it charged the per-call fee: it is the evidence without an answer. Its model calls settle as
            // usual and are reported in `usage`.
            const late = pastAnswerDeadline(body)
            if (retryKey !== undefined && !late) await storeAnswerReplay(scoped.db, auth, retryKey, body, replayRefs(spaces, body, servedFactIds))
            const usage = late ? context.get("billing")?.usage() : await chargeAndReport(context, "answer", { retryKey })
            writer.final(usage === undefined ? body : { ...body, usage })
          } catch (error) {
            streamError = running.aborted ? "request_aborted" : error instanceof EngineError ? error.code : "internal_error"
            serverFailure = !running.aborted && !(error instanceof EngineError && error.status < 500)
            // The model finished and the client disconnected before the final frame: still charged, since the output
            // was produced.
            if (generated && running.aborted) await chargeAndReport(context, "answer", { retryKey })
            throw error
          }
        },
      })
      return new Response(stream, { status: 200, headers: ANSWER_STREAM_HEADERS })
    }
    let generated = false
    try {
      const { response, servedFactIds } = await runDeveloperAnswer({
        engine: scoped, auth, input, spaces, knobs, lease, signal, onGenerated: () => { generated = true },
      })
      const pending = await readPendingProcessing(scoped.db, auth, spaces)
      const body = DeveloperAnswerResponseSchema.parse(pending === undefined ? response : { ...response, pending_processing: pending })
      noteRequestTrace(context, body.pack_id)
      await recordServed(engine, auth, features, servedFactIds)
      // A deadline result is neither replayed (the same key retried should try the model again) nor charged the
      // per-call fee (it is the evidence without an answer); its model calls settle as usual.
      if (pastAnswerDeadline(body)) {
        const usage = context.get("billing")?.usage()
        return context.json(usage === undefined ? body : { ...body, usage })
      }
      context.set("billableRequest", "answer")
      // Stored before the charge: a failure storing it is a server error, and nothing is charged for it.
      if (retryKey !== undefined) await storeAnswerReplay(scoped.db, auth, retryKey, body, replayRefs(spaces, body, servedFactIds))
      const usage = await chargeAndReport(context, "answer", { retryKey })
      return context.json(usage === undefined ? body : { ...body, usage })
    } catch (error) {
      if (generated && signal.aborted) await chargeAndReport(context, "answer", { retryKey })
      if (signal.aborted) throw new EngineError("request_aborted", 499, "client closed the request before the answer finished")
      throw error
    } finally {
      lease.release()
    }
  })

  app.post("/v2/retrieval/context/:pack_id/feedback", async (context) => {
    const raw = await readCloudJson(context)
    const auth = await authenticateCloudRequest(context, authServices, raw)
    requireCapability(auth, "knowledge:read")
    const packId = parseCloudResourceId(context.req.param("pack_id"), "pack_id")
    const input = parseCloudInput(DeveloperContextFeedbackRequestSchema, raw)
    await recordContextFeedback(scopeEngine(engine, auth), auth, packId, input.used_citation_ids)
    return context.body(null, 204)
  })
}

/**
 * Memory text in a search response (`output: memories`, and the memory a hit carries) leaves the process with
 * credentials masked, as answers do (`maskedMemoryJson`). Passages are file text and stay as stored, as file reads do.
 */
function maskedSearchMemories<B extends { readonly data: readonly { readonly memory?: unknown }[]; readonly memories?: unknown }>(body: B, mask: boolean): B {
  if (!mask) return body
  return {
    ...body,
    data: body.data.map((hit) => hit.memory === undefined ? hit : { ...hit, memory: maskedMemoryJson(hit.memory, true) }),
    ...(body.memories === undefined ? {} : { memories: maskedMemoryJson(body.memories, true) }),
  }
}

/**
 * The memory text of a context pack leaves the process with credentials masked, as every other memory read does
 * (`maskedMemoryJson`, switch `MIRABASE_ANSWER_MASK_SECRETS`, on by default): the distilled memory attached to an item
 * (`items[].memory`, its `text` and the `text` of `replaced_by`), the sections of `memory_view` (the same lines as
 * `MEMORY.md`, which is masked) and those of `memory_for_task`. `items[].text` is the file's own passage and stays as stored, as search passages and
 * file reads do; only the rendered text masks it (`renderedEvidence`). `memory_view_etag` is the etag of the stored view.
 */
function maskedContextMemories<P extends { readonly items: readonly { readonly memory?: unknown }[]; readonly memory_view?: unknown; readonly memory_for_task?: unknown }>(pack: P, mask: boolean): P {
  if (!mask) return pack
  return {
    ...pack,
    items: pack.items.map((item) => item.memory === undefined ? item : { ...item, memory: maskedMemoryJson(item.memory, true) }),
    ...(pack.memory_view === undefined ? {} : { memory_view: maskedMemoryJson(pack.memory_view, true) }),
    ...(pack.memory_for_task === undefined ? {} : { memory_for_task: maskedMemoryJson(pack.memory_for_task, true) }),
  }
}

/** An answer stopped by the deadline (`MIRABASE_DEVELOPER_ANSWER_DEADLINE_MS`): the evidence, no answer. */
function pastAnswerDeadline(body: DeveloperAnswerResponse): boolean {
  return body.status === "abstained" && body.reason === "deadline_exceeded"
}

/** The pack as rendered to text: relative dates resolved per message and, when enabled, credentials masked. */
function renderedEvidence<P extends { readonly items: readonly { readonly text: string }[] }>(pack: P, env: Engine["env"]): P {
  const anchors = timeAnchorsEnabled(env)
  const mask = answerMasksSecrets(env)
  if (!anchors && !mask) return pack
  return { ...pack, items: pack.items.map((item) => ({ ...item, text: maskedEvidenceText(anchors ? annotateRelativeDates(item.text) : item.text, mask) })) }
}
