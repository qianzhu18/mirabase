import { DEFAULT_EMBED_BATCH_LIMIT } from "../adapters/embedding.js"
import { vectorLiteral } from "../db/db.js"
import { embedderDimensions, type EmbedKind } from "../adapters/embedding.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import { sweepDeletedEntryCueEmbeddings } from "../memory/applicability-cue-embeddings.js"
import type { Engine } from "../engine.js"
import { log } from "../observability/logger.js"
import { runWithProviderStage } from "../observability/provider-calls.js"
import { parseProcessingArtifactId, ProviderRateLimitError, RATE_LIMIT_BACKOFF_SECONDS } from "../processing-contracts.js"
import { scheduleProjectionRefresh } from "../search-projection/refresh.js"
import { inBatches, rowsPerStatement } from "../db/sql-batch.js"
import { runAcrossAllTenants, runInTenantScope, type Transaction } from "@mirabase/database"
import { randomUUID } from "node:crypto"
import { hashParts } from "../processing/lineage-hash.js"
import { beginRun, recordArtifacts, recordDerivations, succeedRun } from "../processing/lineage.js"
import type { RecordArtifactInput } from "../processing/lineage-types.js"

// The batched re-embed UPDATE binds two parameters per row (chunk_id, vec).
const REEMBED_COLUMNS = 2
// The re-embed batch is the largest single-batch limit among this repository's providers. Providers with a smaller
// limit are split again by embedInBatches.
const REEMBED_BATCH_SIZE = DEFAULT_EMBED_BATCH_LIMIT

/**
 * Maps each entry covered by re-embedding to its affected version ids. Reprojection is needed only when a version is
 * the entry's current version: chunks of old versions are outside the projection (`materialize.ts` projects only the
 * currently published sourceVersionId). See the `entries.current_version_id` filter at the end of
 * `reembedStaleEmbeddings`.
 */
type TouchedVersions = Map<string, Set<string>>

function markTouched(touched: TouchedVersions, entryId: string, versionId: string): void {
  const versions = touched.get(entryId)
  if (versions === undefined) touched.set(entryId, new Set([versionId]))
  else versions.add(versionId)
}

/**
 * Sends the entries covered by re-embedding back through projection. After a model change the chunk and centroid
 * vectors are updated in the database, but without a new projection intent the old vectors stay in the vector index
 * forever. The port contract says the same `projectionVersion` means unchanged content (`search-index.ts`), and
 * re-embedding changes the vectors under the same sourceVersionId, so the version must be bumped and reprojected:
 * replaying the publish-time intent would be fenced off as a converged replay. `scheduleProjectionRefresh` does this
 * (see refresh.ts); without an external index it only writes the outbox intent and enqueues nothing.
 *
 * Point ids derive from (tenant, entryId[, seq]) without the version, so the new projection overwrites the old points
 * in place and no old-model point lingers.
 */
async function scheduleReembedProjectionRefresh(engine: Engine, tenant: string, touched: TouchedVersions): Promise<void> {
  if (touched.size === 0) return
  const entryIds = [...touched.keys()]
  const current = await engine.db.query<{ readonly id: string; readonly current_version_id: string | null }>(
    "SELECT id, current_version_id FROM entries WHERE id = ANY($1::text[])",
    [entryIds],
  )
  for (const row of current.rows) {
    const versionId = row.current_version_id
    if (versionId === null) continue
    const versions = touched.get(row.id)
    if (versions === undefined || !versions.has(versionId)) continue
    await engine.db.transaction((tx) =>
      scheduleProjectionRefresh(tx, engine, { tenant, entryId: row.id, versionId }),
    )
  }
}

type ReembeddedChunk = {
  readonly entryId: string
  readonly versionId: string
  readonly chunkId: string
  readonly vector: readonly number[]
  readonly vec: string
}

/**
 * Records lineage for re-embedded vectors: one embedding artifact of the new model per chunk, under the original chunk
 * artifact (`embedded`), in the same shape the index stage records.
 *
 * Without it the projection refresh after a model change materializes no points: projection selects embedding artifacts
 * of the same model (the same JOIN in `materialize.ts` and reconciliation), and only old-model artifacts would exist,
 * so the refresh removes the entry's old points and writes none, losing dense retrieval permanently. Runs in the same
 * transaction as the vector rewrite: vectors and lineage are stored together or not at all.
 */
async function recordReembedLineage(
  tx: Transaction,
  tenant: string,
  model: string,
  chunks: readonly ReembeddedChunk[],
  dimension: number,
): Promise<void> {
  const byVersion = new Map<string, ReembeddedChunk[]>()
  for (const chunk of chunks) byVersion.set(chunk.versionId, [...(byVersion.get(chunk.versionId) ?? []), chunk])
  for (const [versionId, versionChunks] of byVersion) {
    const entryId = versionChunks[0]?.entryId
    if (entryId === undefined) continue
    const chunkArtifacts = await tx.query<{ readonly id: string; readonly source_id: string }>(
      `SELECT DISTINCT ON (source_id) id, source_id
         FROM artifacts
        WHERE tenant = $1 AND version_id = $2 AND kind = 'chunk' AND source_table = 'chunks'
          AND source_id = ANY($3::text[])
        ORDER BY source_id, created_at DESC, id`,
      [tenant, versionId, versionChunks.map((chunk) => chunk.chunkId)],
    )
    const chunkArtifactOf = new Map(chunkArtifacts.rows.map((row) => [row.source_id, row.id]))
    const runId = await beginRun(tx, {
      tenant,
      entryId,
      versionId,
      attempt: 1,
      operation: "index",
      // A new run for every re-embed: one version can switch between two models more than once.
      inputHash: hashParts(["reembed", versionId, model, randomUUID()]),
      processor: {
        name: "mirabase-reembed",
        version: "1",
        modelId: model,
        configHash: hashParts(["embedding-contract-v1", dimension]),
      },
    })
    const artifacts: RecordArtifactInput[] = versionChunks.map((chunk) => ({
      tenant,
      entryId,
      versionId,
      kind: "embedding",
      boundary: "l2_index",
      sourceTable: "embeddings",
      sourceId: chunk.chunkId,
      contentHash: hashParts([model, ...chunk.vector]),
      modelId: model,
      runId,
    }))
    const artifactIds = await recordArtifacts(tx, artifacts)
    await recordDerivations(
      tx,
      versionChunks.flatMap((chunk, index) => {
        const input = chunkArtifactOf.get(chunk.chunkId)
        const output = artifactIds[index]
        return input === undefined || output === undefined
          ? []
          : [{ runId, inputArtifactId: parseProcessingArtifactId(input), outputArtifactId: output, relation: "embedded" as const }]
      }),
    )
    await succeedRun(tx, runId, artifacts.map((artifact) => artifact.contentHash))
  }
}

function touchedFor(byTenant: Map<string, TouchedVersions>, tenant: string): TouchedVersions {
  const existing = byTenant.get(tenant)
  if (existing !== undefined) return existing
  const created: TouchedVersions = new Map()
  byTenant.set(tenant, created)
  return created
}

/**
 * Embeds a group of texts and never gives up on a 429. Hosted embedding quotas are settled per minute, so wait a minute
 * and continue: re-embedding is a background startup job where slowness is harmless but abandoning it leaves the vector
 * space mismatched and dense retrieval broken. Each batch is durable once stored, so a restart resumes. The caller
 * provides the tenant scope, which the ledger records.
 */
async function embedWithRateLimitRetry(
  engine: Engine,
  texts: readonly string[],
  kind: EmbedKind = "document",
): Promise<Awaited<ReturnType<Engine["embedder"]["embed"]>>> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      // Ledger: re-embedding shares the embedder with ingest, so the stage is pinned to embed_reembed.
      return await runWithProviderStage("embed_reembed", () => engine.embedder.embed([...texts], kind))
    } catch (error) {
      // Check the type first; message matching stays as a fallback because only the OpenAI-compatible path throws a
      // typed error.
      const message = error instanceof Error ? error.message : String(error)
      const rateLimited =
        error instanceof ProviderRateLimitError ||
        message.includes("429") ||
        message.toLowerCase().includes("rate limit")
      if (!rateLimited || attempt >= 30) throw error
      log.warn("reembed.rate_limited", {
        retry_in_seconds: RATE_LIMIT_BACKOFF_SECONDS,
        attempt: attempt + 1,
        max_attempts: 30,
      })
      await new Promise((resolveDelay) => setTimeout(resolveDelay, RATE_LIMIT_BACKOFF_SECONDS * 1000))
    }
  }
}

// After the embedder changes, old vectors and new queries are in different vector spaces. Old vectors do not leak into
// results as noise: the vector index candidate query filters on `model_id` exactly
// (`search-projection/qdrant/filter.ts`), so chunks not yet re-embedded are only invisible to dense retrieval and FTS
// covers them. At startup, vectors with a mismatched model are re-embedded in batches and document centroids are
// recomputed.
//
// The scan covers all tenants and each write goes to the row's own tenant. The process engine's database is bound to
// `engine.tenant`, which on a hosted worker is the fallback `tenant_local` and matches no content tenant, so under RLS
// it would see no rows. Finding stale vectors is a background full-table scan, a legitimate use of
// `runAcrossAllTenants`; every write-back and projection refresh is narrowed to the row's tenant, and the projection
// intent is recorded under that tenant.
export async function reembedStaleEmbeddings(engine: Engine, batchSize = REEMBED_BATCH_SIZE): Promise<number> {
  let total = 0
  const touched = new Map<string, TouchedVersions>()
  for (;;) {
    const stale = await runAcrossAllTenants("reembed-stale-scan", () => engine.db.query<{
      chunk_id: string
      text: string
      title: string | null
      entry_id: string
      version_id: string
      tenant: string
    }>(
      `SELECT e.chunk_id, c.text, d.title, c.entry_id, c.version_id, en.tenant
       FROM embeddings e
       JOIN chunks c ON c.id = e.chunk_id
       JOIN documents d ON d.id = c.document_id
       JOIN entries en ON en.id = c.entry_id
       WHERE e.model <> $1
       LIMIT $2`,
      [engine.embedder.model, batchSize],
    ))
    if (stale.rows.length === 0) break
    for (const row of stale.rows) markTouched(touchedFor(touched, row.tenant), row.entry_id, row.version_id)
    // Embed per tenant: the scan crosses tenants, and a model call outside any tenant scope would be recorded in the
    // ledger with no tenant, so usage could not be attributed. Each group is embedded and written back in its own
    // tenant scope and never exceeds the scan batch size.
    const rowsByTenant = new Map<string, (typeof stale.rows)[number][]>()
    for (const row of stale.rows) rowsByTenant.set(row.tenant, [...(rowsByTenant.get(row.tenant) ?? []), row])
    const updatesByTenant = new Map<string, ReembeddedChunk[]>()
    for (const [tenant, rows] of rowsByTenant) {
      // The same contextual chunk text as runIndex: the title goes into every chunk's vector.
      const indexTexts = rows.map((row) => {
        const title = row.title?.trim() ?? ""
        return title === "" ? row.text : `${title}\n${row.text}`
      })
      const vectors = await runInTenantScope(tenant, () => embedWithRateLimitRetry(engine, indexTexts))
      // Batched UPDATE, matched exactly on chunk_id as a row-by-row update would be (see sql-batch.ts). Grouped by
      // tenant: each group is written back in that tenant's scope.
      updatesByTenant.set(tenant, rows.map((row, index) => {
        const vector = vectors[index]
        if (vector === undefined) throw new Error("embedder returned fewer vectors than chunks")
        return { entryId: row.entry_id, versionId: row.version_id, chunkId: row.chunk_id, vector, vec: vectorLiteral(vector) }
      }))
    }
    // Only `vec_f32` is written: the legacy `vec` column was removed by migration 0039, and the value is not derived
    // through `::vector`, since the type may not exist in the database. The text from `vectorLiteral` is the only
    // source of the value, rounded to 6 decimal places as in stage-index.ts.
    for (const [tenant, updates] of updatesByTenant) {
      await runInTenantScope(tenant, () => engine.db.transaction(async (tx) => {
        for (const batch of inBatches(updates, rowsPerStatement(REEMBED_COLUMNS))) {
          const params: unknown[] = [engine.embedder.model]
          const tuples = batch.map((update) => {
            const base = params.length
            params.push(update.chunkId, update.vec)
            return `($${base + 1}::text, $${base + 2}::text)`
          })
          await tx.query(
            `UPDATE embeddings SET model = $1,
                    vec_f32 = string_to_array(trim(both '[]' from fresh.vec), ',')::real[]
               FROM (VALUES ${tuples.join(", ")}) AS fresh(chunk_id, vec)
              WHERE embeddings.chunk_id = fresh.chunk_id`,
            params,
          )
        }
        await recordReembedLineage(tx, tenant, engine.embedder.model, updates, embedderDimensions(engine.embedder))
      }))
    }
    total += stale.rows.length
  }
  // Short-circuit the centroid recomputation: even with nothing stale, the subquery below aggregates every chunk vector
  // in the database. The test is the UPDATE's own WHERE: centroids of an old model must be recomputed regardless of how
  // many chunks this run re-embedded, which also heals a crash between updating vectors and updating centroids. The
  // scan crosses tenants and writes are per tenant.
  const staleCentroids = await runAcrossAllTenants("reembed-centroid-probe", () =>
    engine.db.query<{ readonly stale: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM doc_embeddings WHERE model <> $1) AS stale",
      [engine.embedder.model],
    ))
  const staleCentroidTenants = staleCentroids.rows[0]?.stale === true
    ? (await runAcrossAllTenants("reembed-centroid-scan", () =>
        engine.db.query<{ readonly tenant: string }>(
          `SELECT DISTINCT en.tenant
             FROM doc_embeddings de
             JOIN entries en ON en.id = de.entry_id
            WHERE de.model <> $1`,
          [engine.embedder.model],
        ))).rows
    : []
  for (const { tenant } of staleCentroidTenants) {
    // `RETURNING` lists the (entry_id, version_id) pairs this step changed. They may differ from the set covered by the
    // chunk loop: after a crash between updating vectors and centroids, an entry's chunks are no longer stale but its
    // centroid projection still needs a refresh.
    //
    // The centroid cannot use pgvector's `avg(vector)`, which is gone once the extension is dropped. The arrays are
    // expanded with `unnest … WITH ORDINALITY` into (component index, value), averaged per component and reassembled
    // with `array_agg` in index order, which equals `avg(vector)` component by component.
    const updated = await runInTenantScope(tenant, () => engine.db.query<{ readonly entry_id: string; readonly version_id: string }>(
      `UPDATE doc_embeddings SET model = $1, vec_f32 = sub.centroid
       FROM (
         SELECT version_id, array_agg(component_mean ORDER BY ord)::real[] AS centroid
         FROM (
           SELECT c.version_id, component.ord, avg(component.value) AS component_mean
           FROM chunks c
           JOIN embeddings e ON e.chunk_id = c.id
           CROSS JOIN LATERAL unnest(e.vec_f32) WITH ORDINALITY AS component(value, ord)
           WHERE c.version_id IN (SELECT version_id FROM doc_embeddings WHERE model <> $1)
           GROUP BY c.version_id, component.ord
         ) per_component
         GROUP BY version_id
       ) sub
       WHERE doc_embeddings.version_id = sub.version_id AND doc_embeddings.model <> $1
       RETURNING doc_embeddings.entry_id, doc_embeddings.version_id`,
      [engine.embedder.model],
    ))
    for (const row of updated.rows) markTouched(touchedFor(touched, tenant), row.entry_id, row.version_id)
  }

  for (const [tenant, versions] of touched) {
    await runInTenantScope(tenant, () => scheduleReembedProjectionRefresh(engine, tenant, versions))
  }
  const cues = await reembedStaleCueEmbeddings(engine, batchSize)
  if (cues > 0) log.info("reembed.cues_reembedded", { count: cues, model: engine.embedder.model })
  return total
}

// The batched cue UPDATE binds three parameters per row (version_id, ordinal, vec).
const REEMBED_CUE_COLUMNS = 3

/**
 * Re-embeds the "applies when" cues of memories (`memory/applicability-cue-embeddings.ts`) stored with another model,
 * from their stored text and as queries, as the index stage embeds them. Same scan and per-tenant writes as the chunk
 * loop above. Cue vectors are not projected, so no projection refresh follows. The table has no write-fence trigger
 * (core migration 2), so the write takes the tenant lifecycle fence itself.
 */
async function reembedStaleCueEmbeddings(engine: Engine, batchSize: number): Promise<number> {
  // Rows of entries an older engine deleted are dropped first, so they are not re-embedded.
  const swept = await runAcrossAllTenants("reembed-cue-sweep", () => sweepDeletedEntryCueEmbeddings(engine.db))
  if (swept > 0) log.info("reembed.cues_swept", { count: swept })
  let total = 0
  for (;;) {
    const stale = await runAcrossAllTenants("reembed-cue-scan", () => engine.db.query<{
      readonly version_id: string
      readonly ordinal: number
      readonly cue: string
      readonly tenant: string
    }>(
      `SELECT version_id, ordinal, cue, tenant FROM memory_cue_embeddings
        WHERE model <> $1
        ORDER BY tenant, version_id, ordinal
        LIMIT $2`,
      [engine.embedder.model, batchSize],
    ))
    if (stale.rows.length === 0) break
    const rowsByTenant = new Map<string, (typeof stale.rows)[number][]>()
    for (const row of stale.rows) rowsByTenant.set(row.tenant, [...(rowsByTenant.get(row.tenant) ?? []), row])
    for (const [tenant, rows] of rowsByTenant) {
      const vectors = await runInTenantScope(tenant, () => embedWithRateLimitRetry(engine, rows.map((row) => row.cue), "query"))
      if (vectors.length !== rows.length) throw new Error("embedder returned fewer vectors than cues")
      await runInTenantScope(tenant, () => engine.db.transaction(async (tx) => {
        await guardTenantLifecycleWrite(tx, tenant)
        const updates = rows.map((row, index) => ({ ...row, vec: vectorLiteral(vectors[index] ?? []) }))
        for (const batch of inBatches(updates, rowsPerStatement(REEMBED_CUE_COLUMNS))) {
          const params: unknown[] = [engine.embedder.model]
          const tuples = batch.map((update) => {
            const base = params.length
            params.push(update.version_id, update.ordinal, update.vec)
            return `($${base + 1}::text, $${base + 2}::int, $${base + 3}::text)`
          })
          await tx.query(
            `UPDATE memory_cue_embeddings SET model = $1,
                    vec_f32 = string_to_array(trim(both '[]' from fresh.vec), ',')::real[]
               FROM (VALUES ${tuples.join(", ")}) AS fresh(version_id, ordinal, vec)
              WHERE memory_cue_embeddings.version_id = fresh.version_id AND memory_cue_embeddings.ordinal = fresh.ordinal`,
            params,
          )
        }
      }))
    }
    total += stale.rows.length
  }
  return total
}
