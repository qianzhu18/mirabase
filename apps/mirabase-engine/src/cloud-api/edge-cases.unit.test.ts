import { describe, expect, test } from "vitest"

import { requestClientIp } from "./client-ip.js"
import { createWorkerCeiling, resolveTrustedProxy } from "../developer-api/trusted-proxy.js"
import { assertPreconditions, parseEtag } from "./file-precondition.js"

const CUR = "c".repeat(48)
const PREV = "p".repeat(48)
const trust = resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: CUR, MIRABASE_EDGE_SECRET_PREVIOUS: PREV }, (m) => new Error(m))
const ip = (h: Record<string, string>) => requestClientIp((n) => h[n.toLowerCase()], trust)
const W = "2a06:98c0:3600::103"

describe("client key (round 2)", () => {
  test.each<[string, Record<string, string>, string]>([
    ["eyeball via zone sets CF-Worker", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": CUR, "cf-connecting-ip": "198.51.100.7", "cf-worker": "spoof.example" }, "198.51.100.7"],
    ["worker via zone", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": CUR, "cf-connecting-ip": W, "cf-worker": "a.example" }, "cf-worker:a.example"],
    // Expanded and upper-case forms are the Workers subrequest address too.
    ["worker via zone, uppercase expanded IP", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": CUR, "cf-connecting-ip": "2A06:98C0:3600:0:0:0:0:103", "cf-worker": "b.example" }, "cf-worker:b.example"],
    ["worker via zone, zero-padded IP", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": CUR, "cf-connecting-ip": "2a06:98c0:3600:0000:0000:0000:0000:0103", "cf-worker": "c.example" }, "cf-worker:c.example"],
    ["worker via zone, no CF-Worker", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": CUR, "cf-connecting-ip": W }, "unknown"],
    ["worker via zone, junk CF-Worker", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": CUR, "cf-connecting-ip": W, "cf-worker": "a b" }, "unknown"],
    ["direct peer forges worker headers", { "x-forwarded-for": "203.0.113.5", "x-mirabase-edge": CUR, "cf-connecting-ip": W, "cf-worker": "x.example" }, "203.0.113.5"],
    ["CF peer w/o secret forges worker headers", { "x-forwarded-for": "104.16.0.1", "cf-connecting-ip": W, "cf-worker": "x.example" }, "104.16.0.1"],
    ["CF peer with PREVIOUS secret", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": PREV, "cf-connecting-ip": "198.51.100.8" }, "198.51.100.8"],
    ["CF peer with third secret", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": "z".repeat(48), "cf-connecting-ip": "198.51.100.9" }, "104.16.0.1"],
    ["CF peer, two secret headers joined", { "x-forwarded-for": "104.16.0.1", "x-mirabase-edge": `evil, ${CUR}`, "cf-connecting-ip": "198.51.100.10" }, "104.16.0.1"],
    ["CF IPv6 peer in /29 with secret", { "x-forwarded-for": "2a06:98c0:1::1", "x-mirabase-edge": CUR, "cf-connecting-ip": "2001:db8::1" }, "2001:db8::1"],
  ])("%s", (_label, headers, expected) => {
    expect(ip(headers)).toBe(expected)
  })
})

describe("weak If-Match (round 2)", () => {
  const outcome = (raw: string): string => {
    try {
      const parsed = parseEtag(raw, "If-Match")
      try {
        assertPreconditions("v_2", { ifMatch: parsed })
        return `${parsed} matches`
      } catch {
        return `${parsed} 412`
      }
    } catch {
      return "422"
    }
  }
  test.each<[string, string]>([
    ['W/"v_1"', "v_1 412"], ['"v_1"', "v_1 412"], ["v_1", "v_1 412"], [' W/"v_1" ', "v_1 412"], ['W/"v_2"', "v_2 matches"], ["*", "* matches"],
    // Only an unquoted `*` means any version; `W/"*"` and `"*"` do not.
    ['W/"*"', "422"], ['"*"', "422"],
    ["W/v_1", "422"], ['w/"v_1"', "422"], ['W/"W/"v_1""', "422"], ['W/""', "422"], ['W/"v_1", "v_2"', "422"],
  ])("%s", (raw, expected) => {
    expect(outcome(raw)).toBe(expected)
  })
})

describe("worker ceiling (R2-1)", () => {
  test("all cf-worker keys together, a one-minute sliding window", () => {
    const ceiling = createWorkerCeiling(3)
    const t0 = 1_800_000_000_000
    expect([ceiling.take(t0), ceiling.take(t0 + 10), ceiling.take(t0 + 20_000), ceiling.take(t0 + 30_000)]).toEqual([true, true, true, false])
    // A minute later the two takes from the second of t0 have left the window and the one at t0+20s has not: two more
    // are allowed, the third is not.
    expect([ceiling.take(t0 + 60_500), ceiling.take(t0 + 60_600), ceiling.take(t0 + 60_700)]).toEqual([true, true, false])
  })

  test("configured by MIRABASE_EDGE_WORKER_ANON_PER_MINUTE, positive integers only, absent while edge is off", () => {
    const fail = (m: string) => new Error(m)
    expect(resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: CUR }, fail).workerCeiling?.perMinute).toBe(600)
    expect(resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: CUR, MIRABASE_EDGE_WORKER_ANON_PER_MINUTE: "50" }, fail).workerCeiling?.perMinute).toBe(50)
    expect(() => resolveTrustedProxy({ MIRABASE_TRUSTED_EDGE: "cloudflare", MIRABASE_EDGE_SECRET: CUR, MIRABASE_EDGE_WORKER_ANON_PER_MINUTE: "0" }, fail))
      .toThrow(/MIRABASE_EDGE_WORKER_ANON_PER_MINUTE/u)
    expect(resolveTrustedProxy({}, fail).workerCeiling).toBeUndefined()
  })
})
