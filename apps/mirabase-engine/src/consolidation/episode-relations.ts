import { createHash } from "node:crypto"

import { z } from "zod"

import { MemoryFactValidFromSchema, type MemoryFactInput } from "../memory-model/facts.js"

export type EpisodeRelationSource = {
  readonly rawEventId: string
  readonly quote: string
}

export type EpisodeRelationCandidate = {
  readonly subjectFactId: string
  readonly predicate: string
  readonly objectFactId: string
  readonly validFrom?: string
  readonly sources: readonly EpisodeRelationSource[]
}

const EpisodeRelationCandidateSchema = z.object({
  subjectFactId: z.string().trim().min(1),
  predicate: z.string().trim().min(1),
  objectFactId: z.string().trim().min(1),
  validFrom: MemoryFactValidFromSchema.nullish(),
  sources: z.array(z.object({
    rawEventId: z.string().trim().min(1),
    quote: z.string().trim().min(1),
  })).min(1),
}).transform(
  (value): EpisodeRelationCandidate => ({
    subjectFactId: value.subjectFactId,
    predicate: value.predicate,
    objectFactId: value.objectFactId,
    ...(value.validFrom == null ? {} : { validFrom: value.validFrom }),
    sources: value.sources,
  }),
)

export function parseEpisodeRelationCandidate(value: unknown): EpisodeRelationCandidate | undefined {
  const parsed = EpisodeRelationCandidateSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export function durableEpisodeRelations(
  relations: readonly EpisodeRelationCandidate[],
  durableFacts: readonly MemoryFactInput[],
): readonly EpisodeRelationCandidate[] {
  const durableFactIds = new Set(durableFacts.map((fact) => fact.id))
  return relations.filter(
    (relation) =>
      durableFactIds.has(relation.subjectFactId)
      && durableFactIds.has(relation.objectFactId),
  )
}

export function remapEpisodeRelationEndpoints(
  relations: readonly EpisodeRelationCandidate[],
  durableIdByExtractionId: ReadonlyMap<string, string>,
): readonly EpisodeRelationCandidate[] {
  return relations.flatMap((relation) => {
    const subjectFactId = durableIdByExtractionId.get(relation.subjectFactId)
    const objectFactId = durableIdByExtractionId.get(relation.objectFactId)
    if (subjectFactId === undefined || objectFactId === undefined) return []
    return [{ ...relation, subjectFactId, objectFactId }]
  })
}

export function normalizeEpisodeRelationText(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/g, " ")
}

export function episodeRelationEvidenceKey(rawEventId: string, quote: string): string {
  return JSON.stringify([
    normalizeEpisodeRelationText(rawEventId),
    normalizeEpisodeRelationText(quote),
  ])
}

export function stableEpisodeRelationId(
  tenant: string,
  relation: EpisodeRelationCandidate,
): string {
  const identity = JSON.stringify([
    normalizeEpisodeRelationText(tenant),
    normalizeEpisodeRelationText(relation.subjectFactId),
    normalizeEpisodeRelationText(relation.predicate),
    normalizeEpisodeRelationText(relation.objectFactId),
    relation.validFrom ?? "",
  ])
  const digest = createHash("sha256").update(identity).digest("hex").slice(0, 40)
  return `episode_relation_${digest}`
}

export type EpisodeRelationEndpointFact = {
  readonly id: string
  readonly statement: string
  readonly status: string
  readonly sources: readonly {
    readonly rawEventId?: string
    readonly quote?: string
  }[] | null
}

export function episodeRelationProjectionText(
  relation: EpisodeRelationCandidate,
  subject: EpisodeRelationEndpointFact,
  object: EpisodeRelationEndpointFact,
): string {
  const quotes = [...new Set(relation.sources.map((source) => source.quote))]
  return [
    `subject: ${subject.statement}`,
    `subject lifecycle: ${subject.status}`,
    `relation: ${normalizeEpisodeRelationText(relation.predicate)}`,
    `object: ${object.statement}`,
    `object lifecycle: ${object.status}`,
    ...(relation.validFrom === undefined ? [] : [`validFrom: ${relation.validFrom}`]),
    ...quotes.map((quote) => `source: ${quote}`),
  ].join("\n")
}
