import { ACCOUNT_MEMORY_SOURCE_TYPE, DOCUMENT_ATTACHMENT_SOURCE_TYPE, type CandidateFilter } from "../../recall/recall-scope.js"
import { FIELD } from "./collection.js"
import { labelExpressionPushdown } from "../../recall/label-expression.js"

/**
 * Qdrant rendering of `CandidateFilter`.
 *
 * It and `compileCandidateFilter` (the SQL rendering, see `recall-scope.ts`) render the same source and must agree
 * clause by clause. Empty arrays for `sourceTypes`, `languages`, `tagCollections` and `topics` add no constraint. An
 * explicit `entryIds: []`, `pathAncestors: []`, an empty group in `labels`, and `libraries.ids: []` without the default
 * library are empty sets. Never skip an empty set: that would widen the scope.
 *
 * Three dimensions are deliberately not pushed down: `deleted = FALSE`, `superseded_by IS NULL` and the exclusion of
 * unconfirmed memories have no payload field (see `SearchProjectionFilterPayload`). Stale values only make the payload
 * over-match, and the authoritative path rejects the extras against the same `CandidateFilter`. The `tier` condition
 * therefore expresses only `tier = ANY(tiers)`: an unconfirmed memory can be returned as a candidate and is then
 * rejected in `recall-authority.ts`. This filter is never the final authorization.
 *
 * Likewise the projection can hold points of a version that has not been replaced yet. Their `chunk_id` belongs to the
 * old version, and the authoritative check `c.version_id = en.current_version_id AND v.status = 'published'` rejects
 * them.
 */

export type EntryTimeBoundsMicros = {
  readonly fromMicros?: number
  readonly toMicros?: number
}

/**
 * A filter expression. Only the clauses this adapter uses are declared.
 */
export type QdrantFilter = {
  readonly must: readonly unknown[]
  readonly must_not?: readonly unknown[]
}

function anyOf(field: string, values: readonly string[]): unknown {
  return { key: field, match: { any: [...values] } }
}

/**
 * Library scope, matching `compileCandidateFilter`:
 *
 * - Without uncollected entries: `collection_id = ANY(ids)`. Empty `ids` means no library is visible, not unrestricted.
 *   Qdrant's `match.any: []` matches no points, like `= ANY('{}')` in SQL.
 * - With uncollected entries and specific libraries: either matches.
 * - With uncollected entries and no specific library: only uncollected entries.
 *
 * The `__default__` sentinel must be resolved to real Space ids in `ids` before this point
 * (`resolveLegacyDefaultSpaceIds` in `recall.ts`): the payload stores the real id of the legacy default Space, and this
 * layer cannot query PostgreSQL. `is_empty` only covers old points written with `collection_id: null` before migration
 * 0050 and not yet reprojected; the authoritative path rejects any over-match.
 */
function libraryCondition(libraries: CandidateFilter["libraries"]): unknown | undefined {
  if (libraries === undefined) return undefined
  const inLibraries = anyOf(FIELD.collectionId, libraries.ids)
  const uncollected = { is_empty: { key: FIELD.collectionId } }
  if (!libraries.includeUncollected) return inLibraries
  if (libraries.ids.length > 0) return { should: [inLibraries, uncollected] }
  return uncollected
}

export function buildQdrantFilter(input: {
  readonly filter: CandidateFilter
  /** Required: cosine distance across embedding spaces is noise. */
  readonly modelId: string
  readonly entryTime: EntryTimeBoundsMicros
}): QdrantFilter {
  const { filter } = input
  const must: unknown[] = [
    { key: FIELD.tenant, match: { value: filter.tenant } },
    { key: FIELD.modelId, match: { value: input.modelId } },
    anyOf(FIELD.tier, filter.tiers),
  ]

  const library = libraryCondition(filter.libraries)
  if (library !== undefined) must.push(library)
  // As in SQL, an explicit empty `entryIds` is an empty set; skipping the filter would widen it to the whole Space.
  if (filter.entryIds !== undefined) must.push(anyOf(FIELD.entryId, filter.entryIds))

  if (filter.sourceTypes !== undefined && filter.sourceTypes.length > 0) {
    must.push(anyOf(FIELD.sourceType, filter.sourceTypes))
  }
  if (filter.languages !== undefined && filter.languages.length > 0) {
    must.push(anyOf(FIELD.language, filter.languages))
  }
  if (filter.tagCollections !== undefined && filter.tagCollections.length > 0) {
    must.push(anyOf(FIELD.tagCollection, filter.tagCollections))
  }
  if (filter.topics !== undefined && filter.topics.length > 0) {
    // `topics` is an array field; `any` matches any one of them, like jsonb `?|` in SQL.
    must.push(anyOf(FIELD.topics, filter.topics))
  }

  // Closed on both ends: `>=` / `<=` in SQL, gte / lte in Qdrant.
  const { fromMicros, toMicros } = input.entryTime
  if (fromMicros !== undefined) must.push({ key: FIELD.entryTimeMicros, range: { gte: fromMicros } })
  if (toMicros !== undefined) must.push({ key: FIELD.entryTimeMicros, range: { lte: toMicros } })

  // As in SQL, an empty set matches nothing. A point without the key does not match, like `&&` with an empty array.
  if (filter.pathAncestors !== undefined) must.push(anyOf(FIELD.pathAncestors, filter.pathAncestors))
  // As in SQL: in a Space not constrained by a read root, or with a read root among the ancestors.
  if (filter.readRootScope !== undefined) {
    must.push({ should: [anyOf(FIELD.collectionId, filter.readRootScope.openSpaces), anyOf(FIELD.pathAncestors, filter.readRootScope.roots)] })
  }
  for (const group of filter.labels ?? []) must.push(anyOf(FIELD.labels, group))
  // `filter.where`: only the part that can be expressed exactly is pushed down (`label-expression.ts`); the
  // authoritative check evaluates the rest in SQL.
  const expression = filter.labelExpression === undefined ? undefined : labelExpressionPushdown(filter.labelExpression, FIELD.labels)
  if (expression !== undefined) must.push(expression.condition)

  // Document attachments: the SQL invariant clause `en.source_type <> 'document_attachment'`. Unlike the three
  // dimensions that are not pushed down, `source_type` is in the payload, and attachments can be numerous enough to
  // waste candidate slots.
  return { must, must_not: [
    { key: FIELD.sourceType, match: { value: DOCUMENT_ATTACHMENT_SOURCE_TYPE } },
    { key: FIELD.sourceType, match: { value: ACCOUNT_MEMORY_SOURCE_TYPE } },
  ] }
}

export function tenantScopeFilter(tenant: string): QdrantFilter {
  return { must: [{ key: FIELD.tenant, match: { value: tenant } }] }
}

/**
 * Matches all projection points of an entry (used by the write path).
 *
 * Includes the tenant even though entry ids are globally unique: a delete by `entry_id` alone is a cross-tenant write,
 * and a changed id derivation or a wrong argument would damage another tenant's data.
 */
export function entryScopeFilter(tenant: string, entryId: string): QdrantFilter {
  return {
    must: [
      { key: FIELD.tenant, match: { value: tenant } },
      { key: FIELD.entryId, match: { value: entryId } },
    ],
  }
}

/**
 * Entry scope excluding a set of kept ids, for the whole-entry replace in `projection-store.ts`: new points are written
 * first, then the entry's points outside the new set are deleted. With an empty `keep`, `has_id: []` deletes all points
 * of the entry, which is what a delete needs.
 *
 * Call sites must use this and never build `must_not` by hand: a `must_not` without the tenant condition in `must`
 * matches every tenant except the excluded points. This function takes its `must` from `entryScopeFilter`.
 */
export function entryScopeExcludingFilter(
  tenant: string,
  entryId: string,
  keep: readonly string[],
): QdrantFilter {
  return {
    ...entryScopeFilter(tenant, entryId),
    must_not: [{ has_id: [...keep] }],
  }
}
