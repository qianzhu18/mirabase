import { createHash } from "node:crypto"

import type { Context } from "hono"

import { parseIdempotencyKey } from "../requests/idempotency-key.js"

import type { CloudHonoEnv } from "./http.js"

import type { RequestChargeOptions, RequestOperation, RequestUsageView } from "../hosted-seam/request-charge.js"

export { REQUEST_OPERATIONS, type RequestBilling, type RequestChargeOptions, type RequestOperation, type RequestUsageView } from "../hosted-seam/request-charge.js"

/**
 * For a route that reports its cost in the body: take the flat request charge now and return the request's usage, or
 * `undefined` when the account is not on prepaid tokens (the body then has no `usage`, exactly as before).
 */
export async function chargeAndReport(
  context: Context<CloudHonoEnv>,
  operation: RequestOperation,
  options: RequestChargeOptions = {},
): Promise<RequestUsageView | undefined> {
  const billing = context.get("billing")
  if (billing === undefined) return undefined
  await billing.charge(operation, options)
  return billing.usage()
}

/**
 * The retry key of a billable read: `undefined` without an `Idempotency-Key` header. Bound to the
 * API key (or principal), the operation and the canonical request body, hashed: the same header on a different request is a
 * different key, so reusing one header does not make other reads free. An invalid header is the usual 422.
 */
export function billableReadRetryKey(
  context: Context<CloudHonoEnv>,
  auth: { readonly principal_id: string; readonly api_key?: { readonly key_id: string } },
  operation: string,
  body: unknown,
): string | undefined {
  const header = context.req.header("idempotency-key")
  if (header === undefined) return undefined
  const key = parseIdempotencyKey(header)
  const owner = auth.api_key === undefined ? `principal:${auth.principal_id}` : `key:${auth.api_key.key_id}`
  return createHash("sha256").update(`${owner}\0${key}\0${operation}\0${stableJson(body)}`, "utf8").digest("hex")
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined"
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  const record = value as Readonly<Record<string, unknown>>
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`
}
