import type { Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import { consolidationCacheTenantMarker } from "../consolidation/consolidation-partition.js"
import { DISTILL_WINDOW_REPLIES_PREFIX } from "../consolidation/entry-distillation.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { requireExternalObjects } from "../entries/external-objects.js"
import { HostedBuildRequiredError } from "../hosted-seam/ports.js"
import { SUMMARY_META_PREFIX } from "../ingest/stage-summarize.js"
import { snapshotObjectId, snapshotUsesObjectStore } from "../ingest/stage-snapshot.js"
import { clearTenantProjections } from "../lifecycle/projection-cleanup.js"
import { schemaBuild } from "../migrations/registry.js"

import {
  cleanupTenantContentBlobClaim,
  stageTenantContentBlobCleanup,
  type TenantContentCleanupClaim,
} from "../entries/content-storage.js"

export type TenantDeletionSummary = {
  readonly purgedEntries: number
  readonly alreadyTombstoned: number
  readonly removedPrincipals: number
  readonly removedIdentities: number
}

type CleanupRow = {
  readonly kind: "object" | "l0" | "projection" | "multipart"
  readonly locator: string
}

export type TenantExternalCleanupClaim =
  | ({ readonly source: "host" } & TenantContentCleanupClaim)
  | ({ readonly source: "tenant" } & CleanupRow)

export type TenantExternalCleanupFailure = {
  readonly code: string
  readonly projectionError?: EngineError
}

const SUCCESS_RESIDUE_EXCLUSIONS = new Set([
  "tenant_lifecycle_state",
  "tenant_lifecycle_receipts",
])

const INCOMPLETE_RESIDUE_EXCLUSIONS = new Set([
  ...SUCCESS_RESIDUE_EXCLUSIONS,
  "host_content_blob_cleanup_outbox",
  "tenant_deletion_cleanup_outbox",
])

/**
 * Prepaid-token and usage-control tables of the hosted build (`schemaBuild().tenantPurge`; none in the open build, read at each use). With
 * `MIRABASE_DEVELOPER_BILLING` off they are empty and tenant deletion sends not one statement about them, exactly as
 * before they existed; with it on, the ledger's own routine archives the ledger and removes it, the two usage roll-ups
 * go with it, and the rest are swept and checked like any other tenant table.
 */
const billingTables = (): ReadonlySet<string> => new Set<string>(schemaBuild().tenantPurge.prepaidTables)

/** Removed by the ledger's teardown routine, not by the sweep: the runtime role cannot delete from them. */
const billingRoutineTables = (): ReadonlySet<string> => new Set<string>(schemaBuild().tenantPurge.prepaidRoutineTables)

/*
 * MCP OAuth tables of the hosted build are swept and checked like any other tenant table wherever they exist, whatever
 * `MIRABASE_MCP_OAUTH` says now: grants and clients left from a time it was on (or written by another role) must go with
 * the tenant. Builds without them never list them (`directTenantTables` reads the catalogue).
 */

export type TenantPurgeOptions = { readonly billing: boolean }

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`
}

/** Catalog-derived census: every current/future direct tenant table participates automatically. */
async function directTenantTables(tx: Transaction): Promise<readonly string[]> {
  const result = await tx.query<{ readonly table_name: string }>(
    `SELECT table_name
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_name = 'tenant'
      ORDER BY table_name`,
  )
  return result.rows.map((row) => row.table_name)
}

export async function loadOrCreateTenantDeletionSummary(
  tx: Transaction,
  tenantId: string,
): Promise<TenantDeletionSummary> {
  const current = await tx.query<{ readonly deletion_summary: TenantDeletionSummary | null }>(
    "SELECT deletion_summary FROM tenant_lifecycle_state WHERE tenant = $1 FOR UPDATE",
    [tenantId],
  )
  const stored = current.rows[0]?.deletion_summary
  if (stored !== null && stored !== undefined) return stored

  const entries = await tx.query<{ readonly deleted: boolean }>(
    "SELECT deleted FROM entries WHERE tenant = $1",
    [tenantId],
  )
  const principals = await tx.query<{ readonly count: string }>(
    "SELECT count(*)::text AS count FROM principals WHERE tenant = $1",
    [tenantId],
  )
  const identities = await tx.query<{ readonly count: string }>(
    `SELECT count(*)::text AS count
       FROM principal_identities identity
       JOIN principals principal ON principal.id = identity.principal_id
      WHERE principal.tenant = $1`,
    [tenantId],
  )
  const summary: TenantDeletionSummary = {
    purgedEntries: entries.rows.filter((row) => !row.deleted).length,
    alreadyTombstoned: entries.rows.filter((row) => row.deleted).length,
    removedPrincipals: Number(principals.rows[0]?.count ?? 0),
    removedIdentities: Number(identities.rows[0]?.count ?? 0),
  }
  await tx.query(
    `UPDATE tenant_lifecycle_state
        SET deletion_summary = $2::jsonb, updated_at = now()
      WHERE tenant = $1 AND deletion_summary IS NULL`,
    [tenantId, JSON.stringify(summary)],
  )
  return summary
}

/** Move every known provider/L0 locator to an owner-independent durable cleanup queue. */
export async function stageTenantExternalCleanup(
  tx: Transaction,
  tenantId: string,
  engine: Engine,
): Promise<void> {
  await stageTenantContentBlobCleanup(tx, tenantId)
  // In object store mode web snapshots are objects: `artifacts(source_table='snapshots').source_id` is an object
  // reference, not an L0 file. Snapshot keys derived from processing runs (written but never registered) are included
  // as well, as in entry purge (`lifecycle/release-objects.ts`), so no snapshot object remains after deletion.
  const snapshotKind = snapshotUsesObjectStore(engine) ? "object" : "l0"
  if (snapshotKind === "object") {
    const objects = requireExternalObjects(engine)
    const refFor = objects.objectRefFor?.bind(objects)
    const runs = await tx.query<{ readonly id: string; readonly version_id: string }>(
      `SELECT id, version_id FROM processing_runs
        WHERE tenant = $1 AND operation = 'snapshot'
        ORDER BY id`,
      [tenantId],
    )
    const derived = refFor === undefined
      ? []
      : runs.rows.map((run) => refFor({ tenantId, objectId: snapshotObjectId(run.version_id, run.id) }))
    if (derived.length > 0) {
      await tx.query(
        `INSERT INTO tenant_deletion_cleanup_outbox (tenant, kind, locator)
         SELECT $1, 'object', locator FROM unnest($2::text[]) AS derived(locator)
         ON CONFLICT (tenant, kind, locator) DO NOTHING`,
        [tenantId, derived],
      )
    }
  }
  await tx.query(
    `INSERT INTO tenant_deletion_cleanup_outbox (tenant, kind, locator)
     SELECT $1, cleanup.kind, cleanup.locator
       FROM (
         SELECT 'object'::text AS kind, object_ref AS locator
           FROM captures capture
           JOIN versions version ON version.id = capture.version_id
           JOIN entries entry ON entry.id = version.entry_id
          WHERE entry.tenant = $1 AND capture.object_ref IS NOT NULL
         UNION
         SELECT 'l0', capture.l0_path
           FROM captures capture
           JOIN versions version ON version.id = capture.version_id
           JOIN entries entry ON entry.id = version.entry_id
          WHERE entry.tenant = $1 AND capture.l0_path IS NOT NULL
         UNION
         SELECT 'object', object_ref FROM upload_ledger
          WHERE tenant = $1 AND object_ref IS NOT NULL
         UNION
         SELECT 'object', object_ref FROM branch_nodes
          WHERE tenant = $1 AND object_ref IS NOT NULL
         UNION
         SELECT 'l0', l0_path FROM branch_nodes
          WHERE tenant = $1 AND l0_path IS NOT NULL
         UNION
         SELECT 'object', object_ref FROM branch_checkpoint_nodes
          WHERE tenant = $1 AND object_ref IS NOT NULL
         UNION
         SELECT 'l0', l0_path FROM branch_checkpoint_nodes
          WHERE tenant = $1 AND l0_path IS NOT NULL
         UNION
         SELECT 'object', object_ref FROM branch_objects
          WHERE tenant = $1 AND object_ref IS NOT NULL
         UNION
         SELECT 'l0', l0_path FROM branch_objects
          WHERE tenant = $1 AND l0_path IS NOT NULL
         UNION
         SELECT 'object', object_ref FROM branch_released_blobs
          WHERE tenant = $1 AND object_ref IS NOT NULL
         UNION
         SELECT 'l0', l0_path FROM branch_released_blobs
          WHERE tenant = $1 AND l0_path IS NOT NULL
         UNION
         SELECT 'object', artifact_object_ref FROM tree_jobs
          WHERE tenant = $1 AND artifact_object_ref IS NOT NULL
         UNION
         SELECT 'multipart', cursor FROM tree_jobs
          WHERE tenant = $1 AND kind = 'export' AND cursor IS NOT NULL
         UNION
         SELECT 'object', object_ref FROM space_publication_blobs
          WHERE tenant = $1 AND object_ref IS NOT NULL
         UNION
         SELECT 'l0', l0_path FROM space_publication_blobs
          WHERE tenant = $1 AND l0_path IS NOT NULL
         UNION
         SELECT 'l0', candidate.l0_path
           FROM purge_blob_candidates candidate
           JOIN lifecycle_purges purge ON purge.id = candidate.purge_id
          WHERE purge.tenant = $1
         UNION
         SELECT $2::text, artifact.source_id
           FROM artifacts artifact
          WHERE artifact.tenant = $1
            AND artifact.source_table = 'snapshots'
         UNION
         SELECT 'projection', 'tenant'
       ) AS cleanup
      WHERE cleanup.locator IS NOT NULL
     ON CONFLICT (tenant, kind, locator) DO NOTHING`,
    [tenantId, snapshotKind],
  )
}

/**
 * Remove the complete relational tenant graph. The explicit prefix is FK/immutability ordering;
 * the catalog sweep then makes new direct tenant tables fail closed instead of escaping teardown.
 */
export async function purgeTenantRelationalRows(
  tx: Transaction,
  tenantId: string,
  options: TenantPurgeOptions = { billing: false },
): Promise<void> {
  await tx.query("SET CONSTRAINTS ALL DEFERRED")
  const entryIds = await tx.query<{ readonly id: string }>(
    "SELECT id FROM entries WHERE tenant = $1",
    [tenantId],
  )
  for (const entry of entryIds.rows) {
    await tx.query(
      `DELETE FROM meta
        WHERE key = 'understood:' || $1
           OR key = $2 || $1
           OR key = $3 || $1
           OR (key LIKE 'classified:v%' AND right(key, char_length($1) + 1) = ':' || $1)`,
      // Summary fingerprints are hashes of the text and per-window distillation replies are derived text; both can
      // remain after a job exhausts its retries. `meta` has no tenant column, so they are removed per entry here; once
      // the entry row is gone they can no longer be located.
      [entry.id, SUMMARY_META_PREFIX, DISTILL_WINDOW_REPLIES_PREFIX],
    )
  }
  // Consolidation fingerprints, guards and leaf replies (model output) and briefing insights are keyed by day, not by
  // entry; their keys carry a digest of the tenant (`consolidationCacheScope`, `briefingCachePartition`).
  await tx.query(
    `DELETE FROM meta
      WHERE (strpos(key, 'consolidate:') = 1 OR strpos(key, 'consolidate-guard:') = 1
             OR strpos(key, 'consolidate-leaf:') = 1 OR strpos(key, 'briefing:') = 1)
        AND strpos(key, $1) > 0`,
    [`${consolidationCacheTenantMarker(tenantId)}:`],
  )

  await tx.query(
    `DELETE FROM cutover_ledger
      WHERE chunk_drift_snapshot_id IN (
              SELECT id FROM search_projection_drift_snapshots WHERE tenant = $1
            )
         OR centroid_drift_snapshot_id IN (
              SELECT id FROM search_projection_drift_snapshots WHERE tenant = $1
            )`,
    [tenantId],
  )

  // Derived rows first: several have restrictive FKs and three have append-only triggers whose
  // migration-0051 teardown exception is deliberately narrower than ordinary Entry purge.
  await tx.query(
    `DELETE FROM artifact_derivations derivation
      USING processing_runs run
      WHERE derivation.run_id = run.id AND run.tenant = $1`,
    [tenantId],
  )
  await tx.query(
    `DELETE FROM artifact_invalidations invalidation
      USING artifacts artifact
      WHERE invalidation.artifact_id = artifact.id AND artifact.tenant = $1`,
    [tenantId],
  )
  await tx.query(
    `DELETE FROM processing_dependencies dependency
      USING artifacts artifact
      WHERE dependency.artifact_id = artifact.id AND artifact.tenant = $1`,
    [tenantId],
  )
  await tx.query(
    `DELETE FROM embeddings embedding
      USING chunks chunk, entries entry
      WHERE embedding.chunk_id = chunk.id AND chunk.entry_id = entry.id AND entry.tenant = $1`,
    [tenantId],
  )
  for (const table of ["captures", "documents"] as const) {
    await tx.query(
      `DELETE FROM ${table} child
        USING versions version, entries entry
        WHERE child.version_id = version.id AND version.entry_id = entry.id AND entry.tenant = $1`,
      [tenantId],
    )
  }
  for (const table of ["chunks", "doc_embeddings"] as const) {
    await tx.query(
      `DELETE FROM ${table} child
        USING entries entry
        WHERE child.entry_id = entry.id AND entry.tenant = $1`,
      [tenantId],
    )
  }
  await tx.query(
    `DELETE FROM job_runs run USING jobs job
      WHERE run.job_id = job.id AND job.tenant = $1`,
    [tenantId],
  )
  await tx.query(
    `DELETE FROM reprocess_jobs bridge USING jobs job
      WHERE bridge.job_id = job.id AND job.tenant = $1`,
    [tenantId],
  )
  await tx.query(
    `DELETE FROM purge_blob_candidates candidate USING lifecycle_purges purge
      WHERE candidate.purge_id = purge.id AND purge.tenant = $1`,
    [tenantId],
  )
  await tx.query(
    `DELETE FROM purged_derivation_hashes hash USING lifecycle_purges purge
      WHERE hash.purge_id = purge.id AND purge.tenant = $1`,
    [tenantId],
  )

  // Publication snapshots and publications form a deferred FK cycle. Child-first plus deferred
  // validation lets the whole tenant set disappear atomically without dropping either constraint.
  await tx.query("DELETE FROM space_publication_blobs WHERE tenant = $1", [tenantId])
  await tx.query("DELETE FROM space_publication_snapshots WHERE tenant = $1", [tenantId])
  await tx.query("DELETE FROM space_publications WHERE tenant = $1", [tenantId])
  await tx.query(
    `DELETE FROM principal_identities identity USING principals principal
      WHERE identity.principal_id = principal.id AND principal.tenant = $1`,
    [tenantId],
  )

  const orderedDirectTables = [
    // Pending memories require a live candidate FK; retire the companion before candidates.
    "account_memory_items",
    "space_lifecycle_receipts",
    "space_forks",
    "space_acl",
    "claim_evidence",
    "claim_links",
    "resolution_assertions",
    "entity_mentions",
    "episode_relation_embeddings",
    "episode_relations",
    "fact_embeddings",
    "task_states",
    "claims",
    "observations",
    "canonical_entities",
    "facts",
    "memory_candidates",
    "upload_ledger",
    "reprocess_requests",
    "processing_cache",
    "artifacts",
    "processing_runs",
    "jobs",
    "lifecycle_purges",
    "import_items",
    "import_identities",
    "import_runs",
    "tier_review_events",
    "tier_reviews",
    "structured_rows",
    "entry_folders",
    "entry_user_tags",
    "reading_states",
    "search_projection_outbox",
    "versions",
    "entries",
    // Lexical side-table markers and Space sequence numbers (migration 0128) can be deleted only after the chunks and
    // entries are gone: the restrictive delete policy on the table admits only rows of a tenant with no entries left.
    // Sequence numbers come from an identity column and are never reissued.
    "chunk_lexeme_removals",
    "chunk_lexeme_spaces",
    "structured_lists",
    "folders",
    "user_tags",
    "sources",
    "collections",
    "principals",
  ] as const
  for (const table of orderedDirectTables) {
    if (table === "versions") {
      await tx.query(
        `DELETE FROM versions version USING entries entry
          WHERE version.entry_id = entry.id AND entry.tenant = $1`,
        [tenantId],
      )
    } else {
      await tx.query(`DELETE FROM ${table} WHERE tenant = $1`, [tenantId])
    }
  }

  // These projection/lifecycle/semantic rows have no restrictive FK ordering after Entry removal.
  // Sweep every remaining direct tenant table discovered from the live catalog. The cleanup queues,
  // success-only receipts and lifecycle state are the only deliberate phase state.
  const excluded = new Set([
    "host_content_blob_cleanup_outbox",
    "tenant_deletion_cleanup_outbox",
    "tenant_lifecycle_receipts",
    "tenant_lifecycle_state",
  ])
  // Prepaid tokens: the runtime role cannot write the ledger and its lots; the ledger's own routine archives every row
  // outside the tenant and removes them. Off: nothing about billing at all.
  if (options.billing) {
    const teardown = schemaBuild().tenantPurge.prepaidTeardownSql
    if (teardown === undefined) throw new HostedBuildRequiredError("prepaid tokens (MIRABASE_DEVELOPER_BILLING)")
    await tx.query(teardown, [tenantId])
  }
  for (const table of await directTenantTables(tx)) {
    if (excluded.has(table) || billingRoutineTables().has(table)) continue
    if (!options.billing && billingTables().has(table)) continue
    await tx.query(`DELETE FROM ${quoteIdentifier(table)} WHERE tenant = $1`, [tenantId])
  }
  await tx.query("DELETE FROM tenant_lifecycle_receipts WHERE tenant = $1", [tenantId])
}

/**
 * Tables whose row count grows with requests rather than with content: the model-call ledger, usage and request logs,
 * audit events. On a busy account they are the bulk of the rows, and deleting them inside the one purge transaction is
 * what runs into the statement timeout.
 *
 * They are safe to delete ahead of the atomic purge once the tenant is durably `deleting`: none of them holds an
 * external locator (so `stageTenantExternalCleanup` does not read them), nothing references them by foreign key, and
 * the decision to delete is already irreversible. Content tables are not on this list: their order matters and the
 * locators must be staged first.
 */
export const TENANT_LEDGER_TABLES = [
  "provider_call_events", "llm_usage_events", "request_usage_hourly", "api_request_logs", "access_events",
] as const

/**
 * Delete up to `limit` ledger rows of a tenant that is already `deleting`, from the first table that still has any.
 * One short statement; the caller loops, one transaction per call, until it returns 0. The caller holds the teardown
 * GUC (`beginTenantDeletion`), which is what lets these rows through the write fence.
 */
export async function purgeTenantLedgerBatch(tx: Transaction, tenantId: string, limit: number): Promise<number> {
  const present = new Set(await directTenantTables(tx))
  for (const table of TENANT_LEDGER_TABLES) {
    if (!present.has(table)) continue
    const name = quoteIdentifier(table)
    const deleted = await tx.query<{ readonly n: number }>(
      `WITH doomed AS (SELECT ctid FROM ${name} WHERE tenant = $1 LIMIT $2),
            gone AS (DELETE FROM ${name} AS target USING doomed WHERE target.ctid = doomed.ctid RETURNING 1)
       SELECT count(*)::int AS n FROM gone`,
      [tenantId, limit],
    )
    const count = deleted.rows[0]?.n ?? 0
    if (count > 0) return count
  }
  return 0
}

/** A newly acquired command owner may immediately retire row claims left by the prior dead owner. */
export async function resetTenantExternalCleanupClaims(
  tx: Transaction,
  tenantId: string,
  ownerToken: string,
): Promise<void> {
  await tx.query(
    `UPDATE host_content_blob_cleanup_outbox
        SET claim_token = NULL, claim_expires_at = NULL, updated_at = now()
      WHERE tenant = $1 AND claim_token IS DISTINCT FROM $2
        AND (
          claim_expires_at <= clock_timestamp()
          OR claim_token NOT LIKE 'blob-cleanup:%'
        )`,
    [tenantId, ownerToken],
  )
  await tx.query(
    `UPDATE tenant_deletion_cleanup_outbox
        SET claim_token = NULL, claim_expires_at = NULL, updated_at = now()
      WHERE tenant = $1 AND claim_token IS DISTINCT FROM $2`,
    [tenantId, ownerToken],
  )
}

/** Claim one durable locator in a short transaction; provider work happens after it commits. */
export async function claimTenantExternalCleanup(
  tx: Transaction,
  tenantId: string,
  ownerToken: string,
  leaseSeconds: number,
): Promise<TenantExternalCleanupClaim | undefined> {
  const host = await tx.query<TenantContentCleanupClaim>(
    `WITH candidate AS (
       SELECT tenant, generation_id
         FROM host_content_blob_cleanup_outbox
        WHERE tenant = $1 AND processed_at IS NULL
          AND (claim_token IS NULL OR claim_token = $2 OR claim_expires_at <= clock_timestamp())
        ORDER BY created_at, space_id, ref, generation_id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE host_content_blob_cleanup_outbox AS cleanup
        SET claim_token = $2,
            claim_expires_at = clock_timestamp() + make_interval(secs => $3::int),
            updated_at = now()
       FROM candidate
      WHERE cleanup.tenant = candidate.tenant
        AND cleanup.generation_id = candidate.generation_id
     RETURNING cleanup.tenant, cleanup.generation_id, cleanup.space_id, cleanup.ref,
               cleanup.local_key, cleanup.object_ref, cleanup.meta_object_ref`,
    [tenantId, ownerToken, leaseSeconds],
  )
  if (host.rows[0] !== undefined) return { source: "host", ...host.rows[0] }

  const tenant = await tx.query<CleanupRow>(
    `WITH candidate AS (
       SELECT tenant, kind, locator
         FROM tenant_deletion_cleanup_outbox
        WHERE tenant = $1
          AND (claim_token IS NULL OR claim_token = $2 OR claim_expires_at <= clock_timestamp())
        ORDER BY created_at, kind, locator
        LIMIT 1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE tenant_deletion_cleanup_outbox AS cleanup
        SET claim_token = $2,
            claim_expires_at = clock_timestamp() + make_interval(secs => $3::int),
            updated_at = now()
       FROM candidate
      WHERE cleanup.tenant = candidate.tenant
        AND cleanup.kind = candidate.kind
        AND cleanup.locator = candidate.locator
     RETURNING cleanup.kind, cleanup.locator`,
    [tenantId, ownerToken, leaseSeconds],
  )
  return tenant.rows[0] === undefined ? undefined : { source: "tenant", ...tenant.rows[0] }
}

async function globalL0LocatorIsReferenced(engine: Engine, locator: string): Promise<boolean> {
  if (!locator.startsWith("files/")) return false
  const referenced = await runAcrossAllTenants("tenant-delete-global-l0-reference-check", () =>
    engine.db.query<{ readonly referenced: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM captures WHERE l0_path = $1
         UNION ALL
         SELECT 1 FROM artifacts
          WHERE source_table = 'snapshots' AND source_id = $1
       ) AS referenced`,
      [locator],
    ))
  return referenced.rows[0]?.referenced === true
}

/**
 * The locator is the serialized export cursor (`ExportCursorSchema` in `tree-jobs/export-store.ts`, not imported
 * because `runtime/` does not depend on `cloud-api/`). After the abort a late merge cannot produce an object, and an
 * already merged object is deleted too. A malformed locator was not written by this code and is left in the queue as an
 * error.
 */
async function abortExportUpload(engine: Engine, tenantId: string, locator: string): Promise<void> {
  const cursor = JSON.parse(locator) as { readonly upload?: { readonly object_ref?: unknown; readonly upload_id?: unknown } }
  const objectRef = cursor.upload?.object_ref
  const uploadId = cursor.upload?.upload_id
  if (typeof objectRef !== "string" || typeof uploadId !== "string") throw new Error("malformed export upload locator")
  await requireExternalObjects(engine).abortServerWriter?.({ tenantId, objectRef, uploadId })
}

/** Run the claimed provider action without any open database transaction. */
export async function performTenantExternalCleanup(
  engine: Engine,
  tenantId: string,
  claim: TenantExternalCleanupClaim,
): Promise<TenantExternalCleanupFailure | undefined> {
  if (claim.source === "host") {
    const failure = await cleanupTenantContentBlobClaim(engine, claim)
    return failure === undefined ? undefined : { code: failure.code }
  }
  try {
    if (claim.kind === "object") {
      await requireExternalObjects(engine).deleteObject({ tenantId, objectRef: claim.locator })
    } else if (claim.kind === "l0") {
      if (!await globalL0LocatorIsReferenced(engine, claim.locator)) {
        await engine.l0.delete(claim.locator)
      }
    } else if (claim.kind === "multipart") {
      await abortExportUpload(engine, tenantId, claim.locator)
    } else {
      await clearTenantProjections(engine, tenantId)
    }
    return undefined
  } catch (error) {
    if (claim.kind === "projection" && error instanceof EngineError) {
      return { code: error.code, projectionError: error }
    }
    return { code: claim.kind === "projection" ? "projection_cleanup_failed" : "storage_cleanup_failed" }
  }
}

/** Finalize one claimed row with a token CAS; a stale/crashed owner cannot retire newer work. */
export async function finalizeTenantExternalCleanup(
  tx: Transaction,
  tenantId: string,
  ownerToken: string,
  claim: TenantExternalCleanupClaim,
  failure: TenantExternalCleanupFailure | undefined,
): Promise<void> {
  let finalized: { readonly rows: readonly { readonly finalized: string }[] }
  if (claim.source === "host") {
    if (failure === undefined) {
      finalized = await tx.query<{ readonly finalized: string }>(
        `DELETE FROM host_content_blob_cleanup_outbox
          WHERE tenant = $1 AND generation_id = $2 AND claim_token = $3
        RETURNING generation_id AS finalized`,
        [tenantId, claim.generation_id, ownerToken],
      )
    } else {
      finalized = await tx.query<{ readonly finalized: string }>(
        `UPDATE host_content_blob_cleanup_outbox
            SET attempts = attempts + 1,
                last_error = $4,
                claim_token = NULL,
                claim_expires_at = NULL,
                updated_at = now()
          WHERE tenant = $1 AND generation_id = $2 AND claim_token = $3
        RETURNING generation_id AS finalized`,
        [tenantId, claim.generation_id, ownerToken, JSON.stringify({ code: failure.code })],
      )
    }
  } else if (failure === undefined) {
    finalized = await tx.query<{ readonly finalized: string }>(
      `DELETE FROM tenant_deletion_cleanup_outbox
        WHERE tenant = $1 AND kind = $2 AND locator = $3 AND claim_token = $4
      RETURNING locator AS finalized`,
      [tenantId, claim.kind, claim.locator, ownerToken],
    )
  } else {
    finalized = await tx.query<{ readonly finalized: string }>(
      `UPDATE tenant_deletion_cleanup_outbox
          SET attempts = attempts + 1,
              last_error = $5::jsonb,
              claim_token = NULL,
              claim_expires_at = NULL,
              updated_at = now()
        WHERE tenant = $1 AND kind = $2 AND locator = $3 AND claim_token = $4
      RETURNING locator AS finalized`,
      [tenantId, claim.kind, claim.locator, ownerToken, JSON.stringify({ code: failure.code })],
    )
  }
  if (finalized.rows[0] === undefined) {
    throw new EngineError(
      "operation_in_progress",
      409,
      "tenant cleanup claim was lost",
      undefined,
      true,
    )
  }
}

export async function assertTenantResidueCleared(
  tx: Transaction,
  tenantId: string,
  phase: "incomplete" | "success",
  options: TenantPurgeOptions = { billing: false },
): Promise<readonly { readonly table_name: string; readonly count: string }[]> {
  const excluded = phase === "success" ? SUCCESS_RESIDUE_EXCLUSIONS : INCOMPLETE_RESIDUE_EXCLUSIONS
  const residue: { table_name: string; count: string }[] = []
  for (const table of await directTenantTables(tx)) {
    if (excluded.has(table)) continue
    if (!options.billing && billingTables().has(table)) continue
    const count = await tx.query<{ readonly count: string }>(
      `SELECT count(*)::text AS count FROM ${quoteIdentifier(table)} WHERE tenant = $1`,
      [tenantId],
    )
    if (count.rows[0]?.count !== "0") {
      residue.push({ table_name: table, count: count.rows[0]?.count ?? "unknown" })
    }
  }
  return residue
}
