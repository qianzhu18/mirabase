import { MAIN_CHAIN_STAGES } from "../jobs/main-chain.js"
import { z } from "zod"

import type { Engine } from "../engine.js"
import {
  FINGERPRINT_COMPONENTS,
  type FingerprintComponentHashes,
  parseFingerprintComponentHashes,
} from "./fingerprint.js"
import { hashParts } from "./lineage-hash.js"

const CacheHitRowSchema = z.object({
  reprocess_id: z.string(),
  version_id: z.string(),
})

const CacheCandidateRowSchema = z.object({
  id: z.string(),
})

const PreviousFingerprintRowSchema = z.object({
  fingerprint_components: z.unknown(),
})

const CacheCommitRowSchema = z.object({
  tenant: z.string(),
  entry_id: z.string(),
  cache_key: z.string(),
  source_hash: z.string(),
  fingerprint_components: z.unknown(),
  target_version_id: z.string(),
  cache_hit: z.boolean(),
  cancel_requested_at: z.coerce.date().nullable(),
  version_status: z.string(),
  run_id: z.string().nullable(),
  artifact_id: z.string().nullable(),
  capture_artifact_id: z.string().nullable(),
})

export type CommittedCacheHit = {
  readonly reprocessId: string
  readonly versionId: string
}

export async function findCommittedCache(
  engine: Engine,
  entryId: string,
  cacheKey: string,
): Promise<CommittedCacheHit | undefined> {
  const result = await engine.db.query<Record<string, unknown>>(
    `SELECT rr.id AS reprocess_id, a.version_id
       FROM processing_cache pc
       JOIN processing_runs pr
         ON pr.id = pc.run_id AND pr.status = 'succeeded'
        AND pr.tenant = pc.tenant AND pr.entry_id = pc.entry_id
       JOIN artifacts a
         ON a.id = pc.artifact_id AND a.kind = 'publication'
        AND a.tenant = pc.tenant AND a.entry_id = pc.entry_id
       JOIN versions v ON v.id = a.version_id AND v.entry_id = pc.entry_id
       JOIN reprocess_requests rr
         ON rr.tenant = pc.tenant
        AND rr.entry_id = pc.entry_id
        AND rr.cache_key = pc.cache_key
        AND rr.target_version_id = a.version_id
        AND rr.cache_hit = FALSE
      WHERE pc.tenant = $1 AND pc.entry_id = $2 AND pc.cache_key = $3
        AND NOT EXISTS (
          SELECT 1 FROM artifact_invalidations ai WHERE ai.artifact_id = a.id
        )
      ORDER BY rr.created_at
      LIMIT 1`,
    [engine.tenant, entryId, cacheKey],
  )
  const value = result.rows[0]
  if (value === undefined) return undefined
  const row = CacheHitRowSchema.parse(value)
  return { reprocessId: row.reprocess_id, versionId: row.version_id }
}

export async function refreshCommittedCaches(engine: Engine, entryId: string): Promise<void> {
  const result = await engine.db.query<Record<string, unknown>>(
    `SELECT DISTINCT rr.id
       FROM reprocess_requests rr
       JOIN versions v
         ON v.id = rr.target_version_id
        AND v.entry_id = rr.entry_id
        AND v.status = 'published'
       JOIN processing_runs pr
         ON pr.version_id = rr.target_version_id
        AND pr.tenant = rr.tenant
        AND pr.entry_id = rr.entry_id
        AND pr.operation = 'publish'
        AND pr.status = 'succeeded'
       JOIN artifacts a
         ON a.created_by_run_id = pr.id
        AND a.kind = 'publication'
        AND a.tenant = rr.tenant
        AND a.entry_id = rr.entry_id
      WHERE rr.tenant = $1 AND rr.entry_id = $2
        AND rr.cache_hit = FALSE
        AND rr.cancel_requested_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM artifact_invalidations ai WHERE ai.artifact_id = a.id)
        AND NOT EXISTS (
          SELECT 1
            FROM processing_cache pc
            JOIN artifacts cached_artifact
              ON cached_artifact.id = pc.artifact_id
             AND cached_artifact.tenant = pc.tenant
             AND cached_artifact.entry_id = pc.entry_id
           WHERE pc.tenant = rr.tenant
             AND pc.entry_id = rr.entry_id
             AND pc.cache_key = rr.cache_key
             AND NOT EXISTS (
               SELECT 1 FROM artifact_invalidations ai WHERE ai.artifact_id = cached_artifact.id
             )
        )
      ORDER BY rr.id`,
    [engine.tenant, entryId],
  )
  for (const value of result.rows) {
    await commitReprocessCache(engine, CacheCandidateRowSchema.parse(value).id)
  }
}

export async function loadPreviousFingerprint(
  engine: Engine,
  entryId: string,
): Promise<FingerprintComponentHashes | undefined> {
  const result = await engine.db.query<Record<string, unknown>>(
    `SELECT rr.fingerprint_components
       FROM reprocess_requests rr
       JOIN processing_cache pc
         ON pc.tenant = rr.tenant
        AND pc.entry_id = rr.entry_id
        AND pc.cache_key = rr.cache_key
       JOIN artifacts a
         ON a.id = pc.artifact_id
        AND a.version_id = rr.target_version_id
        AND a.tenant = rr.tenant
        AND a.entry_id = rr.entry_id
      WHERE rr.tenant = $1 AND rr.entry_id = $2 AND rr.cache_hit = FALSE
        AND NOT EXISTS (
          SELECT 1 FROM artifact_invalidations ai WHERE ai.artifact_id = a.id
        )
      ORDER BY rr.created_at DESC
      LIMIT 1`,
    [engine.tenant, entryId],
  )
  const value = result.rows[0]
  if (value === undefined) return undefined
  const row = PreviousFingerprintRowSchema.parse(value)
  return parseFingerprintComponentHashes(row.fingerprint_components)
}

export async function commitReprocessCache(engine: Engine, reprocessId: string): Promise<boolean> {
  return engine.db.transaction(async (tx) => {
    const result = await tx.query<Record<string, unknown>>(
      `SELECT rr.tenant, rr.entry_id, rr.cache_key, rr.source_hash, rr.fingerprint_components,
              rr.target_version_id, rr.cache_hit, rr.cancel_requested_at,
              v.status AS version_status,
              publication_run.id AS run_id,
              publication_artifact.id AS artifact_id,
              capture_artifact.id AS capture_artifact_id
         FROM reprocess_requests rr
         JOIN versions v ON v.id = rr.target_version_id AND v.entry_id = rr.entry_id
         LEFT JOIN processing_runs publication_run
           ON publication_run.version_id = rr.target_version_id
          AND publication_run.tenant = rr.tenant
          AND publication_run.entry_id = rr.entry_id
          AND publication_run.operation = 'publish'
          AND publication_run.status = 'succeeded'
         LEFT JOIN artifacts publication_artifact
           ON publication_artifact.created_by_run_id = publication_run.id
          AND publication_artifact.kind = 'publication'
          AND publication_artifact.tenant = rr.tenant
          AND publication_artifact.entry_id = rr.entry_id
         LEFT JOIN artifacts capture_artifact
           ON capture_artifact.version_id = rr.target_version_id
          AND capture_artifact.kind = 'capture'
          AND capture_artifact.tenant = rr.tenant
          AND capture_artifact.entry_id = rr.entry_id
        WHERE rr.id = $1 AND rr.tenant = $2
        ORDER BY publication_run.finished_at DESC
        LIMIT 1`,
      [reprocessId, engine.tenant],
    )
    const value = result.rows[0]
    if (value === undefined) return false
    const row = CacheCommitRowSchema.parse(value)
    if (
      row.cache_hit ||
      row.cancel_requested_at !== null ||
      row.version_status !== "published" ||
      row.run_id === null ||
      row.artifact_id === null ||
      row.capture_artifact_id === null
    ) {
      return false
    }
    const jobs = await tx.query<{ readonly status: string }>(
      `SELECT status
         FROM jobs
        WHERE version_id = $1 AND stage = ANY($2::text[])`,
      [row.target_version_id, [...MAIN_CHAIN_STAGES]],
    )
    if (jobs.rows.length === 0 || jobs.rows.some((job) => job.status !== "done")) return false
    await tx.query(
      `INSERT INTO processing_cache (
         tenant, entry_id, cache_key, run_id, artifact_id, input_hash, dependency_hash
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant, entry_id, cache_key) DO UPDATE
         SET run_id = EXCLUDED.run_id,
             artifact_id = EXCLUDED.artifact_id,
             input_hash = EXCLUDED.input_hash,
             dependency_hash = EXCLUDED.dependency_hash,
             created_at = now()
       WHERE EXISTS (
         SELECT 1
           FROM artifact_invalidations ai
          WHERE ai.artifact_id = processing_cache.artifact_id
       )`,
      [row.tenant, row.entry_id, row.cache_key, row.run_id, row.artifact_id, row.source_hash, row.cache_key],
    )
    const components = parseFingerprintComponentHashes(row.fingerprint_components)
    for (const component of FINGERPRINT_COMPONENTS) {
      const dependencyId = `dep_${hashParts([row.run_id, row.capture_artifact_id, component]).slice(0, 32)}`
      await tx.query(
        `INSERT INTO processing_dependencies (
           id, consumer_run_id, artifact_id, dependency_kind, dependency_hash
         )
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (consumer_run_id, artifact_id, dependency_kind) DO NOTHING`,
        [dependencyId, row.run_id, row.capture_artifact_id, component, components[component]],
      )
    }
    return true
  })
}
