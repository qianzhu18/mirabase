import { EngineError } from "../engine-error.js"
import type { AuthContext } from "../access/auth/index.js"
import type { MetadataScopeGroups } from "../entries/entry-metadata.js"

/**
 * Access by metadata: keys with a metadata scope (`metadata_scope` of `POST /v2/api-keys`, migration 0115).
 *
 * A scope has one group of values per key; groups are combined with AND, values within a group with OR. For a scoped
 * key:
 * - Read: only entries that carry at least one label of every group are readable. The per-entry access SQL reads
 *   `api_keys` itself (`entryLabelScopeSql` in `space-access.ts`). Entries without labels are never visible; unlabeled
 *   does not mean public, or one forgotten label would expose an entry to every key.
 * - Write: a new entry gets the first value of every group (`scopedWriteLabels`). A different value given by the caller
 *   on a scope key is a 403; it is neither rewritten nor allowed into another scope.
 * - Routes: only the allowlist below. Each route there is checked per entry and has a test proving that entries outside
 *   the scope are invisible (`developer-api/key-metadata-scope.test.ts` reconciles the list with the runtime route
 *   table). Path-based operations (tree, change feed, branches, snapshots, export) use a different check that has no
 *   metadata part yet, so they are all 403. Add a test before allowing another route.
 *
 * The hard boundary per end user in a multi-tenant integration is still one Space per user (`external_id`); metadata is
 * a finer layer inside a Space.
 */
export const METADATA_SCOPE_ROUTES: readonly string[] = [
  "GET /mcp",
  "POST /mcp",
  "GET /v2/whoami",
  "GET /v2/limits",
  "GET /v2/openapi.yaml",
  "GET /v2/spaces",
  "GET /v2/spaces/:space_id",
  "GET /v2/entries",
  "GET /v2/entries/:entry_id",
  "GET /v2/entries/:entry_id/content",
  // The File Card: the Entry, its memories (the `GET /v2/memories` read) and every related Entry are read per entry.
  "GET /v2/entries/:entry_id/card",
  // The knowledge layer: every count, name and text passes the
  // per-entry predicate, which carries the scope, before it is aggregated (`knowledge-view.ts`). INDEX.md stays closed:
  // it is read through `files`.
  "GET /v2/spaces/:space_id/knowledge",
  "GET /v2/spaces/:space_id/knowledge/items",
  "GET /v2/knowledge/items/:item_id",
  // Entities: reached only through facts that passed the same per-entry predicate (`knowledge-entities.ts`).
  "GET /v2/spaces/:space_id/knowledge/entities",
  "GET /v2/knowledge/entities/:entity_id",
  "POST /v2/spaces/:space_id/knowledge/tables/:entry_id/aggregate",
  "GET /v2/entries/:entry_id/processing",
  // Processing status by version: visibility follows the entry read check, and versions outside the metadata scope are
  // not_found.
  "GET /v2/versions/:version_id/status",
  "POST /v2/versions/batch-status",
  "GET /v2/jobs/:job_id",
  "GET /v2/memories",
  "GET /v2/memories/:memory_id",
  "POST /v2/retrieval/search",
  "POST /v2/retrieval/context",
  "POST /v2/retrieval/context/:pack_id/feedback",
  "POST /v2/retrieval/answer",
  "POST /v2/spaces/:space_id/ingest",
]

const ROUTE_PATTERNS: readonly RegExp[] = METADATA_SCOPE_ROUTES.map((route) =>
  new RegExp(`^${route.replaceAll(/:[a-z_]+/gu, "[^/]+")}$`, "u"))

/** Returns the metadata scope of the key, or `undefined` when there is none or the caller is not a key. */
export function keyMetadataScope(auth: AuthContext): MetadataScopeGroups | undefined {
  return auth.api_key?.metadata_scope
}

/**
 * Rejects a scoped key on a route outside the allowlist with 403. Mounted in the developer API middleware before the
 * routes, so new routes are denied by default.
 * Hono dispatches `HEAD` as `GET`, so it is treated as `GET` here too.
 */
export function assertMetadataScopeRoute(auth: AuthContext, method: string, path: string): void {
  if (keyMetadataScope(auth) === undefined) return
  const request = `${method === "HEAD" ? "GET" : method} ${path}`
  if (ROUTE_PATTERNS.some((pattern) => pattern.test(request))) return
  throw new EngineError(
    "scoped_key_route_unavailable", 403,
    // Says which reads work.
    "This API key is limited to a metadata scope: it can read Entries by id (GET /v2/entries/{entry_id}), search, build context, answer and ingest, but not use path-based routes such as files?path=, tree, changes, branches, snapshots or export. Use a key without metadata_scope for this operation",
  )
}

/**
 * Returns the labels an entry written by a scoped key must carry: the caller's labels plus the first value of every
 * group. A value the caller gives on a scope key must be exactly that value, otherwise 403: with another value the key
 * could not read the content back, or it would land in another scope.
 * Without a scope the same array is returned, so call sites need no branch.
 */
export function scopedWriteLabels(auth: AuthContext, labels: readonly string[]): readonly string[] {
  const scope = keyMetadataScope(auth)
  if (scope === undefined) return labels
  const stamped = new Set(labels)
  for (const group of scope) {
    const primary = group[0]
    if (primary === undefined) continue
    const key = primary.slice(0, primary.indexOf("=") + 1)
    const given = labels.filter((label) => label.startsWith(key))
    if (given.some((label) => label !== primary)) {
      throw new EngineError(
        "outside_metadata_scope", 403,
        `This API key writes ${key.slice(0, -1)} as its own scope value; leave that metadata key out or send the same value`,
        `metadata.${key.slice(0, -1)}`,
      )
    }
    stamped.add(primary)
  }
  return [...stamped].sort()
}
