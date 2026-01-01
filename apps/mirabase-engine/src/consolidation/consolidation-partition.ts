import { createHash } from "node:crypto"

const DEFAULT_COLLECTION_PARTITION = "default" as const

/** Stable, collision-free cache/prompt partition for an optional collection id. */
export function consolidationPartition(collectionId: string | undefined): string {
  return collectionId === undefined
    ? DEFAULT_COLLECTION_PARTITION
    : `collection:${encodeURIComponent(collectionId)}`
}

/**
 * The partition of the consolidation caches in `meta` (day fingerprint, guard and leaf replies): the tenant and the
 * collection partition. `meta` has no tenant column and no row-level security, and the collection partition alone is
 * `default` for every tenant, so without the tenant one tenant's run overwrote another's fingerprints and cleared its
 * leaf replies, and tenant deletion could not find the rows. The partition is URI-encoded and the marker is hex, so
 * neither contains a raw `@` or `:`: the key stays unambiguous and `consolidationCacheTenantMarker` finds every key of
 * one tenant.
 *
 * Only the cache keys use it: model-generated fact ids keep `consolidationPartition` (`consolidationFactId`), so the
 * facts already written keep their identity.
 */
export function consolidationCacheScope(tenant: string, partition: string): string {
  return `${partition}${consolidationCacheTenantMarker(tenant)}`
}

/**
 * The part of a `meta` cache key that names the tenant: `@` and a digest of the tenant id, always followed by `:`. A
 * digest rather than the id, so the keys do not spell out tenant ids (the briefing keys never did).
 */
export function consolidationCacheTenantMarker(tenant: string): string {
  return `@${createHash("sha256").update(`meta-cache-tenant\0${tenant}`).digest("hex").slice(0, 16)}`
}

/** Namespace only model-generated consolidation facts; direct fact-write IDs remain unchanged. */
export function consolidationFactId(partition: string, factId: string): string {
  const namespace = createHash("sha256").update(partition).digest("hex").slice(0, 16)
  return `consolidation:${namespace}:${factId}`
}
