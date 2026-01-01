import { z } from "zod"

import { localizeSnapshot } from "../adapters/snapshot.js"
import { isolatedStyledSnapshot } from "../adapters/extraction.js"
import { developerApiEnabled } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { requireExternalObjects } from "../entries/external-objects.js"
import { commitFencedJob } from "../jobs/fencing.js"
import { currentJobSignal } from "../jobs/job-signal.js"
import { log } from "../observability/logger.js"
import type { L0Meta } from "../entries/l0.js"
import { storeBlobBytes } from "../entries/l0.js"
import type { ProcessingRunId } from "../processing-contracts.js"
import { recordArtifacts } from "../processing/lineage.js"
import { hashBytes } from "../processing/lineage-hash.js"
import { recordSnapshotStage } from "../processing/lineage-stage.js"
import { LineageStateError } from "../processing/lineage-types.js"
import { captureText, loadCapture } from "./capture-source.js"
import type { JobRow } from "./job-row.js"
import { entryRetiredForProcessing } from "./stage-deletion.js"

export function snapshotKey(versionId: string): string {
  return `snapshots/${versionId}.html`
}

/**
 * Returns the object id of a snapshot in object-store mode. Each run writes its own object: the commit records the new
 * reference (readers take the latest) and a failure deletes only this unregistered object. Older objects stay
 * registered in `artifacts` and are reclaimed on purge (`lifecycle/release-objects.ts`).
 *
 * The seed is the processing run id, not the lease token: the run row is stored before the PUT (`beginStageRun`), so
 * purge can recompute the key of an object whose registration never committed.
 */
export function snapshotObjectId(versionId: string, runId: string): string {
  return `snapshot-${versionId}-${runId}`
}

// A cloud deployment (`captureOriginStore = object`) has no shared local disk, so snapshot HTML goes to the object
// store and the reference is stored in `artifacts.source_id` with `source_table = 'snapshots'` (local mode stores the
// L0 key). Images are inlined as data: URIs in that mode, so the snapshot does not need the `/v1/blobs` route, which
// serves local L0 only.
export const INLINE_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024

export function snapshotUsesObjectStore(engine: Engine): boolean {
  return engine.captureOriginStore === "object"
}

type SnapshotQueryable = Pick<Engine["db"], "query">

// Inside a transaction, query through `tx`: with a single-connection pool, `engine.db` inside `commitFencedJob` would
// wait for the connection it already holds.
async function recordedSnapshotRef(db: SnapshotQueryable, tenant: string, versionId: string): Promise<string | undefined> {
  const row = await db.query<{ source_id: string }>(
    `SELECT source_id FROM artifacts
      WHERE tenant = $1 AND version_id = $2 AND source_table = 'snapshots' AND kind = 'snapshot'
      ORDER BY created_at DESC LIMIT 1`,
    [tenant, versionId],
  )
  return row.rows[0]?.source_id
}

/**
 * Reports whether a snapshot exists, in either store. The tenant is passed explicitly: a multi-tenant worker must not
 * read `engine.tenant`.
 */
export async function hasStoredSnapshot(engine: Engine, tenant: string, versionId: string): Promise<boolean> {
  if (!snapshotUsesObjectStore(engine)) return engine.l0.has(snapshotKey(versionId))
  return (await recordedSnapshotRef(engine.db, tenant, versionId)) !== undefined
}

export async function readStoredSnapshot(engine: Engine, tenant: string, versionId: string): Promise<string | undefined> {
  if (!snapshotUsesObjectStore(engine)) {
    const key = snapshotKey(versionId)
    return engine.l0.has(key) ? engine.l0.getText(key) : undefined
  }
  const objectRef = await recordedSnapshotRef(engine.db, tenant, versionId)
  if (objectRef === undefined) return undefined
  try {
    const bytes = await requireExternalObjects(engine).readObject({ tenantId: tenant, objectRef })
    return new TextDecoder().decode(bytes)
  } catch {
    return undefined
  }
}

const SnapshotPayloadSchema = z.object({
  url: z.string().url(),
  html: z.string().optional(),
  snapshot_html: z.unknown().optional(),
  cover_blob_ref: z.string().optional(),
  // Client fallback text used only by parse; listed here so the strict schema accepts it.
  fallback_text: z.string().optional(),
}).strict()

type SnapshotRollback = {
  readonly previous: { readonly bytes: Uint8Array; readonly meta: L0Meta | undefined } | undefined
  /** Tenant-scoped image keys this run wrote (they did not exist before); see `snapshotImagesTenantScoped`. */
  readonly images: string[]
}

/** Prefix of the tenant-scoped snapshot image keys (`snapshotImageKey`). */
export const SNAPSHOT_IMAGE_KEY_PREFIX = "snapshot-images/"

/**
 * Where page images of a local-L0 snapshot go when the deployment serves the developer API (the open build, or a
 * hosted developer instance in L0 mode): under the tenant and the version,
 * `snapshot-images/<tenant digest>/<version id>/<content ref>`, registered as `snapshots` artifacts of the version so
 * entry purge (`purge-candidates.ts`) and tenant deletion collect them. One copy per version, never shared with another
 * entry: an artifact id is a hash of its source id (`stableArtifactId`), so a key shared by two entries could be
 * registered for one of them only, and purging that one would delete the other's image. The
 * developer API has no `/v1/blobs` route, so nothing reads the shared `files/<ref>` blobs there. L0 without the
 * developer API keeps `files/<ref>`, which the `/v1/blobs/:ref` route serves; object mode inlines images as data: URIs
 * and is unchanged.
 */
export function snapshotImagesTenantScoped(engine: Engine): boolean {
  return !snapshotUsesObjectStore(engine) && developerApiEnabled(engine.env)
}

export function snapshotImageKey(tenant: string, versionId: string, bytes: Uint8Array): string {
  return `${SNAPSHOT_IMAGE_KEY_PREFIX}${hashBytes(tenant).slice(0, 24)}/${versionId}/${hashBytes(bytes).slice(0, 32)}`
}

type PendingImage = { readonly bytes: Uint8Array; readonly mime: string }

// Snapshot: fetch the original HTML, localize images, store in L0. Best-effort like relate: exhausted retries fail the
// job only, never the version.
export async function runSnapshot(engine: Engine, job: JobRow, runId: ProcessingRunId): Promise<void> {
  const capture = await loadCapture(engine, job.version_id)
  if (capture === undefined || capture.kind !== "url") {
    throw new LineageStateError(
      "MATERIALIZED_SOURCE_MISSING",
      `URL capture missing for version ${job.version_id}`,
    )
  }
  const payload = SnapshotPayloadSchema.parse(JSON.parse(await captureText(engine, job.tenant, capture)))
  // A full page saved by the client is preferred: its images already point at local `/v1/blobs/…`. The page is fetched
  // only when the payload has no html. In-flight fetches and image downloads abort when the job is canceled, deleted or
  // loses its lease.
  const signal = currentJobSignal()
  const styled = payload.html === undefined ? undefined : await isolatedStyledSnapshot(payload.snapshot_html)
  const html = styled ?? payload.html ?? await engine.snapshotter.fetchPageHtml(payload.url, signal)
  const objectMode = snapshotUsesObjectStore(engine)
  const tenantImages = snapshotImagesTenantScoped(engine)
  // Tenant-scoped images are held until the fenced commit, which writes and registers them with the snapshot.
  const pendingImages = new Map<string, PendingImage>()
  // The styled copy already has data: images and keeps the remaining https references. Without a valid one the regular
  // path is unchanged.
  const localized = styled === undefined ? await localizeSnapshot(html, payload.url, {
    downloadImage: (url, referer) => engine.snapshotter.downloadImage(url, referer, signal),
    ...(signal === undefined ? {} : { signal }),
    storeBlob: objectMode
      ? (bytes, mime) => Promise.resolve(`data:${mime};base64,${Buffer.from(bytes).toString("base64")}`)
      : tenantImages
        ? (bytes, mime) => {
            const key = snapshotImageKey(job.tenant, job.version_id, bytes)
            pendingImages.set(key, { bytes, mime })
            return Promise.resolve(key.slice(key.lastIndexOf("/") + 1))
          }
        : (bytes, mime) => storeBlobBytes(engine.l0, bytes, mime),
    // Held images are in memory until the commit, so they get the same total bound as inlined ones.
    ...(objectMode || tenantImages ? { maxTotalImageBytes: INLINE_IMAGE_TOTAL_BYTES } : {}),
  }) : { html: styled, imageCount: 0, failedImageCount: 0, bytes: Buffer.byteLength(styled, "utf8") }
  if (objectMode) {
    await runSnapshotToObjectStore(engine, job, runId, capture.id, localized)
    return
  }
  const key = snapshotKey(job.version_id)
  // Compensation is needed only if L0 was actually written, so this is set before the write and is separate from
  // whether an old snapshot existed. An unconditional delete after a lease lost before the write would remove the
  // winning worker's snapshot.
  let written: SnapshotRollback | undefined
  try {
    await commitFencedJob(engine.db, job, async (tx) => {
      if (await entryRetiredForProcessing(tx, job, runId)) return
      // The L0 write happens inside the fence: `commitFencedJob` calls `assertActiveLease` first, which locks the
      // `jobs` row FOR UPDATE and confirms the lease. Outside it, a stale worker could overwrite the winning worker's
      // snapshot whose `content_hash` is already recorded.
      const rollback: SnapshotRollback = {
        previous: engine.l0.has(key)
          ? { bytes: await engine.l0.getBytes(key), meta: await engine.l0.getMeta(key) }
          : undefined,
        images: [],
      }
      written = rollback
      for (const [imageKey, image] of pendingImages) {
        if (engine.l0.byteLength(imageKey) === image.bytes.byteLength) continue
        rollback.images.push(imageKey)
        await engine.l0.put(imageKey, image.bytes, {
          mime: image.mime,
          size: image.bytes.byteLength,
          uploaded_at: new Date().toISOString(),
        })
      }
      await recordArtifacts(tx, [...pendingImages].map(([imageKey, image]) => ({
        tenant: job.tenant,
        entryId: job.entry_id,
        versionId: job.version_id,
        kind: "snapshot" as const,
        boundary: "l0_raw" as const,
        sourceTable: "snapshots" as const,
        sourceId: imageKey,
        contentHash: hashBytes(image.bytes),
        mediaType: image.mime,
        runId,
      })))
      await engine.l0.put(key, localized.html, {
        url: payload.url,
        image_count: localized.imageCount,
        failed_image_count: localized.failedImageCount,
        bytes: localized.bytes,
        captured_at: new Date().toISOString(),
        // Hash of what the reader actually shows. The styled copy may differ in structure from the html used for
        // parsing and must not reuse its hash, or the reader would trust DOM anchors from parse.
        source_hash: hashBytes(html),
      })
      await recordSnapshotStage(tx, {
        tenant: job.tenant,
        entryId: job.entry_id,
        versionId: job.version_id,
        captureId: capture.id,
        snapshotKey: key,
        contentHash: hashBytes(localized.html),
        runId,
      })
    })
  } catch (error) {
    // A rollback cannot undo a file write, so compensate by hand: delete what this run wrote and restore the previous
    // snapshot, keeping the recorded `content_hash` true. Nothing is touched if nothing was written.
    if (written !== undefined) await compensateLocalSnapshot(engine, job, key, written)
    throw error
  }
}

/**
 * Compensates a local snapshot write, touching L0 only after re-checking the fence.
 *
 * Compensation runs after the rollback released the `jobs` row lock, so the lease may have changed hands and a
 * successor may have committed its own snapshot. The row is locked again FOR UPDATE and the lease confirmed;
 * compensation runs under that lock. If the lease is no longer held, or the fence cannot be checked, nothing is touched
 * and the original error propagates.
 */
async function compensateLocalSnapshot(engine: Engine, job: JobRow, key: string, written: SnapshotRollback): Promise<void> {
  try {
    await engine.db.transaction(async (tx) => {
      const owned = await tx.query<{ readonly id: string }>(
        `SELECT id FROM jobs
          WHERE id = $1 AND lease_token = $2 AND status = 'running'
          FOR UPDATE`,
        [job.id, job.leaseToken],
      )
      if (owned.rows[0] === undefined) return
      await engine.l0.delete(key)
      if (written.previous !== undefined) await engine.l0.put(key, written.previous.bytes, written.previous.meta)
      if (written.images.length > 0) {
        // A run of the same version may have registered the same key since (a successor that took over the lease).
        const kept = await tx.query<{ readonly source_id: string }>(
          `SELECT DISTINCT source_id FROM artifacts
            WHERE tenant = $1 AND source_table = 'snapshots' AND source_id = ANY($2::text[])`,
          [job.tenant, written.images],
        )
        const referenced = new Set(kept.rows.map((row) => row.source_id))
        for (const imageKey of written.images) if (!referenced.has(imageKey)) await engine.l0.delete(imageKey)
      }
    })
  } catch (error) {
    log.warn("snapshot.compensation_skipped", { job_id: job.id, version_id: job.version_id }, error)
  }
}

type LocalizedForStore = { readonly html: string; readonly imageCount: number; readonly failedImageCount: number; readonly bytes: number }

/**
 * Write and compensation in object-store mode. The object key derives from this run (see `snapshotObjectId`): it is
 * written before the commit and deleted only if the commit fails.
 */
async function runSnapshotToObjectStore(
  engine: Engine,
  job: JobRow,
  runId: ProcessingRunId,
  captureId: string,
  localized: LocalizedForStore,
): Promise<void> {
  const objects = requireExternalObjects(engine)
  const objectId = snapshotObjectId(job.version_id, runId)
  let written: string | undefined
  try {
    await commitFencedJob(engine.db, job, async (tx) => {
      if (await entryRetiredForProcessing(tx, job, runId)) return
      written = await objects.putObject({
        tenantId: job.tenant,
        objectId,
        body: Buffer.from(localized.html, "utf8"),
        mediaType: "text/html",
      })
      await recordSnapshotStage(tx, {
        tenant: job.tenant,
        entryId: job.entry_id,
        versionId: job.version_id,
        captureId,
        snapshotKey: written,
        contentHash: hashBytes(localized.html),
        runId,
      })
    })
  } catch (error) {
    if (written !== undefined) await compensateObjectSnapshot(engine, job, written)
    throw error
  }
}

/**
 * Compensates an object-store snapshot: deletes the object only after confirming this run did not commit. An exception
 * does not prove a rollback; the COMMIT may have succeeded and its acknowledgment been lost. Same check as
 * `compensateLocalSnapshot`: the `jobs` row is locked and must still be this claim and running. If that cannot be
 * checked, the object is kept.
 */
async function compensateObjectSnapshot(engine: Engine, job: JobRow, objectRef: string): Promise<void> {
  try {
    await engine.db.transaction(async (tx) => {
      const owned = await tx.query<{ readonly id: string }>(
        `SELECT id FROM jobs
          WHERE id = $1 AND lease_token = $2 AND status = 'running'
          FOR UPDATE`,
        [job.id, job.leaseToken],
      )
      if (owned.rows[0] === undefined) return
      await requireExternalObjects(engine).deleteObject({ tenantId: job.tenant, objectRef })
    })
  } catch (error) {
    log.warn("snapshot.compensation_skipped", { job_id: job.id, version_id: job.version_id }, error)
  }
}
