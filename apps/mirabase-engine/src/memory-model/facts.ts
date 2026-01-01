import { z } from "zod"

export const MEMORY_FACT_LIFECYCLE_STATUSES = [
  "active",
  "considered",
  "planned",
  "attempted",
  "completed",
  "rejected",
  "superseded",
  "deleted",
] as const

export const MemoryFactLifecycleStatusSchema = z.enum(MEMORY_FACT_LIFECYCLE_STATUSES)
export type MemoryFactLifecycleStatus = z.infer<typeof MemoryFactLifecycleStatusSchema>
export const MemoryFactValidFromSchema = z.iso.datetime({ offset: true })

// Claim type dimensions. The four match the CHECK constraint of the `claims` table one to one:
// `typed` requires all four and `untyped` requires none, so they stay **individually optional** here.
// The semantic kernel decides at write time whether they are complete; this layer never fills in missing fields.
export const CLAIM_POLARITIES = ["positive", "negative"] as const
export const CLAIM_MODALITIES = [
  "observed",
  "stated",
  "planned",
  "attempted",
  "completed",
  "hypothetical",
  "inferred",
] as const
export const CLAIM_EXPLICITNESS = ["explicit", "inferred"] as const

/**
 * Whether the attribute has one value or several. It only goes into the `predicate` JSON, not into a column of
 * `claims`, and the typed check ignores it.
 */
export const CLAIM_PREDICATE_CARDINALITIES = ["single", "multi"] as const

export const ClaimPolaritySchema = z.enum(CLAIM_POLARITIES)
export const ClaimModalitySchema = z.enum(CLAIM_MODALITIES)
export const ClaimExplicitnessSchema = z.enum(CLAIM_EXPLICITNESS)
export const ClaimPredicateCardinalitySchema = z.enum(CLAIM_PREDICATE_CARDINALITIES)
export type ClaimPolarity = z.infer<typeof ClaimPolaritySchema>
export type ClaimModality = z.infer<typeof ClaimModalitySchema>
export type ClaimExplicitness = z.infer<typeof ClaimExplicitnessSchema>
export type ClaimPredicateCardinality = z.infer<typeof ClaimPredicateCardinalitySchema>

// Normalised predicate. `name` decides `predicate_mismatch` and `subject` decides `wrong_actor`: the two reason codes
// need different fields, so they cannot be collapsed into one string.
export type ClaimPredicate = {
  readonly name: string
  readonly subject?: string
  readonly object?: string
  /**
   * The category of the object (book, city). Enumeration questions match on it, so `name` can stick strictly to the
   * role vocabulary.
   */
  readonly category?: string
  readonly cardinality?: ClaimPredicateCardinality
}

export type MemoryFactInput = {
  readonly id: string
  readonly kind: string
  readonly statement: string
  readonly status?: MemoryFactLifecycleStatus
  readonly reviewState?: string
  readonly validFrom?: string
  readonly predicate?: ClaimPredicate
  readonly polarity?: ClaimPolarity
  readonly modality?: ClaimModality
  readonly explicitness?: ClaimExplicitness
  readonly sources?: readonly {
    readonly rawEventId?: string
    readonly quote?: string
  }[]
}

const MAX_PROJECTION_QUOTES = 3
const MAX_PROJECTION_QUOTE_CHARS = 1_000

// A projection must retain the language of its immutable evidence. Consolidation
// may normalize the statement into another language; embedding only that rewrite
// silently weakens exact-name and cross-language recall. Quotes remain routing
// material, while citations still resolve to the raw source entry.
export function factProjectionText(fact: MemoryFactInput): string {
  const quotes = [...new Set(
    (fact.sources ?? [])
      .map((source) => source.quote?.trim())
      .filter((quote): quote is string => quote !== undefined && quote !== ""),
  )]
    .slice(0, MAX_PROJECTION_QUOTES)
    .map((quote) => quote.slice(0, MAX_PROJECTION_QUOTE_CHARS))
  return [
    fact.statement,
    `lifecycle: ${fact.status ?? "active"}`,
    ...(fact.validFrom === undefined ? [] : [`validFrom: ${fact.validFrom}`]),
    ...quotes.map((quote) => `source: ${quote}`),
  ].join("\n")
}

// Candidate shape at the HTTP boundary: /v1/consolidations receives the output of an external consolidation run. The
// route
// used to cast `facts as never` to pretend unknown[] was MemoryFactInput[]. This type puts the truth in the signature:
// the
// function receives unvalidated candidates and defends itself (status/validFrom are checked by hand with 422,
// id/statement
// are filtered by typeof). All narrowing happens in the existing code below; runtime behaviour is unchanged.
export type MemoryFactCandidate = {
  readonly id?: unknown
  readonly kind?: unknown
  readonly statement?: unknown
  readonly status?: unknown
  readonly reviewState?: unknown
  readonly validFrom?: unknown
  readonly predicate?: unknown
  readonly polarity?: unknown
  readonly modality?: unknown
  readonly explicitness?: unknown
  readonly sources?: unknown
}

export type EvoTask = {
  id: string
  kind: string
  statement: string
  state: string
  createdAt: string
  stale: boolean
  sourceRawEventIds: string[]
}

