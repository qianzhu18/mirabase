import { createServer, type Server } from "node:http"
import { isBlockedWebhookAddress } from "../webhooks/target.js"
import type { AddressInfo } from "node:net"
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest"

import { log } from "../observability/logger.js"
import {
  SnapshotTransportError,
  assertPublicHttpUrl,
  isReservedAddress,
  createSnapshotFetcherFromEnv,
  specialUseRangesFromEnv,
  createSnapshotTransport,
  isPrivateIp,
  type SnapshotFetch,
} from "./snapshot.js"

// SSRF release gate. The snapshot transport is the only channel for outbound fetches, and these tests pin its gate
// behavior: literal private, loopback and metadata targets; reserved host names; public domains resolving to private
// addresses (the rebinding entry); revalidation on every redirect hop (including the TOCTOU of a DNS flip after a 302);
// connections pinned to the validated address; and real-socket proof that a server on a forbidden address never
// receives a TCP handshake.

function response(
  body: string | Uint8Array,
  init: { readonly status?: number; readonly headers?: Record<string, string> } = {},
): Response {
  return new Response(typeof body === "string" ? body : Buffer.from(body), {
    status: init.status ?? 200,
    ...(init.headers === undefined ? {} : { headers: init.headers }),
  })
}

/**
 * For asserting validation order: literal IPs and reserved host names must be rejected before DNS, so reaching this
 * resolver means the order is broken.
 */
function forbiddenResolver(): Promise<readonly string[]> {
  return Promise.reject(new Error("resolver must not be called for literal or reserved targets"))
}

describe("isPrivateIp", () => {
  test.each([
    // The cloud metadata endpoint is the first reason this gate exists.
    ["169.254.169.254", true],
    ["10.0.0.1", true],
    ["10.63.8.19", true],
    ["127.0.0.1", true],
    ["127.8.8.8", true],
    ["0.0.0.0", true],
    ["172.16.0.1", true],
    ["172.31.255.255", true],
    ["192.168.1.1", true],
    ["::1", true],
    ["::", true],
    ["fc00::1", true],
    ["fd12:3456::1", true],
    ["fe80::1", true],
    ["fec0::1", true],
    ["::ffff:127.0.0.1", true],
    ["::ffff:10.0.0.1", true],
    ["::ffff:169.254.169.254", true],
    ["[::1]", true],
    ["fe80::1%en0", true],
    // Carrier-grade NAT, benchmarking range, IETF protocol assignments, multicast and reserved ranges.
    ["100.64.0.1", true],
    ["100.127.255.255", true],
    ["198.18.0.1", true],
    ["198.19.255.255", true],
    ["192.0.0.170", true],
    ["224.0.0.1", true],
    ["239.255.255.250", true],
    ["240.0.0.1", true],
    ["255.255.255.255", true],
    // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) embedding private IPv4 addresses.
    ["64:ff9b::7f00:1", true],
    ["64:ff9b::10.0.0.1", true],
    ["64:ff9b::169.254.169.254", true],
    ["2002:7f00:1::", true],
    ["2002:a9fe:a9fe::1", true],
    ["2002:c0a8:101::", true],
    // Public addresses.
    ["100.63.255.255", false],
    ["100.128.0.1", false],
    ["198.17.255.255", false],
    ["198.20.0.1", false],
    ["192.0.1.1", false],
    ["223.255.255.255", false],
    ["64:ff9b::808:808", false],
    ["2002:808:808::1", false],
    ["8.8.8.8", false],
    ["93.184.216.34", false],
    ["172.15.0.1", false],
    ["172.32.0.1", false],
    ["2001:4860:4860::8888", false],
    ["::ffff:8.8.8.8", false],
    // Non-IP values are not misjudged.
    ["example.com", false],
    ["", false],
  ])("%s → %s", (address, expected) => {
    expect(isPrivateIp(address)).toBe(expected)
  })

  // Local and self-hosted engines often sit behind a fake-ip proxy (Clash / Surge TUN resolve every domain to
  // 198.18.x.x) or Tailscale (100.64/10). Explicitly allowing these two ranges allows only them; other private ranges
  // stay blocked.
  test.each([
    ["198.18.0.1", false],
    ["198.19.255.255", false],
    ["100.64.0.1", false],
    ["100.127.255.255", false],
    ["::ffff:198.18.0.1", false],
    ["64:ff9b::c612:1", false],
    ["10.0.0.1", true],
    ["127.0.0.1", true],
    ["169.254.169.254", true],
    ["192.0.0.170", true],
    ["224.0.0.1", true],
    ["::ffff:127.0.0.1", true],
  ])("allowSpecialUseRanges: %s → %s", (address, expected) => {
    expect(isPrivateIp(address, { allowSpecialUseRanges: true })).toBe(expected)
  })

  // Alibaba Cloud's metadata service sits inside 100.64/10. Allowing the range must not make instance credentials
  // fetchable, in any spelling that embeds the address.
  test.each([
    ["100.100.100.200"],
    ["::ffff:100.100.100.200"],
    ["::ffff:6464:64c8"],
    ["64:ff9b::6464:64c8"],
    ["2002:6464:64c8::1"],
  ])("a metadata address stays blocked with every range allowed: %s", (address) => {
    expect(isPrivateIp(address, { allowSpecialUseRanges: true })).toBe(true)
    expect(isPrivateIp(address, { allowSpecialUseRanges: ["cgnat", "benchmark"] })).toBe(true)
  })

  test("the two ranges can be allowed separately", () => {
    expect(isPrivateIp("198.18.0.1", { allowSpecialUseRanges: ["benchmark"] })).toBe(false)
    expect(isPrivateIp("100.64.0.1", { allowSpecialUseRanges: ["benchmark"] })).toBe(true)
    expect(isPrivateIp("100.64.0.1", { allowSpecialUseRanges: ["cgnat"] })).toBe(false)
    expect(isPrivateIp("198.18.0.1", { allowSpecialUseRanges: ["cgnat"] })).toBe(true)
    expect(isPrivateIp("198.18.0.1", { allowSpecialUseRanges: [] })).toBe(true)
  })
})

describe("special-use ranges (fake-ip proxy / Tailscale) env switch", () => {
  const fakeIpResolver = async (): Promise<readonly string[]> => ["198.18.0.7"]
  const tailnetResolver = async (): Promise<readonly string[]> => ["100.100.1.2"]
  const page = (): Promise<Response> =>
    Promise.resolve(response("<html><body><p>正文</p></body></html>", { headers: { "content-type": "text/html" } }))

  test.each([
    ["fake-ip", fakeIpResolver],
    ["tailnet", tailnetResolver],
  ])("blocked by default (cloud stays hardened): %s", async (_name, resolveHost) => {
    const fetch = vi.fn(page)
    await expect(createSnapshotFetcherFromEnv({}, { fetch, resolveHost }).fetchPageHtml("https://article.test/a"))
      .rejects.toThrow(/snapshot fetch failed/)
    await expect(createSnapshotTransport({ fetch, resolveHost }).request({ url: "https://article.test/a" }))
      .rejects.toMatchObject({ code: "private_address" })
    expect(fetch).not.toHaveBeenCalled()
  })

  test.each([
    ["fake-ip", fakeIpResolver],
    ["tailnet", tailnetResolver],
  ])("MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES=1 lets them through: %s", async (_name, resolveHost) => {
    const fetch = vi.fn(page)
    const fetcher = createSnapshotFetcherFromEnv({ MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES: "1" }, { fetch, resolveHost })
    await expect(fetcher.fetchPageHtml("https://article.test/a")).resolves.toContain("<p>正文</p>")
    await expect(
      createSnapshotTransport({ fetch, resolveHost, allowSpecialUseRanges: true }).request({ url: "https://article.test/a" }),
    ).resolves.toMatchObject({ status: 200 })
  })

  test("the switch never opens loopback / RFC1918 / metadata targets", async () => {
    const fetch = vi.fn(page)
    const fetcher = createSnapshotFetcherFromEnv(
      { MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES: "1" },
      { fetch, resolveHost: async () => ["169.254.169.254"] },
    )
    await expect(fetcher.fetchPageHtml("https://article.test/a")).rejects.toThrow(/snapshot fetch failed/)
    await expect(fetcher.fetchPageHtml("http://10.0.0.1/a")).rejects.toThrow(/snapshot fetch failed/)
    expect(fetch).not.toHaveBeenCalled()
  })

  test.each([
    ["1", ["cgnat", "benchmark"]],
    ["benchmark", ["benchmark"]],
    ["cgnat", ["cgnat"]],
    [" cgnat , benchmark ", ["cgnat", "benchmark"]],
    ["benchmark,tailnet", []],
    ["true", []],
    ["", []],
    [undefined, []],
  ])("MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES=%j allows %j", (value, expected) => {
    expect(specialUseRangesFromEnv({ MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES: value })).toEqual(expected)
  })

  test("a single range lets through only its own addresses", async () => {
    const fetch = vi.fn(page)
    const clash = createSnapshotFetcherFromEnv({ MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES: "benchmark" }, { fetch, resolveHost: fakeIpResolver })
    await expect(clash.fetchPageHtml("https://article.test/a")).resolves.toContain("<p>正文</p>")
    const tailnetOnBenchmark = createSnapshotFetcherFromEnv({ MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES: "benchmark" }, { fetch, resolveHost: tailnetResolver })
    await expect(tailnetOnBenchmark.fetchPageHtml("https://peer.test/a")).rejects.toThrow(/snapshot fetch failed/)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test("the switch never opens the metadata address inside 100.64/10, by name or by literal", async () => {
    const fetch = vi.fn(page)
    for (const value of ["1", "cgnat", "cgnat,benchmark"]) {
      const fetcher = createSnapshotFetcherFromEnv(
        { MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES: value },
        { fetch, resolveHost: async () => ["100.100.100.200"] },
      )
      await expect(fetcher.fetchPageHtml("https://rebind.test/latest/meta-data/")).rejects.toThrow(/snapshot fetch failed/)
      await expect(fetcher.fetchPageHtml("http://100.100.100.200/latest/meta-data/")).rejects.toThrow(/snapshot fetch failed/)
      await expect(fetcher.fetchPageHtml("http://[::ffff:100.100.100.200]/latest/meta-data/")).rejects.toThrow(/snapshot fetch failed/)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  test.each([["0"], ["true"], [""]])("only the literal 1 enables it (%j)", async (value) => {
    const fetch = vi.fn(page)
    const fetcher = createSnapshotFetcherFromEnv({ MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES: value }, { fetch, resolveHost: fakeIpResolver })
    await expect(fetcher.fetchPageHtml("https://article.test/a")).rejects.toThrow(/snapshot fetch failed/)
    expect(fetch).not.toHaveBeenCalled()
  })

  // A self-hosted engine behind fake-ip or Tailscale without the switch has every fetch refused with only
  // private_address in the log, which does not say which variable to set. A refusal in these two ranges adds one
  // warning, once per host per process.
  test("refusal in 100.64/10 or 198.18/15 without the switch warns once per host", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined)
    try {
      const fetch = vi.fn(page)
      const blocked = createSnapshotFetcherFromEnv({}, { fetch, resolveHost: fakeIpResolver })
      await expect(blocked.fetchPageHtml("https://warn-once.test/a")).rejects.toThrow(/snapshot fetch failed/)
      await expect(blocked.fetchPageHtml("https://warn-once.test/b")).rejects.toThrow(/snapshot fetch failed/)
      await expect(createSnapshotTransport({ fetch, resolveHost: tailnetResolver }).request({ url: "https://warn-tailnet.test/a" }))
        .rejects.toMatchObject({ code: "private_address" })
      await expect(createSnapshotTransport({ fetch, resolveHost: forbiddenResolver }).request({ url: "http://198.18.4.4/a" }))
        .rejects.toMatchObject({ code: "private_address" })
      // Other private ranges have a different cause and get no such warning; with the switch on nothing is refused.
      await expect(createSnapshotTransport({ fetch, resolveHost: async () => ["10.0.0.9"] }).request({ url: "https://warn-rfc1918.test/a" }))
        .rejects.toMatchObject({ code: "private_address" })
      const allowed = createSnapshotFetcherFromEnv({ MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES: "1" }, { fetch, resolveHost: fakeIpResolver })
      await expect(allowed.fetchPageHtml("https://warn-allowed.test/a")).resolves.toContain("正文")

      const warnings = warn.mock.calls.filter(([event]) => event === "snapshot.special_use_range_refused")
      expect(warnings.map(([, fields]) => fields?.["host"])).toEqual(["warn-once.test", "warn-tailnet.test", "198.18.4.4"])
      expect(warnings[0]?.[1]).toMatchObject({ address: "198.18.0.7", env: "MIRABASE_SNAPSHOT_ALLOW_SPECIAL_USE_RANGES" })
    } finally {
      warn.mockRestore()
    }
  })
})

describe("assertPublicHttpUrl", () => {
  test("rejects non-http(s) protocols before any DNS lookup", async () => {
    await expect(assertPublicHttpUrl("ftp://article.test/x", forbiddenResolver))
      .rejects.toMatchObject({ code: "unsupported_protocol" } satisfies Partial<SnapshotTransportError>)
    await expect(assertPublicHttpUrl("file:///etc/passwd", forbiddenResolver))
      .rejects.toMatchObject({ code: "unsupported_protocol" } satisfies Partial<SnapshotTransportError>)
  })

  test("rejects URLs carrying credentials", async () => {
    await expect(assertPublicHttpUrl("https://user:pass@article.test/x", forbiddenResolver))
      .rejects.toMatchObject({ code: "invalid_url" } satisfies Partial<SnapshotTransportError>)
  })

  test.each([
    "http://169.254.169.254/latest/meta-data/",
    "http://127.0.0.1/admin",
    "http://0.0.0.0/",
    "http://10.0.0.8/",
    "http://192.168.1.1/router",
    "http://[::1]/admin",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:192.168.0.1]/",
  ])("rejects literal private target %s before any DNS lookup", async (url) => {
    await expect(assertPublicHttpUrl(url, forbiddenResolver))
      .rejects.toMatchObject({ code: "private_address" } satisfies Partial<SnapshotTransportError>)
  })

  test.each([
    "http://localhost/x",
    "http://sub.localhost/x",
    "http://printer.local/x",
    "http://db.internal/x",
    "http://localhost./x",
  ])("rejects reserved hostname %s before any DNS lookup", async (url) => {
    await expect(assertPublicHttpUrl(url, forbiddenResolver))
      .rejects.toMatchObject({ code: "private_host" } satisfies Partial<SnapshotTransportError>)
  })

  test("rejects a public hostname whose DNS answer is private (rebinding entrance)", async () => {
    await expect(assertPublicHttpUrl("https://evil.test/x", async () => ["127.0.0.1"]))
      .rejects.toMatchObject({ code: "private_address" } satisfies Partial<SnapshotTransportError>)
  })

  test("rejects when any one of several DNS answers is private", async () => {
    // An attacker-controlled domain often returns both a public and a private record, betting the connection lands on
    // the private one.
    await expect(assertPublicHttpUrl("https://mixed.test/x", async () => ["93.184.216.34", "10.0.0.5"]))
      .rejects.toMatchObject({ code: "private_address" } satisfies Partial<SnapshotTransportError>)
  })

  test("accepts a public hostname with public DNS answers", async () => {
    const url = await assertPublicHttpUrl("https://article.test/post?x=1", async () => ["93.184.216.34"])
    expect(url.href).toBe("https://article.test/post?x=1")
  })
})

describe("createSnapshotTransport SSRF gate", () => {
  test("revalidates every redirect hop and pins each connection to that hop's addresses", async () => {
    const hops: Array<{ readonly url: string; readonly addresses: readonly string[] | undefined }> = []
    const fetch: SnapshotFetch = async (url, _init, addresses) => {
      hops.push({ url, addresses })
      return url.startsWith("https://article.test/")
        ? response("", { status: 302, headers: { location: "https://cdn.test/final" } })
        : response("done")
    }
    const resolveHost = async (host: string): Promise<readonly string[]> =>
      host === "article.test" ? ["93.184.216.34"] : ["151.101.1.69"]

    const result = await createSnapshotTransport({ fetch, resolveHost }).request({
      url: "https://article.test/start",
    })

    expect(hops).toEqual([
      { url: "https://article.test/start", addresses: ["93.184.216.34"] },
      { url: "https://cdn.test/final", addresses: ["151.101.1.69"] },
    ])
    expect(result.url).toBe("https://cdn.test/final")
    expect(new TextDecoder().decode(result.body)).toBe("done")
  })

  test("rejects a same-host redirect after the DNS answer flips to private (TOCTOU rebinding)", async () => {
    let lookups = 0
    const resolveHost = async (): Promise<readonly string[]> => {
      lookups += 1
      return lookups === 1 ? ["93.184.216.34"] : ["10.0.0.5"]
    }
    let requests = 0
    const fetch: SnapshotFetch = async () => {
      requests += 1
      return response("", { status: 302, headers: { location: "https://article.test/steal" } })
    }

    await expect(
      createSnapshotTransport({ fetch, resolveHost }).request({ url: "https://article.test/start" }),
    ).rejects.toMatchObject({ code: "private_address" } satisfies Partial<SnapshotTransportError>)
    expect(requests).toBe(1)
    expect(lookups).toBe(2)
  })

  test("rejects a redirect to the cloud metadata endpoint before requesting it", async () => {
    const requested: string[] = []
    const fetch: SnapshotFetch = async (url) => {
      requested.push(url)
      return response("", { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/iam" } })
    }

    await expect(
      createSnapshotTransport({ fetch, resolveHost: async () => ["93.184.216.34"] }).request({
        url: "https://article.test/leak",
      }),
    ).rejects.toMatchObject({ code: "private_address" } satisfies Partial<SnapshotTransportError>)
    expect(requested).toEqual(["https://article.test/leak"])
  })

  test("rejects a redirect that downgrades to a non-http(s) protocol", async () => {
    const fetch: SnapshotFetch = async () =>
      response("", { status: 302, headers: { location: "file:///etc/passwd" } })

    await expect(
      createSnapshotTransport({ fetch, resolveHost: async () => ["93.184.216.34"] }).request({
        url: "https://article.test/file",
      }),
    ).rejects.toMatchObject({ code: "unsupported_protocol" } satisfies Partial<SnapshotTransportError>)
  })

  test("rejects a redirect that introduces credentials", async () => {
    const fetch: SnapshotFetch = async () =>
      response("", { status: 302, headers: { location: "https://user:pass@cdn.test/x" } })

    await expect(
      createSnapshotTransport({ fetch, resolveHost: async () => ["93.184.216.34"] }).request({
        url: "https://article.test/cred",
      }),
    ).rejects.toMatchObject({ code: "invalid_url" } satisfies Partial<SnapshotTransportError>)
  })

  test("follows a relative redirect on the same public host (legitimate flow stays intact)", async () => {
    let lookups = 0
    const resolveHost = async (): Promise<readonly string[]> => {
      lookups += 1
      return ["93.184.216.34"]
    }
    const fetch: SnapshotFetch = async (url) =>
      url.endsWith("/start")
        ? response("", { status: 302, headers: { location: "/next" } })
        : response("arrived")

    const result = await createSnapshotTransport({ fetch, resolveHost }).request({
      url: "https://article.test/start",
    })

    expect(result.url).toBe("https://article.test/next")
    expect(result.status).toBe(200)
    expect(lookups).toBe(2)
  })

  test("caps redirect chains at the configured limit", async () => {
    const fetch: SnapshotFetch = async () =>
      response("", { status: 302, headers: { location: "https://article.test/again" } })

    await expect(
      createSnapshotTransport({
        fetch,
        resolveHost: async () => ["93.184.216.34"],
        limits: { maxRedirects: 2 },
      }).request({ url: "https://article.test/loop" }),
    ).rejects.toMatchObject({ code: "redirect_limit" } satisfies Partial<SnapshotTransportError>)
  })
})

// Real socket layer: the cases above show the state machine refuses, and this shows the refusal happens before the TCP
// connection. A real HTTP server on a forbidden address (127.0.0.1) must not receive a single handshake, whether the
// target is a literal IP, a reserved host name or a public domain that DNS points at it.
describe("no socket ever reaches a disallowed address", () => {
  let server: Server
  let port = 0
  let connections = 0

  beforeAll(async () => {
    server = createServer((request, response_) => {
      response_.end(`leaked:${request.url ?? ""}`)
    })
    server.on("connection", () => {
      connections += 1
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)))
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test("default transport refuses a literal loopback URL without connecting", async () => {
    await expect(
      createSnapshotTransport().request({ url: `http://127.0.0.1:${port}/admin` }),
    ).rejects.toMatchObject({ code: "private_address" } satisfies Partial<SnapshotTransportError>)
    expect(connections).toBe(0)
  })

  test("default transport refuses localhost by name without connecting", async () => {
    await expect(
      createSnapshotTransport().request({ url: `http://localhost:${port}/admin` }),
    ).rejects.toMatchObject({ code: "private_host" } satisfies Partial<SnapshotTransportError>)
    expect(connections).toBe(0)
  })

  test("real pinned fetch refuses a hostname whose DNS points at the live server", async () => {
    // No injected fetch: the real fetchPinned runs. The domain looks public but DNS points at the local server, which
    // is how rebinding lands; it must be rejected on the resolved address, not after connecting.
    await expect(
      createSnapshotTransport({ resolveHost: async () => ["127.0.0.1"] }).request({
        url: `http://internal-service.example:${port}/secrets`,
      }),
    ).rejects.toMatchObject({ code: "private_address" } satisfies Partial<SnapshotTransportError>)
    expect(connections).toBe(0)
  })

  test("production snapshot fetcher never touches loopback page or image targets", async () => {
    const fetcher = createSnapshotFetcherFromEnv({})

    await expect(fetcher.fetchPageHtml(`http://127.0.0.1:${port}/page`))
      .rejects.toThrow(/snapshot fetch failed/)
    await expect(fetcher.downloadImage(`http://[::1]:${port}/img`, "https://article.test/post"))
      .resolves.toBeUndefined()
    expect(connections).toBe(0)
  })

  test("a URL is not sent to Firecrawl even when FIRECRAWL_API_KEY is present", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(Response.json({ data: { rawHtml: "<html></html>" } })))
    vi.stubGlobal("fetch", fetchMock)

    const fetcher = createSnapshotFetcherFromEnv({ FIRECRAWL_API_KEY: "fc-leftover" })
    await expect(fetcher.fetchPageHtml(`http://127.0.0.1:${port}/private`)).rejects.toThrow(/snapshot fetch failed/)

    expect(fetchMock).not.toHaveBeenCalled()
    expect(connections).toBe(0)
  })
})

// The production snapshot fetcher reads through the bounded transport, so sizes are enforced while reading, and pages
// are decoded by Content-Type charset first, then <meta charset>.
describe("production snapshot fetcher reads through the bounded transport", () => {
  const MIB = 1024 * 1024

  /**
   * A stream that yields bytes on demand and counts how many were pulled: it proves an oversized body is cut off at
   * once rather than read fully and then checked.
   */
  function countingStream(totalBytes: number): { readonly stream: ReadableStream<Uint8Array>; readonly pulled: () => number } {
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= totalBytes) {
          controller.close()
          return
        }
        const chunk = new Uint8Array(Math.min(MIB, totalBytes - pulled)).fill(0x61)
        pulled += chunk.byteLength
        controller.enqueue(chunk)
      },
    })
    return { stream, pulled: () => pulled }
  }

  const publicResolver = async (): Promise<readonly string[]> => ["93.184.216.34"]

  test("oversized page body is cut off mid-stream and the fetch fails", async () => {
    const body = countingStream(64 * MIB)
    const fetcher = createSnapshotFetcherFromEnv({}, {
      fetch: async () => new Response(body.stream, { headers: { "content-type": "text/html" } }),
      resolveHost: publicResolver,
    })

    await expect(fetcher.fetchPageHtml("https://article.test/huge")).rejects.toThrow(/snapshot fetch failed/)
    expect(body.pulled()).toBeLessThan(64 * MIB)
  })

  test("oversized image body is cut off mid-stream instead of buffered whole", async () => {
    const body = countingStream(64 * MIB)
    const fetcher = createSnapshotFetcherFromEnv({}, {
      fetch: async () => new Response(body.stream, { headers: { "content-type": "image/jpeg" } }),
      resolveHost: publicResolver,
    })

    await expect(fetcher.downloadImage("https://cdn.article.test/huge.jpg", "https://article.test/post"))
      .resolves.toBeUndefined()
    // 8 MB limit, plus the chunk that crosses the line, plus one chunk of stream prefetch.
    expect(body.pulled()).toBeLessThanOrEqual(10 * MIB)
  })

  // GBK bytes of "中文正文".
  const GBK_TEXT = [0xd6, 0xd0, 0xce, 0xc4, 0xd5, 0xfd, 0xce, 0xc4]
  const asciiBytes = (text: string): number[] => Array.from(new TextEncoder().encode(text))

  test("page is decoded with the Content-Type charset", async () => {
    const bytes = new Uint8Array([...asciiBytes("<html><body><p>"), ...GBK_TEXT, ...asciiBytes("</p></body></html>")])
    const fetcher = createSnapshotFetcherFromEnv({}, {
      fetch: async () => response(bytes, { headers: { "content-type": "text/html; charset=gbk" } }),
      resolveHost: publicResolver,
    })

    await expect(fetcher.fetchPageHtml("https://article.test/gbk")).resolves.toContain("中文正文")
  })

  test("page without a header charset is decoded with its <meta charset>", async () => {
    const bytes = new Uint8Array([
      ...asciiBytes('<html><head><meta charset="gbk"></head><body><p>'),
      ...GBK_TEXT,
      ...asciiBytes("</p></body></html>"),
    ])
    const fetcher = createSnapshotFetcherFromEnv({}, {
      fetch: async () => response(bytes, { headers: { "content-type": "text/html" } }),
      resolveHost: publicResolver,
    })

    await expect(fetcher.fetchPageHtml("https://article.test/meta-gbk")).resolves.toContain("中文正文")
  })

  test("a normal UTF-8 page and image still come through", async () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const fetcher = createSnapshotFetcherFromEnv({}, {
      fetch: async (url) => url.endsWith(".jpg")
        ? response(jpeg, { headers: { "content-type": "image/jpeg" } })
        : response("<html><body><p>正文</p></body></html>", { headers: { "content-type": "text/html; charset=utf-8" } }),
      resolveHost: publicResolver,
    })

    await expect(fetcher.fetchPageHtml("https://article.test/ok")).resolves.toContain("<p>正文</p>")
    await expect(fetcher.downloadImage("https://cdn.article.test/a.jpg", "https://article.test/ok"))
      .resolves.toEqual({ bytes: jpeg, mime: "image/jpeg" })
  })

  // UTF-8 pages on the web often contain one truncated multi-byte character (for example a CMS cutting a summary by
  // bytes). Lenient decoding replaces only that spot with U+FFFD; strict decoding would fail the whole page.
  const TRUNCATED_UTF8 = [0xe4, 0xb8] // "中" (e4 b8 ad) without its last byte
  const truncatedPage = (): Uint8Array => new Uint8Array([
    ...asciiBytes("<html><body><p>正文"),
    ...TRUNCATED_UTF8,
    ...asciiBytes("</p><p>后文</p></body></html>"),
  ])

  test.each([
    ["text/html; charset=utf-8"],
    ["text/html"],
  ])("a UTF-8 page with one truncated multibyte sequence still decodes leniently (%s)", async (contentType) => {
    const fetcher = createSnapshotFetcherFromEnv({}, {
      fetch: async () => response(truncatedPage(), { headers: { "content-type": contentType } }),
      resolveHost: publicResolver,
    })

    const html = await fetcher.fetchPageHtml("https://article.test/truncated")
    expect(html).toContain("<p>正文\uFFFD</p>")
    expect(html).toContain("<p>后文</p>")
  })

  test("a declared non-UTF-8 page with one invalid byte decodes leniently in that charset", async () => {
    const bytes = new Uint8Array([
      ...asciiBytes("<html><body><p>"),
      ...GBK_TEXT,
      0xff, // a single byte invalid in GBK
      ...asciiBytes("</p></body></html>"),
    ])
    const fetcher = createSnapshotFetcherFromEnv({}, {
      fetch: async () => response(bytes, { headers: { "content-type": "text/html; charset=gbk" } }),
      resolveHost: publicResolver,
    })

    await expect(fetcher.fetchPageHtml("https://article.test/gbk-bad")).resolves.toContain("中文正文")
  })
})

// When the job is cancelled, deleted or loses its lease, the in-flight page fetch is aborted by the job signal instead
// of running to its own timeout.
describe("snapshot fetch follows the caller's abort signal", () => {
  /** Never responds; rejects only when the request's own signal aborts. */
  const hangingFetch: SnapshotFetch = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true })
    })

  test("transport request aborts the in-flight fetch when the caller's signal aborts", async () => {
    const controller = new AbortController()
    const started = Date.now()
    const pending = createSnapshotTransport({ fetch: hangingFetch, resolveHost: async () => ["93.184.216.34"] })
      .request({ url: "https://article.test/slow", signal: controller.signal })
    setTimeout(() => controller.abort(new Error("cancel_requested")), 20)

    await expect(pending).rejects.toBeInstanceOf(Error)
    expect(Date.now() - started).toBeLessThan(DEFAULT_SNAPSHOT_TIMEOUT_GUARD_MS)
  })

  test("an already-aborted signal never reaches the network", async () => {
    const fetch = vi.fn(hangingFetch)
    const controller = new AbortController()
    controller.abort(new Error("cancel_requested"))

    await expect(
      createSnapshotTransport({ fetch, resolveHost: async () => ["93.184.216.34"] })
        .request({ url: "https://article.test/slow", signal: controller.signal }),
    ).rejects.toThrow("cancel_requested")
    expect(fetch).not.toHaveBeenCalled()
  })

  test("downloadImage aborts with the signal instead of reporting a broken image", async () => {
    const controller = new AbortController()
    const started = Date.now()
    const pending = createSnapshotFetcherFromEnv({}, { fetch: hangingFetch, resolveHost: async () => ["93.184.216.34"] })
      .downloadImage("https://cdn.article.test/slow.jpg", "https://article.test/post", controller.signal)
    setTimeout(() => controller.abort(new Error("cancel_requested")), 20)

    await expect(pending).rejects.toThrow("cancel_requested")
    expect(Date.now() - started).toBeLessThan(DEFAULT_SNAPSHOT_TIMEOUT_GUARD_MS)
  })

  test("fetchPageHtml hands the signal to the page transport", async () => {
    const controller = new AbortController()
    const started = Date.now()
    const pending = createSnapshotFetcherFromEnv({}, { fetch: hangingFetch, resolveHost: async () => ["93.184.216.34"] })
      .fetchPageHtml("https://article.test/slow", controller.signal)
    setTimeout(() => controller.abort(new Error("cancel_requested")), 20)

    await expect(pending).rejects.toBeInstanceOf(Error)
    expect(Date.now() - started).toBeLessThan(DEFAULT_SNAPSHOT_TIMEOUT_GUARD_MS)
  })
})

/**
 * The page transport timeout is 10 seconds; returning well before it after an abort proves the fetch was really
 * stopped.
 */
const DEFAULT_SNAPSHOT_TIMEOUT_GUARD_MS = 3_000

describe("snapshot fetch failure message", () => {
  // The error goes into engine logs, so it names only the host.
  test("names only the host, never the path, query or share token", async () => {
    const fetch = vi.fn(async () => response("nope", { status: 403 }))
    const failure = createSnapshotFetcherFromEnv({}, { fetch, resolveHost: async () => ["93.184.216.34"] })
      .fetchPageHtml("https://share.example.com/private/doc?token=s3cr3t")
    await expect(failure).rejects.toThrow("snapshot fetch failed for share.example.com")
    await expect(failure).rejects.not.toThrow(/s3cr3t|\/private/)
  })
})

// The address rules for page fetches match those for webhooks (documentation ranges, Teredo, the NAT64 local prefix,
// …), and only web ports are connected.
describe("snapshot blocklist aligned with webhooks; web ports only", () => {
  const resolvesTo = (address: string) => (): Promise<readonly string[]> => Promise.resolve([address])

  test.each([
    "192.0.2.10", "198.51.100.7", "203.0.113.9", "192.88.99.1", "2001:db8::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "64:ff9b:1::a00:1", "ff02::1", "100::1",
  ])("a host resolving to %s is refused (as it is for webhooks)", async (address) => {
    await expect(assertPublicHttpUrl("https://article.test/x", resolvesTo(address))).rejects.toMatchObject({ code: "private_address" })
    expect(isReservedAddress(address)).toBe(true)
    expect(isBlockedWebhookAddress(address)).toBe(true)
  })

  test.each(["https://192.0.2.10/", "http://[2001:db8::1]/", "http://[64:ff9b:1::a00:1]/"])("the literal %s is refused before DNS", async (url) => {
    await expect(assertPublicHttpUrl(url, forbiddenResolver)).rejects.toMatchObject({ code: "private_address" })
  })

  test.each(["https://article.test:22/", "http://article.test:6379/", "http://article.test:25/", "https://article.test:9200/"])("%s: not a web port", async (url) => {
    await expect(assertPublicHttpUrl(url, resolvesTo("93.184.216.34"))).rejects.toMatchObject({ code: "invalid_url" })
  })

  test.each(["https://article.test/", "http://article.test:80/", "https://article.test:443/", "http://article.test:8080/", "https://article.test:8443/"])("%s is fine", async (url) => {
    await expect(assertPublicHttpUrl(url, resolvesTo("93.184.216.34"))).resolves.toBeInstanceOf(URL)
  })
})
