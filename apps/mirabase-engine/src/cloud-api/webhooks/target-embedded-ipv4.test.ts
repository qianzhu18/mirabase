import { describe, expect, test } from "vitest"

import { isPrivateIp } from "../../adapters/snapshot.js"
import { isBlockedWebhookAddress, parseWebhookUrl, resolveWebhookTarget } from "../../webhooks/target.js"

// IPv6 forms that embed an IPv4 address. The shared address check of Space webhooks and the billing
// alert webhook let `::169.254.169.254`, `::a9fe:a9fe` and `::ffff:0:a9fe:a9fe` through; some stacks connect to the
// embedded IPv4 (the cloud metadata address here). The reviewer's list (`ssrf-addresses.mjs`), every entry pinned.

const BLOCKED = [
  "169.254.169.254", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "0.0.0.0", "::", "64:ff9b::a9fe:a9fe", "64:ff9b::a00:1",
  "2002:a9fe:a9fe::1", "2002:0a00:0001::1", "::169.254.169.254", "::a9fe:a9fe", "fec0::1", "100.64.0.1", "198.18.0.1",
  "240.0.0.1", "255.255.255.255", "fe80::1", "::1", "fd00:ec2::254", "127.1.2.3", "10.0.0.1", "172.16.0.1", "192.168.1.1",
  "224.0.0.1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "fe80::1%eth0", "::ffff:0:a9fe:a9fe", "0:0:0:0:0:ffff:7f00:1",
  "192.0.0.8", "192.88.99.1",
  // More of the same families: SIIT and ISATAP around a private address, IPv4-compatible loopback, 6to4 of a public one.
  "::ffff:0:10.0.0.1", "::ffff:0:127.0.0.1", "2001:db9::5efe:a9fe:a9fe", "fe80::200:5efe:a00:1", "::7f00:1", "2002:808:808::1",
]
const ALLOWED = ["8.8.8.8", "93.184.216.34", "1.1.1.1", "2606:4700::1111", "2606:2800:220:1:248:1893:25c8:1946"]

describe("the address check shared by Space webhooks and the alert webhook", () => {
  test("every IPv4-embedding form of a private or reserved address is refused; public addresses pass", () => {
    expect(BLOCKED.filter((address) => !isBlockedWebhookAddress(address))).toEqual([])
    expect(ALLOWED.filter((address) => isBlockedWebhookAddress(address))).toEqual([])
  })

  test("the base check (also used by page fetching) sees the private IPv4 inside the compatible, SIIT and ISATAP forms", () => {
    for (const address of ["::169.254.169.254", "::a9fe:a9fe", "::ffff:0:a9fe:a9fe", "::ffff:0:10.0.0.1", "2001:db9::5efe:a9fe:a9fe", "fe80::200:5efe:a00:1"]) {
      expect(isPrivateIp(address), address).toBe(true)
    }
    // A public IPv4 inside them is not private by itself (the webhook check refuses those prefixes outright).
    expect(isPrivateIp("::ffff:0:808:808")).toBe(false)
  })

  test("written as a URL host, every form is refused when the webhook is set", () => {
    for (const host of ["[::169.254.169.254]", "[::a9fe:a9fe]", "[::ffff:0:a9fe:a9fe]", "[::ffff:169.254.169.254]", "2852039166", "0xa9.0xfe.0xa9.0xfe"]) {
      expect(() => parseWebhookUrl(`https://${host}/in`), host).toThrow(expect.objectContaining({ code: "invalid_webhook_url" }))
    }
  })

  test("a name that resolves to one of them is refused at every delivery", async () => {
    for (const address of ["::169.254.169.254", "::a9fe:a9fe", "::ffff:0:a9fe:a9fe"]) {
      await expect(resolveWebhookTarget("https://hooks.example.com/in", () => Promise.resolve(["8.8.8.8", address]), AbortSignal.timeout(1_000)))
        .rejects.toMatchObject({ code: "blocked_address" })
    }
  })
})
