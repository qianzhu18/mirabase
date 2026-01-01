import { createHash, randomUUID } from "node:crypto"

import { z } from "zod"

import { tryAcquireAdvisoryXactLock } from "../db/advisory-lock.js"
import { parseIdempotencyKey } from "../requests/idempotency-key.js"
import type { Queryable, Transaction } from "@mirabase/database"
import { runAcrossAllTenants } from "@mirabase/database"
import type { Engine } from "../engine.js"
import { withEngineTenant } from "../engine.js"
import { developerBillingEnabled } from "../developer-api/config.js"
import { EngineError } from "../engine-error.js"
import { deleteEntryInTransaction } from "../entries/entries.js"
import { publicSpacePredicate, spaceOwnerExpression } from "../access/space-access.js"
import {
  exportCanonicalManifest,
  exportCanonicalManifestPage,
  type CanonicalExportPage,
} from "../lifecycle/export.js"
import { listTenantLlmUsageEvents, type LlmUsageEventPage } from "../lifecycle/llm-usage-events.js"
import { listProviderCallEvents, type ProviderCallEventPage } from "../lifecycle/provider-call-events.js"
import {
  readTenantDistillPause,
  writeTenantDistillPause,
  type TenantDistillPause,
} from "../ingest/distill-pause.js"
import { sealPrivateImportAttempt, type CancelImportAttempt } from "../imports/cancel-fence.js"
import { readPrivateImportReceipts, type ImportReceiptScope, type PrivateImportReceiptPage } from "../imports/receipt-store.js"
import { canonicalManifestHash } from "../lifecycle/manifest-schema.js"
import { purgeEntryClosure } from "../lifecycle/purge.js"
import { assertPhysicalPurgeProjectionStores } from "../lifecycle/projection-cleanup.js"
import { log } from "../observability/logger.js"
import {
  assertAuthorizedHostEntry,
  authorizeHostPrincipal,
  hostId,
} from "./host-scope.js"
import {
  beginTenantDeletion,
  completeTenantDeletion,
  guardTenantLifecycleWrite,
  releaseTenantDeletionCleanup,
  tryClaimTenantDeletionCleanup,
} from "../db/tenant-lifecycle-fence.js"
import {
  assertTenantResidueCleared,
  claimTenantExternalCleanup,
  finalizeTenantExternalCleanup,
  loadOrCreateTenantDeletionSummary,
  performTenantExternalCleanup,
  purgeTenantLedgerBatch,
  purgeTenantRelationalRows,
  resetTenantExternalCleanupClaims,
  stageTenantExternalCleanup,
  type TenantExternalCleanupFailure,
} from "./tenant-deletion.js"

/**
 * Tenant lifecycle port. Callers use it to export all knowledge of a tenant and to delete a tenant completely.
 *
 * Deletion order matters and is owned by the engine: one relational transaction moves the external locators into a
 * durable outbox and deletes the relational closure; after it commits, idempotent provider deletions run; a final short
 * transaction proves zero residue and writes the success receipt. Done in another order, a deletion can report success
 * while originals remain in the object store.
 */
export type TenantExport = {
  readonly tenantId: string
  readonly entryCount: number
  /** sha256 of the exported content. Lets a caller verify a delivery and show that two exports are identical. */
  readonly checksum: string
  readonly manifest: unknown
}

export type TenantExportPage = CanonicalExportPage & { readonly tenantId: string }

/**
 * Target materialized bytes per page and the limit for a single original. The single-original limit equals the limits
 * of the public full export and of a single upload.
 */
export const EXPORT_PAGE_MAX_BYTES = 32 * 1024 * 1024
export const EXPORT_PAGE_MAX_ENTRY_RAW_BYTES = 100 * 1024 * 1024
export const EXPORT_PAGE_DEFAULT_LIMIT = 20
export const EXPORT_PAGE_MAX_LIMIT = 100

const FULL_PORTABILITY_OPTIONS = {
  include_footprint: true,
  include_pending: true,
  include_version_history: true,
  include_citation_history: true,
  include_rejected: true,
} as const

export type TenantDeletionReceipt = {
  readonly tenantId: string
  readonly purgedEntries: number
  /**
   * Entries that were already tombstoned on entry.
   *
   * Reported apart from `purgedEntries` because deletion is replayed: a second call counts the same entries here, so
   * the caller can tell work done now from work done earlier.
   */
  readonly alreadyTombstoned: number
  readonly removedPrincipals: number
  readonly removedIdentities: number
  /**
   * Copies in backups are outside the scope of this deletion, and the receipt says so. The retention period follows the
   * deployer's backup policy, which the engine neither knows nor controls.
   */
  readonly backupRetentionDisclaimer: string
}

export type EntryPurgeReceipt = {
  readonly tenantId: string
  readonly spaceId: string
  readonly entryId: string
  readonly principalId: string
  readonly outcome: "purged" | "already_purged"
}

export type MirabaseTenantLifecyclePort = {
  /** Private import billing reconciliation; no original content or URLs are returned. */
  readImportTaskReceipts(input: ImportReceiptScope): Promise<PrivateImportReceiptPage>
  cancelImportTaskAttempt(input: CancelImportAttempt): Promise<PrivateImportReceiptPage>
  exportTenant(input: {
    readonly tenantId: string
    /** Public self-export selector. Omitted by the private tenant-wide lifecycle route. */
    readonly ownerPrincipalId?: string
    /** Verified delegation: narrows owner export, never authorizes an export itself. */
    readonly agentGrant?: { readonly grantId: string; readonly spaceIds: readonly string[] }
    /** Public aggregate raw-original ceiling. Omitted by private tenant-wide lifecycle export. */
    readonly maxRawBytes?: number
    /** Public complete serialized-receipt ceiling. Omitted by private tenant-wide lifecycle export. */
    readonly maxMaterializedBytes?: number
    readonly includeFootprint?: boolean
    /**
     * Also includes versions in an in-flight status (`accepted`, `processing`, `indexed`).
     *
     * Not sufficient on its own. An export takes the current version by default and `entries.current_version_id` is
     * written only at publish (`stage-publish.ts`), so a never-published entry has NULL there and `exportEntry` drops
     * it. To export such entries also set `includeVersionHistory`.
     */
    readonly includePending?: boolean
    /**
     * Exports every version instead of only the current one. Required together with `includePending` to export
     * unpublished entries.
     */
    readonly includeVersionHistory?: boolean
    /** Include attributable recall history in a full portability export. */
    readonly includeCitationHistory?: boolean
    /**
     * Also includes versions in a rejected terminal status (`failed`, `rejected`, `deleted`); see `statusEligible` in
     * `lifecycle/export-entry.ts`.
     *
     * Off by default: whether a portability export carries originals that failed processing is the caller's choice. An
     * accepted original that failed processing is still the user's data.
     *
     * Not sufficient on its own, for the same reason as `includePending`: these entries were never published, so
     * `includeVersionHistory` must be set as well.
     */
    readonly includeRejected?: boolean
  }): Promise<TenantExport>
  /**
   * Paged export, the batched form of the full portability export. Each call materializes one page of entries and
   * originals, so memory stays bounded. Selection is the same as in `exportTenant`. Pages do not share one snapshot
   * (see `CanonicalExportPage` in `lifecycle/export.ts`).
   */
  exportTenantPage(input: {
    readonly tenantId: string
    /**
     * The public self-service export covers only Spaces owned by this principal. When omitted, as on the private
     * lifecycle route, the whole tenant is exported.
     */
    readonly ownerPrincipalId?: string
    /** Verified delegation: narrows owner export, never authorizes an export itself. */
    readonly agentGrant?: { readonly grantId: string; readonly spaceIds: readonly string[] }
    readonly cursor?: string
    readonly limit: number
  }): Promise<TenantExportPage>
  purgeEntry(input: {
    readonly tenantId: string
    readonly spaceId: string
    readonly entryId: string
    readonly principalId: string
    readonly idempotencyKey: string
  }): Promise<EntryPurgeReceipt>
  deleteTenant(input: {
    readonly tenantId: string
    /** Present on the private HTTP destructive-command seam; omitted by embedded callers. */
    readonly idempotencyKey?: string
    /**
     * Statement timeout for the one relational purge transaction, in milliseconds. Only the background worker sets it:
     * a large tenant's purge is legitimately longer than a request-sized statement timeout, and the tenant is already
     * fenced, so nothing waits on it. Omitted: the connection's own timeout applies, as before.
     */
    readonly purgeStatementTimeoutMs?: number
  }): Promise<TenantDeletionReceipt>
  /**
   * Pages through a tenant's model usage ledger (`llm_usage_events`, read-only), for billing. Ordering, delay window
   * and cursor are described in `lifecycle/llm-usage-events.ts`.
   */
  listLlmUsageEvents(input: {
    readonly tenantId: string
    readonly after?: string
    readonly limit: number
  }): Promise<LlmUsageEventPage>
  /**
   * Pages through the external model call ledger (`provider_call_events`, read-only) across all tenants, for import by
   * the operator. Ordering, delay window and cursor match the usage ledger; see `lifecycle/provider-call-events.ts`.
   */
  listProviderCallEvents(input: {
    readonly after?: string
    readonly limit: number
  }): Promise<ProviderCallEventPage>
  /**
   * Reads the per-tenant pause of automatic distillation (`ingest/distill-pause.ts`). A tenant without a setting is not
   * paused; this never returns 404.
   */
  readDistillPause(input: { readonly tenantId: string }): Promise<TenantDistillPause>
  /** Overwrites the pause. `pausedUntil` is an ISO timestamp with a time zone; null clears it. */
  writeDistillPause(input: {
    readonly tenantId: string
    readonly pausedUntil: string | null
  }): Promise<TenantDistillPause>
}

const BACKUP_DISCLAIMER =
  "Online authoritative and derived data are deleted. Copies on backup media expire under the deployment's backup retention policy and are outside the scope of this operation."

const TenantDeletionReceiptSchema = z.object({
  tenantId: z.string().min(1),
  purgedEntries: z.number().int().nonnegative(),
  alreadyTombstoned: z.number().int().nonnegative(),
  removedPrincipals: z.number().int().nonnegative(),
  removedIdentities: z.number().int().nonnegative(),
  backupRetentionDisclaimer: z.string().min(1),
}).strict()

const EntryPurgeReceiptSchema = z.object({
  tenantId: z.string().min(1),
  spaceId: z.string().min(1),
  entryId: z.string().min(1),
  principalId: z.string().min(1),
  outcome: z.enum(["purged", "already_purged"]),
}).strict()

function lifecycleDigest(...parts: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex")
}

function idempotencyConflict(): EngineError {
  return new EngineError("idempotency_conflict", 409, "Idempotency-Key was already used for another lifecycle command")
}

function operationInProgress(): EngineError {
  return new EngineError(
    "operation_in_progress",
    409,
    "tenant deletion is already in progress",
    undefined,
    true,
  )
}

/**
 * Idempotency reservation for purge. The receipt column is NOT NULL, so the reservation is a fixed JSON marker. Only
 * the read and write paths of `purgeEntry` recognize it, and it is never returned to a caller as a receipt.
 */
const PURGE_RESERVATION = Object.freeze({ pending: "entry.purge" })

function isPurgeReservation(receipt: unknown): boolean {
  return typeof receipt === "object" && receipt !== null && !Array.isArray(receipt)
    && Object.keys(receipt).length === 1
    && (receipt as { readonly pending?: unknown }).pending === PURGE_RESERVATION.pending
}

async function reservePurgeIdempotencyKey(
  tx: Transaction,
  tenantId: string,
  idempotency: { readonly digest: string; readonly fingerprint: string },
): Promise<void> {
  await tx.query(
    `INSERT INTO tenant_lifecycle_receipts (
       tenant, idempotency_digest, input_fingerprint, receipt
     ) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (tenant, idempotency_digest) DO NOTHING`,
    [tenantId, idempotency.digest, idempotency.fingerprint, JSON.stringify(PURGE_RESERVATION)],
  )
  const held = await tx.query<{ readonly input_fingerprint: string }>(
    `SELECT input_fingerprint FROM tenant_lifecycle_receipts
      WHERE tenant = $1 AND idempotency_digest = $2`,
    [tenantId, idempotency.digest],
  )
  if (held.rows[0]?.input_fingerprint !== idempotency.fingerprint) throw idempotencyConflict()
}

async function tryAcquireTenantDeletionLock(tx: Transaction, tenantId: string): Promise<boolean> {
  const schema = await tx.query<{ readonly schema_name: string }>(
    "SELECT current_schema() AS schema_name",
  )
  return tryAcquireAdvisoryXactLock(tx, [
    "tenant.delete",
    schema.rows[0]?.schema_name ?? "unknown-schema",
    tenantId,
  ])
}

async function tenantDeletionReplay(
  queryable: Queryable,
  tenantId: string,
  idempotency: { readonly digest: string; readonly fingerprint: string },
): Promise<TenantDeletionReceipt | undefined> {
  const replay = await queryable.query<{ readonly input_fingerprint: string; readonly receipt: unknown }>(
    `SELECT input_fingerprint, receipt FROM tenant_lifecycle_receipts
      WHERE tenant = $1 AND idempotency_digest = $2`,
    [tenantId, idempotency.digest],
  )
  const stored = replay.rows[0]
  if (stored === undefined) return undefined
  if (stored.input_fingerprint !== idempotency.fingerprint) throw idempotencyConflict()
  return TenantDeletionReceiptSchema.parse(stored.receipt)
}

export function createMirabaseTenantLifecyclePort(engine: Engine): MirabaseTenantLifecyclePort {
  return Object.freeze({
    async exportTenant(input): Promise<TenantExport> {
      // Do not replace `withEngineTenant` with `{...engine, tenant}`: that changes only the application-level field
      // while the db stays bound to the original tenant, and the export would read another tenant's data or nothing.
      const scoped = withEngineTenant(engine, input.tenantId)
      if (input.agentGrant !== undefined && input.ownerPrincipalId === undefined) throw new EngineError("forbidden", 403, "Delegated export requires an owner")
      if (input.maxRawBytes !== undefined
        && (!Number.isSafeInteger(input.maxRawBytes) || input.maxRawBytes <= 0)) {
        throw new EngineError("invalid_export_limit", 500, "export raw-byte limit must be a positive integer")
      }
      if (input.maxMaterializedBytes !== undefined
        && (!Number.isSafeInteger(input.maxMaterializedBytes) || input.maxMaterializedBytes <= 0)) {
        throw new EngineError("invalid_export_limit", 500, "export materialized limit must be a positive integer")
      }
      const options = {
        include_footprint: input.includeFootprint ?? false,
        include_pending: input.includePending ?? false,
        include_version_history: input.includeVersionHistory ?? false,
        include_citation_history: input.includeCitationHistory ?? false,
        include_rejected: input.includeRejected ?? false,
      }
      const manifest = input.ownerPrincipalId === undefined
        // The private lifecycle-token path deliberately retains its existing tenant-wide query flow.
        ? await exportCanonicalManifest(
            scoped,
            options,
            undefined,
            input.maxRawBytes,
            input.maxMaterializedBytes,
          )
        : await scoped.db.transaction(async (tx) => {
            // Owner authorization, relational budget and every manifest row share one database
            // snapshot. A transfer/revocation can therefore never leave an old selector paired with
            // newly-created content, nor can post-preflight growth enter this receipt.
            await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            await tx.query("SELECT set_config('mirabase.export_grant', $1, true)", [input.agentGrant?.grantId ?? ""])
            const principalId = hostId(input.ownerPrincipalId, "ownerPrincipalId")
            const owned = await tx.query<{ readonly id: string }>(
              `SELECT space.id
                 FROM collections AS space
                WHERE space.tenant = $1
                  AND space.state = 'active'
                  AND space.deleted = FALSE
                  AND ${publicSpacePredicate("space")}
                  AND ${spaceOwnerExpression("space")} = $2
                  AND ($3::text[] IS NULL OR space.id = ANY($3::text[]))
                ORDER BY space.id`,
              [input.tenantId, principalId, input.agentGrant?.spaceIds ?? null],
            )
            return exportCanonicalManifest(
              scoped,
              options,
              owned.rows.map((space) => space.id),
              input.maxRawBytes,
              input.maxMaterializedBytes,
              tx,
            )
          })
      const entries = (manifest as { readonly entries?: readonly unknown[] }).entries ?? []
      // Do not hash the raw manifest: `manifest.exported_at` is wall-clock time, so two exports of the same data would
      // differ. `canonicalManifestHash` clears `exported_at` and `manifest_hash` before hashing and sorts keys with
      // `canonicalJson`.
      return {
        tenantId: input.tenantId,
        entryCount: entries.length,
        checksum: canonicalManifestHash(manifest),
        manifest,
      }
    },

    async exportTenantPage(input): Promise<TenantExportPage> {
      if (input.agentGrant !== undefined && input.ownerPrincipalId === undefined) throw new EngineError("forbidden", 403, "Delegated export requires an owner")
      const scoped = withEngineTenant(engine, input.tenantId)
      if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > EXPORT_PAGE_MAX_LIMIT) {
        throw new EngineError("validation_error", 422, `limit must be an integer between 1 and ${EXPORT_PAGE_MAX_LIMIT}`, "limit")
      }
      const cursor = input.cursor === undefined ? undefined : hostId(input.cursor, "cursor")
      const request = {
        ...(cursor === undefined ? {} : { after: cursor }),
        maxEntries: input.limit,
        maxPageBytes: EXPORT_PAGE_MAX_BYTES,
        maxEntryRawBytes: EXPORT_PAGE_MAX_ENTRY_RAW_BYTES,
      }
      const page = input.ownerPrincipalId === undefined
        ? await exportCanonicalManifestPage(scoped, FULL_PORTABILITY_OPTIONS, undefined, request)
        : await scoped.db.transaction(async (tx) => {
            // As in the full export, the owned Spaces and all rows of this page are read from one snapshot.
            await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            await tx.query("SELECT set_config('mirabase.export_grant', $1, true)", [input.agentGrant?.grantId ?? ""])
            const principalId = hostId(input.ownerPrincipalId, "ownerPrincipalId")
            const owned = await tx.query<{ readonly id: string }>(
              `SELECT space.id
                 FROM collections AS space
                WHERE space.tenant = $1
                  AND space.state = 'active'
                  AND space.deleted = FALSE
                  AND ${publicSpacePredicate("space")}
                  AND ${spaceOwnerExpression("space")} = $2
                  AND ($3::text[] IS NULL OR space.id = ANY($3::text[]))
                ORDER BY space.id`,
              [input.tenantId, principalId, input.agentGrant?.spaceIds ?? null],
            )
            return exportCanonicalManifestPage(
              scoped,
              FULL_PORTABILITY_OPTIONS,
              owned.rows.map((space) => space.id),
              request,
              tx,
            )
          })
      return { ...page, tenantId: input.tenantId }
    },

    async purgeEntry(input): Promise<EntryPurgeReceipt> {
      const authorized = await authorizeHostPrincipal(engine, input, "knowledge:manage")
      const spaceId = hostId(input.spaceId, "spaceId")
      const entryId = hostId(input.entryId, "entryId")
      const idempotencyKey = parseIdempotencyKey(input.idempotencyKey)
      const idempotency = {
        digest: lifecycleDigest(authorized.tenantId, idempotencyKey),
        fingerprint: lifecycleDigest(
          "entry.purge",
          authorized.tenantId,
          spaceId,
          entryId,
          authorized.principalId,
        ),
      }
      const expectedSpace = { spaceId, collectionId: spaceId }

      // Replays still re-authorize the exact tombstoned Entry and selected Space before a durable
      // receipt is disclosed. This is deliberately not a lifecycle-token-only data oracle.
      await authorized.engine.db.transaction((tx) => assertAuthorizedHostEntry(
        tx,
        authorized,
        entryId,
        "manage",
        true,
        expectedSpace,
      ))
      const replay = await authorized.engine.db.query<{
        readonly input_fingerprint: string
        readonly receipt: unknown
      }>(
        `SELECT input_fingerprint, receipt FROM tenant_lifecycle_receipts
          WHERE tenant = $1 AND idempotency_digest = $2`,
        [authorized.tenantId, idempotency.digest],
      )
      const storedReplay = replay.rows[0]
      if (storedReplay !== undefined) {
        if (storedReplay.input_fingerprint !== idempotency.fingerprint) throw idempotencyConflict()
        // The reservation was not replaced by a receipt: an earlier call stopped after the relational transaction
        // committed and before cleanup finished. Continue, since cleanup is idempotent, and never return the
        // reservation as a receipt.
        if (!isPurgeReservation(storedReplay.receipt)) {
          return EntryPurgeReceiptSchema.parse(storedReplay.receipt)
        }
      }

      assertPhysicalPurgeProjectionStores(authorized.engine)
      const outcome = await authorized.engine.db.transaction(async (tx) => {
        // Shared lifecycle fence comes before the Entry row lock. tenant.delete takes the exclusive
        // side in the same order, eliminating Entry -> lifecycle vs lifecycle -> Entry deadlocks.
        await guardTenantLifecycleWrite(tx, authorized.tenantId)
        // Write-locks the Space, then the entry without waiting, and only then rechecks the ACL. Taking a shared lock
        // and upgrading would deadlock two concurrent purges of the same entry. The entry is locked above; the query
        // below only reads its state.
        await assertAuthorizedHostEntry(tx, authorized, entryId, "manage", true, expectedSpace, "update")
        const state = await tx.query<{ readonly deleted: boolean; readonly phase: string | null }>(
          `SELECT entry.deleted, purge.phase
             FROM entries AS entry
             LEFT JOIN lifecycle_purges AS purge ON purge.entry_id = entry.id
            WHERE entry.tenant = $1 AND entry.id = $2`,
          [authorized.tenantId, entryId],
        )
        const row = state.rows[0]
        if (row === undefined) throw new EngineError("not_found", 404, "entry not found", "entryId")
        if (row.phase === "completed") {
          await reservePurgeIdempotencyKey(tx, authorized.tenantId, idempotency)
          return "already_purged" as const
        }
        // Purge accepts only tombstoned entries. A live entry reaching purge means the caller's records have diverged
        // from the engine's; tombstoning and purging it would irreversibly delete content the user still has. The 409
        // writes no receipt, so the same key can still be used for a real purge later.
        if (!row.deleted) {
          throw new EngineError("entry_live", 409, "entry is live; only a deleted (trashed) entry can be purged", "entryId")
        }
        if (row.phase === null) {
          const tombstoned = await deleteEntryInTransaction(tx, authorized.engine, {
            entryId,
            mode: "purge",
          })
          if (tombstoned === undefined) {
            throw new EngineError("not_found", 404, "entry not found", "entryId")
          }
        }
        // Reserve the key before the irreversible cleanup, in the same transaction as the upgrade to purge. A request
        // that reuses the key for another entry waits on the unique key until this commit, reads a different
        // fingerprint, gets a 409 and rolls back with its tombstone intact. The conflict must be found before the
        // physical deletion.
        await reservePurgeIdempotencyKey(tx, authorized.tenantId, idempotency)
        return "purged" as const
      })
      if (outcome === "purged") {
        await purgeEntryClosure(authorized.engine, authorized.tenantId, entryId)
      }

      const receipt: EntryPurgeReceipt = {
        tenantId: authorized.tenantId,
        spaceId,
        entryId,
        principalId: authorized.principalId,
        outcome,
      }
      // Replace the reservation with the receipt, only for this fingerprint. A receipt already written by a concurrent
      // identical request is left unchanged.
      await authorized.engine.db.query(
        `UPDATE tenant_lifecycle_receipts
            SET receipt = $4::jsonb, completed_at = now()
          WHERE tenant = $1 AND idempotency_digest = $2 AND input_fingerprint = $3
            AND receipt = $5::jsonb`,
        [
          authorized.tenantId,
          idempotency.digest,
          idempotency.fingerprint,
          JSON.stringify(receipt),
          JSON.stringify(PURGE_RESERVATION),
        ],
      )
      const canonical = await authorized.engine.db.query<{
        readonly input_fingerprint: string
        readonly receipt: unknown
      }>(
        `SELECT input_fingerprint, receipt FROM tenant_lifecycle_receipts
          WHERE tenant = $1 AND idempotency_digest = $2`,
        [authorized.tenantId, idempotency.digest],
      )
      const stored = canonical.rows[0]
      if (stored === undefined || isPurgeReservation(stored.receipt)) {
        throw new EngineError("internal_error", 500, "Entry purge completion receipt could not be read back")
      }
      if (stored.input_fingerprint !== idempotency.fingerprint) throw idempotencyConflict()
      return EntryPurgeReceiptSchema.parse(stored.receipt)
    },

    async deleteTenant(input): Promise<TenantDeletionReceipt> {
      const scoped = withEngineTenant(engine, input.tenantId)
      // Prepaid tokens on: the billing tables are archived and checked too; off: not one statement about them.
      const billingPurge = { billing: developerBillingEnabled(engine.env) }
      const idempotency = input.idempotencyKey === undefined
        ? undefined
        : {
            digest: lifecycleDigest(input.tenantId, parseIdempotencyKey(input.idempotencyKey)),
            fingerprint: lifecycleDigest("tenant.delete", input.tenantId),
          }
      if (idempotency !== undefined) {
        const replay = await tenantDeletionReplay(scoped.db, input.tenantId, idempotency)
        if (replay !== undefined) return replay
      }

      assertPhysicalPurgeProjectionStores(scoped)
      const cleanupOwnerToken = `tenant-delete:${randomUUID()}`
      const cleanupLeaseSeconds = 300

      // Phase 1 is the durable point of no return: the lifecycle fence, every external locator and
      // the complete relational purge commit together with a durable cleanup-owner claim.
      // No provider mutation happens before this commit, so a late SQL/FK/session failure can only
      // leave the original live tenant intact. Once committed, all normal writes fail at the shared
      // database fence and a retry can resume cleanup without depending on caller sequencing.
      const phaseOne = await scoped.db.transaction(async (tx) => {
        const acquired = await tryAcquireTenantDeletionLock(tx, input.tenantId)
        if (!acquired) throw operationInProgress()
        if (idempotency !== undefined) {
          const replay = await tenantDeletionReplay(tx, input.tenantId, idempotency)
          if (replay !== undefined) return { replay, summary: undefined }
        }
        if (input.purgeStatementTimeoutMs !== undefined) {
          if (!Number.isSafeInteger(input.purgeStatementTimeoutMs) || input.purgeStatementTimeoutMs < 0) {
            throw new EngineError("internal_error", 500, "purge statement timeout must be a non-negative integer")
          }
          // SET does not take bind parameters; the value was just checked to be an integer.
          await tx.query(`SET LOCAL statement_timeout = ${String(input.purgeStatementTimeoutMs)}`)
        }
        const state = await beginTenantDeletion(tx, input.tenantId)
        if (!await tryClaimTenantDeletionCleanup(
          tx,
          input.tenantId,
          cleanupOwnerToken,
          cleanupLeaseSeconds,
        )) {
          throw operationInProgress()
        }
        await resetTenantExternalCleanupClaims(tx, input.tenantId, cleanupOwnerToken)
        const summary = await loadOrCreateTenantDeletionSummary(tx, input.tenantId)
        if (state === "deleted") return { replay: undefined, summary }

        await stageTenantExternalCleanup(tx, input.tenantId, scoped)
        await purgeTenantRelationalRows(tx, input.tenantId, billingPurge)
        const residue = await assertTenantResidueCleared(tx, input.tenantId, "incomplete", billingPurge)
        if (residue.length !== 0) {
          throw new EngineError(
            "tenant_purge_residue",
            503,
            `tenant deletion could not prove zero relational residue (${residue[0]?.table_name ?? "unknown"})`,
            undefined,
            true,
          )
        }
        return { replay: undefined, summary }
      })
      if (phaseOne.replay !== undefined) return phaseOne.replay
      const summary = phaseOne.summary
      if (summary === undefined) {
        throw new EngineError("internal_error", 500, "tenant lifecycle summary was not persisted")
      }

      // Provider phase: each locator is claimed and finalized in its own short transaction. S3,
      // L0 and projection calls run with no PostgreSQL transaction or connection held open. A
      // crash leaves the command/row leases durable; a dead backend or bounded expiry lets another
      // replica reclaim them, and idempotent provider operations make after-delete crashes safe.
      let ownerReleased = false
      let cleanupFailure: TenantExternalCleanupFailure | undefined
      try {
        for (;;) {
          const claim = await scoped.db.transaction(async (tx) => {
            await beginTenantDeletion(tx, input.tenantId)
            if (!await tryClaimTenantDeletionCleanup(
              tx,
              input.tenantId,
              cleanupOwnerToken,
              cleanupLeaseSeconds,
            )) {
              throw operationInProgress()
            }
            return claimTenantExternalCleanup(
              tx,
              input.tenantId,
              cleanupOwnerToken,
              cleanupLeaseSeconds,
            )
          })
          if (claim === undefined) break

          const failure = await performTenantExternalCleanup(scoped, input.tenantId, claim)
          await scoped.db.transaction(async (tx) => {
            await beginTenantDeletion(tx, input.tenantId)
            if (!await tryClaimTenantDeletionCleanup(
              tx,
              input.tenantId,
              cleanupOwnerToken,
              cleanupLeaseSeconds,
            )) {
              throw operationInProgress()
            }
            await finalizeTenantExternalCleanup(
              tx,
              input.tenantId,
              cleanupOwnerToken,
              claim,
              failure,
            )
          })
          if (failure !== undefined) {
            cleanupFailure = failure
            break
          }
        }

        if (cleanupFailure !== undefined) {
          await scoped.db.transaction(async (tx) => {
            await beginTenantDeletion(tx, input.tenantId)
            await releaseTenantDeletionCleanup(tx, input.tenantId, cleanupOwnerToken)
          })
          ownerReleased = true
          if (cleanupFailure.projectionError !== undefined) throw cleanupFailure.projectionError
          throw new EngineError(
            "tenant_storage_cleanup_failed",
            503,
            "tenant external cleanup did not complete",
            undefined,
            true,
          )
        }

        const completed = await scoped.db.transaction(async (tx) => {
          const acquired = await tryAcquireTenantDeletionLock(tx, input.tenantId)
          if (!acquired) throw operationInProgress()
          const state = await beginTenantDeletion(tx, input.tenantId)
          if (!await tryClaimTenantDeletionCleanup(
            tx,
            input.tenantId,
            cleanupOwnerToken,
            cleanupLeaseSeconds,
          )) {
            throw operationInProgress()
          }
          const residue = await assertTenantResidueCleared(tx, input.tenantId, "success", billingPurge)
          if (residue.length !== 0) {
            throw new EngineError(
              "tenant_purge_residue",
              503,
              `tenant deletion could not prove zero residue (${residue[0]?.table_name ?? "unknown"})`,
              undefined,
              true,
            )
          }
          if (state !== "deleted") await completeTenantDeletion(tx, input.tenantId)
          const receipt: TenantDeletionReceipt = {
            tenantId: input.tenantId,
            ...summary,
            backupRetentionDisclaimer: BACKUP_DISCLAIMER,
          }
          let canonical = receipt
          if (idempotency !== undefined) {
            await tx.query(
              `INSERT INTO tenant_lifecycle_receipts (
                 tenant, idempotency_digest, input_fingerprint, receipt
               ) VALUES ($1, $2, $3, $4::jsonb)
               ON CONFLICT (tenant, idempotency_digest) DO NOTHING`,
              [input.tenantId, idempotency.digest, idempotency.fingerprint, JSON.stringify(receipt)],
            )
            const stored = await tenantDeletionReplay(tx, input.tenantId, idempotency)
            if (stored === undefined) {
              throw new EngineError("internal_error", 500, "tenant lifecycle completion receipt could not be read back")
            }
            canonical = stored
          }
          await releaseTenantDeletionCleanup(tx, input.tenantId, cleanupOwnerToken)
          return canonical
        })
        ownerReleased = true
        return completed
      } finally {
        if (!ownerReleased) {
          await scoped.db.transaction(async (tx) => {
            await beginTenantDeletion(tx, input.tenantId)
            await releaseTenantDeletionCleanup(tx, input.tenantId, cleanupOwnerToken)
          }).catch(() => undefined)
        }
      }
    },

    async readImportTaskReceipts(input): Promise<PrivateImportReceiptPage> {
      return readPrivateImportReceipts(withEngineTenant(engine, input.tenantId).db, input)
    },

    async cancelImportTaskAttempt(input): Promise<PrivateImportReceiptPage> {
      const db = withEngineTenant(engine, input.tenantId).db
      await sealPrivateImportAttempt(db, input)
      const { manifestSha256: _hash, total: _total, ...scope } = input
      return readPrivateImportReceipts(db, scope)
    },

    async listLlmUsageEvents(input): Promise<LlmUsageEventPage> {
      return listTenantLlmUsageEvents(withEngineTenant(engine, input.tenantId).db, input)
    },

    async listProviderCallEvents(input): Promise<ProviderCallEventPage> {
      // The reader declares its own cross-tenant scope: this ledger belongs to no single tenant.
      return listProviderCallEvents(engine.db, input)
    },

    async readDistillPause(input): Promise<TenantDistillPause> {
      return readTenantDistillPause(withEngineTenant(engine, input.tenantId).db, input.tenantId)
    },

    async writeDistillPause(input): Promise<TenantDistillPause> {
      return writeTenantDistillPause(withEngineTenant(engine, input.tenantId).db, input.tenantId, input.pausedUntil)
    },
  })
}

/** Rows per batch when the worker clears a deleting tenant's ledgers ahead of the atomic purge. */
export const TENANT_LEDGER_PURGE_BATCH = 5_000

/** Statement timeout the worker gives the atomic purge: long enough for a large tenant, still bounded. */
export const WORKER_PURGE_STATEMENT_TIMEOUT_MS = 15 * 60_000

/**
 * A stable, content-free name for why a deletion attempt failed: the engine's error code, a database SQLSTATE, or the
 * error class. Never the message: it can carry identifiers and row values.
 */
function deletionFailureCode(error: unknown): string {
  if (error instanceof EngineError) return error.code
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && /^[A-Z0-9]{5}$/u.test(error.code)) {
    return `sqlstate_${error.code}`
  }
  return error instanceof Error ? error.name.slice(0, 80) : "unknown"
}

/**
 * Record one failed attempt in its own transaction: the failed phase rolled back, so without this nothing about the
 * tenant row moves and the worker would pick the same tenant again on every tick, ahead of every other one.
 */
async function recordTenantDeletionFailure(scoped: Engine, tenantId: string, code: string): Promise<number> {
  return scoped.db.transaction(async (tx) => {
    await beginTenantDeletion(tx, tenantId)
    const row = (await tx.query<{ readonly attempts: number }>(
      `UPDATE tenant_lifecycle_state
          SET deletion_attempts = COALESCE(deletion_attempts, 0) + 1,
              deletion_last_attempt_at = clock_timestamp(),
              deletion_last_error = $2
        WHERE tenant = $1
        RETURNING deletion_attempts AS attempts`,
      [tenantId, code],
    )).rows[0]
    return row?.attempts ?? 0
  })
}

/** Clear the request-driven ledgers in short transactions, so the atomic purge that follows is sized by content only. */
async function purgeTenantLedgersInBatches(scoped: Engine, tenantId: string, batch: number): Promise<number> {
  let total = 0
  for (;;) {
    const deleted = await scoped.db.transaction(async (tx) => {
      await beginTenantDeletion(tx, tenantId)
      return purgeTenantLedgerBatch(tx, tenantId, batch)
    })
    total += deleted
    if (deleted === 0) return total
  }
}

/**
 * Worker convergence path for a tenant whose request process died after staging durable cleanup, and the only path
 * for an account its owner closed.
 * Cross-tenant scope is restricted to selecting one tenant id; the deletion protocol itself uses
 * that tenant's normal scoped engine and keeps provider calls outside database transactions.
 *
 * The step used to pick the oldest `deleting` tenant every time and swallow the
 * error. One tenant whose purge kept failing was retried forever, ahead of every later closure, with no log line.
 * Now a failure is logged with the tenant id, counted on the tenant row, and the next tick takes the tenant that has
 * waited longest since its last attempt, so a failing tenant is retried in turn, not first.
 */
export async function processPendingTenantDeletionCleanupForWorker(
  engine: Engine,
  options: { readonly ledgerBatch?: number } = {},
): Promise<{ readonly processed: number; readonly failed: number }> {
  const candidate = await runAcrossAllTenants("tenant-deletion-cleanup-worker", () =>
    engine.db.query<{ readonly tenant: string }>(
      `SELECT lifecycle.tenant
         FROM tenant_lifecycle_state AS lifecycle
        WHERE lifecycle.state = 'deleting'
          -- No outbox is required: if the last external cleanup succeeded and the outbox was deleted, but the process
          -- exited before writing deleted, the tenant stays in deleting with zero outbox rows. deleteTenant only re-checks leftovers
          -- and commits completion for that state, so a deleting tenant with zero outbox rows must be finished too.
          -- Only tenants with no live cleanup owner (the same predicate as tryClaimTenantDeletionCleanup):
          -- a requesting process that is still running is not pre-empted, nor recorded as failed.
          AND (
            lifecycle.cleanup_owner_token IS NULL
            OR lifecycle.cleanup_lease_expires_at <= clock_timestamp()
            OR NOT EXISTS (
              SELECT 1 FROM pg_stat_activity AS activity
               WHERE activity.pid = lifecycle.cleanup_owner_pid
            )
          )
        -- Untried tenants first, then tried ones by their last attempt: a failing tenant goes to the back and does not block the rest.
        ORDER BY lifecycle.deletion_last_attempt_at NULLS FIRST,
                 COALESCE(lifecycle.deletion_requested_at, lifecycle.updated_at), lifecycle.tenant
        LIMIT 1`,
    ),
  )
  const tenantId = candidate.rows[0]?.tenant
  if (tenantId === undefined) return { processed: 0, failed: 0 }
  const scoped = withEngineTenant(engine, tenantId)
  try {
    await purgeTenantLedgersInBatches(scoped, tenantId, options.ledgerBatch ?? TENANT_LEDGER_PURGE_BATCH)
    await createMirabaseTenantLifecyclePort(scoped).deleteTenant({
      tenantId, purgeStatementTimeoutMs: WORKER_PURGE_STATEMENT_TIMEOUT_MS,
    })
    log.info("tenant_deletion.completed", { tenant: tenantId })
    return { processed: 1, failed: 0 }
  } catch (error) {
    const code = deletionFailureCode(error)
    let attempts: number | undefined
    try {
      attempts = await recordTenantDeletionFailure(scoped, tenantId, code)
    } catch (recordError) {
      log.error("tenant_deletion.failure_not_recorded", { tenant: tenantId }, recordError)
    }
    log.error("tenant_deletion.failed", { tenant: tenantId, failure: code, ...(attempts === undefined ? {} : { attempts }) }, error)
    return { processed: 0, failed: 1 }
  }
}
