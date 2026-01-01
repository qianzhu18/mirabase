import type { Transaction } from "@mirabase/database"
import { TENANT_TEARDOWN_GUC } from "@mirabase/database"
import { EngineError } from "../engine-error.js"

/** Must match migration 0051; PostgreSQL exposes it as `error.code`. */
export const TENANT_LIFECYCLE_WRITE_REJECTED_SQLSTATE = "P7501"

export type TenantLifecycleState = "active" | "deleting" | "deleted"

function databaseErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

export function isTenantLifecycleWriteRejected(error: unknown): boolean {
  return databaseErrorCode(error) === TENANT_LIFECYCLE_WRITE_REJECTED_SQLSTATE
}

export function tenantLifecycleWriteRejected(): EngineError {
  return new EngineError("tenant_deleted", 409, "tenant has been deleted")
}

/** Acquire the shared side before code takes any mutable tenant-row lock. */
export async function guardTenantLifecycleWrite(tx: Transaction, tenantId: string): Promise<void> {
  await tx.query("SELECT mirabase_guard_tenant_lifecycle_write($1)", [tenantId])
}

/**
 * Take the exclusive side of migration 0051's shared row-lock fence before the delete snapshot.
 * The teardown GUC is transaction-local and only lets this lock owner run its own cleanup writes.
 */
export async function beginTenantDeletion(
  tx: Transaction,
  tenantId: string,
): Promise<TenantLifecycleState> {
  await tx.query(
    `INSERT INTO tenant_lifecycle_state (tenant, state)
     VALUES ($1, 'active')
     ON CONFLICT (tenant) DO NOTHING`,
    [tenantId],
  )
  const locked = await tx.query<{ readonly state: TenantLifecycleState }>(
    "SELECT state FROM tenant_lifecycle_state WHERE tenant = $1 FOR UPDATE",
    [tenantId],
  )
  if (locked.rows[0] === undefined) {
    throw new EngineError("internal_error", 500, "tenant lifecycle write fence could not be acquired")
  }
  const priorState = locked.rows[0].state
  if (priorState !== "deleted") {
    await tx.query(
      // `deletion_requested_at` (migration 0129) records only the first request: every later step passes through here
      // and must not move it.
      `UPDATE tenant_lifecycle_state
          SET state = 'deleting', updated_at = now(), deletion_requested_at = COALESCE(deletion_requested_at, now())
        WHERE tenant = $1`,
      [tenantId],
    )
  }
  await tx.query("SELECT set_config($1, $2, TRUE)", [TENANT_TEARDOWN_GUC, tenantId])
  return priorState
}

export async function completeTenantDeletion(tx: Transaction, tenantId: string): Promise<void> {
  const completed = await tx.query<{ readonly tenant: string }>(
    `UPDATE tenant_lifecycle_state
        SET state = 'deleted', updated_at = now()
      WHERE tenant = $1 AND state = 'deleting'
      RETURNING tenant`,
    [tenantId],
  )
  if (completed.rows[0] === undefined) {
    throw new EngineError("internal_error", 500, "tenant lifecycle write fence completion was lost")
  }
}

/**
 * Claim or renew the provider-cleanup owner without keeping the transaction open across I/O.
 * A dead backend is immediately reclaimable; an abruptly terminated process therefore does not
 * force callers to wait for the bounded lease, while ordinary pooled connections remain visible
 * in pg_stat_activity and preserve cross-replica fail-fast behavior.
 */
export async function tryClaimTenantDeletionCleanup(
  tx: Transaction,
  tenantId: string,
  ownerToken: string,
  leaseSeconds: number,
): Promise<boolean> {
  const claimed = await tx.query<{ readonly tenant: string }>(
    `UPDATE tenant_lifecycle_state AS lifecycle
        SET cleanup_owner_token = $2,
            cleanup_owner_pid = pg_backend_pid(),
            cleanup_lease_expires_at = clock_timestamp() + make_interval(secs => $3::int),
            updated_at = now()
      WHERE lifecycle.tenant = $1
        AND lifecycle.state IN ('deleting', 'deleted')
        AND (
          lifecycle.cleanup_owner_token IS NULL
          OR lifecycle.cleanup_owner_token = $2
          OR lifecycle.cleanup_lease_expires_at <= clock_timestamp()
          OR NOT EXISTS (
            SELECT 1 FROM pg_stat_activity AS activity
             WHERE activity.pid = lifecycle.cleanup_owner_pid
          )
        )
      RETURNING lifecycle.tenant`,
    [tenantId, ownerToken, leaseSeconds],
  )
  return claimed.rows[0] !== undefined
}

export async function releaseTenantDeletionCleanup(
  tx: Transaction,
  tenantId: string,
  ownerToken: string,
): Promise<void> {
  const released = await tx.query<{ readonly tenant: string }>(
    `UPDATE tenant_lifecycle_state
        SET cleanup_owner_token = NULL,
            cleanup_owner_pid = NULL,
            cleanup_lease_expires_at = NULL,
            updated_at = now()
      WHERE tenant = $1 AND cleanup_owner_token = $2
    RETURNING tenant`,
    [tenantId, ownerToken],
  )
  if (released.rows[0] === undefined) {
    throw new EngineError(
      "operation_in_progress",
      409,
      "tenant cleanup ownership was lost",
      undefined,
      true,
    )
  }
}
