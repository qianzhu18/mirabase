import { createHmac, timingSafeEqual } from "node:crypto"

/**
 * The one webhook signature scheme Mirabase sends: customer webhooks (`cloud-api/webhooks/deliver.ts`, header
 * `Mirabase-Signature`) and the operator notifier (`costs/operator-notifier.ts`, header `X-Mirabase-Signature`).
 *
 * `t=<unix seconds>,v1=<hex(HMAC-SHA256(secret, t + "." + body))>`. The timestamp is inside the MAC, so a captured message
 * cannot be replayed outside the receiver's window.
 * Receivers verify with `verifyWebhookSignature` (the SDKs carry the same algorithm): reject a missing or malformed
 * header, a timestamp more than `toleranceSeconds` (default 300) away from their clock, and any `v1` that does not match
 * in constant time. Several `v1` values may appear (dual signing while a secret rotates); one match is enough. Receivers
 * that must not act twice also remember the `t` + signature pairs they accepted for the length of the window.
 */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300

/** The header value. `timestamp` is unix seconds. */
export function signWebhookPayload(secret: string, timestamp: number, body: string): string {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new RangeError("webhook timestamp must be unix seconds")
  const digest = createHmac("sha256", secret).update(`${String(timestamp)}.${body}`, "utf8").digest("hex")
  return `t=${String(timestamp)},v1=${digest}`
}

const TIMESTAMP = /^\d{1,12}$/u
const DIGEST = /^[0-9a-f]{64}$/u

/** Receiver-side check. `nowSeconds` comes from the caller (tests pin it). */
export function verifyWebhookSignature(input: {
  readonly secret: string
  readonly header: string
  readonly body: string
  readonly nowSeconds: number
  readonly toleranceSeconds?: number
}): boolean {
  const tolerance = input.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS
  if (!Number.isFinite(tolerance) || tolerance < 0 || !Number.isFinite(input.nowSeconds)) return false
  if (input.header.length > 1_024) return false
  const parts = input.header.split(",").map((part) => {
    const separator = part.indexOf("=")
    return separator < 0 ? [part.trim(), undefined] as const : [part.slice(0, separator).trim(), part.slice(separator + 1).trim()] as const
  })
  const stamps = parts.filter(([name]) => name === "t")
  // Exactly one timestamp: with two, which one the MAC covered would depend on the parser.
  const timestamp = stamps.length === 1 ? stamps[0]?.[1] : undefined
  if (timestamp === undefined || !TIMESTAMP.test(timestamp)) return false
  if (Math.abs(input.nowSeconds - Number(timestamp)) > tolerance) return false
  const expected = Buffer.from(signWebhookPayload(input.secret, Number(timestamp), input.body).split("v1=")[1] ?? "", "hex")
  let matched = false
  for (const [name, value] of parts) {
    if (name !== "v1" || value === undefined || !DIGEST.test(value)) continue
    // Compare every candidate: the time taken does not tell which one matched.
    if (timingSafeEqual(Buffer.from(value, "hex"), expected)) matched = true
  }
  return matched
}
