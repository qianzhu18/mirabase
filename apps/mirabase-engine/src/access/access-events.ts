import type { Queryable, Transaction } from "@mirabase/database"
import { isTenantLifecycleWriteRejected } from "../db/tenant-lifecycle-fence.js"
import { developerApiEnabled } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { newId } from "../ids.js"
import { currentContext } from "../observability/context.js"
import { writeAttributionColumns } from "../observability/provider-calls.js"
import { log } from "../observability/logger.js"
import type { AuthContext } from "./auth/index.js"

/**
 * Access events: every content read writes one row to `access_events`.
 *
 * Read events are best-effort but synchronous. A failed write never fails the read; the error is logged and swallowed.
 * The row is written within the request, not queued, so a process restart cannot lose pending records.
 *
 * `principal_id` is always set. `client_id` and `grant_id` are set only for MCP delegation (`AuthContext.delegation`),
 * and `key_id` only for API key requests.
 *
 * Governance events (ACL, key, delete, forget) are not best-effort: `recordGovernanceEvent` writes in the same
 * transaction as the action, so a failed write rolls the action back. They are written only when
 * `MIRABASE_DEVELOPER_API=on`.
 */

/**
 * Kind of resource accessed. A closed set, not a free string, so the audit table can be aggregated by kind.
 */
export type AccessResourceKind = "entry" | "version" | "recall" | "tenant" | "tool" | "api_key" | "memory" | "principal" | "space" | "branch" | "proposal" | "snapshot" | "webhook" | "job" | "dream" | "developer_account" | "developer_signup" | "invitation" | "plan" | "entity"

/**
 * Anything other than `allowed` is written only for denied or failed attempts. Rows written since migration 0061 follow
 * a successful authorization and default to `allowed`.
 */
export type AccessOutcome = "allowed" | "denied" | "failed"

export type AccessEvent = {
  /**
   * The action performed. REST uses stable action names (`entry.read`, `version.content`, `version.original`,
   * `entry.snapshot`, `entry.classification`, `tenant.export`, `retrieval.recall`, `retrieval.answer`); MCP uses the
   * tool name (`mira.read`, `mira.recall`, …).
   */
  readonly action: string
  readonly resourceKind: AccessResourceKind
  readonly resourceId?: string | undefined
  readonly versionId?: string | undefined
  /**
   * Passed when the caller has it. For an API key reading an entry it is looked up when absent; see
   * `SPACE_OF_KEY_READ`.
   */
  readonly spaceId?: string | undefined
  readonly outcome?: AccessOutcome | undefined
}

/**
 * Governance action names, a closed set. `resourceKind` and `resourceId` name the object acted on: for an ACL change
 * that is the principal being granted, and the Space goes in `spaceId`.
 */
export type GovernanceAction =
  | "acl.set"
  | "acl.remove"
  | "api_key.issue"
  | "api_key.revoke"
  | "billing.adjust"
  | "billing.controls"
  | "billing.key_limit"
  | "branch.abandon"
  | "branch.create"
  | "branch.merge"
  | "branch.rollback"
  | "delegation.revoke"
  | "developer_account.approve"
  | "developer_account.plan"
  | "developer_account.reinstate"
  | "developer_account.reject"
  | "developer_account.suspend"
  | "developer_signup.pause"
  | "developer_signup.resume"
  | "entry.delete"
  | "entry.purge"
  | "entry.restore"
  | "entry.trash"
  | "export.create"
  | "import.create"
  | "memory.correct"
  | "memory.dream.start"
  | "memory.dream.undo"
  | "memory.create"
  | "memory.exclude"
  | "memory.erase"
  | "memory.forget"
  | "memory.forget_request.undo"
  | "memory.proposal.approve"
  | "memory.proposal.reject"
  | "memory.review"
  | "memory.settings.update"
  | "memory.restore"
  | "memory.undo"
  | "memory.update"
  | "oauth.grant_create"
  | "oauth.grant_update"
  | "oauth.grant_revoke"
  | "oauth.code_replay"
  | "oauth.family_revoke"
  | "oauth.token_revoke"
  | "oauth.settings_update"
  | "principal.create"
  | "principal.update"
  | "proposal.approve"
  | "proposal.create"
  | "proposal.reject"
  | "proposal.withdraw"
  | "queue.job.bump"
  | "queue.job.retry"
  | "queue.plan.pause"
  | "queue.plan.resume"
  | "queue.tenant.bump"
  | "queue.tenant.cancel"
  | "queue.tenant.defer"
  | "queue.tenant.pause"
  | "queue.tenant.resume"
  | "snapshot.create"
  | "snapshot.delete"
  | "space.create"
  | "space.delete"
  | "space.transfer_owner"
  | "space.update"
  | "team.invite"
  | "team.invite_revoke"
  | "team.close"
  | "team.join"
  | "team.leave"
  | "team.member_remove"
  | "team.member_update"
  | "team.transfer_ownership"
  | "team.update"
  | "tree_job.cancel"
  | "webhook.create"
  | "webhook.delete"
  | "webhook.rotate_secret"
  | "webhook.update"

export type GovernanceEvent = Omit<AccessEvent, "action" | "outcome"> & { readonly action: GovernanceAction }

/**
 * Fills in the Space when an API key reads an entry by id, so `GET /v2/audit/events?space_id=` is complete without an
 * extra round trip. Evaluated only for key requests: for OIDC and delegated calls `$12` is NULL and the subquery is
 * never reached.
 */
const SPACE_OF_KEY_READ = `COALESCE($13::text, CASE
  WHEN $12::text IS NOT NULL AND $7::text IN ('entry', 'version') THEN
    (SELECT e.collection_id FROM entries AS e WHERE e.tenant = $2::text AND e.id = $8::text)
END)`

const INSERT_ACCESS_EVENT = `INSERT INTO access_events (
         id, tenant, principal_id, client_id, grant_id,
         action, resource_kind, resource_id, version_id, request_id, trace_id,
         key_id, space_id, outcome, client, client_name, client_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, ${SPACE_OF_KEY_READ}, $14, $15, $16, $17)`

function accessEventParams(auth: AuthContext, event: AccessEvent): readonly unknown[] {
  const context = currentContext()
  return [
    newId("acc"),
    auth.tenant_id,
    auth.principal_id,
    auth.delegation?.client_id ?? null,
    auth.delegation?.grant_id ?? null,
    event.action,
    event.resourceKind,
    event.resourceId ?? null,
    event.versionId ?? null,
    context?.request_id ?? null,
    context?.trace_id ?? null,
    auth.api_key?.key_id ?? null,
    event.spaceId ?? null,
    event.outcome ?? "allowed",
    // The client of the request (migration 0140). The key comes from the identity above, not from the slot: an audit
    // row names the credential that was authorized.
    ...writeAttributionColumns().slice(1),
  ]
}

/**
 * Writes one access event. Never throws.
 *
 * `request_id` and `trace_id` come from the current async context, as in `ingest/enqueue.ts`; they are NULL when the
 * event has no request to attribute it to.
 */
export async function recordAccessEvent(
  queryable: Queryable,
  auth: AuthContext,
  event: AccessEvent,
): Promise<void> {
  try {
    await queryable.query(INSERT_ACCESS_EVENT, accessEventParams(auth, event))
  } catch (error) {
    // A missing audit row is an acceptable degradation; failing the read is not. The error is swallowed but logged, so
    // an empty audit table can be explained.
    log.error(
      "access_event.write_failed",
      { action: event.action, resource_kind: event.resourceKind },
      error instanceof Error ? error : new TypeError("non-Error access event failure"),
    )
  }
}

/**
 * Writes a read event that must be persisted (`version.content_url`). Fetching bytes through a signed URL leaves no
 * second record, so the row is committed before the URL is signed; a failed write is a 500 and no URL is issued. Do not
 * use it for other read events: failing a read is worse than a missing audit row.
 */
export async function recordRequiredAccessEvent(
  queryable: Queryable,
  auth: AuthContext,
  event: AccessEvent,
): Promise<void> {
  try {
    await queryable.query(INSERT_ACCESS_EVENT, accessEventParams(auth, event))
  } catch (error) {
    log.error(
      "access_event.required_write_failed",
      { action: event.action, resource_kind: event.resourceKind },
      error instanceof Error ? error : new TypeError("non-Error access event failure"),
    )
    throw new EngineError("internal_error", 500, "the access could not be recorded")
  }
}

/**
 * Writes a governance event inside the action's transaction. Errors propagate, so a failed write rolls the transaction
 * back; that is the difference from `recordAccessEvent`. Does nothing when the developer API is off.
 *
 * Call it after the idempotent replay check, on the branch where the action actually happens: a replay is not a new
 * governance action.
 *
 * `access_events` has no lifecycle write fence. The fenced tables changed in the same transaction block writes for a
 * deleted tenant, so no fence is taken here.
 */
export async function recordGovernanceEvent(
  tx: Transaction,
  engine: Pick<Engine, "env">,
  auth: AuthContext,
  event: GovernanceEvent,
): Promise<void> {
  if (!developerApiEnabled(engine.env)) return
  await tx.query(INSERT_ACCESS_EVENT, accessEventParams(auth, event))
}

function attemptOutcome(error: unknown): AccessOutcome | undefined {
  // A deleted tenant has nothing to audit; a row would only be residue after deletion.
  if (isTenantLifecycleWriteRejected(error)) return undefined
  if (!(error instanceof EngineError)) return "failed"
  if (error.status === 403) return "denied"
  // Invalid parameters or a missing target: the action never started and nothing suggests an attempt to exceed
  // authority.
  return error.status >= 500 ? "failed" : undefined
}

/**
 * Records denied or failed governance attempts. The transaction has rolled back, so the row is written outside it,
 * best-effort, and the original error is rethrown. The success row is written by `command` inside the transaction.
 */
export async function auditGovernanceAttempt<T>(
  engine: Pick<Engine, "db" | "env">,
  auth: AuthContext,
  event: Omit<AccessEvent, "outcome">,
  command: () => Promise<T>,
): Promise<T> {
  try {
    return await command()
  } catch (error) {
    const outcome = attemptOutcome(error)
    if (outcome !== undefined && developerApiEnabled(engine.env)) {
      await recordAccessEvent(engine.db, auth, { ...event, outcome })
    }
    throw error
  }
}
