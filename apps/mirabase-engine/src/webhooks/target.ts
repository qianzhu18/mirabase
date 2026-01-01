import { lookup as dnsLookup } from "node:dns/promises"
import { BlockList, isIP } from "node:net"

import { blockedHostname, isPrivateIp, isReservedAddress } from "../adapters/snapshot.js"
import { EngineError } from "../engine-error.js"
import { WebhookAttemptError } from "./transport.js"

/**
 * The two checks on a webhook address.
 *
 * - Create and update check only the shape (`parseWebhookUrl`): `https:`, no username or password, port 443 only, a
 *   host that is neither a private IP literal nor a `localhost`-like name. DNS is not resolved here: results change, so
 *   that check runs at delivery.
 * - Every delivery resolves again (`resolveWebhookTarget`). If any address is private, loopback, link-local (including
 *   169.254.169.254), unique local (including `fd00:ec2::254`), CGNAT, benchmarking, documentation, multicast or
 *   reserved, or a private address embedded in a mapped or NAT64/6to4 form, no connection is made.
 *   `MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES` has no effect: it exists for fetching web pages locally, and webhooks
 *   always use the strictest rules.
 */

export const MAX_WEBHOOK_URL_LENGTH = 2048

// The ranges blocked beyond `isPrivateIp` (documentation, IPv6 multicast, Teredo, the NAT64 local-use prefix, the
// discard prefix) come from the table shared with web page fetching: `isReservedAddress` in `adapters/snapshot.ts`.
// Space webhooks and billing alert webhooks both pass this check.

/**
 * IPv6 forms that embed IPv4 are rejected as whole ranges: IPv4-compatible ::/96 (deprecated), IPv4-mapped
 * ::ffff:0:0/96, SIIT ::ffff:0:0:0/96 and 6to4 2002::/16 (deprecated). A public receiver has no need for them, and they
 * are rejected even when the embedded IPv4 is public, which avoids inspecting each form. NAT64 64:ff9b::/96 is judged
 * by its embedded IPv4 (`isPrivateIp`), because DNS64 on an IPv6-only network resolves public IPv4 hosts to it. Check
 * IPv6 addresses only: `BlockList` compares the mapped form of an IPv4 address against IPv6 ranges, so this list would
 * block every IPv4 address.
 */
const EMBEDDED_IPV4_FORMS = (() => {
  const list = new BlockList()
  list.addSubnet("::", 96, "ipv6")
  list.addSubnet("::ffff:0:0", 96, "ipv6")
  list.addSubnet("::ffff:0:0:0", 96, "ipv6")
  list.addSubnet("2002::", 16, "ipv6")
  return list
})()

/** Whether a connection to this address is blocked. An unrecognized address is always blocked. */
export function isBlockedWebhookAddress(address: string): boolean {
  const value = address.trim().replace(/^\[|\]$/gu, "").split("%")[0] ?? ""
  const family = isIP(value)
  if (family === 0) return true
  if (isPrivateIp(value, { allowSpecialUseRanges: false })) return true
  if (family === 6 && EMBEDDED_IPV4_FORMS.check(value, "ipv6")) return true
  return isReservedAddress(value)
}

export function invalidWebhookUrl(message: string): EngineError {
  return new EngineError("invalid_webhook_url", 422, message, "url")
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase()
}

/** Validates the shape on create and update and returns the normalized URL text. */
export function parseWebhookUrl(raw: string): string {
  if (raw.length > MAX_WEBHOOK_URL_LENGTH) throw invalidWebhookUrl(`url is limited to ${String(MAX_WEBHOOK_URL_LENGTH)} characters`)
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw invalidWebhookUrl("url is not a valid absolute URL")
  }
  if (url.protocol !== "https:") throw invalidWebhookUrl("url must use https")
  if (url.username !== "" || url.password !== "") throw invalidWebhookUrl("url cannot contain credentials")
  // `URL` normalizes port 443 to an empty string and keeps every other port.
  if (url.port !== "") throw invalidWebhookUrl("url must use port 443")
  if (url.hash !== "") throw invalidWebhookUrl("url cannot contain a fragment")
  const host = hostOf(url)
  if (host === "") throw invalidWebhookUrl("url has no host")
  if (isIP(host) !== 0) {
    if (isBlockedWebhookAddress(host)) throw invalidWebhookUrl("url points to a private or reserved address")
  } else {
    if (blockedHostname(host)) throw invalidWebhookUrl("url points to a local host name")
    // A single-label name can only resolve through a search domain, to an internal host.
    if (!host.includes(".")) throw invalidWebhookUrl("url host must be a fully qualified domain name")
  }
  const normalized = url.href
  if (normalized.length > MAX_WEBHOOK_URL_LENGTH) throw invalidWebhookUrl(`url is limited to ${String(MAX_WEBHOOK_URL_LENGTH)} characters`)
  return normalized
}

/** Resolves a hostname to all its addresses. Tests inject a fake. Stops waiting when the abort signal fires. */
export type WebhookHostResolver = (hostname: string, signal: AbortSignal) => Promise<readonly string[]>

export const resolveWebhookHost: WebhookHostResolver = async (hostname, signal) => {
  signal.throwIfAborted()
  const aborted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })
  // Prevents an unhandled rejection: when resolution finishes first, this promise is never awaited.
  aborted.catch(() => undefined)
  const resolved = await Promise.race([dnsLookup(hostname, { all: true, verbatim: true }), aborted])
  return resolved.map((entry) => entry.address)
}

export type WebhookTarget = { readonly url: URL; readonly addresses: readonly string[] }

/**
 * Resolves and validates at delivery. The shape is checked again under the current rules (which only tighten), and if
 * any resolved address is blocked no connection is made: picking a public address from a set that includes an internal
 * one does not stop rebinding.
 */
export async function resolveWebhookTarget(raw: string, resolveHost: WebhookHostResolver, signal: AbortSignal): Promise<WebhookTarget> {
  let url: URL
  try {
    url = new URL(parseWebhookUrl(raw))
  } catch (error) {
    throw new WebhookAttemptError("blocked_address", "webhook URL no longer passes validation", { cause: error })
  }
  const host = hostOf(url)
  let addresses: readonly string[]
  if (isIP(host) !== 0) {
    addresses = [host]
  } else {
    try {
      addresses = await resolveHost(host, signal)
    } catch (error) {
      const timedOut = signal.aborted && signal.reason instanceof Error && signal.reason.name === "TimeoutError"
      throw new WebhookAttemptError(timedOut ? "timeout" : "network", "webhook host did not resolve", { cause: error })
    }
  }
  if (addresses.length === 0) throw new WebhookAttemptError("network", "webhook host has no address")
  if (addresses.some(isBlockedWebhookAddress)) {
    throw new WebhookAttemptError("blocked_address", "webhook host resolves to a private or reserved address")
  }
  return { url, addresses }
}
