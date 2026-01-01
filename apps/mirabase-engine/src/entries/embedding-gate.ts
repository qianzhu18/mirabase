import { EMBEDDING_NOT_CONFIGURED_MESSAGE, isEmbedderConfigured } from "../adapters/embedding.js"
import { embedderReadinessProblem } from "../adapters/embedding-probe.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { durableIndexEligible } from "../authority/tier-policy.js"
import type { ProcessingTier } from "../processing-contracts.js"

// Rejects a write when no embedder is configured. The check lives in the domain layer so every write path that reaches
// indexing is covered, instead of failing asynchronously in the index stage.
//
// Only writes that will be durably indexed are blocked: footprints and unconfirmed memories skip the index stage (see
// `durableIndexEligible`) and need no embedder.
export function assertEmbedderReadyForWrite(
  engine: Engine,
  tier: ProcessingTier,
  memoryConfirmed: boolean,
): void {
  if (!durableIndexEligible(tier, memoryConfirmed)) return
  if (!isEmbedderConfigured(engine.embedder)) {
    throw new EngineError("embedding_not_configured", 503, EMBEDDING_NOT_CONFIGURED_MESSAGE)
  }
  // A dimension mismatch is the same kind of failure as a missing embedder: writing would pollute the vector space.
  // Both return 503 and differ only in error code and message, so existing data stays readable.
  const mismatch = embedderReadinessProblem(engine.embedderReadiness)
  if (mismatch !== undefined) {
    throw new EngineError("embedding_dimension_mismatch", 503, mismatch)
  }
}

/**
 * Applies the same check to retry and reprocess, which also reach the index stage. The tier is read from the entry; a
 * missing entry is left to the caller's 404 path.
 */
export async function assertEmbedderReadyForEntry(engine: Engine, entryId: string): Promise<void> {
  const result = await engine.db.query<{
    readonly tier: ProcessingTier
    readonly memory_confirmed: boolean
  }>("SELECT tier, memory_confirmed FROM entries WHERE id = $1 AND tenant = $2", [entryId, engine.tenant])
  const entry = result.rows[0]
  if (entry === undefined) return
  assertEmbedderReadyForWrite(engine, entry.tier, entry.memory_confirmed)
}
