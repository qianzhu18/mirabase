import { runAcrossAllTenants, type Transaction } from "@mirabase/database"
import { forgetAnswerReplays } from "../requests/idempotency.js"
import { z } from "zod"

import { abandonSpaceBranches } from "../branches/store.js"
import { guardTenantLifecycleWrite } from "../db/tenant-lifecycle-fence.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import { withEngineTenant, type Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { deleteEntryInTransaction } from "../entries/entries.js"
import { log } from "../observability/logger.js"
import { eraseSpacePaths } from "../paths/store.js"
import { deleteSpaceSnapshots } from "../snapshots/store.js"
import { recordGovernanceEvent } from "../access/access-events.js"
import type { AuthContext } from "../access/auth/index.js"
import { withSpaceWriteSlot, type DeveloperLimiter } from "./developer-limits.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { lockOwnedSpace } from "./space-statements.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { scopeEngine } from "../access/tenant-scope.js"
import { dropSpaceStorageUsage } from "./usage-counters.js"
import { deleteSpaceWebhooks } from "../webhooks/store.js"

/**
 * Deleting a Space (`DELETE /v2/spaces/{space_id}`).
 *
 * The request marks the Space deleted and erases a first batch of its content. Once the mark commits, the Space
 * disappears from all reads and writes (visibility requires `state = 'active'`), no longer counts toward the Space
 * limit of the account, and its storage is removed from usage. Content is purged per entry (the same path as `POST
 * /v2/entries/{id}/purge`, which handles tombstones, purge jobs, branch refs, snapshot files and proposals), at most
 * `SPACE_ERASE_BATCH` entries per request; `sweepDeletedSpaces` erases the rest in background batches. Request time is
 * therefore independent of Space size, and between deletion and full erasure nobody can read the content.
 *
 * Completion is recorded in `collections.metadata.erased_at`: the sweep looks only for deleted Spaces without this key.
 *
 * The default Space cannot be deleted (a database trigger also prevents it). A Space with a queued or running subtree
 * job is not deleted until the job ends. Deletion cannot be undone.
 */
export const SPACE_ERASE_BATCH = 200

/** Maximum number of deleted Spaces handled per sweep, one batch each. */
const SWEEP_SPACES = 20

/**
 * Minimum interval between sweeps. The sweep runs on the 2-second tick of subtree jobs and should not query that often
 * when there is nothing to erase.
 */
const SWEEP_MIN_INTERVAL_MS = 10_000

export const SpaceDeletionSchema = z.object({
  space_id: z.string(),
  deleted: z.literal(true),
  /**
   * Number of entries in this Space to purge, including those already in the trash. Purging completes in the
   * background.
   */
  entries: z.number().int().nonnegative(),
}).strict()

export type SpaceDeletion = Readonly<z.infer<typeof SpaceDeletionSchema>>

export async function deleteSpaceCommand(
  engine: Engine,
  auth: AuthContext,
  context: { readonly limiter: DeveloperLimiter; readonly limits: DeveloperApiLimits },
  command: { readonly spaceId: string; readonly idempotencyKey: string | undefined },
): Promise<SpaceDeletion> {
  const { spaceId } = command
  const scoped = scopeEngine(engine, auth)
  return withSpaceWriteSlot(context.limiter, auth, spaceId, () => spaceWriteTransaction(scoped, async (tx) => {
    await guardTenantLifecycleWrite(tx, auth.tenant_id)
    // Replay precedes the visibility check: after the first success the Space is invisible, and a retry with the same
    // key must get the first receipt, not 404.
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:space:delete", input: { space_id: spaceId }, responseSchema: SpaceDeletionSchema,
    })
    if (decision?.kind === "replay") return decision.body
    await lockOwnedSpace(tx, auth, spaceId)
    const space = (await tx.query<{ readonly is_default: boolean }>(
      "SELECT is_default FROM collections WHERE tenant = $1 AND id = $2", [auth.tenant_id, spaceId],
    )).rows[0]
    if (space?.is_default === true) {
      throw new EngineError("default_space_protected", 409, "The default Space cannot be deleted", "space_id")
    }
    const job = (await tx.query<{ readonly id: string }>(
      `SELECT id FROM tree_jobs WHERE tenant = $1 AND space_id = $2 AND status IN ('queued', 'running')
        ORDER BY created_at, id LIMIT 1`,
      [auth.tenant_id, spaceId],
    )).rows[0]
    if (job !== undefined) {
      throw new EngineError("job_in_flight", 409, "a job is still running in this Space; wait for it to finish", undefined, true, job.id)
    }
    const entries = await pendingEntries(tx, auth.tenant_id, spaceId)
    await recordGovernanceEvent(tx, scoped, auth, { action: "space.delete", resourceKind: "space", resourceId: spaceId, spaceId })
    await abandonSpaceBranches(tx, { tenantId: auth.tenant_id, spaceId }, context.limits.branchReclaimDays)
    await deleteSpaceSnapshots(tx, auth.tenant_id, spaceId)
    await deleteSpaceWebhooks(tx, auth.tenant_id, spaceId)
    // Answer replays may contain original text from this Space, so all replays of the tenant are invalidated.
    await forgetAnswerReplays(tx, auth.tenant_id)
    // Member rows go with their read and write roots: the Space has no members left and no root foreign key points to
    // its directories. The owner row stays: a database trigger requires it to match `collections.owner_principal_id`,
    // and the owner has no roots.
    await tx.query("DELETE FROM space_acl WHERE tenant = $1 AND space_id = $2 AND role <> 'owner'", [auth.tenant_id, spaceId])
    await dropSpaceStorageUsage(tx, auth.tenant_id, spaceId)
    const marked = await tx.query(
      `UPDATE collections SET deleted = TRUE, state = 'deleted', deleted_at = now(), updated_at = now()
        WHERE tenant = $1 AND id = $2 AND state = 'active' AND deleted = FALSE
        RETURNING id`,
      [auth.tenant_id, spaceId],
    )
    if (marked.rows.length !== 1) throw new EngineError("not_found", 404, "Space not found")
    await eraseBatch(tx, scoped, spaceId, SPACE_ERASE_BATCH)
    const body: SpaceDeletion = { space_id: spaceId, deleted: true, entries }
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  }))
}

/**
 * Deletes, in the caller's transaction, a Space no route can reach: the hidden account-memory Space of a team member
 * being removed. The caller holds the Space row `FOR UPDATE`. The same steps and the
 * same bounds as `deleteSpaceCommand`: refused while a tree job is queued or running; branches, snapshots, webhooks,
 * non-owner memberships and storage usage go; answer replays of the tenant are dropped; state `deleted`; then the first
 * batch of entries (`SPACE_ERASE_BATCH`, `SKIP LOCKED`, so no wait on a row a worker holds) is purged, which queues
 * their purge jobs. `sweepDeletedSpaces` purges the rest. Returns the number purged now.
 */
export async function deleteUnreachableSpaceInTransaction(tx: Transaction, engine: Engine, spaceId: string): Promise<number> {
  const job = (await tx.query<{ readonly id: string }>(
    "SELECT id FROM tree_jobs WHERE tenant = $1 AND space_id = $2 AND status IN ('queued', 'running') ORDER BY created_at, id LIMIT 1",
    [engine.tenant, spaceId],
  )).rows[0]
  if (job !== undefined) {
    throw new EngineError("job_in_flight", 409, "a job is still running in a Space of this member; wait for it to finish", undefined, true, job.id)
  }
  await abandonSpaceBranches(tx, { tenantId: engine.tenant, spaceId }, 0)
  await deleteSpaceSnapshots(tx, engine.tenant, spaceId)
  await deleteSpaceWebhooks(tx, engine.tenant, spaceId)
  await forgetAnswerReplays(tx, engine.tenant)
  await tx.query("DELETE FROM space_acl WHERE tenant = $1 AND space_id = $2 AND role <> 'owner'", [engine.tenant, spaceId])
  await dropSpaceStorageUsage(tx, engine.tenant, spaceId)
  await tx.query(
    `UPDATE collections SET deleted = TRUE, state = 'deleted', deleted_at = COALESCE(deleted_at, now()), updated_at = now()
      WHERE tenant = $1 AND id = $2`,
    [engine.tenant, spaceId],
  )
  return eraseBatch(tx, engine, spaceId, SPACE_ERASE_BATCH)
}

async function pendingEntries(tx: Transaction, tenantId: string, spaceId: string): Promise<number> {
  const row = (await tx.query<{ readonly count: number }>(
    `SELECT count(*)::int AS count FROM entries
      WHERE tenant = $1 AND collection_id = $2 AND deletion_mode IS DISTINCT FROM 'purge'`,
    [tenantId, spaceId],
  )).rows[0]
  return row?.count ?? 0
}

/**
 * Erases one batch: purges each entry not yet requested for purge. Entries being processed by a worker are skipped this
 * round (`SKIP LOCKED`). When none remain, removes the path rows of the Space and sets the erased mark. Returns the
 * number erased in this batch.
 */
async function eraseBatch(tx: Transaction, engine: Engine, spaceId: string, limit: number): Promise<number> {
  const due = await tx.query<{ readonly id: string }>(
    `SELECT id FROM entries
      WHERE tenant = $1 AND collection_id = $2 AND deletion_mode IS DISTINCT FROM 'purge'
      ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED`,
    [engine.tenant, spaceId, limit],
  )
  for (const entry of due.rows) await deleteEntryInTransaction(tx, engine, { entryId: entry.id, mode: "purge" })
  if (await pendingEntries(tx, engine.tenant, spaceId) === 0) {
    await eraseSpacePaths(tx, engine.tenant, spaceId)
    await tx.query(
      `UPDATE collections SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('erased_at', now())
        WHERE tenant = $1 AND id = $2`,
      [engine.tenant, spaceId],
    )
  }
  return due.rows.length
}

let lastSweepAtMs = 0

/**
 * Continues erasing deleted Spaces in the background. Runs only on the developer API (the table and this delete
 * endpoint belong to it) and skips tenants that are not `active`; tenant deletion collects those rows. Each Space gets
 * one batch in its own transaction per round, and a crash resumes next round: progress is whether entries without a
 * purge request remain.
 */
export async function sweepDeletedSpaces(
  engine: Engine,
  input: { readonly signal?: AbortSignal; readonly batch?: number; readonly force?: boolean } = {},
): Promise<number> {
  if (!engine.changeFeed.enabled) return 0
  const now = Date.now()
  if (input.force !== true && now - lastSweepAtMs < SWEEP_MIN_INTERVAL_MS) return 0
  lastSweepAtMs = now
  const pending = await runAcrossAllTenants("space-erase", () => engine.db.query<{ readonly tenant: string; readonly id: string }>(
    `SELECT space.tenant, space.id FROM collections AS space
      WHERE space.state = 'deleted' AND NOT (COALESCE(space.metadata, '{}'::jsonb) ? 'erased_at')
        AND NOT EXISTS (
          SELECT 1 FROM tenant_lifecycle_state AS state
           WHERE state.tenant = space.tenant AND state.state <> 'active'
        )
      ORDER BY space.deleted_at, space.id LIMIT $1`,
    [SWEEP_SPACES],
  ))
  let erased = 0
  for (const space of pending.rows) {
    if (input.signal?.aborted === true) break
    const scoped = withEngineTenant(engine, space.tenant)
    erased += await scoped.db.transaction(async (tx) => {
      await guardTenantLifecycleWrite(tx, space.tenant)
      // Mutually exclusive with the delete request and other replicas: if the row cannot be locked, leave it to whoever
      // holds it.
      const locked = await tx.query(
        "SELECT 1 FROM collections WHERE tenant = $1 AND id = $2 AND state = 'deleted' FOR UPDATE SKIP LOCKED",
        [space.tenant, space.id],
      )
      return locked.rows.length === 0 ? 0 : eraseBatch(tx, scoped, space.id, input.batch ?? SPACE_ERASE_BATCH)
    })
  }
  if (erased > 0) log.info("spaces.deleted_swept", { spaces: pending.rows.length, entries: erased })
  return erased
}
