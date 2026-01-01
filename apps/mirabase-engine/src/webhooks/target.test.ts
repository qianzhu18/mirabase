import { createServer, type Socket } from "node:net"

import { describe, expect, test } from "vitest"

import { pinnedLookup } from "../adapters/snapshot.js"
import { isBlockedWebhookAddress, parseWebhookUrl, resolveWebhookTarget } from "./target.js"
import { createHttpsWebhookTransport, WebhookAttemptError } from "./transport.js"

// The two checks on a webhook address: shape on create and update, resolution at delivery. No external connections:
// resolution is an injected fake, and the transport cases connect only to a raw local TCP port.

function rejected(raw: string): void {
  expect(() => parseWebhookUrl(raw), raw).toThrow(expect.objectContaining({ code: "invalid_webhook_url", status: 422, field: "url" }))
}

describe("shape on create and update", () => {
  test("accepts only a fully qualified https name on port 443 without credentials or a fragment", () => {
    expect(parseWebhookUrl("https://hooks.example.com/in?x=1")).toBe("https://hooks.example.com/in?x=1")
    expect(parseWebhookUrl("https://HOOKS.example.com:443/in")).toBe("https://hooks.example.com/in")
    for (const raw of [
      "http://hooks.example.com/in",
      "ftp://hooks.example.com/in",
      "https://user:pass@hooks.example.com/in",
      "https://user@hooks.example.com/in",
      "https://hooks.example.com:8443/in",
      "https://hooks.example.com/in#frag",
      "https://intranet/in",
      "not a url",
      `https://hooks.example.com/${"a".repeat(2050)}`,
    ]) rejected(raw)
  })

  test("rejects localhost-like names and private IP literals and accepts public IP literals", () => {
    for (const raw of [
      "https://localhost/in", "https://LOCALHOST./in", "https://api.localhost/in", "https://printer.local/in",
      "https://db.internal/in", "https://127.0.0.1/in", "https://10.1.2.3/in", "https://172.16.0.1/in", "https://192.168.1.1/in",
      "https://169.254.169.254/latest/meta-data", "https://100.64.0.1/in", "https://198.18.0.1/in", "https://0.0.0.0/in",
      "https://[::1]/in", "https://[fd00:ec2::254]/in", "https://[fe80::1]/in", "https://[::ffff:10.0.0.1]/in",
      "https://[::ffff:169.254.169.254]/in", "https://[64:ff9b::a00:1]/in", "https://[2002:a00:1::]/in", "https://224.0.0.1/in",
      "https://[ff02::1]/in", "https://192.0.2.1/in",
    ]) rejected(raw)
    expect(parseWebhookUrl("https://93.184.216.34/in")).toBe("https://93.184.216.34/in")
  })
})

describe("address check", () => {
  test("blocks private, loopback, link-local, unique local, CGNAT, benchmarking, multicast, mapped and NAT64 addresses and allows public ones", () => {
    for (const address of [
      "127.0.0.1", "10.0.0.1", "169.254.169.254", "fd00:ec2::254", "::1", "fe80::1", "100.64.0.1", "198.19.0.1",
      "224.0.0.251", "255.255.255.255", "::ffff:192.168.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "ff02::1", "2001:db8::1",
      "not-an-address",
    ]) expect(isBlockedWebhookAddress(address), address).toBe(true)
    // A mapped form of a public address is rejected too: a public receiver has no need for it.
    // `target-embedded-ipv4.test.ts` has the full table.
    expect(isBlockedWebhookAddress("::ffff:93.184.216.34")).toBe(true)
    for (const address of ["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
      expect(isBlockedWebhookAddress(address), address).toBe(false)
    }
  })
})

describe("resolution at delivery", () => {
  const signal = (): AbortSignal => AbortSignal.timeout(5_000)

  test("does not connect when resolution yields a private address, a mix with a private address, or a metadata address", async () => {
    for (const addresses of [["10.0.0.5"], ["93.184.216.34", "127.0.0.1"], ["169.254.169.254"], ["fd00:ec2::254"], ["::ffff:10.0.0.1"]]) {
      await expect(resolveWebhookTarget("https://hooks.example.com/in", () => Promise.resolve(addresses), signal()))
        .rejects.toMatchObject({ code: "blocked_address" })
    }
  })

  test("DNS rebinding: every delivery resolves again, and a second resolution to a private address is not connected", async () => {
    const answers = [["93.184.216.34"], ["127.0.0.1"]]
    const resolver = (): Promise<readonly string[]> => Promise.resolve(answers.shift() ?? [])
    const first = await resolveWebhookTarget("https://rebind.example.com/in", resolver, signal())
    expect(first.addresses).toEqual(["93.184.216.34"])
    await expect(resolveWebhookTarget("https://rebind.example.com/in", resolver, signal())).rejects.toMatchObject({ code: "blocked_address" })
  })

  test("a failed or empty resolution is network, and a stored URL that fails the current rules is blocked_address", async () => {
    await expect(resolveWebhookTarget("https://gone.example.com/in", () => Promise.reject(new Error("ENOTFOUND")), signal()))
      .rejects.toMatchObject({ code: "network" })
    await expect(resolveWebhookTarget("https://gone.example.com/in", () => Promise.resolve([]), signal()))
      .rejects.toMatchObject({ code: "network" })
    await expect(resolveWebhookTarget("https://localhost/in", () => Promise.resolve(["93.184.216.34"]), signal()))
      .rejects.toMatchObject({ code: "blocked_address" })
  })

  test("an IP literal is not resolved", async () => {
    const target = await resolveWebhookTarget("https://93.184.216.34/in", () => Promise.reject(new Error("must not resolve")), signal())
    expect(target.addresses).toEqual(["93.184.216.34"])
  })
})

describe("transport pinned to the address", () => {
  test("lookup returns only the validated addresses, whatever name is asked", async () => {
    const lookup = pinnedLookup(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"])
    const all = await new Promise<unknown>((resolve, reject) => {
      lookup("evil.example.com", { all: true }, (error, addresses) => (error === null ? resolve(addresses) : reject(error)))
    })
    expect(all).toEqual([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }])
    const v4 = await new Promise<unknown>((resolve) => {
      lookup("other.example.com", { family: 4 }, (_error, address) => resolve(address))
    })
    expect(v4).toBe("93.184.216.34")
  })

  test("connects to the pinned address without resolving the hostname, classifies handshake failures as tls or network, and does not send to non-https", async () => {
    // A raw local TCP port that records each connection and closes it. The hostname ends in `.invalid` and cannot
    // resolve, so a connection proves that the pinned address was used.
    const seen: Socket[] = []
    const server = createServer((socket) => {
      seen.push(socket)
      socket.destroy()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("no port")
    try {
      const transport = createHttpsWebhookTransport()
      const failure = await transport.post({
        url: new URL(`https://rebind.invalid:${String(address.port)}/in`), addresses: ["127.0.0.1"],
        headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(5_000),
      }).then(() => undefined, (error: unknown) => error)
      expect(failure).toBeInstanceOf(WebhookAttemptError)
      expect(["tls", "network"]).toContain((failure as WebhookAttemptError).code)
      expect(seen).toHaveLength(1)
      await expect(transport.post({
        url: new URL("http://hooks.example.com/in"), addresses: ["127.0.0.1"], headers: {}, body: "{}", signal: AbortSignal.timeout(5_000),
      })).rejects.toMatchObject({ code: "blocked_address" })
      expect(seen).toHaveLength(1)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  test("a receiver that accepts the connection and stays silent times out", async () => {
    const held: Socket[] = []
    const server = createServer((socket) => {
      held.push(socket)
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (address === null || typeof address === "string") throw new Error("no port")
    try {
      await expect(createHttpsWebhookTransport().post({
        url: new URL(`https://slow.invalid:${String(address.port)}/in`), addresses: ["127.0.0.1"], headers: {}, body: "{}",
        signal: AbortSignal.timeout(200),
      })).rejects.toMatchObject({ code: "timeout" })
    } finally {
      for (const socket of held) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
