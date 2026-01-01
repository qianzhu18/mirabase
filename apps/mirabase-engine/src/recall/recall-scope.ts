import { DOCUMENT_ATTACHMENT_SOURCE_TYPE, ACCOUNT_MEMORY_SOURCE_TYPE } from "../entries/source-types.js"
import type { Queryable } from "@mirabase/database"
import { legacyDefaultReferencePredicate, legacyDefaultSpacePredicate } from "../db/space-truth.js"
import { compileLabelExpression, type LabelExpression } from "./label-expression.js"

// The neutral descriptor of a recall scope and its PostgreSQL rendering.
//
// `CandidateFilter` is the single source of truth. `compileCandidateFilter` compiles it to SQL for the authoritative
// recheck (`queryDurableChunks` in `recall-authority.ts`) and the other PostgreSQL branches; the candidate port
// (`DenseCandidateIndex`) takes the descriptor itself. Two renderings, one source: if candidates and the recheck each
// kept their own scope, they would diverge silently. See docs/adr-0004-retrieval-candidate-port.md.

/**
 * Source type of images pasted into a writing draft. They are attachments of a document, not library entries: they are
 * parsed and indexed (the original and OCR text are kept), but no retrieval surface returns them and side stages do not
 * call a model for them (`ingest/side-stage-policy.ts`). The `/v1` compatibility routes depend on this contract.
 */
export { DOCUMENT_ATTACHMENT_SOURCE_TYPE, ACCOUNT_MEMORY_SOURCE_TYPE } from "../entries/source-types.js"

/** Compiled output: AND clauses under the `en` alias and their positional parameters. */
export type ScopeFilter = {
  clauses: string[]
  params: unknown[]
}

/**
 * Library scope. `includeUncollected` corresponds to the `__default__` sentinel of the `/v1` compatibility routes: it
 * matches entries in the legacy default Space (`legacyDefaultReferencePredicate` in SQL) and can be combined with
 * specific libraries.
 *
 * The external index payload stores the real id of that default Space, not the sentinel or NULL. Resolve the sentinel
 * with `resolveLegacyDefaultSpaceIds` and put the id in `ids` when building the descriptor: SQL matches the ids or the
 * predicate, the vector index matches ids only.
 */
export type LibraryScope = {
  readonly ids: readonly string[]
  readonly includeUncollected: boolean
}

/**
 * The candidate scope of one recall, provider neutral.
 *
 * Every field is declared explicitly, with no open dictionary: the descriptor must compile to SQL and to an external
 * index filter, and open keys cannot be translated to the latter.
 *
 * An omitted field means unrestricted, but `libraries: { ids: [], includeUncollected: false }` means no library is
 * visible. Callers pass the empty set to say exactly that, so it must not degrade to a whole-tenant search.
 */
export type CandidateFilter = {
  /** Outermost scope. No implementation may omit it. */
  readonly tenant: string
  /** Tiers to search. The durable surface only matches knowledge and confirmed memory; see `compileCandidateFilter`. */
  readonly tiers: readonly string[]
  readonly libraries?: LibraryScope
  /** Intersected with the Space scope. Omitted means unrestricted; an empty array means the empty set. */
  readonly entryIds?: readonly string[]
  readonly sourceTypes?: readonly string[]
  /** `documents.meta->>'language'`. */
  readonly languages?: readonly string[]
  /** Category assigned by the organizing layer (`event_tags.collection`); not the same as `libraries`. */
  readonly tagCollections?: readonly string[]
  /** Topics assigned by the organizing layer (`event_tags.topics`, a JSONB array; matches any one of them). */
  readonly topics?: readonly string[]
  /** Inclusive lower bound of the entry time. */
  readonly entryTimeFrom?: string
  /** Inclusive upper bound of the entry time. */
  readonly entryTimeTo?: string
  /**
   * Path subtree: any of these nodes is among the ancestor directories. Node ids are used instead of paths, so a rename
   * needs no payload refresh. Omitted means unrestricted; an empty array means the empty set, as with `entryIds`. A
   * file directly under the root has no ancestors and matches no node.
   */
  readonly pathAncestors?: readonly string[]
  /**
   * Pushdown of member read roots, for requests where the caller has a read root in some Spaces but not in others.
   * Spaces in `openSpaces` (no read root for the caller) are unrestricted; entries in other Spaces must be under one of
   * `roots` (an ancestor of the file node). Node ids are unique across Spaces, so one combined check equals a per-Space
   * check. When every Space has a root, use `pathAncestors` instead.
   */
  readonly readRootScope?: { readonly roots: readonly string[]; readonly openSpaces: readonly string[] }
  /**
   * `entries.labels` (`key=value`). Groups are ANDed and values within a group are ORed; maps to `filter.metadata`. An
   * empty group is the empty set, not unrestricted.
   */
  readonly labels?: readonly (readonly string[])[]
  /**
   * `filter.where` of the developer API: `in`, `not`, `exists`, ranges and `and` / `or` (`label-expression.ts`). ANDed
   * with the fields above.
   */
  readonly labelExpression?: LabelExpression
}

// Entry time is the occurrence time declared by the writer, or the creation time when none is declared.
const ENTRY_TIME = "COALESCE(en.occurred_at, en.created_at)"

/**
 * Compiles the filter to SQL clauses under the `en` alias.
 *
 * The first five clauses are invariants independent of the request: tenant, not deleted, not superseded, unconfirmed
 * memory excluded, and document attachments excluded. The memory clause is a tautology when `tiers` holds only
 * knowledge, so every surface shares this compiler. The attachment clause is a literal with no parameter;
 * `buildQdrantFilter` pushes down the same rule as `must_not`.
 */
export function compileCandidateFilter(filter: CandidateFilter, includeSuperseded = false): ScopeFilter {
  const params: unknown[] = [filter.tenant]
  const clauses = [
    "en.tenant = $1",
    "en.deleted = FALSE",
    ...(includeSuperseded ? [] : ["en.superseded_by IS NULL"]),
    "(en.tier = 'knowledge' OR (en.tier = 'memory' AND en.memory_confirmed = TRUE))",
    `en.source_type <> '${DOCUMENT_ATTACHMENT_SOURCE_TYPE}'`,
    `en.source_type <> '${ACCOUNT_MEMORY_SOURCE_TYPE}'`,
  ]
  // `push` returns the new length, which is the 1-based position of the parameter just added.
  const push = (value: unknown): number => params.push(value)

  clauses.push(`en.tier = ANY($${push([...filter.tiers])}::text[])`)

  const libraries = filter.libraries
  if (libraries !== undefined) {
    const legacyDefault = legacyDefaultReferencePredicate("en.collection_id", "en.tenant")
    if (!libraries.includeUncollected) {
      clauses.push(`en.collection_id = ANY($${push([...libraries.ids])}::text[])`)
    } else if (libraries.ids.length > 0) {
      clauses.push(
        `(en.collection_id = ANY($${push([...libraries.ids])}::text[]) OR ${legacyDefault})`,
      )
    } else {
      clauses.push(legacyDefault)
    }
  }

  if (filter.entryIds !== undefined) {
    clauses.push(`en.id = ANY($${push([...filter.entryIds])}::text[])`)
  }

  if (filter.sourceTypes !== undefined && filter.sourceTypes.length > 0) {
    clauses.push(`en.source_type = ANY($${push([...filter.sourceTypes])}::text[])`)
  }

  if (filter.languages !== undefined && filter.languages.length > 0) {
    // EXISTS instead of JOIN documents: the clauses are reused by several statements (candidate branches and the
    // authoritative recheck), and the `entry_vector` CTE has no `documents`. A subquery that references only `en` works
    // everywhere.
    clauses.push(
      `EXISTS (SELECT 1 FROM documents lang
                WHERE lang.version_id = en.current_version_id
                  AND lang.meta->>'language' = ANY($${push([...filter.languages])}::text[]))`,
    )
  }

  if (filter.tagCollections !== undefined && filter.tagCollections.length > 0) {
    // EXISTS instead of JOIN: it expresses a filter and cannot multiply rows if the `event_tags` primary key (tenant,
    // entry_id) is ever relaxed.
    clauses.push(
      `EXISTS (SELECT 1 FROM event_tags et
                WHERE et.tenant = en.tenant AND et.entry_id = en.id
                  AND et.collection = ANY($${push([...filter.tagCollections])}::text[]))`,
    )
  }

  if (filter.topics !== undefined && filter.topics.length > 0) {
    // `topics` is a JSONB array; `?|` matches any of the values.
    clauses.push(
      `EXISTS (SELECT 1 FROM event_tags et
                WHERE et.tenant = en.tenant AND et.entry_id = en.id
                  AND et.topics ?| $${push([...filter.topics])}::text[])`,
    )
  }

  if (filter.entryTimeFrom !== undefined) {
    clauses.push(`${ENTRY_TIME} >= $${push(filter.entryTimeFrom)}`)
  }
  if (filter.entryTimeTo !== undefined) {
    clauses.push(`${ENTRY_TIME} <= $${push(filter.entryTimeTo)}`)
  }

  if (filter.pathAncestors !== undefined) {
    // EXISTS for the same reason as language: not every query that uses these clauses has `path_nodes`.
    clauses.push(
      `EXISTS (SELECT 1 FROM path_nodes pn
                WHERE pn.tenant = en.tenant AND pn.entry_id = en.id
                  AND pn.ancestor_ids && $${push([...filter.pathAncestors])}::text[])`,
    )
  }

  if (filter.readRootScope !== undefined) {
    // The same EXISTS as `pathAncestors`, ORed with the Spaces that the read root does not restrict.
    const open = push([...filter.readRootScope.openSpaces])
    const roots = push([...filter.readRootScope.roots])
    clauses.push(
      `(en.collection_id = ANY($${open}::text[]) OR EXISTS (SELECT 1 FROM path_nodes pn
                WHERE pn.tenant = en.tenant AND pn.entry_id = en.id
                  AND pn.ancestor_ids && $${roots}::text[]))`,
    )
  }

  for (const group of filter.labels ?? []) {
    clauses.push(`en.labels && $${push([...group])}::text[]`)
  }

  if (filter.labelExpression !== undefined) clauses.push(compileLabelExpression(filter.labelExpression, push))

  return { clauses, params }
}

/**
 * Returns the real Space ids the `__default__` sentinel currently points to: the legacy compatibility Space, or the
 * tenant's only owner default Space. Uses the same predicate as `legacyDefaultReferencePredicate`, evaluated at the
 * same moment, so both renderings select the same entries.
 */
export async function resolveLegacyDefaultSpaceIds(db: Queryable, tenant: string): Promise<readonly string[]> {
  const result = await db.query<{ readonly id: string }>(
    `SELECT legacy_space.id FROM collections AS legacy_space
      WHERE legacy_space.tenant = $1
        AND legacy_space.state = 'active' AND legacy_space.deleted = FALSE
        AND ${legacyDefaultSpacePredicate("legacy_space")}
      ORDER BY legacy_space.id`,
    [tenant],
  )
  return result.rows.map((row) => row.id)
}
