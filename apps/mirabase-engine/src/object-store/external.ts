import type { ExternalObjectStore } from "../entries/external-objects.js"
import { TenantIdSchema } from "../access/auth/model.js"
import { isObjectStoreAvailable } from "./factory.js"
import type { ObjectStore } from "./port.js"

/**
 * Narrows the cloud `ObjectStore` to the engine-side `ExternalObjectStore`.
 *
 * Dependency direction: `cloud-api` depends on core, never the reverse. The core interface takes a plain `string`
 * tenant and the branded type is parsed here (`TenantIdSchema.parse`). The tenant comes from the job row
 * (`jobs.tenant`); an invalid one means the row is corrupt, and throwing beats querying the store with a bogus tenant.
 *
 * Capability narrowing: the handle has no `initiateUpload`. Signing presigned URLs belongs to the request path, and a
 * background job must not be able to sign a writable URL. `putObject` is safe here: it takes bytes and hands out no
 * capability (see `external-objects.ts`).
 *
 * Returns `undefined` when no store is configured, not a handle that throws. The engine tests `engine.objects ===
 * undefined` (the startup gate in `createEngine`, the 503 in `requireExternalObjects`). Wrapping
 * `UnavailableObjectStore` in a non-empty handle would claim it is configured: the startup gate would never fire and
 * the first real call would surface as a 500 instead of a 503 that says what is missing.
 */
export function asExternalObjectStore(store: ObjectStore): ExternalObjectStore | undefined {
  if (!isObjectStoreAvailable(store)) return undefined
  return {
    // Forward the read limit to the store; without it an oversized original is downloaded and buffered in full before
    // it is rejected.
    readObject: async (input) =>
      store.readObject({
        tenantId: TenantIdSchema.parse(input.tenantId),
        objectRef: input.objectRef,
        ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
      }),
    streamObject: (input) => store.streamObject({
      tenantId: TenantIdSchema.parse(input.tenantId),
      objectRef: input.objectRef,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.range === undefined ? {} : { range: input.range }),
    }),
    putObject: async (input) =>
      store.putObject({
        tenantId: TenantIdSchema.parse(input.tenantId),
        objectId: input.objectId,
        body: input.body,
        mediaType: input.mediaType,
      }),
    objectRefFor: (input) =>
      store.objectRefFor({ tenantId: TenantIdSchema.parse(input.tenantId), objectId: input.objectId }),
    deleteObject: async (input) =>
      store.deleteUpload({
        tenantId: TenantIdSchema.parse(input.tenantId), objectRef: input.objectRef,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }),
    openServerWriter: (input) => store.openServerObjectWriter({
      tenantId: TenantIdSchema.parse(input.tenantId), objectId: input.objectId, mediaType: input.mediaType,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }),
    abortServerWriter: (input) => store.abortServerObject({
      tenantId: TenantIdSchema.parse(input.tenantId), objectRef: input.objectRef, uploadId: input.uploadId,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }),
  }
}
