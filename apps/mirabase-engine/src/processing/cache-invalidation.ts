import { z } from "zod"

import type { Transaction } from "@mirabase/database"
import {
  FINGERPRINT_COMPONENTS,
  type FingerprintComponentHashes,
} from "./fingerprint.js"
import { hashParts } from "./lineage-hash.js"

const CacheDependencyRowSchema = z.object({
  artifact_id: z.string(),
  dependency_kind: z.string(),
  dependency_hash: z.string(),
})

export async function invalidateChangedCaches(
  tx: Transaction,
  tenant: string,
  entryId: string,
  current: FingerprintComponentHashes,
): Promise<void> {
  const result = await tx.query<Record<string, unknown>>(
    `SELECT DISTINCT pc.artifact_id, pd.dependency_kind, pd.dependency_hash
       FROM reprocess_requests rr
       JOIN processing_cache pc
         ON pc.tenant = rr.tenant
        AND pc.entry_id = rr.entry_id
        AND pc.cache_key = rr.cache_key
       JOIN artifacts cached_artifact
         ON cached_artifact.id = pc.artifact_id
        AND cached_artifact.tenant = rr.tenant
        AND cached_artifact.entry_id = rr.entry_id
       JOIN processing_dependencies pd ON pd.consumer_run_id = pc.run_id
      WHERE rr.tenant = $1 AND rr.entry_id = $2 AND rr.cache_hit = FALSE`,
    [tenant, entryId],
  )
  for (const value of result.rows) {
    const row = CacheDependencyRowSchema.parse(value)
    const component = FINGERPRINT_COMPONENTS.find((candidate) => candidate === row.dependency_kind)
    if (component === undefined || current[component] === row.dependency_hash) continue
    const reason = `dependency_changed:${component}`
    const invalidationId = `inv_${hashParts([row.artifact_id, reason]).slice(0, 32)}`
    await tx.query(
      `INSERT INTO artifact_invalidations (id, artifact_id, reason_code)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING`,
      [invalidationId, row.artifact_id, reason],
    )
  }
}
