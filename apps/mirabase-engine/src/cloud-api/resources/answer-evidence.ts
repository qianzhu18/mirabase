import { OWNER_NOTE_SOURCE_TYPE } from "../../entries/source-types.js"
import type { AnswerContext } from "../../adapters/llm.js"
import type { AnswerEntryFacts } from "../../processing/answer-entry-facts.js"
import { zonedDate, zonedDateTime } from "../../recall/answer-dates.js"
import { isDeepStrictEqual } from "node:util"
import type { Engine } from "../../engine.js"
import type { PreviewLimit } from "../../recall/preview-limits.js"
import { EngineError } from "../../engine-error.js"
import { rehydrateAuthorizedRecallCandidates, type RecallAuthorityBoundary } from "../../recall/recall-authority.js"
import type { CandidateRef } from "../../recall/recall-candidates.js"
import type { ContextReadSelection } from "../../recall/context-scope.js"
import type { CandidateFilter } from "../../recall/recall-scope.js"
import type { AuthContext } from "../../access/auth/index.js"
import type { AnswerRequest, RecallEvidence, RecallRequest } from "../../contracts/recall-contract.js"
import { DEFAULT_LOCATOR_TYPES } from "../../contracts/recall-contract.js"
import { createRecallEvidenceProjection } from "./recall-evidence.js"
import { tableEvidenceProjections } from "../../recall/table-evidence.js"
import { mayRecallAccountMemory } from "../../recall/account-memory-scope.js"
import { agentGrantBoundary } from "../../entries/agent-memory-policy.js"
import { spaceAccessMode } from "../../access/space-access.js"
import {
  buildCloudRetrievalFilter,
  resolveCloudSpaceScope,
} from "../../recall/retrieval-candidates.js"

export type CurrentAnswerEvidence =
  | { readonly kind: "current"; readonly evidence: readonly RecallEvidence[] }
  | { readonly kind: "changed" }

/** The three classifier columns in `event_tags`, carried unchanged by `ChunkHit`. */
export type CloudEvidenceAttribution = {
  readonly content_role: "consumed" | "inspiration" | "authored" | null
  readonly user_relation: "personal" | "external" | "mixed" | "unknown" | null
  readonly relation_reason: string | null
}

/**
 * Attribution of one piece of cloud evidence, taken from the classifier labels and not from the file type.
 *
 * Same rule as local retrieval (`recall/recall.ts`): a label is used when present, a missing field means unknown, and
 * unlabelled evidence counts as stored material that can be cited as fact but never as the user's own experience.
 */
export function attributionForCloudEvidence(
  sourceType: string,
  tags?: CloudEvidenceAttribution,
  text?: string,
): NonNullable<AnswerContext["attribution"]> {
  if (tags !== undefined && (tags.content_role !== null || tags.user_relation !== null)) {
    return {
      contentRole: tags.content_role ?? "consumed",
      userRelation: tags.user_relation ?? "unknown",
      relationReason: tags.relation_reason ?? "尚未完成归因，不能作为用户本人事实",
      sourceType,
    }
  }
  if (sourceType === OWNER_NOTE_SOURCE_TYPE) {
    if (text !== undefined && isOwnWordsOnly(text)) {
      return {
        contentRole: "authored",
        userRelation: "personal",
        relationReason: "用户自己写的备注与批注，按本人材料回答",
        sourceType,
      }
    }
    return {
      contentRole: "consumed",
      userRelation: "mixed",
      relationReason: "用户划线摘下的文章原文（“引文：”那几行）是原作者的话，不能说成用户的经历或观点；只有“备注”是用户自己写的",
      sourceType,
    }
  }
  return {
    contentRole: "consumed",
    userRelation: "unknown",
    relationReason: "已入库材料，可作知识库事实引用，不能据此声称用户本人经历",
    sourceType,
  }
}

/**
 * The mirror text format is set by the App: three header lines, a `【备注】` section, and a `【批注】` section with one `引文：`
 * line and one `备注：` line per annotation. `引文：` is text quoted from the article, written by its author.
 */
const MIRROR_QUOTE_MARKER = "引文："
const MIRROR_LINE_STARTS = ["我对《", "来源：", "条目：", "【备注】", "【批注】"] as const

/**
 * True when the chunk holds only the user's own words: no quote line, and the first line is a known mirror header or
 * section name. A chunk cut inside a multi-line quote, or one starting with `备注：` (which can be a quote continuation
 * line), is treated as not the user's own; same rule as `labelMirrorSegments`.
 */
function isOwnWordsOnly(text: string): boolean {
  if (text.includes(MIRROR_QUOTE_MARKER)) return false
  const firstLine = text.split("\n").map((line) => line.trim()).find((line) => line !== "")
  return firstLine !== undefined && MIRROR_LINE_STARTS.some((start) => firstLine.startsWith(start))
}

/**
 * `attributions` maps `chunk_id` to attribution labels (`CloudRetrievalOutcome.attributions`). Evidence missing from it
 * is treated as unlabelled, that is, not the user's own.
 */
export function toAnswerContexts(
  evidence: readonly RecallEvidence[],
  attributions: ReadonlyMap<string, CloudEvidenceAttribution> = new Map(),
  options: {
    /** Low-confidence evidence kept by the floor fallback, by `chunk_id`. */
    readonly lowConfidence?: ReadonlySet<string>
    /** Entry-level facts: saved time, event time, text state (`answer-entry-facts.ts`). */
    readonly entryFacts?: ReadonlyMap<string, AnswerEntryFacts>
    /** Time zone used to write the saved time for the model; when omitted, no time is written. */
    readonly timeZone?: string
  } = {},
): readonly AnswerContext[] {
  const { lowConfidence = new Set<string>(), entryFacts = new Map<string, AnswerEntryFacts>(), timeZone } = options
  return evidence.map((item, index) => ({
    ...(lowConfidence.has(item.chunk_id) ? { lowConfidence: true } : {}),
    ...bodyStateOf(entryFacts.get(item.entry_id)),
    ...timesOf(entryFacts.get(item.entry_id), timeZone),
    index: index + 1,
    // The evidence label in the prompt equals the wire `citation_id`, so the client can map the model's inline [cN]
    // marks back to evidence.
    label: item.citation_id,
    title: item.title,
    text: item.snippet,
    attribution: attributionForCloudEvidence(item.source_type, attributions.get(item.chunk_id), item.snippet),
  }))
}

function timesOf(facts: AnswerEntryFacts | undefined, timeZone: string | undefined): Pick<AnswerContext, "savedAt" | "occurredAt"> {
  if (facts === undefined || timeZone === undefined) return {}
  return {
    savedAt: zonedDateTime(new Date(facts.capturedAt), timeZone),
    ...(facts.occurredAt === null ? {} : { occurredAt: zonedDate(new Date(facts.occurredAt), timeZone) }),
  }
}

function bodyStateOf(facts: AnswerEntryFacts | undefined): Pick<AnswerContext, "bodyState"> {
  return facts?.bodyState === null || facts === undefined ? {} : { bodyState: facts.bodyState }
}

/**
 * Builds the final frame's `pending_entries`: evidence entries whose text is not available yet, one item per entry with
 * all of its labels in this round. The field is omitted when there are none.
 */
export function pendingEntriesOf(
  evidence: readonly RecallEvidence[],
  entryFacts: ReadonlyMap<string, AnswerEntryFacts>,
): { entry_id: string; citation_ids: string[]; state: "link_only" | "processing" }[] {
  const pending = new Map<string, { entry_id: string; citation_ids: string[]; state: "link_only" | "processing" }>()
  for (const item of evidence) {
    const state = entryFacts.get(item.entry_id)?.bodyState
    if (state === undefined || state === null) continue
    const existing = pending.get(item.entry_id)
    if (existing === undefined) pending.set(item.entry_id, { entry_id: item.entry_id, citation_ids: [item.citation_id], state })
    else existing.citation_ids.push(item.citation_id)
  }
  return [...pending.values()]
}

/** After the model finishes, revalidates ACL, liveness and current version against PostgreSQL. */
export async function revalidateAnswerEvidence(options: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly input: AnswerRequest | RecallRequest
  readonly evidence: readonly RecallEvidence[]
  readonly signal: AbortSignal
  /**
   * Scope the evidence was retrieved in. Default is the request `scope`; `"all"` is the cross-Space fallback (every
   * Space the principal can see). Revalidation recomputes the ACL as of now.
   */
  readonly searchedScope?: "all"
  /**
   * The selection the evidence was retrieved with. Without it, memories retrieved by `include: ["memory"]` all vanish
   * on revalidation.
   */
  readonly contextSelection?: ContextReadSelection
  /**
   * The developer API `filter` that narrowed retrieval; revalidation applies the same narrowing, so a metadata change
   * in between counts as changed evidence.
   */
  readonly narrowing?: Pick<CandidateFilter, "labels" | "sourceTypes" | "entryTimeFrom" | "entryTimeTo" | "labelExpression">
  readonly previewLimits?: readonly PreviewLimit[]
}): Promise<CurrentAnswerEvidence> {
  const { engine, auth, input, evidence, signal } = options
  signal.throwIfAborted()
  let currentLibraryIds: readonly string[]
  try {
    currentLibraryIds = await resolveCloudSpaceScope(
      engine,
      auth,
      options.searchedScope === "all" ? undefined : input.scope?.space_ids,
    )
  } catch (error) {
    if (error instanceof EngineError && error.status === 404) return { kind: "changed" }
    throw error
  }
  signal.throwIfAborted()
  const candidates: readonly CandidateRef[] = evidence.map((item) => ({
    chunkId: item.chunk_id,
    entryId: item.entry_id,
    score: item.score,
  }))
  const boundary: RecallAuthorityBoundary = {
    ...(options.previewLimits === undefined ? {} : { previewLimits: options.previewLimits }),
    durableFilter: { ...buildCloudRetrievalFilter(auth, currentLibraryIds, input.filters, input.scope?.entry_ids), ...options.narrowing },
    spacePrincipalId: auth.principal_id,
    spaceAccessMode: spaceAccessMode(auth),
    ...agentGrantBoundary(auth),
    ...(mayRecallAccountMemory(auth, input.profile) ? {
      accountMemoryPrincipalId: auth.principal_id,
      ...(input.memory_context === undefined ? {} : { accountMemoryContext: input.memory_context }),
    } : {}),
    footprintScope: undefined,
    footprintCandidates: new Map(),
    ...(options.contextSelection === undefined ? {} : { context: options.contextSelection }),
  }
  let hits = await rehydrateAuthorizedRecallCandidates(engine, candidates, boundary)
  signal.throwIfAborted()
  const tables = options.previewLimits === undefined ? await tableEvidenceProjections(engine, auth, input.query, hits) : new Map()
  if (tables.size > 0) hits = await rehydrateAuthorizedRecallCandidates(engine, candidates, boundary)
  signal.throwIfAborted()
  const current = hits.map(createRecallEvidenceProjection(input.locator_types ?? DEFAULT_LOCATOR_TYPES, tables))
  const unchanged = current.length === evidence.length && current.every((item, index) => {
    const original = evidence[index]
    return original !== undefined
      && item.entry_id === original.entry_id
      && item.version_id === original.version_id
      && item.chunk_id === original.chunk_id
      && item.space_id === original.space_id
      && item.snippet === original.snippet
      && item.title === original.title
      && item.source_type === original.source_type
      && isDeepStrictEqual(item.locators, original.locators)
  })
  return unchanged ? { kind: "current", evidence: current } : { kind: "changed" }
}
