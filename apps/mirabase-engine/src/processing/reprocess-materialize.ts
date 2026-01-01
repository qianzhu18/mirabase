import { z } from "zod"

import { recordChange } from "../change-feed/feed.js"
import { captureOriginOf, type CaptureOrigin } from "../entries/capture-origin.js"
import { hasDocumentOutline, withDocumentOutline } from "../entries/document-outline.js"
import type { Transaction } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { EngineError } from "../entries/entries.js"
import { signalJobReadyOnce } from "../jobs/wakeup.js"
import { jobAttributionColumns } from "../observability/provider-calls.js"
import { invalidateChangedCaches } from "./cache-invalidation.js"
import type { ReprocessRootStage } from "./dependencies.js"
import type { ProcessingFingerprint } from "./fingerprint.js"
import { hashBytes, hashParts } from "./lineage-hash.js"
import { beginRun } from "./lineage.js"
import { recordCaptureStage, recordDocumentStage } from "./lineage-stage.js"

const SourceRowSchema = z.object({
  entry_id: z.string(),
  version_id: z.string(),
  capture_id: z.string(),
  kind: z.string(),
  // Exactly one is non-null (`captures_origin_ck`, migration 0030).
  l0_path: z.string().nullable(),
  object_ref: z.string().nullable(),
  meta: z.unknown(),
  provenance: z.unknown(),
  artifact_hash: z.string().regex(/^[0-9a-f]{64}$/),
  media_type: z.string().nullable(),
})

const DocumentRowSchema = z.object({
  title: z.string().nullable(),
  content: z.string(),
  content_format: z.string(),
  meta: z.unknown(),
})

function metaRecord(meta: unknown): Record<string, unknown> {
  return meta !== null && typeof meta === "object" && !Array.isArray(meta) ? meta as Record<string, unknown> : {}
}

export type ReprocessSource = {
  readonly entryId: string
  readonly versionId: string
  readonly captureId: string
  readonly kind: string
  readonly origin: CaptureOrigin
  readonly meta: unknown
  readonly provenance: unknown
  readonly artifactHash: string
  readonly mediaType: string | null
  readonly bytesHash: string
}

/**
 * The source version must be 'published' or 'no_recallable_content'.
 *
 * no_recallable_content is a normal terminal state: the version is intact and rerunning the same original with other
 * processing parameters is valid. 'accepted', 'processing', 'failed' and the rest are rejected: those versions are
 * unfinished or lack complete lineage for the original.
 *
 * Without an explicit source version, `current_version_id ?? latest_version_id` is used. The current version is set
 * only on publish, so an entry whose only version is no_recallable_content has a NULL `current_version_id` and must
 * still be reprocessable.
 */
export async function loadReprocessSource(
  engine: Engine,
  entryId: string,
  requestedVersionId: string | undefined,
): Promise<ReprocessSource> {
  const result = await engine.db.query<Record<string, unknown>>(
    `SELECT e.id AS entry_id, v.id AS version_id, c.id AS capture_id,
            c.kind, c.l0_path, c.object_ref, c.meta, c.provenance,
            artifact.content_hash AS artifact_hash, artifact.media_type
       FROM entries e
       JOIN versions v ON v.id = COALESCE($3, e.current_version_id, e.latest_version_id)
       JOIN captures c ON c.id = v.capture_id
       JOIN artifacts artifact
         ON artifact.version_id = v.id
        AND artifact.source_id = c.id
        AND artifact.kind = 'capture'
      WHERE e.id = $1 AND e.tenant = $2 AND e.deleted = FALSE
        AND v.entry_id = e.id AND v.status IN ('published', 'no_recallable_content')
      ORDER BY artifact.created_at DESC
      LIMIT 1`,
    [entryId, engine.tenant, requestedVersionId ?? null],
  )
  const value = result.rows[0]
  if (value === undefined) {
    throw new EngineError(
      "not_found",
      404,
      "published or no_recallable_content reprocess source not found",
      "source_version_id",
    )
  }
  const row = SourceRowSchema.parse(value)
  const origin = captureOriginOf(row)
  return {
    entryId: row.entry_id,
    versionId: row.version_id,
    captureId: row.capture_id,
    kind: row.kind,
    origin,
    meta: row.meta,
    provenance: row.provenance,
    artifactHash: row.artifact_hash,
    mediaType: row.media_type,
    // A local original is hashed again (a cheap read that also detects changed bytes on disk). An external original
    // uses the `content_hash` from lineage: parse recorded it after reading the bytes back and checking them against
    // the upload declaration (`verifyObjectCapture` in `ingest/stage-parse.ts`), so downloading the file again would
    // add nothing.
    bytesHash: origin.location === "l0"
      ? hashBytes(await engine.l0.getBytes(origin.l0Path))
      : row.artifact_hash,
  }
}

type MaterializeInput = {
  readonly tenant: string
  readonly reprocessId: string
  readonly targetVersionId: string
  readonly targetCaptureId: string
  readonly jobId: string
  readonly idempotencyKey: string
  readonly requestHash: string
  readonly source: ReprocessSource
  readonly fingerprint: ProcessingFingerprint
  readonly rootStage: ReprocessRootStage
}

async function copyNormalizedDocument(
  tx: Transaction,
  input: MaterializeInput,
): Promise<void> {
  const result = await tx.query<Record<string, unknown>>(
    `SELECT title, content, content_format, meta
       FROM documents
      WHERE version_id = $1
      ORDER BY created_at DESC
      LIMIT 1`,
    [input.source.versionId],
  )
  const value = result.rows[0]
  if (value === undefined) {
    throw new EngineError("conflict", 409, "source version has no normalized document", "source_version_id")
  }
  const row = DocumentRowSchema.parse(value)
  const documentId = `doc_${hashParts([input.targetVersionId, "cached-document"]).slice(0, 16)}`
  await tx.query(
    `INSERT INTO documents (id, version_id, title, content, content_format, meta)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      documentId,
      input.targetVersionId,
      row.title,
      row.content,
      row.content_format,
      // A document parsed before outlines were recorded gets one from its own text (the same text is copied).
      JSON.stringify(hasDocumentOutline(row.meta) ? row.meta : withDocumentOutline(metaRecord(row.meta), row.content)),
    ],
  )
  const runId = await beginRun(tx, {
    tenant: input.tenant,
    entryId: input.source.entryId,
    versionId: input.targetVersionId,
    attempt: 0,
    operation: "normalize",
    inputHash: input.fingerprint.cacheKey,
    processor: {
      name: "mirabase-reprocess-cache",
      version: "1",
      configHash: input.fingerprint.components.normalize_config,
    },
  })
  await recordDocumentStage(tx, {
    tenant: input.tenant,
    entryId: input.source.entryId,
    versionId: input.targetVersionId,
    captureId: input.targetCaptureId,
    documentId,
    contentHash: hashBytes(row.content),
    mediaType: row.content_format === "text" ? "text/plain" : `text/${row.content_format}`,
    runId,
  })
}

export async function materializeReprocess(
  engine: Engine,
  input: MaterializeInput,
): Promise<boolean> {
  return engine.db.transaction(async (tx) => {
    const inserted = await tx.query<{ readonly id: string }>(
      `INSERT INTO versions (id, entry_id, status)
       VALUES ($1, $2, 'accepted')
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [input.targetVersionId, input.source.entryId],
    )
    if (inserted.rows[0] === undefined) return false
    // The original is not copied, only its reference: a rerun repeats the processing stages and the original is
    // unchanged by definition. The two captures share the same bytes, which is why deletion checks for other
    // references.
    const origin = input.source.origin
    await tx.query(
      `INSERT INTO captures (id, version_id, kind, l0_path, object_ref, meta, provenance)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.targetCaptureId,
        input.targetVersionId,
        input.source.kind,
        origin.location === "l0" ? origin.l0Path : null,
        origin.location === "object" ? origin.objectRef : null,
        JSON.stringify(input.source.meta),
        JSON.stringify(input.source.provenance),
      ],
    )
    await tx.query("UPDATE versions SET capture_id = $1 WHERE id = $2", [
      input.targetCaptureId,
      input.targetVersionId,
    ])
    await tx.query(
      "UPDATE entries SET latest_version_id = $1, updated_at = now() WHERE id = $2",
      [input.targetVersionId, input.source.entryId],
    )
    recordChange(tx, { entryId: input.source.entryId, op: "update", versionId: input.targetVersionId })
    await recordCaptureStage(tx, {
      tenant: engine.tenant,
      entryId: input.source.entryId,
      versionId: input.targetVersionId,
      captureId: input.targetCaptureId,
      contentHash: input.source.bytesHash,
      ...(input.source.mediaType === null ? {} : { mediaType: input.source.mediaType }),
    })
    if (input.rootStage === "index") await copyNormalizedDocument(tx, input)
    await tx.query(
      `INSERT INTO reprocess_requests (
         id, tenant, entry_id, source_version_id, target_version_id,
         idempotency_key, request_hash, cache_key, source_hash,
         fingerprint_components, affected_stages
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        input.reprocessId,
        engine.tenant,
        input.source.entryId,
        input.source.versionId,
        input.targetVersionId,
        input.idempotencyKey,
        input.requestHash,
        input.fingerprint.cacheKey,
        input.fingerprint.sourceHash,
        JSON.stringify(input.fingerprint.components),
        JSON.stringify([input.rootStage]),
      ],
    )
    // The key, principal and route of the request that asked for it: the whole chain it starts, model work
    // included, is that key's cost and counts against its token limit, like any other job (`ingest/enqueue.ts`).
    await tx.query(
      `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, api_key_id, principal_id, route)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [input.jobId, input.tenant, input.source.entryId, input.targetVersionId, input.rootStage, ...jobAttributionColumns()],
    )
    await tx.query(
      `INSERT INTO reprocess_jobs (reprocess_id, job_id, root_stage)
       VALUES ($1, $2, $3)`,
      [input.reprocessId, input.jobId, input.rootStage],
    )
    await invalidateChangedCaches(tx, input.tenant, input.source.entryId, input.fingerprint.components)
    // This INSERT bypasses `insertJob`, so the wakeup is sent here; otherwise the job could wait a full idle backoff (5
    // s) before it is claimed. It is sent on `tx` so the cross-process notification commits with the job row.
    await signalJobReadyOnce(tx)
    return true
  })
}
