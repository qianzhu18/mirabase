import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import {
  episodeRelationEvidenceKey,
  normalizeEpisodeRelationText,
  parseEpisodeRelationCandidate,
  stableEpisodeRelationId,
  type EpisodeRelationCandidate,
  type EpisodeRelationEndpointFact,
} from "./episode-relations.js"

export async function ingestEpisodeRelations(
  engine: Engine,
  candidates: readonly EpisodeRelationCandidate[],
): Promise<number> {
  if (candidates.length === 0) return 0

  const relations = candidates.map((candidate, index) => {
    const parsed = parseEpisodeRelationCandidate(candidate)
    if (parsed === undefined || parsed.subjectFactId === parsed.objectFactId) {
      throw new EngineError(
        "validation_error",
        422,
        "episode relation must have distinct fact endpoints, a predicate, and grounded sources",
        `episodeRelations.${index}`,
      )
    }
    return parsed
  })
  const endpointIds = [...new Set(relations.flatMap(
    (relation) => [relation.subjectFactId, relation.objectFactId],
  ))]
  const endpointRows = await engine.db.query<EpisodeRelationEndpointFact>(
    `SELECT id, statement, status, sources
       FROM facts
      WHERE tenant = $1 AND id = ANY($2::text[]) AND status <> 'deleted'`,
    [engine.tenant, endpointIds],
  )
  const endpoints = new Map(endpointRows.rows.map((fact) => [fact.id, fact]))
  const grounded = relations.map((relation, index) => {
    const subject = endpoints.get(relation.subjectFactId)
    const object = endpoints.get(relation.objectFactId)
    if (subject === undefined || object === undefined) {
      throw new EngineError(
        "validation_error",
        422,
        "episode relation endpoints must be existing durable facts in the same tenant",
        `episodeRelations.${index}`,
      )
    }
    const endpointEvidence = new Set(
      [...(subject.sources ?? []), ...(object.sources ?? [])].flatMap((source) =>
        source.rawEventId === undefined || source.quote === undefined
          ? []
          : [episodeRelationEvidenceKey(source.rawEventId, source.quote)]
      ),
    )
    if (relation.sources.some((source) =>
      !endpointEvidence.has(episodeRelationEvidenceKey(source.rawEventId, source.quote))
    )) {
      throw new EngineError(
        "validation_error",
        422,
        "episode relation sources must exactly match endpoint fact evidence",
        `episodeRelations.${index}.sources`,
      )
    }
    return { relation, subject, object }
  })

  // Sorted by row id so every batch takes row locks in the same order. The upserts below follow this order; two
  // overlapping batches in opposite order would deadlock and one would be rolled back.
  const orderedForWrite = grounded
    .map((entry) => ({ id: stableEpisodeRelationId(engine.tenant, entry.relation), relation: entry.relation }))
    .sort((left, right) => left.id.localeCompare(right.id))

  await engine.db.transaction(async (tx) => {
    for (const { id, relation } of orderedForWrite) {
      await tx.query(
        `INSERT INTO episode_relations
           (id, tenant, subject_fact_id, predicate, object_fact_id, valid_from, sources, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT (id) DO UPDATE
           SET tenant = $2, subject_fact_id = $3, predicate = $4,
               object_fact_id = $5, valid_from = $6, sources = $7, updated_at = now()`,
        [
          id,
          engine.tenant,
          relation.subjectFactId,
          normalizeEpisodeRelationText(relation.predicate),
          relation.objectFactId,
          relation.validFrom ?? null,
          JSON.stringify(relation.sources),
        ],
      )
    }
  })
  return grounded.length
}
