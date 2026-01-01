import { z } from "zod"

import type { Engine } from "../engine.js"
import { EngineError } from "../entries/entries.js"
import { findCommittedCache, loadPreviousFingerprint, refreshCommittedCaches } from "./cache.js"
import { affectedRootStages, type ReprocessRootStage } from "./dependencies.js"
import {
  type ProcessingFingerprint,
  type ReprocessRequest,
  processingFingerprint,
  reprocessRequestHash,
} from "./fingerprint.js"
import { hashParts } from "./lineage-hash.js"
import {
  loadReprocessSource,
  materializeReprocess,
  type ReprocessSource,
} from "./reprocess-materialize.js"

const ExistingRequestRowSchema = z.object({
  id: z.string(),
  entry_id: z.string(),
  source_version_id: z.string(),
  target_version_id: z.string(),
  request_hash: z.string(),
  cache_hit: z.boolean(),
  affected_stages: z.unknown(),
})

const RootStagesSchema = z.array(z.enum(["parse", "index"]))

export type ReprocessIdentity = {
  readonly reprocessId: string
  readonly entryId: string
  readonly sourceVersionId: string
  readonly targetVersionId: string
  readonly cacheHit: boolean
  readonly affectedStages: readonly ReprocessRootStage[]
  readonly jobIds: readonly string[]
}

async function loadRootJobIds(engine: Engine, reprocessId: string): Promise<readonly string[]> {
  const result = await engine.db.query<{ readonly job_id: string }>(
    "SELECT job_id FROM reprocess_jobs WHERE reprocess_id = $1 ORDER BY job_id",
    [reprocessId],
  )
  return result.rows.map((row) => row.job_id)
}

async function loadExistingRequest(
  engine: Engine,
  entryId: string,
  idempotencyKey: string,
  requestHash: string,
): Promise<ReprocessIdentity | undefined> {
  const result = await engine.db.query<Record<string, unknown>>(
    `SELECT id, entry_id, source_version_id, target_version_id,
            request_hash, cache_hit, affected_stages
       FROM reprocess_requests
      WHERE tenant = $1 AND entry_id = $2 AND idempotency_key = $3`,
    [engine.tenant, entryId, idempotencyKey],
  )
  const value = result.rows[0]
  if (value === undefined) return undefined
  const row = ExistingRequestRowSchema.parse(value)
  if (row.request_hash !== requestHash) {
    throw new EngineError(
      "conflict",
      409,
      "idempotency_key already used with different reprocess options",
      "idempotency_key",
    )
  }
  return {
    reprocessId: row.id,
    entryId: row.entry_id,
    sourceVersionId: row.source_version_id,
    targetVersionId: row.target_version_id,
    cacheHit: row.cache_hit,
    affectedStages: RootStagesSchema.parse(row.affected_stages),
    jobIds: await loadRootJobIds(engine, row.id),
  }
}

async function recordCacheHit(
  engine: Engine,
  identity: {
    readonly reprocessId: string
    readonly entryId: string
    readonly sourceVersionId: string
    readonly targetVersionId: string
    readonly idempotencyKey: string
    readonly requestHash: string
    readonly fingerprint: ProcessingFingerprint
  },
): Promise<void> {
  await engine.db.query(
    `INSERT INTO reprocess_requests (
       id, tenant, entry_id, source_version_id, target_version_id,
       idempotency_key, request_hash, cache_key, source_hash,
       fingerprint_components, affected_stages, cache_hit
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, '[]'::jsonb, TRUE)
     ON CONFLICT (tenant, entry_id, idempotency_key) DO NOTHING`,
    [
      identity.reprocessId,
      engine.tenant,
      identity.entryId,
      identity.sourceVersionId,
      identity.targetVersionId,
      identity.idempotencyKey,
      identity.requestHash,
      identity.fingerprint.cacheKey,
      identity.fingerprint.sourceHash,
      JSON.stringify(identity.fingerprint.components),
    ],
  )
}

function stableReprocessIds(engine: Engine, entryId: string, idempotencyKey: string): {
  readonly reprocessId: string
  readonly versionId: string
  readonly captureId: string
  readonly jobId: string
} {
  const identityHash = hashParts([engine.tenant, entryId, idempotencyKey])
  return {
    reprocessId: `rpr_${identityHash.slice(0, 32)}`,
    versionId: `ver_${identityHash.slice(0, 16)}`,
    captureId: `cap_${hashParts([identityHash, "capture"]).slice(0, 16)}`,
    jobId: `job_${hashParts([identityHash, "root-job"]).slice(0, 16)}`,
  }
}

function fingerprintFor(engine: Engine, request: ReprocessRequest, source: ReprocessSource): ProcessingFingerprint {
  return processingFingerprint(
    request,
    { bytesHash: source.bytesHash, artifactHash: source.artifactHash },
    request.index?.model_id ?? engine.embedder.model,
  )
}

export async function reprocessEntry(
  engine: Engine,
  entryId: string,
  request: ReprocessRequest,
): Promise<ReprocessIdentity> {
  const requestHash = reprocessRequestHash(request)
  const existing = await loadExistingRequest(engine, entryId, request.idempotency_key, requestHash)
  if (existing !== undefined) return existing

  const source = await loadReprocessSource(engine, entryId, request.source_version_id)
  const fingerprint = fingerprintFor(engine, request, source)
  const ids = stableReprocessIds(engine, entryId, request.idempotency_key)
  await refreshCommittedCaches(engine, entryId)
  const cached = await findCommittedCache(engine, entryId, fingerprint.cacheKey)
  if (cached !== undefined) {
    await recordCacheHit(engine, {
      reprocessId: ids.reprocessId,
      entryId,
      sourceVersionId: source.versionId,
      targetVersionId: cached.versionId,
      idempotencyKey: request.idempotency_key,
      requestHash,
      fingerprint,
    })
    const recorded = await loadExistingRequest(engine, entryId, request.idempotency_key, requestHash)
    if (recorded === undefined) throw new EngineError("internal_error", 500, "cache-hit request vanished")
    return recorded
  }

  const previous = await loadPreviousFingerprint(engine, entryId)
  const affected = affectedRootStages(previous, fingerprint.components)
  const rootStage = affected[0] ?? "parse"
  await materializeReprocess(engine, {
    tenant: engine.tenant,
    reprocessId: ids.reprocessId,
    targetVersionId: ids.versionId,
    targetCaptureId: ids.captureId,
    jobId: ids.jobId,
    idempotencyKey: request.idempotency_key,
    requestHash,
    source,
    fingerprint,
    rootStage,
  })
  const recorded = await loadExistingRequest(engine, entryId, request.idempotency_key, requestHash)
  if (recorded === undefined) throw new EngineError("internal_error", 500, "reprocess request vanished")
  return recorded
}
