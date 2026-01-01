import type { Transaction } from "@mirabase/database"

import type { MemoryFactInput } from "../memory-model/facts.js"
import { ensureEntities, normalizeEntityName, type EntityMentionInput } from "./entity-identity.js"
import { typedClaimFields } from "./semantic-kernel.js"

/**
 * The extractor does not classify entities, so subjects and objects are all registered under this type; identity
 * depends only on the normalized name.
 */
export const FACT_ENTITY_TYPE = "term"
export const FACT_ENTITY_ACTIVITY = "typed-fact-mentions@1"

type EvidenceRow = { readonly fact_id: string; readonly observation_id: string }

/**
 * Registers the subjects and objects of typed facts as entity mentions. Must run in the same fenced transaction that
 * writes the facts, after `ingestFacts`: mentions are anchored to observations, which are taken from the evidence edges
 * of open claims, so facts that did not become typed claims are not registered. Sorted by normalized name so that
 * overlapping transactions lock in the same order.
 */
export async function registerFactEntities(
  tx: Transaction,
  tenant: string,
  facts: readonly MemoryFactInput[],
): Promise<void> {
  const typed = facts.filter((fact) => fact.status !== "deleted" && typedClaimFields(fact) !== undefined)
  if (typed.length === 0) return
  const evidence = await tx.query<EvidenceRow>(
    `SELECT c.source_fact_id AS fact_id, ce.observation_id
       FROM claims c JOIN claim_evidence ce ON ce.claim_id = c.id AND ce.tenant = c.tenant
      WHERE c.tenant = $1 AND c.source_fact_id = ANY($2::text[]) AND c.typing = 'typed' AND c.recorded_to IS NULL`,
    [tenant, typed.map((fact) => fact.id)],
  )
  const mentions = new Map<string, EntityMentionInput>()
  for (const fact of typed) {
    const names = [fact.predicate?.subject, fact.predicate?.object]
      .filter((name): name is string => name !== undefined && normalizeEntityName(name) !== "")
    for (const row of evidence.rows) {
      if (row.fact_id !== fact.id) continue
      for (const name of names) {
        mentions.set(JSON.stringify([normalizeEntityName(name), row.observation_id, name]), {
          entityType: FACT_ENTITY_TYPE, name, observationId: row.observation_id,
        })
      }
    }
  }
  const ordered = [...mentions.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, mention]) => mention)
  await ensureEntities(tx, tenant, ordered, FACT_ENTITY_ACTIVITY)
}
