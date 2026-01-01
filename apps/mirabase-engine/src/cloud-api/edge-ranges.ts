import { BlockList, isIP } from "node:net"

/**
 * Cloudflare's origin-facing address ranges (https://www.cloudflare.com/ips-v4, /ips-v6). They are fixed in the
 * repository and never fetched at runtime: a failed or hijacked fetch must not change what is trusted.
 * `scripts/edge/cloudflare-ranges.mjs --check` compares them with the official list, and `edge-ranges.unit.test.ts`
 * fails when `CLOUDFLARE_RANGES_CHECKED` is older than 90 days.
 *
 * Used only to decide whether a peer is Cloudflare. That does not mean the request came through this deployment's zone
 * (Workers of any account reach the origin from these addresses), so `client-ip.ts` also requires the secret header
 * added by the zone's Transform Rule.
 */
export const CLOUDFLARE_RANGES_CHECKED = "2026-11-22"

export const CLOUDFLARE_IPV4_RANGES: readonly string[] = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
]

export const CLOUDFLARE_IPV6_RANGES: readonly string[] = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
]

function blockListOf(): BlockList {
  const list = new BlockList()
  for (const range of CLOUDFLARE_IPV4_RANGES) {
    const [network, prefix] = range.split("/")
    list.addSubnet(network ?? "", Number(prefix), "ipv4")
  }
  for (const range of CLOUDFLARE_IPV6_RANGES) {
    const [network, prefix] = range.split("/")
    list.addSubnet(network ?? "", Number(prefix), "ipv6")
  }
  return list
}

const CLOUDFLARE = blockListOf()

/**
 * Reports whether `ip` is in Cloudflare's origin-facing ranges. Anything that is not an IP address is false.
 * IPv4-mapped IPv6 (`::ffff:1.2.3.4`) is checked as IPv4.
 */
export function isCloudflareAddress(ip: string): boolean {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(ip)?.[1]
  const address = mapped ?? ip
  const family = isIP(address)
  if (family === 4) return CLOUDFLARE.check(address, "ipv4")
  if (family === 6) return CLOUDFLARE.check(address, "ipv6")
  return false
}
