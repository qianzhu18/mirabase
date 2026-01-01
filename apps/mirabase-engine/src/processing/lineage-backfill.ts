import { snapshotKey } from "../ingest.js"
import { runAcrossAllTenants, runInTenantScope } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import type { ProcessingArtifactId } from "../processing-contracts.js"
import { hashBytes, hashParts } from "./lineage-hash.js"
import { beginRun, recordArtifact, recordDerivation, succeedRun } from "./lineage.js"
import type { LineageDb } from "./lineage-types.js"

/**
 * Whether the startup backfill runs (`MIRABASE_LEGACY_LINEAGE_BACKFILL`, default on).
 *
 * It adds lineage to entries stored before the processing layer recorded it. The current pipeline records lineage
 * itself, so on a database written only by it the backfill merely records the existing lineage again as
 * `legacy_backfill`. The cost is significant: each processed version recomputes a state hash over all `legacy_backfill`
 * runs, artifacts and derivations of the tenant, which is quadratic in the tenant's versions, and every worker runs it
 * at startup. Such deployments can set it to off.
 */
export function resolveLegacyLineageBackfill(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env["MIRABASE_LEGACY_LINEAGE_BACKFILL"]?.trim() ?? ""
  if (raw === "" || raw === "on") return true
  if (raw === "off") return false
  throw new Error(`MIRABASE_LEGACY_LINEAGE_BACKFILL=${raw} is invalid; expected on or off`)
}

const DEFAULT_CHECKPOINT = "legacy-lineage-v1"

/**
 * Bounds per round. This is a process-level background backfill across all tenants.
 *
 * - One version query returns at most `VERSION_PAGE` rows, so a scan of all tenants does not load everything into
 *   memory at startup.
 * - One call advances at most `TENANT_LIMIT` tenants. The rest continue on the next call; their checkpoints are not
 *   terminal, so none is skipped.
 *
 * Without `maxVersions` each tenant is paged to the end: paging limits memory, not work.
 */
const VERSION_PAGE = 500
const TENANT_LIMIT = 256
const PROCESSOR = { name: "mirabase-legacy-backfill", version: "1", configHash: hashParts(["legacy-lineage-v1"]) }

type VersionRow = { readonly id: string; readonly entry_id: string; readonly tenant: string; readonly status: string; readonly capture_id: string | null; readonly published_at: string | Date | null }
// `l0_path` is nullable (migration 0030: external originals). This backfill serves only entries written before lineage was recorded at write time,
// which are all local L0, so an external original is treated as having no local bytes: the missing branch of `hashL0`
// yields a stable placeholder hash and the object store is never contacted.
type CaptureRow = { readonly id: string; readonly kind: string; readonly l0_path: string | null; readonly media_type: string | null }
type DocumentRow = { readonly id: string; readonly title: string | null; readonly content: string; readonly content_format: string }
type ChunkRow = { readonly id: string; readonly document_id: string; readonly text: string }
type EmbeddingRow = { readonly chunk_id: string; readonly model: string; readonly vector_text: string }
type CheckpointRow = { readonly cursor_version_id: string | null; readonly processed_count: number; readonly state_hash: string | null; readonly completed: boolean }
type BackfillOptions = { readonly checkpointName?: string; readonly maxVersions?: number }
type VersionProcessInput = { readonly engine: Engine; readonly version: VersionRow; readonly checkpointName: string; readonly processedCount: number; readonly completed: boolean }
export type BackfillResult = { readonly processed: number; readonly totalProcessed: number; readonly completed: boolean; readonly stateHash: string | null }

export class LineageBackfillInputError extends Error {
  override readonly name = "LineageBackfillInputError"

  constructor(readonly code: "INVALID_MAX_VERSIONS", message: string) {
    super(message)
  }
}

export class LineageBackfillStateError extends Error {
  override readonly name = "LineageBackfillStateError"

  constructor(readonly code: "RUN_STATE_INVALID", message: string) {
    super(message)
  }
}

function scalar(value: string | Date | null): string {
  if (value === null) return ""
  return value instanceof Date ? value.toISOString() : value
}

function safeMediaType(value: string | null): string | undefined {
  if (value === null) return undefined
  const normalized = value.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(normalized) ? normalized : undefined
}

function documentMediaType(format: string): string {
  switch (format.trim().toLowerCase()) {
    case "text":
    case "plain":
    case "txt":
      return "text/plain"
    case "markdown":
    case "md":
      return "text/markdown"
    case "html":
      return "text/html"
    case "json":
      return "application/json"
    default:
      return "application/octet-stream"
  }
}

async function loadCheckpoint(db: LineageDb, name: string): Promise<CheckpointRow | undefined> {
  const result = await db.query<CheckpointRow>(
    `SELECT cursor_version_id, processed_count, state_hash, completed
       FROM backfill_checkpoints WHERE name = $1`,
    [name],
  )
  return result.rows[0]
}

async function listVersions(
  db: LineageDb,
  tenant: string,
  cursor: string | null,
  limit: number,
): Promise<readonly VersionRow[]> {
  const result = await db.query<VersionRow>(
    `SELECT v.id, v.entry_id, e.tenant, v.status, v.capture_id, v.published_at
       FROM versions v JOIN entries e ON e.id = v.entry_id
      WHERE e.tenant = $1 AND ($2::text IS NULL OR v.id > $2)
      ORDER BY v.id ASC
      LIMIT $3`,
    [tenant, cursor, limit],
  )
  return result.rows
}

/**
 * Lists tenants whose backfill is not finished.
 *
 * Tenants come from the database, not from `engine.tenant`: that is a process constant set from `MIRABASE_TENANT`, and
 * one cloud process serves many tenants. Filtering by it would backfill only one and leave the others without lineage,
 * which fails silently (snapshots hit MATERIALIZED_SOURCE_MISSING, reprocess reports source not found).
 *
 * Tenants with a terminal checkpoint are filtered out in SQL.
 */
async function listPendingTenants(db: LineageDb, prefix: string, limit: number): Promise<readonly string[]> {
  const result = await db.query<{ readonly tenant: string }>(
    `SELECT DISTINCT e.tenant
       FROM entries e
       LEFT JOIN backfill_checkpoints c ON c.name = $1 || e.tenant
      WHERE COALESCE(c.completed, FALSE) = FALSE
      ORDER BY e.tenant
      LIMIT $2`,
    [prefix, limit],
  )
  return result.rows.map((row) => row.tenant)
}

async function summarize(db: LineageDb, prefix: string): Promise<{
  readonly total: number
  readonly stateHash: string | null
}> {
  const result = await db.query<{ readonly total: number; readonly state_hash: string | null }>(
    `SELECT COALESCE(SUM(processed_count), 0)::int AS total,
            (SELECT state_hash FROM backfill_checkpoints
              WHERE starts_with(name, $1) ORDER BY updated_at DESC, name DESC LIMIT 1) AS state_hash
       FROM backfill_checkpoints
      WHERE starts_with(name, $1)`,
    [prefix],
  )
  const row = result.rows[0]
  return { total: row?.total ?? 0, stateHash: row?.state_hash ?? null }
}

async function hashL0(engine: Engine, path: string | null): Promise<string> {
  if (path === null) return hashParts(["external-origin"])
  return engine.l0.has(path) ? hashBytes(await engine.l0.getBytes(path)) : hashParts(["missing-l0", path])
}

async function stateHash(db: LineageDb): Promise<string> {
  const runs = await db.query<{ readonly id: string; readonly version_id: string; readonly input_hash: string; readonly output_hash: string | null; readonly status: string }>(
    `SELECT id, version_id, input_hash, output_hash, status
       FROM processing_runs WHERE operation = 'legacy_backfill' ORDER BY id`,
  )
  const artifacts = await db.query<{ readonly id: string; readonly kind: string; readonly source_table: string; readonly source_id: string; readonly content_hash: string; readonly model_id: string | null; readonly created_by_run_id: string }>(
    `SELECT a.id, a.kind, a.source_table, a.source_id, a.content_hash, a.model_id, a.created_by_run_id
       FROM artifacts a JOIN processing_runs r ON r.id = a.created_by_run_id
      WHERE r.operation = 'legacy_backfill' ORDER BY a.id`,
  )
  const derivations = await db.query<{ readonly id: string; readonly run_id: string; readonly input_artifact_id: string; readonly output_artifact_id: string; readonly relation: string }>(
    `SELECT d.id, d.run_id, d.input_artifact_id, d.output_artifact_id, d.relation
       FROM artifact_derivations d JOIN processing_runs r ON r.id = d.run_id
      WHERE r.operation = 'legacy_backfill' ORDER BY d.id`,
  )
  const parts: (number | string)[] = ["runs", runs.rows.length]
  for (const row of runs.rows) parts.push(row.id, row.version_id, row.input_hash, row.output_hash ?? "", row.status)
  parts.push("artifacts", artifacts.rows.length)
  for (const row of artifacts.rows) parts.push(row.id, row.kind, row.source_table, row.source_id, row.content_hash, row.model_id ?? "", row.created_by_run_id)
  parts.push("derivations", derivations.rows.length)
  for (const row of derivations.rows) parts.push(row.id, row.run_id, row.input_artifact_id, row.output_artifact_id, row.relation)
  return hashParts(parts)
}

async function checkpoint(
  db: LineageDb,
  name: string,
  cursor: string | null,
  processedCount: number,
  completed: boolean,
): Promise<string> {
  const digest = await stateHash(db)
  await db.query(
    `INSERT INTO backfill_checkpoints (name, cursor_version_id, processed_count, state_hash, completed)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (name) DO UPDATE SET cursor_version_id = $2, processed_count = $3,
       state_hash = $4, completed = $5, updated_at = now()`,
    [name, cursor, processedCount, digest, completed],
  )
  return digest
}

async function processVersion(input: VersionProcessInput): Promise<void> {
  const { engine, version, checkpointName, processedCount, completed } = input
  const tx = engine.db
  await tx.transaction(async (db) => {
    const captures = (await db.query<CaptureRow>(
      `SELECT id, kind, l0_path, meta->>'mime' AS media_type FROM captures WHERE version_id = $1 ORDER BY id`,
      [version.id],
    )).rows
    const documents = (await db.query<DocumentRow>(
      `SELECT id, title, content, content_format FROM documents WHERE version_id = $1 ORDER BY id`,
      [version.id],
    )).rows
    const chunks = (await db.query<ChunkRow>(
      `SELECT id, document_id, text FROM chunks WHERE version_id = $1 ORDER BY id`,
      [version.id],
    )).rows
    // The value comes from `vec_f32` only (the legacy `vec` column was dropped in migration 0039). The hash is
    // unchanged by that: pgvector's `vector::text` and `array_to_json(real[])::text` both use PostgreSQL's float4
    // output and give identical text for the same vector.
    const embeddings = (await db.query<EmbeddingRow>(
      `SELECT e.chunk_id, e.model, array_to_json(e.vec_f32)::text AS vector_text
         FROM embeddings e JOIN chunks c ON c.id = e.chunk_id
        WHERE c.version_id = $1 ORDER BY e.chunk_id, e.model`,
      [version.id],
    )).rows
    const captureHashes = await Promise.all(captures.map((row) => hashL0(engine, row.l0_path)))
    const snapshotPath = snapshotKey(version.id)
    const snapshotHash = engine.l0.has(snapshotPath) ? await hashL0(engine, snapshotPath) : undefined
    const inputHash = hashParts([
      "legacy-lineage-v1", version.id, version.entry_id, version.status, scalar(version.published_at),
      ...captures.flatMap((row, index) => [row.id, row.kind, row.l0_path ?? "", captureHashes[index] ?? ""]),
      ...documents.flatMap((row) => [row.id, hashBytes(row.content), row.content_format]),
      ...chunks.flatMap((row) => [row.id, row.document_id, hashBytes(row.text)]),
      ...embeddings.flatMap((row) => [row.chunk_id, row.model, hashBytes(row.vector_text)]),
      ...(snapshotHash === undefined ? [] : [snapshotPath, snapshotHash]),
    ])
    const runId = await beginRun(db, {
      tenant: version.tenant, entryId: version.entry_id, versionId: version.id,
      jobId: `${checkpointName}:${version.id}`, attempt: 0, operation: "legacy_backfill", inputHash,
      processor: PROCESSOR,
    })
    const existingRun = await db.query<{ readonly status: string }>("SELECT status FROM processing_runs WHERE id = $1", [runId])
    const runState = existingRun.rows[0]?.status
    if (runState !== "running" && runState !== "succeeded") throw new LineageBackfillStateError("RUN_STATE_INVALID", `legacy backfill run ${runId} is ${runState ?? "missing"}`)
    const captureIds = new Map<string, ProcessingArtifactId>()
    for (const [index, row] of captures.entries()) {
      const mediaType = safeMediaType(row.media_type)
      captureIds.set(row.id, await recordArtifact(db, {
        tenant: version.tenant, entryId: version.entry_id, versionId: version.id, kind: "capture", boundary: "l0_raw",
        sourceTable: "captures", sourceId: row.id, contentHash: captureHashes[index] ?? hashParts([row.id]),
        ...(mediaType === undefined ? {} : { mediaType }), runId,
      }))
    }
    const documentIds = new Map<string, ProcessingArtifactId>()
    const captureId = version.capture_id !== null && captureIds.has(version.capture_id) ? version.capture_id : captures[0]?.id
    for (const row of documents) {
      const documentArtifactId = await recordArtifact(db, {
        tenant: version.tenant, entryId: version.entry_id, versionId: version.id, kind: "document", boundary: "l1_normalized",
        sourceTable: "documents", sourceId: row.id, contentHash: hashBytes(row.content), mediaType: documentMediaType(row.content_format), runId,
      })
      documentIds.set(row.id, documentArtifactId)
      const sourceId = captureId === undefined ? undefined : captureIds.get(captureId)
      if (sourceId !== undefined) await recordDerivation(db, { runId, inputArtifactId: sourceId, outputArtifactId: documentArtifactId, relation: "normalized" })
    }
    const chunkIds = new Map<string, ProcessingArtifactId>()
    for (const row of chunks) {
      const chunkArtifactId = await recordArtifact(db, {
        tenant: version.tenant, entryId: version.entry_id, versionId: version.id, kind: "chunk", boundary: "l2_index",
        sourceTable: "chunks", sourceId: row.id, contentHash: hashBytes(row.text), mediaType: "text/plain", runId,
      })
      chunkIds.set(row.id, chunkArtifactId)
      const sourceId = documentIds.get(row.document_id)
      if (sourceId !== undefined) await recordDerivation(db, { runId, inputArtifactId: sourceId, outputArtifactId: chunkArtifactId, relation: "chunked" })
    }
    const outputIds: ProcessingArtifactId[] = []
    for (const row of embeddings) {
      const embeddingArtifactId = await recordArtifact(db, {
        tenant: version.tenant, entryId: version.entry_id, versionId: version.id, kind: "embedding", boundary: "l2_index",
        sourceTable: "embeddings", sourceId: row.chunk_id, contentHash: hashBytes(row.vector_text), modelId: row.model, runId,
      })
      outputIds.push(embeddingArtifactId)
      const sourceId = chunkIds.get(row.chunk_id)
      if (sourceId !== undefined) await recordDerivation(db, { runId, inputArtifactId: sourceId, outputArtifactId: embeddingArtifactId, relation: "embedded" })
    }
    if (snapshotHash !== undefined) {
      const snapshotArtifactId = await recordArtifact(db, {
        tenant: version.tenant, entryId: version.entry_id, versionId: version.id, kind: "snapshot", boundary: "l0_raw",
        sourceTable: "snapshots", sourceId: snapshotPath, contentHash: snapshotHash, mediaType: "text/html", runId,
      })
      outputIds.push(snapshotArtifactId)
      const sourceId = captureId === undefined ? undefined : captureIds.get(captureId)
      if (sourceId !== undefined) await recordDerivation(db, { runId, inputArtifactId: sourceId, outputArtifactId: snapshotArtifactId, relation: "snapshotted" })
    }
    if (version.status === "published" || version.published_at !== null) {
      const publicationArtifactId = await recordArtifact(db, {
        tenant: version.tenant, entryId: version.entry_id, versionId: version.id, kind: "publication", boundary: "l2_index",
        sourceTable: "versions", sourceId: version.id, contentHash: hashParts(["publication", version.id, ...outputIds].sort()), runId,
      })
      for (const outputId of outputIds) await recordDerivation(db, { runId, inputArtifactId: outputId, outputArtifactId: publicationArtifactId, relation: "published" })
    }
    if (runState === "running") await succeedRun(db, runId, [inputHash, ...captureHashes, ...documents.map((row) => hashBytes(row.content)), ...chunks.map((row) => hashBytes(row.text)), ...embeddings.map((row) => hashBytes(row.vector_text)), ...(snapshotHash === undefined ? [] : [snapshotHash])])
    await checkpoint(db, checkpointName, version.id, processedCount, completed)
  })
}

/**
 * Advances one tenant until its existing versions are done or the budget is used up.
 *
 * Each tenant has its own checkpoint, named `<prefix><tenant>`. Do not share one `cursor_version_id`: version ids are
 * random hex (`newId` in `ids.ts`), so after tenant A finishes, about half of tenant B's versions sort before the
 * cursor and would be skipped by `v.id > cursor` without any error.
 */
async function backfillTenant(input: {
  readonly engine: Engine
  readonly tenant: string
  readonly checkpointName: string
  /** undefined pages to the end; a number is a hard limit on versions processed in this round. */
  readonly budget: number | undefined
}): Promise<{ readonly processed: number; readonly completed: boolean }> {
  const { engine, tenant, checkpointName, budget } = input
  let processed = 0
  for (;;) {
    const existing = await loadCheckpoint(engine.db, checkpointName)
    if (existing?.completed === true) return { processed, completed: true }
    const page = budget === undefined ? VERSION_PAGE : Math.min(VERSION_PAGE, budget - processed)
    if (page <= 0) return { processed, completed: false }
    const base = existing?.processed_count ?? 0
    const versions = await listVersions(engine.db, tenant, existing?.cursor_version_id ?? null, page)
    // Fewer rows than a page means the tenant is done; the last row writes the terminal checkpoint in the same
    // transaction.
    const drained = versions.length < page
    for (const [index, version] of versions.entries()) {
      await processVersion({
        engine,
        version,
        checkpointName,
        processedCount: base + index + 1,
        completed: drained && index === versions.length - 1,
      })
    }
    processed += versions.length
    if (!drained) continue
    if (versions.length > 0) return { processed, completed: true }
    // A tenant with no versions still gets a completed checkpoint, or every round would query it again.
    await engine.db.transaction(async (db) =>
      checkpoint(db, checkpointName, existing?.cursor_version_id ?? null, base, true))
    return { processed, completed: true }
  }
}

/**
 * Startup background backfill across all tenants served by the process.
 *
 * The cross-tenant scope covers only the inventory of unfinished tenants. Reads and writes of a tenant's data are
 * narrowed to that tenant (`runInTenantScope` in the loop), so one tenant's backfill cannot touch another's rows.
 */
export async function backfillLegacyLineage(engine: Engine, options?: BackfillOptions): Promise<BackfillResult> {
  return runAcrossAllTenants("lineage-backfill", () => backfillLegacyLineageScoped(engine, options))
}

async function backfillLegacyLineageScoped(
  engine: Engine,
  options?: BackfillOptions,
): Promise<BackfillResult> {
  const checkpointName = options?.checkpointName ?? DEFAULT_CHECKPOINT
  const maxVersions = options?.maxVersions
  if (maxVersions !== undefined && (!Number.isInteger(maxVersions) || maxVersions < 0)) {
    throw new LineageBackfillInputError("INVALID_MAX_VERSIONS", "maxVersions must be a non-negative integer")
  }
  const prefix = `${checkpointName}#`
  let remaining = maxVersions
  let processed = 0
  for (const tenant of await listPendingTenants(engine.db, prefix, TENANT_LIMIT)) {
    if (remaining !== undefined && remaining <= 0) break
    try {
      const outcome = await runInTenantScope(tenant, () =>
        backfillTenant({ engine, tenant, checkpointName: `${prefix}${tenant}`, budget: remaining }),
      )
      processed += outcome.processed
      if (remaining !== undefined) remaining -= outcome.processed
    } catch (error) {
      // One tenant with broken data (a missing capture or L0 file) must not stop the others. Its checkpoint stays
      // non-terminal, so `completed` remains false and the next round retries it.
      log.error("lineage.backfill_tenant_failed", { tenant }, error)
    }
  }
  const summary = await summarize(engine.db, prefix)
  const pending = await listPendingTenants(engine.db, prefix, 1)
  return {
    processed,
    totalProcessed: summary.total,
    completed: pending.length === 0,
    stateHash: summary.stateHash,
  }
}
