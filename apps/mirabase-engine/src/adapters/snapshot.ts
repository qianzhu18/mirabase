import { lookup as dnsLookup } from "node:dns/promises"
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http"
import { request as httpsRequest } from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"
import { Readable } from "node:stream"

import { decodeTextBytes } from "@mirabase/document-parsing"
import { log } from "../observability/logger.js"
import { abortReason, throwIfAborted } from "./abort.js"
import { withDeclaredHtmlCharset } from "./parsers.js"
import { replaceClosed, throughLast } from "../security/closed-spans.js"

// allow: SIZE_OK — SSRF validation, redirect traversal, and bounded transport are one security state machine.

export type SnapshotTransportErrorCode =
  | "invalid_url"
  | "unsupported_protocol"
  | "private_host"
  | "private_address"
  | "dns_error"
  | "redirect_limit"
  | "depth_limit"
  | "byte_limit"
  | "timeout"
  | "network"

export class SnapshotTransportError extends Error {
  override readonly name = "SnapshotTransportError"

  constructor(
    readonly code: SnapshotTransportErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

export type SnapshotLimits = {
  readonly maxRedirects: number
  readonly maxBytes: number
  readonly timeoutMs: number
  readonly maxDepth: number
}

export const DEFAULT_SNAPSHOT_LIMITS = {
  maxRedirects: 5,
  maxBytes: 4 * 1024 * 1024,
  timeoutMs: 15_000,
  maxDepth: 8,
} as const satisfies SnapshotLimits

export type SnapshotFetch = (
  url: string,
  init: RequestInit,
  validatedAddresses?: readonly string[],
) => Promise<Response>
export type SnapshotHostResolver = (hostname: string) => Promise<readonly string[]>

export type SnapshotRequest = {
  readonly url: string
  readonly headers?: Readonly<Record<string, string>>
  readonly depth?: number
  readonly maxBytes?: number
  /**
   * The caller's abort signal (its job was cancelled, deleted or lost its lease): aborting stops the in-flight request
   * instead of waiting for the timeout.
   */
  readonly signal?: AbortSignal
}

export type SnapshotResponse = {
  readonly url: string
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
}

export interface SnapshotTransport {
  readonly limits: SnapshotLimits
  readonly request: (input: SnapshotRequest) => Promise<SnapshotResponse>
  readonly validateUrl: (rawUrl: string) => Promise<URL>
}

function positiveInteger(value: number, fallback: number): number {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function normalizeLimits(overrides: Partial<SnapshotLimits> | undefined): SnapshotLimits {
  return {
    maxRedirects: positiveInteger(overrides?.maxRedirects ?? DEFAULT_SNAPSHOT_LIMITS.maxRedirects, DEFAULT_SNAPSHOT_LIMITS.maxRedirects),
    maxBytes: positiveInteger(overrides?.maxBytes ?? DEFAULT_SNAPSHOT_LIMITS.maxBytes, DEFAULT_SNAPSHOT_LIMITS.maxBytes),
    timeoutMs: positiveInteger(overrides?.timeoutMs ?? DEFAULT_SNAPSHOT_LIMITS.timeoutMs, DEFAULT_SNAPSHOT_LIMITS.timeoutMs),
    maxDepth: positiveInteger(overrides?.maxDepth ?? DEFAULT_SNAPSHOT_LIMITS.maxDepth, DEFAULT_SNAPSHOT_LIMITS.maxDepth),
  }
}

function parseIpv4(value: string): readonly number[] | undefined {
  const parts = value.split(".")
  if (parts.length !== 4) return undefined
  const numbers = parts.map((part) => Number(part))
  if (numbers.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return undefined
  return numbers
}

function expandIpv6(value: string): readonly number[] | undefined {
  const normalized = value.split("%")[0]?.toLowerCase()
  if (normalized === undefined || normalized === "") return undefined
  const mappedIndex = normalized.lastIndexOf(":")
  const tail = normalized.includes(".") ? normalized.slice(mappedIndex + 1) : undefined
  const withoutTail = tail === undefined ? normalized : normalized.slice(0, mappedIndex + 1) + "0:0"
  const leftRight = withoutTail.split("::")
  if (leftRight.length > 2) return undefined
  const left = leftRight[0] === "" ? [] : leftRight[0]?.split(":") ?? []
  const right = leftRight.length === 2 && leftRight[1] !== "" ? leftRight[1]?.split(":") ?? [] : []
  const groups = [...left, ...right]
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return undefined
  const expanded = leftRight.length === 2 ? [...left, ...Array(8 - groups.length).fill("0"), ...right] : groups
  if (expanded.length !== 8) return undefined
  const parsed = expanded.map((group) => Number.parseInt(group, 16))
  if (tail === undefined) return parsed
  const ipv4 = parseIpv4(tail)
  if (ipv4 === undefined) return undefined
  return [...parsed.slice(0, 6), (ipv4[0] ?? 0) * 256 + (ipv4[1] ?? 0), (ipv4[2] ?? 0) * 256 + (ipv4[3] ?? 0)]
}

/** The two special-use ranges that can be allowed for page fetches; see `PrivateIpOptions.allowSpecialUseRanges`. */
export type SpecialUseRange = "cgnat" | "benchmark"

export type PrivateIpOptions = {
  /**
   * Allows carrier-grade NAT 100.64/10 (`cgnat`) and benchmarking 198.18/15 (`benchmark`); `true` allows both. Local
   * and self-hosted engines often sit behind a fake-ip proxy (the TUN of Clash / Surge resolves every domain to
   * 198.18.x.x) or Tailscale (100.64/10), where blocking these ranges blocks every fetch. Off by default (see
   * `MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES`). Cloud metadata addresses inside the ranges stay blocked.
   */
  readonly allowSpecialUseRanges?: boolean | readonly SpecialUseRange[]
}

function allowsSpecialUse(options: PrivateIpOptions, range: SpecialUseRange): boolean {
  const allowed = options.allowSpecialUseRanges
  return allowed === true || (Array.isArray(allowed) && allowed.includes(range))
}

export function isPrivateIp(address: string, options: PrivateIpOptions = {}): boolean {
  const value = address.trim().replace(/^\[|\]$/g, "").split("%")[0]?.toLowerCase() ?? ""
  const ipv4 = parseIpv4(value)
  if (ipv4 !== undefined) {
    const [first = 0, second = 0, third = 0, fourth = 0] = ipv4
    const isCgnat = first === 100 && second >= 64 && second <= 127
    const isBenchmark = first === 198 && (second === 18 || second === 19)
    // Alibaba Cloud's instance metadata service, 100.100.100.200, sits inside 100.64/10: allowing the range must not
    // make instance credentials fetchable. The other providers' metadata addresses are in ranges that are never
    // allowed (169.254/16, 192.0.0/24, fd00::/8).
    const isMetadata = first === 100 && second === 100 && third === 100 && fourth === 200
    return isMetadata || first === 0 || first === 10 || first === 127 || (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168) ||
      // Carrier-grade NAT 100.64/10 and benchmarking 198.18/15 (can be allowed explicitly, see PrivateIpOptions), IETF
      // protocol assignments 192.0.0/24, multicast 224/4 and reserved 240/4 (including limited broadcast
      // 255.255.255.255).
      (isCgnat && !allowsSpecialUse(options, "cgnat")) || (isBenchmark && !allowsSpecialUse(options, "benchmark")) ||
      (first === 192 && second === 0 && third === 0) || first >= 224
  }
  const groups = expandIpv6(value)
  if (groups === undefined) return false
  const first = groups[0] ?? 0
  const second = groups[1] ?? 0
  // The IPv4 address formed by two 16-bit groups; mapped, NAT64 and 6to4 addresses all embed the target IPv4 in IPv6.
  const embeddedPrivate = (high: number, low: number): boolean =>
    isPrivateIp(`${Math.floor(high / 256)}.${high % 256}.${Math.floor(low / 256)}.${low % 256}`, options)
  const isLoopback = groups.slice(0, 7).every((group) => group === 0) && (groups[7] ?? 0) === 1
  const isUnspecified = groups.every((group) => group === 0)
  const isUniqueLocal = (first & 0xfe00) === 0xfc00
  const isLinkLocal = (first & 0xffc0) === 0xfe80
  const isSiteLocal = (first & 0xffc0) === 0xfec0
  const isMappedPrivate = first === 0 && second === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff &&
    embeddedPrivate(groups[6] ?? 0, groups[7] ?? 0)
  // NAT64 well-known prefix 64:ff9b::/96: the gateway connects to the IPv4 embedded in the last 32 bits.
  const isNat64Private = first === 0x64 && second === 0xff9b && groups.slice(2, 6).every((group) => group === 0) &&
    embeddedPrivate(groups[6] ?? 0, groups[7] ?? 0)
  // 6to4 2002::/16: groups 2 and 3 are the IPv4 of the other tunnel end.
  const is6to4Private = first === 0x2002 && embeddedPrivate(second, groups[2] ?? 0)
  // Other forms with an IPv4 in the last 32 bits: deprecated IPv4-compatible addresses `::a.b.c.d` (::/96, such as
  // `::169.254.169.254` or `::a9fe:a9fe`), SIIT translated addresses `::ffff:0:a.b.c.d` (::ffff:0:0:0/96), and ISATAP
  // interface identifiers under any prefix (`…:0:5efe:a.b.c.d`, `…:200:5efe:a.b.c.d`). Some stacks connect to them as
  // IPv4, so an embedded private address is blocked as well.
  const head = groups.slice(0, 4).every((group) => group === 0)
  const isCompatiblePrivate = head && groups[4] === 0 && groups[5] === 0 && embeddedPrivate(groups[6] ?? 0, groups[7] ?? 0)
  const isTranslatedPrivate = head && groups[4] === 0xffff && groups[5] === 0 && embeddedPrivate(groups[6] ?? 0, groups[7] ?? 0)
  const isIsatapPrivate = (groups[4] === 0 || groups[4] === 0x0200) && groups[5] === 0x5efe && embeddedPrivate(groups[6] ?? 0, groups[7] ?? 0)
  return isLoopback || isUnspecified || isUniqueLocal || isLinkLocal || isSiteLocal || isMappedPrivate ||
    isNat64Private || is6to4Private || isCompatiblePrivate || isTranslatedPrivate || isIsatapPrivate
}

/**
 * Ranges blocked in addition to `isPrivateIp`: documentation ranges (TEST-NET-1/2/3), 6to4 relay anycast, IPv6
 * multicast, the documentation prefix, Teredo, the NAT64 local prefix and the discard prefix. None is a valid public
 * target. Page fetches and webhooks (`webhooks/target.ts`) share this list.
 */
const RESERVED_RANGES = (() => {
  const list = new BlockList()
  list.addSubnet("192.0.2.0", 24, "ipv4")
  list.addSubnet("198.51.100.0", 24, "ipv4")
  list.addSubnet("203.0.113.0", 24, "ipv4")
  list.addSubnet("192.88.99.0", 24, "ipv4")
  list.addSubnet("ff00::", 8, "ipv6")
  list.addSubnet("2001:db8::", 32, "ipv6")
  list.addSubnet("2001::", 32, "ipv6")
  list.addSubnet("64:ff9b:1::", 48, "ipv6")
  list.addSubnet("100::", 64, "ipv6")
  return list
})()

export function isReservedAddress(address: string): boolean {
  const value = address.trim().replace(/^\[|\]$/gu, "").split("%")[0] ?? ""
  const family = isIP(value)
  if (family === 0) return false
  return RESERVED_RANGES.check(value, family === 4 ? "ipv4" : "ipv6")
}

/**
 * Page fetches connect only to these ports: the defaults 80 and 443, and the common 8080 and 8443. Other ports do not
 * serve web pages.
 */
export const SNAPSHOT_ALLOWED_PORTS: ReadonlySet<string> = new Set(["", "80", "443", "8080", "8443"])

function blockedAddress(address: string, ipOptions: PrivateIpOptions): boolean {
  return isPrivateIp(address, ipOptions) || isReservedAddress(address)
}

function parsePublicUrl(rawUrl: string): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch (error) {
    throw new SnapshotTransportError("invalid_url", "snapshot URL is not valid", { cause: error })
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SnapshotTransportError("unsupported_protocol", `snapshot URL protocol ${url.protocol} is not allowed`)
  }
  if (url.username !== "" || url.password !== "") {
    throw new SnapshotTransportError("invalid_url", "snapshot URL credentials are not allowed")
  }
  return url
}

/**
 * Reports host names that are evidently local or internal. Webhook address validation (`webhooks/target.ts`)
 * uses it too.
 */
export function blockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")
}

async function defaultResolveHost(hostname: string): Promise<readonly string[]> {
  try {
    const resolved = await dnsLookup(hostname, { all: true, verbatim: true })
    return resolved.map((entry) => entry.address)
  } catch (error) {
    throw new SnapshotTransportError("dns_error", `snapshot DNS lookup failed for ${hostname}`, { cause: error })
  }
}

type ResolvedPublicTarget = {
  readonly url: URL
  readonly addresses: readonly string[]
}

async function resolvePublicHttpTarget(
  rawUrl: string,
  resolveHost: SnapshotHostResolver,
  ipOptions: PrivateIpOptions = {},
): Promise<ResolvedPublicTarget> {
  const url = parsePublicUrl(rawUrl)
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "")
  if (blockedAddress(hostname, ipOptions)) {
    warnSpecialUseRefusal(hostname, hostname, ipOptions)
    throw new SnapshotTransportError("private_address", `snapshot address ${hostname} is not public`)
  }
  if (blockedHostname(hostname)) {
    throw new SnapshotTransportError("private_host", `snapshot host ${hostname} is not public`)
  }
  const addresses = await resolveHost(hostname)
  if (addresses.length === 0) {
    throw new SnapshotTransportError("dns_error", `snapshot host ${hostname} has no address`)
  }
  for (const address of addresses) {
    if (blockedAddress(address, ipOptions)) {
      warnSpecialUseRefusal(hostname, address, ipOptions)
      throw new SnapshotTransportError("private_address", `snapshot address ${address} is not public`)
    }
  }
  if (!SNAPSHOT_ALLOWED_PORTS.has(url.port)) {
    throw new SnapshotTransportError("invalid_url", `snapshot URL port ${url.port} is not allowed`)
  }
  return { url, addresses }
}

/**
 * Cap on remembered hosts: at most one warning per host per process, and many distinct hosts cannot grow the set
 * without bound.
 */
const SPECIAL_USE_WARNED_HOST_LIMIT = 256
const specialUseWarnedHosts = new Set<string>()

/**
 * Warns once when a fetch is refused in 100.64/10 or 198.18/15 because that range is not allowed: for a self-hosted
 * engine behind a fake-ip proxy or Tailscale this is why every page fetch fails, and private_address alone does not say
 * which variable to set. Refusals in other private ranges, and of a metadata address inside the two ranges, have a
 * different cause and get no warning.
 */
function warnSpecialUseRefusal(hostname: string, address: string, ipOptions: PrivateIpOptions): void {
  if (ipOptions.allowSpecialUseRanges === true) return
  if (isPrivateIp(address, { allowSpecialUseRanges: true })) return
  if (specialUseWarnedHosts.has(hostname) || specialUseWarnedHosts.size >= SPECIAL_USE_WARNED_HOST_LIMIT) return
  specialUseWarnedHosts.add(hostname)
  log.warn("snapshot.special_use_range_refused", {
    host: hostname,
    address,
    env: "MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES",
    hint: "behind a fake-ip proxy (Clash/Surge TUN) set MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES=benchmark, behind Tailscale =cgnat, or =1 for both; read the documentation of the variable first, it weakens the internal-address check",
  })
}

export async function assertPublicHttpUrl(
  rawUrl: string,
  resolveHost: SnapshotHostResolver = defaultResolveHost,
  ipOptions: PrivateIpOptions = {},
): Promise<URL> {
  return (await resolvePublicHttpTarget(rawUrl, resolveHost, ipOptions)).url
}

/**
 * Pins the connection to the validated addresses (against DNS rebinding). The webhook transport
 * (`webhooks/transport.ts`) uses it too.
 */
export function pinnedLookup(addresses: readonly string[]): LookupFunction {
  return (_hostname, options, callback) => {
    const selected = options.family === 4 || options.family === 6
      ? addresses.filter((address) => isIP(address) === options.family)
      : addresses
    if (selected.length === 0) {
      callback(Object.assign(new Error("validated DNS result is empty"), { code: "ENOTFOUND" }), "", 0)
      return
    }
    if (options.all) {
      callback(null, selected.map((address) => ({ address, family: isIP(address) })))
      return
    }
    const address = selected[0]!
    callback(null, address, isIP(address))
  }
}

function responseBody(message: IncomingMessage): ReadableStream<Uint8Array> {
  return Readable.toWeb(message) as ReadableStream<Uint8Array>
}

async function fetchPinned(
  rawUrl: string,
  init: RequestInit,
  validatedAddresses: readonly string[] = [],
): Promise<Response> {
  const url = parsePublicUrl(rawUrl)
  if (validatedAddresses.length === 0) {
    throw new SnapshotTransportError("dns_error", `snapshot host ${url.hostname} has no validated address`)
  }
  const headers = Object.fromEntries(new Headers(init.headers).entries())
  const options: RequestOptions = {
    method: init.method ?? "GET",
    headers,
    lookup: pinnedLookup(validatedAddresses),
    ...(init.signal == null ? {} : { signal: init.signal }),
  }
  const message = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = url.protocol === "https:"
      ? httpsRequest(url, options, resolve)
      : httpRequest(url, options, resolve)
    request.once("error", reject)
    request.end()
  })
  if (message.statusCode === undefined) {
    message.destroy()
    throw new SnapshotTransportError("network", "snapshot response has no status")
  }
  const responseHeaders = new Headers()
  for (let index = 0; index < message.rawHeaders.length; index += 2) {
    const name = message.rawHeaders[index]
    const value = message.rawHeaders[index + 1]
    if (name !== undefined && value !== undefined) responseHeaders.append(name, value)
  }
  const hasBody = init.method?.toUpperCase() !== "HEAD" && ![204, 205, 304].includes(message.statusCode)
  return new Response(hasBody ? responseBody(message) : null, {
    status: message.statusCode,
    ...(message.statusMessage === undefined ? {} : { statusText: message.statusMessage }),
    headers: responseHeaders,
  })
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch {
    // Cancellation is best-effort cleanup. The redirect target still needs its
    // own validation, and a broken previous body must not mask that result.
  }
}

function headersRecord(headers: Headers): Readonly<Record<string, string>> {
  const result: Record<string, string> = {}
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value
  })
  return result
}

async function boundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? "")
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new SnapshotTransportError("byte_limit", `snapshot response exceeds ${maxBytes} bytes`)
  }
  if (response.body === null) return new Uint8Array()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const next = await reader.read()
    if (next.done) break
    total += next.value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new SnapshotTransportError("byte_limit", `snapshot response exceeds ${maxBytes} bytes`)
    }
    chunks.push(new Uint8Array(next.value))
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new SnapshotTransportError("timeout", `snapshot request exceeded ${timeoutMs}ms`)), timeoutMs)
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export type SnapshotTransportOptions = {
  readonly fetch?: SnapshotFetch
  readonly resolveHost?: SnapshotHostResolver
  readonly limits?: Partial<SnapshotLimits>
  /** See `PrivateIpOptions.allowSpecialUseRanges`; off by default. */
  readonly allowSpecialUseRanges?: boolean | readonly SpecialUseRange[]
}

export function createSnapshotTransport(options: SnapshotTransportOptions = {}): SnapshotTransport {
  const limits = normalizeLimits(options.limits)
  const fetchImpl: SnapshotFetch = options.fetch ?? fetchPinned
  const resolveHost = options.resolveHost ?? defaultResolveHost
  const ipOptions: PrivateIpOptions = { allowSpecialUseRanges: options.allowSpecialUseRanges ?? false }

  const validateUrl = (rawUrl: string): Promise<URL> => assertPublicHttpUrl(rawUrl, resolveHost, ipOptions)

  const request = async (input: SnapshotRequest): Promise<SnapshotResponse> => {
    const initialDepth = input.depth ?? 0
    if (!Number.isInteger(initialDepth) || initialDepth < 0 || initialDepth > limits.maxDepth) {
      throw new SnapshotTransportError("depth_limit", `snapshot depth exceeds ${limits.maxDepth}`)
    }
    const maxBytes = Math.min(input.maxBytes ?? limits.maxBytes, limits.maxBytes)
    throwIfAborted(input.signal)
    let current = await resolvePublicHttpTarget(input.url, resolveHost, ipOptions)
    const deadline = Date.now() + limits.timeoutMs
    for (let redirects = 0; redirects <= limits.maxRedirects; redirects += 1) {
      const depth = initialDepth + redirects
      if (depth > limits.maxDepth) throw new SnapshotTransportError("depth_limit", `snapshot depth exceeds ${limits.maxDepth}`)
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new SnapshotTransportError("timeout", "snapshot request exceeded its time budget")
      let response: Response
      try {
        response = await withTimeout(fetchImpl(current.url.toString(), {
          headers: { ...(input.headers ?? {}) },
          redirect: "manual",
          signal: input.signal === undefined
            ? AbortSignal.timeout(remaining)
            : AbortSignal.any([AbortSignal.timeout(remaining), input.signal]),
        }, current.addresses), remaining)
      } catch (error) {
        if (input.signal?.aborted === true) throw abortReason(input.signal)
        if (error instanceof SnapshotTransportError) throw error
        throw new SnapshotTransportError("network", "snapshot request failed", { cause: error })
      }
      const location = response.headers.get("location")
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await cancelResponseBody(response)
        if (redirects >= limits.maxRedirects) throw new SnapshotTransportError("redirect_limit", `snapshot exceeded ${limits.maxRedirects} redirects`)
        let target: URL
        try {
          target = new URL(location, current.url)
        } catch (error) {
          throw new SnapshotTransportError("invalid_url", "snapshot redirect location is invalid", { cause: error })
        }
        current = await resolvePublicHttpTarget(target.toString(), resolveHost, ipOptions)
        continue
      }
      const body = await boundedBody(response, maxBytes)
      return { url: current.url.toString(), status: response.status, headers: headersRecord(response.headers), body }
    }
    throw new SnapshotTransportError("redirect_limit", `snapshot exceeded ${limits.maxRedirects} redirects`)
  }

  return { limits, request, validateUrl }
}

export const createSafeSnapshotTransport = createSnapshotTransport

// HTML snapshot fetching and localization: after a capture, a background job turns the article page into HTML that
// renders offline. Images are downloaded with a Referer into blob storage (to pass hotlink protection) and their src is
// rewritten to the relative path /v1/blobs/<ref>, which a client loading GET /v1/snapshots/:entryId resolves back to
// the engine.

export type SnapshotImage = { readonly bytes: Uint8Array; readonly mime: string }

export interface SnapshotFetcher {
  // Fetches the raw page HTML with a local fetch. A failure throws and the job retries. The URL is never given to an
  // external scraping provider. `signal` is the job's abort signal; aborting stops the in-flight fetch.
  fetchPageHtml(url: string, signal?: AbortSignal): Promise<string>
  // Downloads one image; returns undefined on failure (a failed image does not fail the snapshot). Throws when `signal`
  // aborts rather than reporting a bad image.
  downloadImage(url: string, referer: string, signal?: AbortSignal): Promise<SnapshotImage | undefined>
}

export type LocalizeDeps = {
  readonly downloadImage: (url: string, referer: string) => Promise<SnapshotImage | undefined>
  /** The job's abort signal, checked before each image download: once aborted, the remaining images are not tried. */
  readonly signal?: AbortSignal
  /** Returns a blob reference (rewritten to /v1/blobs/<ref>) or a complete data: URI (used as src unchanged). */
  readonly storeBlob: (bytes: Uint8Array, mime: string) => Promise<string>
  /** Total size limit for inlined data: URIs (object store mode); defaults to the blob mode limit. */
  readonly maxTotalImageBytes?: number
}

export type LocalizedSnapshot = {
  readonly html: string
  readonly imageCount: number
  readonly failedImageCount: number
  readonly bytes: number
}

// Limits: a huge page must not stall the worker or fill the disk. An image over the limit keeps its absolutized
// original URL (visible online, broken offline).
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_IMAGE_BYTES = 50 * 1024 * 1024
// Limit on download attempts, successful or not; together with the deadline for the whole localization it bounds
// outbound requests. Counting only successes would let a page with hundreds of broken images cause hundreds of requests
// of up to 15 seconds each.
const MAX_IMAGES = 60
const LOCALIZE_DEADLINE_MS = 60_000

const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

/** The second attempt's user agent: names the fetcher and where to read about it, as crawler policies ask. */
export const CRAWLER_UA = "Mozilla/5.0 (compatible; MirabaseFetcher/1.0; +https://mirabase.io/developers)"

/** Statuses after which the page may still be served to the other user agent. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([403, 406, 429, 503])

type FetchAttempt = { readonly html?: string; readonly retry?: boolean }

function escapeHtmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

function plainTextAsHtml(text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"></head><body><pre>${escapeHtmlText(text)}</pre></body></html>`
}

// Markers of anti-bot placeholder pages: a match counts as not fetched.
const BLOCKED_MARKERS = ["当前环境异常", "环境异常，完成验证", "Verify you are human", "Access denied"]

function looksBlocked(html: string): boolean {
  const head = html.slice(0, 20_000)
  return BLOCKED_MARKERS.some((marker) => head.includes(marker))
}

type EnvMap = Record<string, string | undefined>

// SSRF protection. A snapshot makes outbound fetches to any URL the user captures and to the images in the page. The
// capture endpoint (/v1/captures, permissive CORS, reachable on the LAN) can be driven by a malicious page, and an
// <img> can point at an internal address. So every hop first resolves the domain and rejects private, loopback and
// link-local targets, then pins the connection to the validated address; redirect targets are checked again hop by hop.

// Byte limit for page HTML. Pages and images both go through the bounded transport (`boundedBody` of
// `createSnapshotTransport`): read as a stream and cut off at the limit.
const MAX_PAGE_HTML_BYTES = 10 * 1024 * 1024
const PAGE_TIMEOUT_MS = 10_000
const IMAGE_TIMEOUT_MS = 15_000

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300
}

/**
 * Decodes fetched page bytes to HTML. The Content-Type charset comes first, then `<meta charset>`. This is a web page,
 * not a file to be stored, so one bad byte must not reject the whole page as `decodeTextBytes` would:
 * - UTF-8 declared, or nothing declared: lenient UTF-8 decoding (a bad byte becomes one U+FFFD). No sniffing: one
 *   truncated multi-byte character is enough for sniffing to take the whole page for GBK.
 * - Another encoding declared: the same strict decoding chain; if that fails, lenient decoding with the declared
 *   encoding, falling back to UTF-8 for an unknown label.
 */
function decodeFetchedHtml(bytes: Uint8Array, contentType: string): string {
  const file = withDeclaredHtmlCharset({
    bytes,
    filename: "snapshot.html",
    mime: contentType === "" ? "text/html" : contentType,
  })
  const declared = /;\s*charset\s*=\s*"?([^";]+)"?/iu.exec(file.mime)?.[1]?.trim().toLowerCase()
  if (declared !== undefined && declared !== "" && declared !== "utf-8" && declared !== "utf8") {
    try {
      return decodeTextBytes(file).text
    } catch {
      try {
        return new TextDecoder(declared).decode(bytes)
      } catch {
        // Unknown encoding label: fall back to UTF-8.
      }
    }
  }
  return new TextDecoder("utf-8").decode(bytes)
}

/** Returns only the host name for error messages; an unparsable URL yields a placeholder, never the full string. */
function hostForMessage(url: string): string {
  try {
    return new URL(url).host || "unknown-host"
  } catch {
    return "unknown-host"
  }
}

// Reads only `MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES` from env, deliberately nothing else. Do not read scraping
// provider keys here: callers may still pass a leftover key, and using it would send private URLs to a third party.
// `transport` only lets tests inject fetch / DNS; per-hop validation, address pinning and the byte and time limits stay
// in the transport.
//
// `MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES` allows 100.64/10 (`cgnat`), 198.18/15 (`benchmark`) or both (`1`, or
// both names separated by a comma); see `PrivateIpOptions`. Unset blocks them, which is the hardened default for cloud
// deployments, and any other value is treated as unset. Set it for a local or self-hosted engine behind a fake-ip proxy
// or Tailscale. Cloud metadata addresses stay blocked whatever it says.
export function specialUseRangesFromEnv(env: EnvMap): readonly SpecialUseRange[] {
  const value = env["MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES"]?.trim() ?? ""
  if (value === "1") return ["cgnat", "benchmark"]
  const names = value.split(",").map((name) => name.trim())
  const ranges = names.filter((name): name is SpecialUseRange => name === "cgnat" || name === "benchmark")
  // One unknown name voids the whole value: a typo must not silently allow half of what was meant.
  return ranges.length === names.length ? ranges : []
}

export function createSnapshotFetcherFromEnv(
  env: EnvMap = process.env,
  transport: Pick<SnapshotTransportOptions, "fetch" | "resolveHost"> = {},
): SnapshotFetcher {
  const allowSpecialUseRanges = specialUseRangesFromEnv(env)
  const pageTransport = createSnapshotTransport({
    ...transport,
    allowSpecialUseRanges,
    limits: { maxBytes: MAX_PAGE_HTML_BYTES, timeoutMs: PAGE_TIMEOUT_MS },
  })
  const imageTransport = createSnapshotTransport({
    ...transport,
    allowSpecialUseRanges,
    limits: { maxBytes: MAX_IMAGE_BYTES, timeoutMs: IMAGE_TIMEOUT_MS },
  })

  async function fetchDirect(url: string, signal: AbortSignal | undefined, userAgent: string): Promise<FetchAttempt> {
    try {
      const response = await pageTransport.request({
        url,
        ...(signal === undefined ? {} : { signal }),
        headers: {
          "user-agent": userAgent,
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
        },
      })
      if (!isSuccess(response.status)) return { retry: RETRYABLE_STATUSES.has(response.status) }
      const contentType = response.headers["content-type"] ?? ""
      const base = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
      // A plain-text page (an RFC in .txt, a README) is wrapped as one `<pre>`, so the page-text level stores it as is.
      if (base === "text/plain") return { html: plainTextAsHtml(decodeFetchedHtml(response.body, contentType)) }
      if (contentType !== "" && !contentType.includes("html")) return { retry: false }
      const html = decodeFetchedHtml(response.body, contentType)
      if (html.trim() === "") return { retry: false }
      if (looksBlocked(html)) return { retry: true }
      return { html }
    } catch (error) {
      if (signal?.aborted === true) throw abortReason(signal)
      // SSRF refusals and size limits do not change with another user agent; network errors and timeouts may.
      return { retry: !(error instanceof SnapshotTransportError) || error.code === "network" || error.code === "timeout" }
    }
  }

  return {
    async fetchPageHtml(url, signal) {
      // First as a desktop browser (what most sites serve their full page to), then once as a declared crawler: some
      // sites (Wikipedia among them) refuse browser user agents from data-center addresses but serve an honest bot
      //. Both attempts go through the same SSRF-checked transport.
      const direct = await fetchDirect(url, signal, DESKTOP_UA)
      if (direct.html !== undefined) return direct.html
      if (direct.retry === true) {
        const declared = await fetchDirect(url, signal, CRAWLER_UA)
        if (declared.html !== undefined) return declared.html
      }
      // Host name only: this message becomes part of the processing failure reason and goes into engine logs.
      throw new Error(`snapshot fetch failed for ${hostForMessage(url)}`)
    },

    async downloadImage(url, referer, signal) {
      try {
        const response = await imageTransport.request({
          url,
          ...(signal === undefined ? {} : { signal }),
          headers: { "user-agent": DESKTOP_UA, referer },
        })
        if (!isSuccess(response.status)) return undefined
        const bytes = response.body
        if (bytes.byteLength === 0) return undefined
        const mime = resolveImageMime(response.headers["content-type"] ?? null, bytes)
        return mime === undefined ? undefined : { bytes, mime }
      } catch {
        if (signal?.aborted === true) throw abortReason(signal)
        return undefined
      }
    },
  }
}

function resolveUrl(raw: string, base: string): string | undefined {
  const value = raw.trim()
  if (value === "" || value.startsWith("data:") || value.startsWith("javascript:") || value.startsWith("mailto:") || value.startsWith("#")) {
    return undefined
  }
  try {
    return new URL(value, base).toString()
  } catch {
    return undefined
  }
}

// A snapshot is hostile HTML fetched from an arbitrary site and loaded by the client's web view from the engine's
// origin. One line of script running in that origin could read the whole knowledge base (`/v1/sync/changes` returns all
// text without credentials).
//
// The main defense is the CSP response header (see /v1/snapshots in app.ts), which a parser trick cannot bypass. This
// is defense in depth: known script entry points are removed from the markup.
//
// Stripping paired script tags is not enough: `<img onerror=…>`, `<svg onload=…>`, `<iframe srcdoc=…>`, `<body
// onload=…>` and an unclosed `<script src=evil.js>` all survive it.
const UNSAFE_ELEMENTS = ["script", "iframe", "frame", "frameset", "object", "embed", "applet"]

// Declarative shadow DOM nests templates. Stopping at the first </template> would leave an inner </div> that, when the
// snapshot is re-parsed, moves the text out of its parent. Only the raw byte range of the outer template is cut,
// without re-serializing the rest of the DOM, so block anchors are preserved.
function stripTemplateElements(html: string): string {
  // Skip comments; attributes of every tag are read to the end with quotes respected, so text inside an attribute is
  // not taken for a tag.
  const tokens = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<!|<\?|<\/?([a-z][^\t\n\f\r />]*)(?=[\t\n\f\r />]|$)/gi
  let depth = 0
  let start = 0
  let cursor = 0
  let out = ""
  for (let match = tokens.exec(html); match !== null; match = tokens.exec(html)) {
    if (/^<!--|^<!\[CDATA\[/i.test(match[0])) continue
    const name = match[1]?.toLowerCase()
    let end = tokens.lastIndex
    let quote = ""
    let previous = ""
    for (; end < html.length; end += 1) {
      const character = html[end]
      if (quote !== "") {
        if (character === quote) quote = ""
      } else if ((character === '"' || character === "'") && name !== undefined && previous === "=") {
        // Only a quote after `=` opens an attribute value; quotes in attribute names and in `<!…>` pseudo-comments are
        // ordinary characters.
        quote = character
      } else if (character === ">") {
        end += 1
        break
      }
      if (quote === "" && !/[\t\n\f\r ]/.test(character ?? "")) previous = character ?? ""
    }
    tokens.lastIndex = end
    const closing = match[0].startsWith("</")
    if (name !== "template") {
      // A <template> inside raw-text or RCDATA elements is text and does not count toward nesting.
      if (!closing && name === "plaintext") tokens.lastIndex = html.length
      else if (!closing && name !== undefined && /^(script|style|textarea|title|xmp|iframe|noembed|noframes)$/.test(name)) {
        const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi")
        close.lastIndex = end
        tokens.lastIndex = close.exec(html)?.index ?? html.length
      }
      continue
    }
    if (closing) {
      if (depth === 0) {
        // A stray closing tag must not reach beyond the snapshot.
        out += html.slice(cursor, match.index)
        cursor = end
      } else if (--depth === 0) {
        out += html.slice(cursor, start)
        cursor = end
      }
    } else {
      if (depth === 0) start = match.index
      depth += 1
    }
  }
  // An unclosed template is hidden content up to EOF; its subtree must not be released as visible text.
  return out + html.slice(cursor, depth === 0 ? html.length : start)
}

const META_REFRESH = /http-equiv\s*=\s*(?:["']\s*)?refresh/i

function stripUnsafeElements(html: string): string {
  let out = stripTemplateElements(html)
  for (const name of UNSAFE_ELEMENTS) {
    // Remove pairs (with content) first, then stray opening or closing tags: only the second pass catches an unclosed
    // `<script src=…>`.
    out = out.replace(new RegExp(`<${name}\\b[\\s\\S]*?</${name}\\s*>`, "gi"), "")
    out = replaceClosed(out, ">", new RegExp(`</?${name}\\b[^>]*>`, "gi"), "")
  }
  // <base> redirects all later relative links to an attacker's origin, <link> can load external styles or prefetch, and
  // <meta http-equiv="refresh"> can navigate the web view away. A snapshot needs none of them. Each is searched only
  // before the last `>` (see closed-spans.ts). For refresh the whole `<meta …>` is matched first and then inspected,
  // because scanning from every `<meta` to `>` is quadratic on a long run of `<meta`; a tag containing refresh anywhere
  // is removed entirely.
  out = replaceClosed(out, ">", /<base\b[^>]*>/gi, "")
  out = replaceClosed(out, ">", /<link\b[^>]*>/gi, "")
  out = replaceClosed(out, ">", /<meta\b[^>]*>/gi, (tag) => (META_REFRESH.test(tag) ? "" : tag))
  return out
}

// on* event handlers are the second largest script entry point. All three ways of quoting attribute values are covered.
function stripEventHandlers(html: string): string {
  return replaceClosed(html, ">", /<[^>]+>/g, (tag) =>
    tag.startsWith("<!")
      ? tag
      : tag
          .replace(/\son[a-z-]+\s*=\s*"[^"]*"/gi, "")
          .replace(/\son[a-z-]+\s*=\s*'[^']*'/gi, "")
          .replace(/\son[a-z-]+\s*=\s*[^\s>]+/gi, ""),
  )
}

// Pseudo-protocols in href/src: `javascript:`, `vbscript:`, and `data:text/html`, which parses as an HTML document.
// `data:image/*` is allowed because image localization uses it.
//
// Entities must be decoded before comparing, not removed: removing `&#115;` from `java&#115;cript:` gives `javacript:`,
// which does not match, while the browser decodes and executes it.
function normalizeUrlForProtocolCheck(value: string): string {
  const decoded = value
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&colon;?/gi, ":")
    .replace(/&tab;?/gi, "\t")
    .replace(/&newline;?/gi, "\n")
  // Browsers ignore whitespace and control characters inside the protocol name, so they are removed before comparing.
  // Filtering by code point rather than a regex character range avoids accidentally dropping meaningful characters such
  // as & and #.
  return Array.from(decoded)
    .filter((character) => character.charCodeAt(0) > 0x20)
    .join("")
    .toLowerCase()
}

function stripDangerousUrls(html: string): string {
  return replaceClosed(html, ">", /<[^>]+>/g, (tag) =>
    tag.startsWith("<!")
      ? tag
      : tag.replace(
          /\b(href|src|action|formaction|xlink:href)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
          (match, _attr, _raw, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
            const normalized = normalizeUrlForProtocolCheck(dq ?? sq ?? bare ?? "")
            if (normalized.startsWith("javascript:") || normalized.startsWith("vbscript:")) return ""
            if (normalized.startsWith("data:") && !normalized.startsWith("data:image/")) return ""
            return match
          },
        ),
  )
}

export function hardenSnapshotMarkup(html: string): string {
  return stripDangerousUrls(stripEventHandlers(stripUnsafeElements(html)))
}

// The stored mime becomes the content-type of `/v1/blobs/:ref` unchanged, so letting the remote server choose it is
// stored XSS: a page with `<img src=evil>` whose server answers `text/html` plus a script would be stored as an image
// and served as an HTML document.
//
// A declared image type is trusted. With no declaration or octet-stream (common on CDNs), the magic number decides, so
// normal images are not dropped. If neither identifies an image it is rejected: a snapshot missing one image is better
// than a same-origin script entry.
export function resolveImageMime(contentType: string | null, bytes: Uint8Array): string | undefined {
  const declared = contentType?.split(";")[0]?.trim().toLowerCase() ?? ""
  if (declared.startsWith("image/")) return declared
  if (declared !== "" && declared !== "application/octet-stream") return undefined
  return sniffImageMime(bytes)
}

// Identifies an image by magic number when content-type is missing or octet-stream. Only types that render safely as
// images are recognized; anything else is left for the caller to drop.
function sniffImageMime(bytes: Uint8Array): string | undefined {
  const startsWith = (...signature: readonly number[]): boolean =>
    bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte)
  if (startsWith(0xff, 0xd8, 0xff)) return "image/jpeg"
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png"
  if (startsWith(0x47, 0x49, 0x46, 0x38)) return "image/gif"
  if (startsWith(0x42, 0x4d)) return "image/bmp"
  // RIFF....WEBP
  if (startsWith(0x52, 0x49, 0x46, 0x46) && bytes.length >= 12 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp"
  }
  // ....ftyp{avif,heic,heix,mif1}
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0).toLowerCase()
    if (brand.startsWith("avif")) return "image/avif"
    if (brand.startsWith("hei") || brand.startsWith("mif1")) return "image/heic"
  }
  return undefined
}

// Makes relative links absolute against the original page URL: the snapshot is served from the engine's address, and
// unresolved relative href/src would point at the engine itself. Image localization runs afterwards, so the
// /v1/blobs/<ref> paths it writes are not rewritten again.
function absolutizeUrls(html: string, pageUrl: string): string {
  return html.replace(/\b(href|src)\s*=\s*("([^"]*)"|'([^']*)')/gi, (match, attr: string, _quoted, dq: string | undefined, sq: string | undefined) => {
    const value = dq ?? sq ?? ""
    // Images that an offline archive already uploaded to local blob storage must not be attached to the original site's
    // origin or downloaded and stored again; the path is already a stable local resource address.
    if (value.startsWith("/v1/blobs/")) return match
    const resolved = resolveUrl(value, pageUrl)
    if (resolved === undefined || resolved === value) return match
    return `${attr}="${resolved}"`
  })
}

/**
 * Same as `/<meta[^>]+charset/i.test(html)`, in linear time. The regex scans to the end of the text from every `<meta`
 * in a long unclosed run (quadratic). `[^<>]+` would be linear but would miss a meta with `<` inside an attribute
 * (`<meta content="a<b" charset="gbk">`). So the text is split at `>` and each segment is checked for `charset` after
 * its first `<meta`.
 */
export function declaresCharset(html: string): boolean {
  for (const segment of html.split(">")) {
    const meta = segment.search(/<meta/i)
    if (meta >= 0 && /charset/i.test(segment.slice(meta + "<meta".length + 1))) return true
  }
  return false
}

function ensureCharset(html: string): string {
  if (declaresCharset(html)) return html
  const headMatch = /<head[^>]*>/i.exec(throughLast(html, ">"))
  if (headMatch === null) return `<meta charset="utf-8">\n${html}`
  const at = headMatch.index + headMatch[0].length
  return `${html.slice(0, at)}\n<meta charset="utf-8">${html.slice(at)}`
}

type ImgRewrite = { readonly start: number; readonly end: number; readonly replacement: string }

function readAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag)
  if (match === null) return undefined
  return match[2] ?? match[3] ?? ""
}

function setImgSrc(tag: string, src: string): string {
  // Lazy loading: the real address is in data-src. srcset and crossorigin would bypass or block the localized src, so
  // they are removed too.
  let out = tag
    .replace(/(?<!\s)\s+data-src\s*=\s*("[^"]*"|'[^']*')/gi, "")
    .replace(/(?<!\s)\s+srcset\s*=\s*("[^"]*"|'[^']*')/gi, "")
    .replace(/(?<!\s)\s+crossorigin(\s*=\s*("[^"]*"|'[^']*'))?/gi, "")
  if (/\bsrc\s*=\s*("[^"]*"|'[^']*')/i.test(out)) {
    out = out.replace(/\bsrc\s*=\s*("[^"]*"|'[^']*')/i, `src="${src}"`)
  } else {
    out = out.replace(/<img/i, `<img src="${src}"`)
  }
  return out
}

// Image localization: each image is downloaded into blob storage and its src rewritten to /v1/blobs/<ref>. Images are
// processed sequentially so the source site is not flooded.
async function localizeImages(
  html: string,
  pageUrl: string,
  deps: LocalizeDeps,
): Promise<{ html: string; imageCount: number; failedImageCount: number }> {
  const rewrites: ImgRewrite[] = []
  let imageCount = 0
  let failedImageCount = 0
  let attempts = 0
  let totalBytes = 0
  const maxTotalBytes = deps.maxTotalImageBytes ?? MAX_TOTAL_IMAGE_BYTES
  const deadline = Date.now() + LOCALIZE_DEADLINE_MS
  // Successes map to the local address and failures to the original absolute address, so a broken image is tried only
  // once however often it appears in the page.
  const refCache = new Map<string, string>()

  const imgPattern = /<img\b[^>]*>/gi
  // Search only before the last `>`: a trailing run of unclosed `<img` would make every start scan to the end of the
  // text (see closed-spans.ts).
  const tagged = throughLast(html, ">")
  for (let match = imgPattern.exec(tagged); match !== null; match = imgPattern.exec(tagged)) {
    const tag = match[0]
    const rawSrc = readAttr(tag, "data-src") ?? readAttr(tag, "src")
    if (rawSrc === undefined) continue
    if (rawSrc.startsWith("/v1/blobs/")) {
      const replacement = setImgSrc(tag, rawSrc)
      if (replacement !== tag) {
        rewrites.push({ start: match.index, end: match.index + tag.length, replacement })
      }
      continue
    }
    const absolute = resolveUrl(rawSrc, pageUrl)
    if (absolute === undefined) continue

    let replacement: string
    const cached = refCache.get(absolute)
    if (cached !== undefined) {
      replacement = setImgSrc(tag, cached)
    } else if (attempts >= MAX_IMAGES || totalBytes >= maxTotalBytes || Date.now() >= deadline) {
      replacement = setImgSrc(tag, absolute)
    } else {
      throwIfAborted(deps.signal)
      attempts += 1
      const image = await deps.downloadImage(absolute, pageUrl)
      if (image === undefined || totalBytes + image.bytes.byteLength > maxTotalBytes) {
        failedImageCount += 1
        refCache.set(absolute, absolute)
        replacement = setImgSrc(tag, absolute)
      } else {
        const ref = await deps.storeBlob(image.bytes, image.mime)
        const local = ref.startsWith("data:") ? ref : `/v1/blobs/${ref}`
        refCache.set(absolute, local)
        totalBytes += image.bytes.byteLength
        imageCount += 1
        replacement = setImgSrc(tag, local)
      }
    }
    if (replacement !== tag) {
      rewrites.push({ start: match.index, end: match.index + tag.length, replacement })
    }
  }

  let out = ""
  let cursor = 0
  for (const rewrite of rewrites) {
    out += html.slice(cursor, rewrite.start) + rewrite.replacement
    cursor = rewrite.end
  }
  out += html.slice(cursor)
  return { html: out, imageCount, failedImageCount }
}

export async function localizeSnapshot(
  html: string,
  pageUrl: string,
  deps: LocalizeDeps,
): Promise<LocalizedSnapshot> {
  const prepared = ensureCharset(absolutizeUrls(hardenSnapshotMarkup(html), pageUrl))
  const localized = await localizeImages(prepared, pageUrl, deps)
  return {
    html: localized.html,
    imageCount: localized.imageCount,
    failedImageCount: localized.failedImageCount,
    bytes: new TextEncoder().encode(localized.html).byteLength,
  }
}
