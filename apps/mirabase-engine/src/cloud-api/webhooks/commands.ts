import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import { changeCursor, parseChangeCursor, readChanges } from "../../change-feed/read.js"
import { guardTenantLifecycleWrite } from "../../db/tenant-lifecycle-fence.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { newId } from "../../ids.js"
import { recordGovernanceEvent } from "../../access/access-events.js"
import type { AuthContext } from "../../access/auth/index.js"
import { assertDelegatedSpaces } from "../delegation-bounds.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../../requests/idempotency.js"
import { lockOwnedSpace } from "../space-statements.js"
import { spaceWriteTransaction } from "../space-write-transaction.js"
import { scopeEngine } from "../../access/tenant-scope.js"
import type { WebhookSecretBox } from "../../webhooks/secret.js"
import { generateWebhookSecret } from "../../webhooks/secret.js"
import {
  countWebhooks, deleteWebhook, insertWebhook, lockWebhook, MAX_WEBHOOKS_PER_SPACE, replaceWebhookSecret, updateWebhook,
  WEBHOOK_ALL_OPS, WEBHOOK_DISABLED_REASONS, WEBHOOK_OPS, webhookNotFound, type DeliveryRow, type WebhookOp, type WebhookRow,
} from "../../webhooks/store.js"
import { parseWebhookUrl } from "../../webhooks/target.js"

/**
 * Webhook management. Requires `knowledge:manage` and ownership of the Space; key narrowing applies as usual. Lock
 * order: key `FOR SHARE`, then Space `FOR UPDATE` (`lockOwnedSpace`: owner, limit), then the webhook row. The claim and
 * outcome transactions lock only the webhook row, so no lock is taken in the opposite order.
 *
 * The idempotency ledger does not store secrets: a replay does not return `secret` (as with a key's `token`). A lost
 * secret is replaced with `rotate-secret`.
 */

const OpSchema = z.enum(WEBHOOK_OPS)

const OpsSchema = z.array(OpSchema).min(1).max(WEBHOOK_OPS.length)
  .refine((ops) => new Set(ops).size === ops.length, "ops cannot repeat")

/**
 * With processing events on, three more ops are accepted, eight at most. With them off the schema above is used and
 * responses are unchanged.
 */
const ProcessingOpsSchema = z.array(z.enum(WEBHOOK_ALL_OPS)).min(1).max(WEBHOOK_ALL_OPS.length)
  .refine((ops) => new Set(ops).size === ops.length, "ops cannot repeat")

const DescriptionSchema = z.string().max(256).regex(/^[^\p{Cc}]*$/u, "description cannot contain control characters")

export const CreateWebhookRequestSchema = z.object({
  url: z.string().min(1).max(4096),
  ops: OpsSchema.optional(),
  description: DescriptionSchema.optional(),
  cursor: z.string().min(1).max(1024).optional(),
}).strict()

export const UpdateWebhookRequestSchema = z.object({
  url: z.string().min(1).max(4096).optional(),
  ops: OpsSchema.optional(),
  description: DescriptionSchema.nullable().optional(),
  status: z.enum(["active", "disabled"]).optional(),
  reset_cursor: z.literal(true).optional(),
}).strict().refine((input) => Object.keys(input).length > 0, "nothing to change")

/** Request bodies when processing events are on: only `ops` accepts three more values. */
export const CreateWebhookWithProcessingRequestSchema = CreateWebhookRequestSchema.extend({ ops: ProcessingOpsSchema.optional() }).strict()

export const UpdateWebhookWithProcessingRequestSchema = z.object({
  url: z.string().min(1).max(4096).optional(),
  ops: ProcessingOpsSchema.optional(),
  description: DescriptionSchema.nullable().optional(),
  status: z.enum(["active", "disabled"]).optional(),
  reset_cursor: z.literal(true).optional(),
}).strict().refine((input) => Object.keys(input).length > 0, "nothing to change")

export const DeveloperWebhookSchema = z.object({
  id: z.string(),
  space_id: z.string(),
  url: z.string(),
  ops: z.array(z.enum(WEBHOOK_ALL_OPS)),
  description: z.string().optional(),
  status: z.enum(["active", "disabled"]),
  disabled_reason: z.enum(WEBHOOK_DISABLED_REASONS).optional(),
  cursor: z.string(),
  consecutive_failures: z.number().int(),
  last_success_at: z.string().optional(),
  last_failure_at: z.string().optional(),
  next_attempt_at: z.string().optional(),
  created_by_principal_id: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict()

export type DeveloperWebhook = Readonly<z.infer<typeof DeveloperWebhookSchema>>

const RotatedSecretSchema = z.object({ webhook_id: z.string(), secret: z.string().optional() }).strict()

export type RotatedSecret = Readonly<z.infer<typeof RotatedSecretSchema>>

export function developerWebhook(row: WebhookRow): DeveloperWebhook {
  return {
    id: row.id,
    space_id: row.space_id,
    url: row.url,
    ops: [...row.ops],
    ...(row.description === null ? {} : { description: row.description }),
    status: row.status,
    ...(row.disabled_reason === null ? {} : { disabled_reason: row.disabled_reason }),
    cursor: changeCursor({ tenantId: row.tenant, spaceId: row.space_id }, BigInt(row.cursor_seq)),
    consecutive_failures: row.consecutive_failures,
    ...(row.last_success_at === null ? {} : { last_success_at: row.last_success_at }),
    ...(row.last_failure_at === null ? {} : { last_failure_at: row.last_failure_at }),
    ...(row.status !== "active" || row.next_attempt_at === null ? {} : { next_attempt_at: row.next_attempt_at }),
    created_by_principal_id: row.principal_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export function developerDelivery(row: DeliveryRow) {
  return {
    id: row.id,
    delivery_id: row.delivery_id,
    first_seq: Number(row.first_seq),
    last_seq: Number(row.last_seq),
    event_count: row.event_count,
    attempt: row.attempt,
    outcome: row.outcome,
    ...(row.http_status === null ? {} : { http_status: row.http_status }),
    ...(row.error_code === null ? {} : { error_code: row.error_code }),
    duration_ms: row.duration_ms,
    created_at: row.created_at,
  }
}

export function webhooksUnavailable(): EngineError {
  return new EngineError("webhooks_unavailable", 503, "webhooks are not configured on this deployment", undefined, false)
}

/** Checked first by write endpoints: without an encryption key the response is 503 and the database is not touched. */
export function requireSecrets(engine: Engine): WebhookSecretBox {
  const secrets = engine.webhooks.secrets
  if (secrets === undefined) throw webhooksUnavailable()
  return secrets
}

/**
 * First half of a management transaction: fence, delegation boundary, key `FOR SHARE`, then Space `FOR UPDATE` (owner).
 */
async function lockForManagement(tx: Transaction, auth: AuthContext, spaceId: string): Promise<void> {
  await guardTenantLifecycleWrite(tx, auth.tenant_id)
  assertDelegatedSpaces(auth, [spaceId])
  await lockOwnedSpace(tx, auth, spaceId)
}

/**
 * Management of a webhook addressed without a Space in the path: locks the webhook row after the Space lock. An
 * invisible webhook returns the same 404 as a missing one.
 */
async function lockManagedWebhook(tx: Transaction, auth: AuthContext, spaceId: string, webhookId: string): Promise<WebhookRow> {
  try {
    await lockForManagement(tx, auth, spaceId)
  } catch (error) {
    if (error instanceof EngineError && error.status === 404) throw webhookNotFound()
    throw error
  }
  const row = await lockWebhook(tx, auth.tenant_id, webhookId)
  if (row === undefined || row.space_id !== spaceId) throw webhookNotFound()
  return row
}

export type CreatedWebhook = DeveloperWebhook & { readonly secret?: string }

export async function createWebhook(
  engine: Engine,
  auth: AuthContext,
  command: {
    readonly spaceId: string
    readonly input: z.infer<typeof CreateWebhookWithProcessingRequestSchema>
    readonly idempotencyKey: string | undefined
  },
): Promise<CreatedWebhook> {
  const secrets = requireSecrets(engine)
  const url = parseWebhookUrl(command.input.url)
  const ops: readonly WebhookOp[] = command.input.ops ?? WEBHOOK_OPS
  const scope = { tenantId: auth.tenant_id, spaceId: command.spaceId }
  const after = command.input.cursor === undefined ? undefined : parseChangeCursor(scope, command.input.cursor)
  const scoped = scopeEngine(engine, auth)
  return spaceWriteTransaction(scoped, async (tx): Promise<CreatedWebhook> => {
    await lockForManagement(tx, auth, command.spaceId)
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:webhooks:create",
      input: {
        space_id: command.spaceId, url, ops: [...ops], description: command.input.description ?? null,
        cursor: command.input.cursor ?? null,
      },
      responseSchema: DeveloperWebhookSchema,
    })
    if (decision?.kind === "replay") return decision.body
    if (await countWebhooks(tx, scope) >= MAX_WEBHOOKS_PER_SPACE) {
      throw new EngineError("too_many_webhooks", 409, `a Space holds at most ${String(MAX_WEBHOOKS_PER_SPACE)} webhooks`)
    }
    // A cursor outside retention or beyond the head gets the same answer as `changes`: 410 now, instead of disabling
    // the webhook at the first delivery.
    if (after !== undefined) await readChanges(tx, scope, { after, limit: 1 })
    const id = newId("whk")
    const secret = generateWebhookSecret()
    const row = await insertWebhook(tx, scope, {
      id, url, description: command.input.description, ops, principalId: auth.principal_id, keyId: auth.api_key?.key_id,
      secret: secrets.seal(secret, { tenantId: auth.tenant_id, webhookId: id }), cursorSeq: after,
    })
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "webhook.create", resourceKind: "webhook", resourceId: id, spaceId: command.spaceId,
    })
    const body = developerWebhook(row)
    await completeOptionalIdempotentCommand({ tx, decision, status: 201, body })
    return { ...body, secret }
  })
}

export async function updateWebhookCommand(
  engine: Engine,
  auth: AuthContext,
  command: {
    readonly spaceId: string
    readonly webhookId: string
    readonly input: z.infer<typeof UpdateWebhookWithProcessingRequestSchema>
    readonly idempotencyKey: string | undefined
  },
): Promise<DeveloperWebhook> {
  requireSecrets(engine)
  const { input } = command
  const url = input.url === undefined ? undefined : parseWebhookUrl(input.url)
  const scoped = scopeEngine(engine, auth)
  return spaceWriteTransaction(scoped, async (tx): Promise<DeveloperWebhook> => {
    const row = await lockManagedWebhook(tx, auth, command.spaceId, command.webhookId)
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:webhooks:update",
      input: { webhook_id: command.webhookId, ...input, ...(url === undefined ? {} : { url }) },
      responseSchema: DeveloperWebhookSchema,
    })
    if (decision?.kind === "replay") return decision.body
    // A webhook disabled for an expired cursor must restart from now when reopened: the events after its old position
    // were removed by retention.
    if (input.status === "active" && row.status === "disabled" && row.disabled_reason === "cursor_expired" && input.reset_cursor !== true) {
      throw new EngineError("validation_error", 422, "this webhook's cursor expired; reopen it with reset_cursor: true", "reset_cursor")
    }
    const updated = await updateWebhook(tx, row, {
      ...(url === undefined ? {} : { url }),
      ...(input.ops === undefined ? {} : { ops: input.ops }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.reset_cursor === undefined ? {} : { resetCursor: true }),
    })
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "webhook.update", resourceKind: "webhook", resourceId: command.webhookId, spaceId: command.spaceId,
    })
    const body = developerWebhook(updated)
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body })
    return body
  })
}

/** Deleting does not need the encryption key, so a deployment without one can still remove webhooks. */
export async function deleteWebhookCommand(
  engine: Engine,
  auth: AuthContext,
  command: { readonly spaceId: string; readonly webhookId: string },
): Promise<void> {
  const scoped = scopeEngine(engine, auth)
  await spaceWriteTransaction(scoped, async (tx) => {
    await lockManagedWebhook(tx, auth, command.spaceId, command.webhookId)
    await deleteWebhook(tx, auth.tenant_id, command.webhookId)
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "webhook.delete", resourceKind: "webhook", resourceId: command.webhookId, spaceId: command.spaceId,
    })
  })
}

/** Rotates the secret immediately, without an overlap period. A replay returns only `webhook_id`. */
export async function rotateWebhookSecret(
  engine: Engine,
  auth: AuthContext,
  command: { readonly spaceId: string; readonly webhookId: string; readonly idempotencyKey: string | undefined },
): Promise<RotatedSecret> {
  const secrets = requireSecrets(engine)
  const scoped = scopeEngine(engine, auth)
  return spaceWriteTransaction(scoped, async (tx): Promise<RotatedSecret> => {
    const row = await lockManagedWebhook(tx, auth, command.spaceId, command.webhookId)
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:webhooks:rotate-secret",
      input: { webhook_id: command.webhookId }, responseSchema: RotatedSecretSchema,
    })
    if (decision?.kind === "replay") return decision.body
    const secret = generateWebhookSecret()
    await replaceWebhookSecret(tx, row, secrets.seal(secret, { tenantId: row.tenant, webhookId: row.id }))
    await recordGovernanceEvent(tx, scoped, auth, {
      action: "webhook.rotate_secret", resourceKind: "webhook", resourceId: command.webhookId, spaceId: command.spaceId,
    })
    await completeOptionalIdempotentCommand({ tx, decision, status: 200, body: { webhook_id: row.id } })
    return { webhook_id: row.id, secret }
  })
}
