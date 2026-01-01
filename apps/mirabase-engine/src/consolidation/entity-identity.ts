import type { Transaction } from "@mirabase/database"

import type { Db } from "../db/db.js"
import { EngineError } from "../engine-error.js"
import { hashParts } from "../processing/lineage-hash.js"

// Reversible entity identity layer.
//
// Identity model:
// - Entity rows are keyed exactly by (tenant, entity_type, normalized_name) and are never physically merged. Two
//   spellings ("MiraBase" and "mirabase 2.0") are two rows; saying they are the same is a `same_as`/`alias` assertion
//   that carries evidence. Splitting means reverting that assertion.
// - Identity groups are always recomputed from active assertions (union-find). When `same_as` and `different_from` are
//   both active for a pair, the pair is not merged: the ambiguity is kept and both remain available for audit.
// - Exact normalized matching comes first. Fuzzy or LLM nomination is outside this layer: similarity may nominate but
//   never publish.
// - Assertion evidence must resolve to mentions of the subject or object themselves.
export const ENTITY_NORMALIZER_VERSION = "entity-normalizer@1"

// NFKC folds full-width and compatibility forms into standard forms, casefolding removes case, and whitespace collapses
// to single spaces. Deliberately not done: removing diacritics ("José" is not "Jose"), translation, nickname expansion.
// Those are nomination signals, not identity normalization.
export function normalizeEntityName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()
}

export function stableEntityId(tenant: string, entityType: string, normalizedName: string): string {
  return `ent_${hashParts([tenant, entityType, normalizedName]).slice(0, 32)}`
}

export function stableMentionId(
  tenant: string,
  entityId: string,
  observationId: string,
  surfaceText: string,
): string {
  return `men_${hashParts([tenant, entityId, observationId, surfaceText]).slice(0, 32)}`
}

export type EntityMentionInput = {
  readonly entityType: string
  readonly name: string
  readonly observationId: string
}

export type EnsuredEntity = {
  readonly entityId: string
  readonly mentionId: string
}

// Mentions must be anchored to existing observations: no evidence, no entity. The caller stores the observation first
// and registers the mention in the same transaction.
export async function ensureEntities(
  tx: Transaction,
  tenant: string,
  mentions: readonly EntityMentionInput[],
  activity: string,
): Promise<readonly EnsuredEntity[]> {
  if (mentions.length === 0) return []
  for (const [index, mention] of mentions.entries()) {
    if (normalizeEntityName(mention.name) === "" || mention.entityType.trim() === "") {
      throw new EngineError(
        "validation_error",
        422,
        "entity mention must have a non-empty name and entity type",
        `entityMentions.${index}`,
      )
    }
  }

  const observationIds = [...new Set(mentions.map((mention) => mention.observationId))]
  const observations = await tx.query<{ readonly id: string; readonly observed_at: string | null; readonly recorded_at: string }>(
    `SELECT id, observed_at, recorded_at FROM observations
      WHERE tenant = $1 AND id = ANY($2::text[])`,
    [tenant, observationIds],
  )
  const observed = new Map(observations.rows.map((row) => [row.id, row]))
  for (const [index, mention] of mentions.entries()) {
    if (!observed.has(mention.observationId)) {
      throw new EngineError(
        "validation_error",
        422,
        "entity mention must cite an existing observation in the same tenant",
        `entityMentions.${index}.observationId`,
      )
    }
  }

  const results: EnsuredEntity[] = []
  for (const mention of mentions) {
    const normalized = normalizeEntityName(mention.name)
    const entityType = mention.entityType.trim()
    const entityId = stableEntityId(tenant, entityType, normalized)
    const observation = observed.get(mention.observationId)
    const observedAt = observation?.observed_at ?? observation?.recorded_at ?? null
    // `display_name` keeps the first spelling seen for stable display; the observed time window grows with the
    // evidence. `normalizer_version` is deliberately not updated on conflict: it records the normalizer version under
    // which the identity was established, which is provenance, not current configuration.
    await tx.query(
      `INSERT INTO canonical_entities (
         id, tenant, entity_type, display_name, normalized_name, normalizer_version,
         first_observed_at, last_observed_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
       ON CONFLICT (tenant, entity_type, normalized_name) DO UPDATE
         SET first_observed_at = LEAST(canonical_entities.first_observed_at, EXCLUDED.first_observed_at),
             last_observed_at = GREATEST(canonical_entities.last_observed_at, EXCLUDED.last_observed_at)`,
      [entityId, tenant, entityType, mention.name, normalized, ENTITY_NORMALIZER_VERSION, observedAt],
    )
    const mentionId = stableMentionId(tenant, entityId, mention.observationId, mention.name)
    await tx.query(
      `INSERT INTO entity_mentions (id, tenant, entity_id, observation_id, surface_text, extraction_activity)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [mentionId, tenant, entityId, mention.observationId, mention.name, activity],
    )
    results.push({ entityId, mentionId })
  }
  return results
}

export type ResolvedEntityRow = {
  readonly id: string
  readonly entity_type: string
  readonly display_name: string
  readonly normalized_name: string
}

// Exact normalized match only; there is no fuzzy fallback.
export async function resolveEntitiesExact(
  db: Db | Transaction,
  tenant: string,
  names: readonly string[],
): Promise<ReadonlyMap<string, readonly ResolvedEntityRow[]>> {
  const normalized = [...new Set(names.map(normalizeEntityName).filter((name) => name !== ""))]
  if (normalized.length === 0) return new Map()
  const rows = await db.query<ResolvedEntityRow>(
    `SELECT id, entity_type, display_name, normalized_name
       FROM canonical_entities
      WHERE tenant = $1 AND normalized_name = ANY($2::text[])
      ORDER BY entity_type, id`,
    [tenant, normalized],
  )
  const byName = new Map<string, ResolvedEntityRow[]>()
  for (const row of rows.rows) {
    const list = byName.get(row.normalized_name) ?? []
    list.push(row)
    byName.set(row.normalized_name, list)
  }
  return byName
}

export const RESOLUTION_KINDS = ["same_as", "different_from", "alias"] as const
export type ResolutionKind = (typeof RESOLUTION_KINDS)[number]

export type ResolutionAssertionInput = {
  readonly kind: ResolutionKind
  readonly subjectEntityId: string
  readonly objectEntityId: string
  readonly method: string
  readonly methodVersion: string
  readonly confidence?: number
  readonly evidenceMentionIds: readonly string[]
}

// Publishes an identity assertion. Evidence mentions must exist and belong to the subject or the object: mentions of
// other entities cannot prove a relation between these two.
export async function recordResolutionAssertion(
  tx: Transaction,
  tenant: string,
  input: ResolutionAssertionInput,
): Promise<string> {
  if (input.subjectEntityId === input.objectEntityId) {
    throw new EngineError("validation_error", 422, "resolution assertion needs two distinct entities", "resolution")
  }
  if (input.evidenceMentionIds.length === 0) {
    throw new EngineError("validation_error", 422, "resolution assertion requires mention evidence", "resolution.evidence")
  }
  // `FOR UPDATE` serializes assertion publication for this entity pair. The occurrence number below comes from
  // `count(*)`; without the lock two concurrent publications would read the same count, compute the same id, and the
  // second commit would fail with 23505.
  //
  // Do not remove `ORDER BY id`: LockRows sits above Sort, so rows are locked in sorted order. When two transactions
  // lock overlapping entity sets (A asserts X-Y, B asserts Y-Z), the common ascending order is what prevents a
  // deadlock.
  const entities = await tx.query<{ readonly id: string }>(
    `SELECT id FROM canonical_entities
      WHERE tenant = $1 AND id = ANY($2::text[])
      ORDER BY id
      FOR UPDATE`,
    [tenant, [input.subjectEntityId, input.objectEntityId]],
  )
  if (entities.rows.length !== 2) {
    throw new EngineError("validation_error", 422, "resolution assertion endpoints must be existing entities", "resolution")
  }
  const mentionRows = await tx.query<{ readonly id: string; readonly entity_id: string }>(
    "SELECT id, entity_id FROM entity_mentions WHERE tenant = $1 AND id = ANY($2::text[])",
    [tenant, [...input.evidenceMentionIds]],
  )
  const mentionEntity = new Map(mentionRows.rows.map((row) => [row.id, row.entity_id]))
  for (const mentionId of input.evidenceMentionIds) {
    const owner = mentionEntity.get(mentionId)
    if (owner !== input.subjectEntityId && owner !== input.objectEntityId) {
      throw new EngineError(
        "validation_error",
        422,
        "resolution evidence must be mentions of the subject or object entity",
        "resolution.evidence",
      )
    }
  }

  // An assertion with the same key can be published again after a revert: the occurrence number keeps the ids distinct
  // and the revert history intact.
  const priorCount = await tx.query<{ readonly count: number }>(
    `SELECT count(*)::int AS count FROM resolution_assertions
      WHERE tenant = $1 AND kind = $2 AND subject_entity_id = $3 AND object_entity_id = $4`,
    [tenant, input.kind, input.subjectEntityId, input.objectEntityId],
  )
  const occurrence = priorCount.rows[0]?.count ?? 0
  const id = `res_${hashParts([
    tenant,
    input.kind,
    input.subjectEntityId,
    input.objectEntityId,
    input.method,
    input.methodVersion,
    occurrence,
  ]).slice(0, 32)}`
  await tx.query(
    `INSERT INTO resolution_assertions (
       id, tenant, kind, subject_entity_id, object_entity_id,
       method, method_version, confidence, evidence, status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active')`,
    [
      id,
      tenant,
      input.kind,
      input.subjectEntityId,
      input.objectEntityId,
      input.method,
      input.methodVersion,
      input.confidence ?? null,
      JSON.stringify({ mentionIds: input.evidenceMentionIds }),
    ],
  )
  return id
}

// Reverting splits: the assertion row stays, its status becomes reverted and the reason is recorded. Groups separate at
// the next recomputation; no row is deleted and no identity is rewritten.
export async function revertResolutionAssertion(
  tx: Transaction,
  tenant: string,
  assertionId: string,
  reason: string,
): Promise<void> {
  const updated = await tx.query(
    `UPDATE resolution_assertions
        SET status = 'reverted', reverted_reason = $3, reverted_at = now()
      WHERE id = $1 AND tenant = $2 AND status = 'active'
      RETURNING id`,
    [assertionId, tenant, reason],
  )
  if (updated.rows.length === 0) {
    throw new EngineError("validation_error", 422, "resolution assertion is not active in this tenant", "resolution")
  }
}

export type IdentityGroup = {
  readonly representative: string
  readonly members: readonly string[]
}

// Equivalence classes recomputed from active assertions (`same_as`/`alias` are merge edges; `different_from` is a
// vetoing split edge). The representative is the smallest entity id in the group, independent of insertion order. This
// function is the replay: the current identity view can be rebuilt from the assertion history at any time.
export async function currentIdentityGroups(
  db: Db | Transaction,
  tenant: string,
): Promise<readonly IdentityGroup[]> {
  const entities = await db.query<{ readonly id: string }>(
    "SELECT id FROM canonical_entities WHERE tenant = $1 ORDER BY id",
    [tenant],
  )
  const assertions = await db.query<{
    readonly kind: ResolutionKind
    readonly subject_entity_id: string
    readonly object_entity_id: string
  }>(
    `SELECT kind, subject_entity_id, object_entity_id
       FROM resolution_assertions
      WHERE tenant = $1 AND status = 'active'
      ORDER BY recorded_at, id`,
    [tenant],
  )

  const vetoPairs: (readonly [string, string])[] = []
  for (const row of assertions.rows) {
    if (row.kind === "different_from") vetoPairs.push([row.subject_entity_id, row.object_entity_id])
  }

  const parent = new Map<string, string>(entities.rows.map((row) => [row.id, row.id]))
  const find = (id: string): string => {
    let root = id
    while (parent.get(root) !== root) root = parent.get(root) ?? root
    let cursor = id
    while (parent.get(cursor) !== root) {
      const next = parent.get(cursor) ?? root
      parent.set(cursor, root)
      cursor = next
    }
    return root
  }
  // A veto applies to groups, not edges: the transitive closure of same_as(A,B) and same_as(B,C) would otherwise join a
  // pair that different_from(A,C) vetoes. Each merge edge is therefore checked first: if joining the roots would put
  // any vetoed pair under one root, the edge is rejected. Assertions are processed in `recorded_at` order, so earlier
  // merges win and the result is deterministic.
  for (const row of assertions.rows) {
    if (row.kind === "different_from") continue
    if (!parent.has(row.subject_entity_id) || !parent.has(row.object_entity_id)) continue
    const subjectRoot = find(row.subject_entity_id)
    const objectRoot = find(row.object_entity_id)
    if (subjectRoot === objectRoot) continue
    const wouldCollideVeto = vetoPairs.some(([left, right]) => {
      if (!parent.has(left) || !parent.has(right)) return false
      const leftRoot = find(left)
      const rightRoot = find(right)
      if (leftRoot === rightRoot) return false
      const merging = new Set([subjectRoot, objectRoot])
      return merging.has(leftRoot) && merging.has(rightRoot)
    })
    if (wouldCollideVeto) continue
    // Merge into the smaller root so that the representative is always the smallest id in the group.
    if (subjectRoot < objectRoot) parent.set(objectRoot, subjectRoot)
    else parent.set(subjectRoot, objectRoot)
  }

  const groups = new Map<string, string[]>()
  for (const row of entities.rows) {
    const root = find(row.id)
    const members = groups.get(root) ?? []
    members.push(row.id)
    groups.set(root, members)
  }
  return [...groups.entries()]
    .map(([representative, members]) => ({ representative, members: [...members].sort() }))
    .sort((a, b) => (a.representative < b.representative ? -1 : 1))
}
