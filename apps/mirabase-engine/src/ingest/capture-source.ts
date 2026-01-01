import { captureOriginOf, readCaptureBytes, type CaptureOrigin } from "../entries/capture-origin.js"
import type { Engine } from "../engine.js"

// Parse and snapshot both locate the original by version and must do it the same way: through `captureOriginOf`, which
// covers both local L0 and the external object store (the CHECK in migration 0030). Reading `l0_path` directly makes an
// external original silently look missing.

export type LoadedCapture = {
  readonly id: string
  readonly kind: string
  readonly origin: CaptureOrigin
  readonly meta: Record<string, unknown>
  /**
   * Version-level facts recorded at write time (`versionMetadataProvenance` in `entry-create.ts`). The parse stage
   * reads the caller-declared title from here; it is stored nowhere else (`captureText` returns only the text). See
   * `resolveDocumentTitle` in `stage-parse.ts`.
   */
  readonly provenance: Record<string, unknown>
}

export async function loadCapture(
  engine: Engine,
  versionId: string,
): Promise<LoadedCapture | undefined> {
  const result = await engine.db.query<{
    readonly id: string
    readonly kind: string
    readonly l0_path: string | null
    readonly object_ref: string | null
    readonly meta: Record<string, unknown> | null
    readonly provenance: Record<string, unknown> | null
  }>(
    "SELECT id, kind, l0_path, object_ref, meta, provenance FROM captures WHERE version_id = $1",
    [versionId],
  )
  const row = result.rows[0]
  if (row === undefined) return undefined
  return {
    id: row.id,
    kind: row.kind,
    origin: captureOriginOf(row),
    meta: row.meta ?? {},
    provenance: row.provenance ?? {},
  }
}

/**
 * Returns the text of the four capture kinds the engine writes itself (content / url / record / event).
 *
 * Do not assume it is local: with `MIRABASE_CAPTURE_ORIGIN_STORE=object` the text may be in the object store, and one
 * database can hold both, since rows written before the switch still use `l0_path`. The location is always read from
 * the row through `captureOriginOf`, never inferred from the kind.
 *
 * The tenant is passed explicitly: on the worker it can only come from the job row (see `capture-origin.ts`).
 */
export async function captureText(
  engine: Engine,
  tenant: string,
  capture: LoadedCapture,
): Promise<string> {
  const bytes = await readCaptureBytes(engine, tenant, capture.origin)
  return Buffer.from(bytes).toString("utf8")
}
