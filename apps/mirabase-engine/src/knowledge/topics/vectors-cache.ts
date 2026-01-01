import type { Queryable } from "@mirabase/database"

import type { Embedder } from "../../adapters/embedding.js"
import { log } from "../../observability/logger.js"
import { runWithProviderStage } from "../../observability/provider-calls.js"
import { INPUT_FACTS_FROM, textKeySql } from "./load.js"

/**
 * Statement embeddings of input facts (`knowledge_fact_vectors`, migration 0146). Facts have no stored vector (the
 * vector index holds no collection for them), so a topics run embeds the statements it has not seen, before it
 * computes, outside any transaction, and keeps them here for later runs. A statement rewritten under the same id
 * (`text_key` changed) is embedded again.
 *
 * Cost: one embedding request per `EMBED_BATCH` statements, at most `EMBED_PER_RUN` statements per run (the rest are
 * counted as pending and the scheduler looks again after ten minutes). The calls go through the engine's embedder,
 * the same metered path as indexing (`embed_index` stage); no language model is called here.
 */

export const EMBED_BATCH = 32
export const EMBED_PER_RUN = 2_000

type Missing = { readonly fact_id: string; readonly statement: string; readonly text_key: string }

/** Input facts of the Space without a vector for `model` and their current statement, most recent first. */
export async function readMissingVectors(db: Queryable, input: {
  readonly tenantId: string
  readonly spaceId: string
  readonly model: string
  readonly limit: number
}): Promise<readonly Missing[]> {
  return (await db.query<Missing>(
    `/* knowledge-topic-missing-vectors */ SELECT f.id AS fact_id, f.statement, ${textKeySql("f")} AS text_key
       ${INPUT_FACTS_FROM}
        AND NOT EXISTS (SELECT 1 FROM knowledge_fact_vectors AS cache
                         WHERE cache.tenant = f.tenant AND cache.fact_id = f.id AND cache.model = $3
                           AND cache.text_key = ${textKeySql("f")})
      ORDER BY f.created_at DESC, f.id
      LIMIT $4`,
    [input.tenantId, input.spaceId, input.model, input.limit],
  )).rows
}

/**
 * Stores vectors for facts whose statement is still the one embedded: a fact deleted or rewritten meanwhile is
 * skipped (the `INSERT … SELECT` reads `facts` again), so the cache never holds a vector of text that is gone.
 */
export async function storeVectors(db: Queryable, tenantId: string, model: string, rows: readonly { readonly factId: string; readonly textKey: string; readonly vector: readonly number[] }[]): Promise<number> {
  if (rows.length === 0) return 0
  const result = await db.query(
    `INSERT INTO knowledge_fact_vectors (tenant, fact_id, model, text_key, vec_f32)
     SELECT f.tenant, f.id, $2, item.text_key, item.vec::real[]
       FROM jsonb_to_recordset($3::jsonb) AS item(fact_id text, text_key text, vec real[])
       JOIN facts AS f ON f.tenant = $1 AND f.id = item.fact_id AND ${textKeySql("f")} = item.text_key
     ON CONFLICT (tenant, fact_id, model) DO UPDATE SET text_key = EXCLUDED.text_key, vec_f32 = EXCLUDED.vec_f32, created_at = now()
     RETURNING fact_id`,
    [tenantId, model, JSON.stringify(rows.map((row) => ({ fact_id: row.factId, text_key: row.textKey, vec: row.vector })))],
  )
  return result.rows.length
}

export type EmbedOutcome = { readonly embedded: number; readonly failed: boolean }

/**
 * Embeds up to `limit` missing statements of the Space in batches. A failed request or an abort stops the step (the
 * run goes on with what is cached; the rest stays pending and the runner checks the signal itself).
 */
export async function embedMissingVectors(db: Queryable, embedder: Embedder, input: {
  readonly tenantId: string
  readonly spaceId: string
  readonly limit?: number
  readonly signal?: AbortSignal | undefined
}): Promise<EmbedOutcome> {
  const missing = await readMissingVectors(db, { tenantId: input.tenantId, spaceId: input.spaceId, model: embedder.model, limit: input.limit ?? EMBED_PER_RUN })
  let embedded = 0
  for (let start = 0; start < missing.length; start += EMBED_BATCH) {
    if (input.signal?.aborted === true) return { embedded, failed: false }
    const batch = missing.slice(start, start + EMBED_BATCH)
    let vectors: number[][]
    try {
      vectors = await runWithProviderStage("embed_index", () => embedder.embed(batch.map((row) => row.statement), "document", input.signal))
    } catch (error) {
      const aborted: boolean = input.signal?.aborted ?? false
      if (!aborted) log.warn("knowledge.topic_embed_failed", { space_id: input.spaceId, statements: batch.length }, error)
      return { embedded, failed: !aborted }
    }
    embedded += await storeVectors(db, input.tenantId, embedder.model, batch.flatMap((row, index) => {
      const vector = vectors[index]
      return vector === undefined ? [] : [{ factId: row.fact_id, textKey: row.text_key, vector }]
    }))
  }
  return { embedded, failed: false }
}
