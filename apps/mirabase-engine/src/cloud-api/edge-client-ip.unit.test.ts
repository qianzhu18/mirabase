import { describe, expect, test } from "vitest"

import { clientIpOf, CLOUDFLARE_WORKER_SUBREQUEST_IP, requestClientIp, UNKNOWN_CLIENT_IP } from "./client-ip.js"
import { CLOUDFLARE_IPV4_RANGES, CLOUDFLARE_IPV6_RANGES, CLOUDFLARE_RANGES_CHECKED, isCloudflareAddress } from "./edge-ranges.js"
import { DEFAULT_TRUSTED_PROXY, EDGE_SECRET_HEADER, resolveTrustedProxy, type TrustedProxy } from "../developer-api/trusted-proxy.js"

// Behind the Cloudflare proxy the client address is taken from CF-Connecting-IP only when the peer is Cloudflare and
// carries the zone secret header. Every forgery below must resolve to the peer or `unknown`, never to the forged value.

const SECRET = "s".repeat(40)
const EDGE: TrustedProxy = { hops: 1, edge: "cloudflare", edgeSecrets: [SECRET] }
const CF_PEER = "104.16.0.1"
const CF_PEER_V6 = "2606:4700::6810:1"
const DIRECT_PEER = "203.0.113.5"

function headers(map: Record<string, string>): (name: string) => string | undefined {
  const lower = Object.fromEntries(Object.entries(map).map(([key, value]) => [key.toLowerCase(), value]))
  return (name) => lower[name.toLowerCase()]
}

/** The load balancer appends the peer it sees on the right; values to the left are client-supplied. */
function viaAlb(peer: string, extra: Record<string, string> = {}, clientWritten = "6.6.6.6"): (name: string) => string | undefined {
  return headers({ "x-forwarded-for": `${clientWritten}, ${peer}`, ...extra })
}

describe("requestClientIp", () => {
  test("edge off: exactly clientIpOf, CF-Connecting-IP and the secret header are never read", () => {
    for (const peer of [DIRECT_PEER, CF_PEER]) {
      const read = viaAlb(peer, { "cf-connecting-ip": "9.9.9.9", [EDGE_SECRET_HEADER]: SECRET })
      expect(requestClientIp(read, DEFAULT_TRUSTED_PROXY)).toBe(clientIpOf(read("x-forwarded-for"), 1))
      expect(requestClientIp(read, DEFAULT_TRUSTED_PROXY)).toBe(peer)
    }
  })

  test("forged CF-Connecting-IP from a peer outside Cloudflare's ranges is ignored: the peer counts", () => {
    expect(requestClientIp(viaAlb(DIRECT_PEER, { "cf-connecting-ip": "9.9.9.9" }), EDGE)).toBe(DIRECT_PEER)
    expect(requestClientIp(viaAlb(DIRECT_PEER, { "cf-connecting-ip": "9.9.9.9", [EDGE_SECRET_HEADER]: SECRET }), EDGE)).toBe(DIRECT_PEER)
  })

  // Counted by its own egress address so that Cloudflare sources without the secret do not share one bucket; its
  // CF-Connecting-IP is not trusted.
  test("a Cloudflare peer without our secret (another account's Worker) is its own peer address, never its CF-Connecting-IP", () => {
    expect(requestClientIp(viaAlb(CF_PEER, { "cf-connecting-ip": "9.9.9.9" }), EDGE)).toBe(CF_PEER)
    expect(requestClientIp(viaAlb(CF_PEER, { "cf-connecting-ip": "9.9.9.9", [EDGE_SECRET_HEADER]: "wrong" }), EDGE)).toBe(CF_PEER)
    expect(requestClientIp(viaAlb(CF_PEER, { "cf-connecting-ip": "9.9.9.9", [EDGE_SECRET_HEADER]: `${SECRET}x` }), EDGE)).toBe(CF_PEER)
    expect(requestClientIp(viaAlb(CF_PEER_V6, { "cf-connecting-ip": "9.9.9.9" }), EDGE)).toBe(CF_PEER_V6)
  })

  test("Workers subrequests (CF-Connecting-IP 2a06:98c0:3600::103) count per calling zone (CF-Worker), only with our secret", () => {
    const worker = (zone: string | undefined, secret = SECRET) => viaAlb(CF_PEER, {
      "cf-connecting-ip": CLOUDFLARE_WORKER_SUBREQUEST_IP, [EDGE_SECRET_HEADER]: secret, ...(zone === undefined ? {} : { "cf-worker": zone }) })
    expect(requestClientIp(worker("agents.example.com"), EDGE)).toBe("cf-worker:agents.example.com")
    expect(requestClientIp(worker("Other.Example.org"), EDGE)).toBe("cf-worker:other.example.org")
    expect(requestClientIp(worker(undefined), EDGE)).toBe(UNKNOWN_CLIENT_IP)
    expect(requestClientIp(worker("not a zone"), EDGE)).toBe(UNKNOWN_CLIENT_IP)
    expect(requestClientIp(worker("agents.example.com", "wrong"), EDGE)).toBe(CF_PEER)
    // Not the Workers subrequest address, so CF-Worker is ignored.
    expect(requestClientIp(viaAlb(CF_PEER, { "cf-connecting-ip": "198.51.100.7", [EDGE_SECRET_HEADER]: SECRET, "cf-worker": "x.example.com" }), EDGE))
      .toBe("198.51.100.7")
  })

  test("during a secret rotation both the current and the previous secret are accepted, nothing else", () => {
    const rotating: TrustedProxy = { hops: 1, edge: "cloudflare", edgeSecrets: [SECRET, "p".repeat(40)] }
    for (const secret of [SECRET, "p".repeat(40)]) {
      expect(requestClientIp(viaAlb(CF_PEER, { "cf-connecting-ip": "198.51.100.7", [EDGE_SECRET_HEADER]: secret }), rotating)).toBe("198.51.100.7")
    }
    expect(requestClientIp(viaAlb(CF_PEER, { "cf-connecting-ip": "198.51.100.7", [EDGE_SECRET_HEADER]: "q".repeat(40) }), rotating)).toBe(CF_PEER)
  })

  test("a Cloudflare peer with our secret: CF-Connecting-IP, IPv4 or IPv6; anything else is unknown", () => {
    expect(requestClientIp(viaAlb(CF_PEER, { "cf-connecting-ip": "198.51.100.7", [EDGE_SECRET_HEADER]: SECRET }), EDGE)).toBe("198.51.100.7")
    expect(requestClientIp(viaAlb(CF_PEER_V6, { "cf-connecting-ip": "2001:db8::1", [EDGE_SECRET_HEADER]: SECRET }), EDGE)).toBe("2001:db8::1")
    for (const bad of ["", "not-an-ip", "198.51.100.7, 9.9.9.9", "198.51.100.300"]) {
      expect(requestClientIp(viaAlb(CF_PEER, { "cf-connecting-ip": bad, [EDGE_SECRET_HEADER]: SECRET }), EDGE)).toBe(UNKNOWN_CLIENT_IP)
    }
    expect(requestClientIp(viaAlb(CF_PEER, { [EDGE_SECRET_HEADER]: SECRET }), EDGE)).toBe(UNKNOWN_CLIENT_IP)
  })

  test("the client-written left of X-Forwarded-For, X-Real-IP and an appended Cloudflare address never become the peer", () => {
    // The client writes a Cloudflare address into X-Forwarded-For; only the rightmost segment appended by the load
    // balancer is the peer.
    expect(requestClientIp(viaAlb(DIRECT_PEER, { "cf-connecting-ip": "9.9.9.9", [EDGE_SECRET_HEADER]: SECRET }, CF_PEER), EDGE)).toBe(DIRECT_PEER)
    expect(requestClientIp(viaAlb(DIRECT_PEER, { "x-real-ip": "9.9.9.9" }), EDGE)).toBe(DIRECT_PEER)
    expect(requestClientIp(headers({ "cf-connecting-ip": "9.9.9.9", [EDGE_SECRET_HEADER]: SECRET }), EDGE)).toBe(UNKNOWN_CLIENT_IP)
    expect(requestClientIp(viaAlb(DIRECT_PEER, { "cf-connecting-ip": CLOUDFLARE_WORKER_SUBREQUEST_IP, "cf-worker": "x.example.com", [EDGE_SECRET_HEADER]: SECRET }), EDGE)).toBe(DIRECT_PEER)
  })
})

describe("resolveTrustedProxy", () => {
  const fail = (message: string) => new Error(message)

  test("default off, hops 1; the secret is not required and not kept while off", () => {
    expect(resolveTrustedProxy({}, fail)).toEqual({ hops: 1, edge: "off" })
    expect(resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "off", MIRABASE_EDGE_SECRET: SECRET, MIRABASE_CLIENT_IP_HOPS: "2" }, fail))
      .toEqual({ hops: 2, edge: "off" })
  })

  test("cloudflare needs a secret of at least 32 bytes; anything else fails at start", () => {
    expect(resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: SECRET }, fail))
      .toMatchObject({ hops: 1, edge: "cloudflare", edgeSecrets: [SECRET] })
    expect(resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: SECRET, MIRABASE_EDGE_SECRET_PREVIOUS: SECRET }, fail))
      .toMatchObject({ hops: 1, edge: "cloudflare", edgeSecrets: [SECRET] })
    expect(resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: SECRET, MIRABASE_EDGE_SECRET_PREVIOUS: "p".repeat(40) }, fail))
      .toMatchObject({ hops: 1, edge: "cloudflare", edgeSecrets: [SECRET, "p".repeat(40)] })
    expect(() => resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: SECRET, MIRABASE_EDGE_SECRET_PREVIOUS: "short" }, fail))
      .toThrow(/MIRABASE_EDGE_SECRET_PREVIOUS/u)
    expect(() => resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare" }, fail)).toThrow(/MIRABASE_EDGE_SECRET must be at least 32 bytes/u)
    expect(() => resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: "short" }, fail)).toThrow(/MIRABASE_EDGE_SECRET/u)
    expect(() => resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "on" }, fail)).toThrow("MIRABASE_TRUSTED_EDGE must be off or cloudflare")
    for (const hops of ["0", "-1", "1.5", "x"]) {
      expect(() => resolveTrustedProxy({ MIRABASE_CLIENT_IP_HOPS: hops }, fail)).toThrow("MIRABASE_CLIENT_IP_HOPS must be a positive integer")
    }
  })
})

describe("Cloudflare ranges", () => {
  test("membership", () => {
    for (const ip of ["104.16.0.1", "172.64.1.1", "162.159.255.255", "131.0.72.1", "2606:4700::1", "2a06:98c7::1", "::ffff:104.16.0.1"]) {
      expect(isCloudflareAddress(ip), ip).toBe(true)
    }
    for (const ip of ["203.0.113.5", "104.32.0.1", "8.8.8.8", "2001:db8::1", "unknown", "", "104.16.0.1/13"]) {
      expect(isCloudflareAddress(ip), ip).toBe(false)
    }
    expect(CLOUDFLARE_IPV4_RANGES.length).toBe(15)
    expect(CLOUDFLARE_IPV6_RANGES.length).toBe(7)
  })

  test("the checked-in list was compared with https://www.cloudflare.com/ips-v4 and /ips-v6 within 90 days", () => {
    const age = (Date.now() - Date.parse(`${CLOUDFLARE_RANGES_CHECKED}T00:00:00Z`)) / 86_400_000
    expect(age, "run scripts/edge/cloudflare-ranges.mjs --check and update CLOUDFLARE_RANGES_CHECKED").toBeLessThanOrEqual(90)
  })
})
