import { createHash } from "node:crypto"
import { z } from "zod"

import { acquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { Queryable, Transaction } from "@mirabase/database"
import { EngineError } from "../engine-error.js"
import { parseIdempotencyKey } from "./idempotency-key.js"

type IdempotencyCommand<T> = {
  readonly auth: {
    readonly tenant_id: string
    readonly principal_id: string
    readonly api_key?: { readonly key_id: string }
  }
  readonly key: string | undefined
  readonly operation: string
  readonly input: unknown
  readonly responseSchema: z.ZodType<T>
}

export type IdempotencyDecision<T> =
  | {
    readonly kind: "proceed"
    readonly storageKey: string
    readonly fingerprint: string
    readonly tenantId: string
    readonly principalId: string
    readonly key: string
  }
  | {
    readonly kind: "replay"
    readonly body: T
    /**
     * Status code recorded at first execution: one command may return 200 (existing) or 201 (created), and a replay
     * must return the same.
     */
    readonly status: number
  }

type CompleteIdempotentCommand<T> = {
  readonly tx: Transaction
  readonly decision: IdempotencyDecision<T>
  readonly status: number
  readonly body: T
}

export const CLOUD_IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60

/** Key prefix of answer replays (`answer-replay.ts`) in this ledger; it cannot collide with write-command keys. */
export const ANSWER_REPLAY_PREFIX = "answer-retry:"

/**
 * Removes all answer replays of the tenant. After a purge, a Space deletion or any memory write, old text must not
 * survive in replays for 24 hours. Only `answer-retry:` rows are touched; idempotency records of write commands stay.
 * It lives here, not in `answer-replay.ts`, so that `entries/` and `lifecycle/` gain no dependency on
 * `cloud-api/resources/`.
 */
export async function forgetAnswerReplays(db: Queryable, tenant: string): Promise<void> {
  await db.query(
    "DELETE FROM cloud_idempotency_ledger WHERE tenant = $1 AND starts_with(idempotency_key, $2)",
    [tenant, ANSWER_REPLAY_PREFIX],
  )
}

/**
 * Drops the stored replies that carry the text of these memories: the receipt of `POST /v2/memories` (its `id`) and of
 * a correction (the new memory, whose `supersedes` names the corrected one). Called when a memory is erased, so a retry
 * with the old key cannot read the text back; such a retry then runs again as a new request. The ledger holds a day of
 * replies per tenant, so the scan is short.
 */
export async function forgetMemoryReplays(db: Queryable, tenant: string, memoryIds: readonly string[]): Promise<void> {
  if (memoryIds.length === 0) return
  await db.query(
    `DELETE FROM cloud_idempotency_ledger
      WHERE tenant = $1 AND jsonb_typeof(response_body) = 'object'
        AND (response_body ->> 'id' = ANY($2::text[]) OR response_body ->> 'supersedes' = ANY($2::text[]))`,
    [tenant, [...new Set(memoryIds)]],
  )
}

const StoredCommandSchema = z.object({
  request_fingerprint: z.string(),
  response_status: z.number().int(),
  response_body: z.unknown(),
}).strict()

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stableValue(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableValue(value[key])}`).join(",")}}`
  }
  if (typeof value === "string") return JSON.stringify(value)
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return "undefined"
}

/**
 * The ledger is isolated by principal, but two keys of one principal may be narrowed to different Spaces. Without
 * separating them, one key could replay a receipt from another Space with a key the other used. Hashed, not
 * concatenated, so the length is fixed and stays under the key length limit.
 */
function ledgerKey(auth: IdempotencyCommand<unknown>["auth"], rawKey: string | undefined): string {
  const parsedKey = parseIdempotencyKey(rawKey)
  const apiKeyId = auth.api_key?.key_id
  return apiKeyId === undefined ? parsedKey
    : `key:${createHash("sha256").update(`${apiKeyId}\0${parsedKey}`, "utf8").digest("hex")}`
}

/**
 * Reports whether this caller has used the key before. It only decides whether to take the replay path; the fingerprint
 * and target authorization are still checked by `beginIdempotentCommand` in the write transaction.
 */
export async function idempotentRecordExists(
  queryable: Queryable,
  auth: IdempotencyCommand<unknown>["auth"],
  rawKey: string,
): Promise<boolean> {
  const result = await queryable.query(
    `SELECT 1 FROM cloud_idempotency_ledger
      WHERE tenant = $1 AND principal_id = $2 AND idempotency_key = $3
        AND expires_at > clock_timestamp()`,
    [auth.tenant_id, auth.principal_id, ledgerKey(auth, rawKey)],
  )
  return result.rows.length > 0
}

export async function beginIdempotentCommand<T>(
  tx: Transaction,
  command: IdempotencyCommand<T>,
): Promise<IdempotencyDecision<T>> {
  const key = ledgerKey(command.auth, command.key)
  const storageKey = `cloud:idempotency:${createHash("sha256")
    .update(`${command.auth.tenant_id}\0${command.auth.principal_id}\0${key}`, "utf8")
    .digest("hex")}`
  const fingerprint = createHash("sha256")
    .update(stableValue({ operation: command.operation, input: command.input }), "utf8")
    .digest("hex")
  await acquireAdvisoryXactLock(tx, ["cloud-idempotency", storageKey])
  // Expiry is enforced against the database clock. Deleting before reading means an
  // expired key starts a fresh command under the same transaction-scoped lock.
  await tx.query(
    `DELETE FROM cloud_idempotency_ledger
      WHERE tenant = $1 AND principal_id = $2 AND idempotency_key = $3
        AND expires_at <= clock_timestamp()`,
    [command.auth.tenant_id, command.auth.principal_id, key],
  )
  const result = await tx.query<{
    readonly request_fingerprint: string
    readonly response_status: number
    readonly response_body: unknown
  }>(
    `SELECT request_fingerprint, response_status, response_body
       FROM cloud_idempotency_ledger
      WHERE tenant = $1 AND principal_id = $2 AND idempotency_key = $3`,
    [command.auth.tenant_id, command.auth.principal_id, key],
  )
  const row = result.rows[0]
  if (row === undefined) {
    return {
      kind: "proceed",
      storageKey,
      fingerprint,
      tenantId: command.auth.tenant_id,
      principalId: command.auth.principal_id,
      key,
    }
  }
  const stored = StoredCommandSchema.parse(row)
  if (stored.request_fingerprint !== fingerprint) {
    throw new EngineError("conflict", 409, "Idempotency-Key was already used with different input", "Idempotency-Key")
  }
  if (stored.response_status === 410) throw new EngineError("gone", 410, "The command's entry was purged")
  return { kind: "replay", body: command.responseSchema.parse(stored.response_body), status: stored.response_status }
}

export async function completeIdempotentCommand<T>(command: CompleteIdempotentCommand<T>): Promise<void> {
  const { decision } = command
  if (decision.kind === "replay") return
  await command.tx.query(
    `INSERT INTO cloud_idempotency_ledger (
       tenant, principal_id, idempotency_key, request_fingerprint,
       response_status, response_body, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb,
               clock_timestamp() + make_interval(secs => $7::int))`,
    [
      decision.tenantId,
      decision.principalId,
      decision.key,
      decision.fingerprint,
      command.status,
      JSON.stringify(command.body),
      CLOUD_IDEMPOTENCY_TTL_SECONDS,
    ],
  )
}

/**
 * `Idempotency-Key` is optional on `/v2`: without it nothing is recorded and nothing replays. `/v1` commands require it
 * and call `beginIdempotentCommand` directly.
 */
export async function beginOptionalIdempotentCommand<T>(
  tx: Transaction,
  command: IdempotencyCommand<T>,
): Promise<IdempotencyDecision<T> | undefined> {
  return command.key === undefined ? undefined : beginIdempotentCommand(tx, command)
}

export async function completeOptionalIdempotentCommand<T>(
  command: Omit<CompleteIdempotentCommand<T>, "decision"> & {
    readonly decision: IdempotencyDecision<T> | undefined
  },
): Promise<void> {
  const { decision } = command
  if (decision !== undefined) await completeIdempotentCommand({ ...command, decision })
}
