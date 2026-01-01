import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { requireExternalObjects } from "./external-objects.js"

/**
 * Where the original of a capture is stored. `captures` has two columns for this and a CHECK guarantees exactly one is
 * non-null (migration 0030); this type carries the same invariant.
 *
 * `l0` is the local immutable L0 layer (`l0.ts`). `object` is an opaque reference into the external object store.
 */
export type CaptureOrigin =
  | { readonly location: "l0"; readonly l0Path: string }
  | { readonly location: "object"; readonly objectRef: string }

export type CaptureOriginRow = {
  readonly l0_path: string | null
  readonly object_ref: string | null
}

/**
 * Reads the original's location from a row. Both columns set or both null means corrupt data, so it throws instead of
 * picking one: a wrong pick would read or delete a different original.
 */
export function captureOriginOf(row: CaptureOriginRow): CaptureOrigin {
  if (row.object_ref !== null && row.l0_path === null) {
    return { location: "object", objectRef: row.object_ref }
  }
  if (row.l0_path !== null && row.object_ref === null) {
    return { location: "l0", l0Path: row.l0_path }
  }
  throw new EngineError("internal_error", 500, "capture must have exactly one origin (l0_path xor object_ref)")
}

/**
 * Fetches the original's bytes. The tenant is passed explicitly: in a worker it must come from the job row, because
 * `engine.tenant` in a multi-tenant process may be another tenant's scope (see ingest/job-row.ts).
 */
export async function readCaptureBytes(
  engine: Engine,
  tenant: string,
  origin: CaptureOrigin,
  maxBytes?: number,
): Promise<Uint8Array> {
  if (origin.location === "l0") return engine.l0.getBytes(origin.l0Path, maxBytes)
  return requireExternalObjects(engine).readObject({
    tenantId: tenant,
    objectRef: origin.objectRef,
    ...(maxBytes === undefined ? {} : { maxBytes }),
  })
}
