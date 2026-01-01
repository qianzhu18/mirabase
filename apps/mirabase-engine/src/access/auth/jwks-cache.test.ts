import { generateKeyPairSync } from "node:crypto"

import { expect, test } from "vitest"

import type { OidcDocumentFetcher } from "./document-fetcher.js"
import {
  createJwksKeyResolver,
  type JwtKeyReference,
} from "./jwks-cache.js"

const JWKS_URL = new URL("https://project.supabase.co/auth/v1/.well-known/jwks.json")

function publicJwk(kid: string) {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
  return { ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }
}

function reference(kid: string): JwtKeyReference {
  return { kid, algorithm: "ES256" }
}

test("coalesces concurrent JWKS loads into one fetch", async () => {
  // Given: an empty cache and two simultaneous requests for the same signing key.
  let fetches = 0
  const fetcher: OidcDocumentFetcher = {
    async fetchDocument() {
      fetches += 1
      return { ok: true, document: { keys: [publicJwk("key-a")] } }
    },
  }
  const resolver = createJwksKeyResolver({
    jwksUrl: JWKS_URL,
    fetcher,
    now: () => 1_000,
    cacheTtlMs: 600_000,
    fetchTimeoutMs: 5_000,
  })

  // When: both resolutions wait on the same cold cache.
  const keys = await Promise.all([resolver.resolveKey(reference("key-a")), resolver.resolveKey(reference("key-a"))])

  // Then: one remote load supplies both cryptographic keys.
  expect(keys.every((key) => key !== undefined)).toBe(true)
  expect(fetches).toBe(1)
})

test("refreshes JWKS after the bounded cache TTL", async () => {
  // Given: a warmed cache whose injected clock can advance beyond expiry.
  let now = 1_000
  let fetches = 0
  const fetcher: OidcDocumentFetcher = {
    async fetchDocument() {
      fetches += 1
      return { ok: true, document: { keys: [publicJwk("key-a")] } }
    },
  }
  const resolver = createJwksKeyResolver({
    jwksUrl: JWKS_URL,
    fetcher,
    now: () => now,
    cacheTtlMs: 10_000,
    fetchTimeoutMs: 5_000,
  })
  await resolver.resolveKey(reference("key-a"))
  now += 10_000

  // When: a key is resolved at the expiry boundary.
  const key = await resolver.resolveKey(reference("key-a"))

  // Then: stale JWKS are not trusted beyond the configured TTL.
  expect(key).toBeDefined()
  expect(fetches).toBe(2)
})

test("refreshes a fresh cache once when a rotated kid appears", async () => {
  // Given: a fresh cache with key A and a provider that exposes key B on refresh.
  let fetches = 0
  const keyA = publicJwk("key-a")
  const keyB = publicJwk("key-b")
  const fetcher: OidcDocumentFetcher = {
    async fetchDocument() {
      fetches += 1
      return { ok: true, document: { keys: [fetches === 1 ? keyA : keyB] } }
    },
  }
  const resolver = createJwksKeyResolver({
    jwksUrl: JWKS_URL,
    fetcher,
    now: () => 1_000,
    cacheTtlMs: 600_000,
    fetchTimeoutMs: 5_000,
  })
  await resolver.resolveKey(reference("key-a"))

  // When: a token references the newly rotated key.
  const rotated = await resolver.resolveKey(reference("key-b"))

  // Then: the cache refreshes immediately without waiting for TTL expiry.
  expect(rotated).toBeDefined()
  expect(fetches).toBe(2)
})

test("fails closed when JWKS retrieval fails", async () => {
  // Given: a JWKS provider returning an operational failure.
  const resolver = createJwksKeyResolver({
    jwksUrl: JWKS_URL,
    fetcher: { fetchDocument: async () => ({ ok: false }) },
    now: () => 1_000,
    cacheTtlMs: 600_000,
    fetchTimeoutMs: 5_000,
  })

  // When: a signing key is requested.
  const key = await resolver.resolveKey(reference("unavailable-key"))

  // Then: no stale or synthetic key is returned.
  expect(key).toBeUndefined()
})

test("ignores unusable JWKs instead of rejecting the whole issuer key set", async () => {
  // Given: an IdP JWKS that publishes an encryption key, another curve, an
  // unsupported key type, a malformed key, and a usable RS256 signing key without `alg`.
  const { publicKey: rsaPublic } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const { publicKey: p384 } = generateKeyPairSync("ec", { namedCurve: "P-384" })
  const rsaWithoutAlg = { ...rsaPublic.export({ format: "jwk" }), kid: "rsa-sign", use: "sig" }
  const fetcher: OidcDocumentFetcher = {
    async fetchDocument() {
      return {
        ok: true,
        document: {
          keys: [
            { ...rsaPublic.export({ format: "jwk" }), kid: "rsa-enc", use: "enc", alg: "RSA-OAEP" },
            { ...p384.export({ format: "jwk" }), kid: "ec-384", alg: "ES384", use: "sig" },
            { kty: "oct", kid: "hmac", k: "c2VjcmV0" },
            { kty: "EC", kid: "broken", crv: "P-256", alg: "ES256", x: "!!", y: "!!" },
            rsaWithoutAlg,
            publicJwk("ec-sign"),
          ],
        },
      }
    },
  }
  const resolver = createJwksKeyResolver({
    jwksUrl: JWKS_URL,
    fetcher,
    now: () => 1_000,
    cacheTtlMs: 600_000,
    fetchTimeoutMs: 5_000,
  })

  // When: tokens reference the usable signing keys.
  const rsa = await resolver.resolveKey({ kid: "rsa-sign", algorithm: "RS256" })
  const ec = await resolver.resolveKey(reference("ec-sign"))
  const encryption = await resolver.resolveKey({ kid: "rsa-enc", algorithm: "RS256" })
  const wrongAlgorithm = await resolver.resolveKey({ kid: "rsa-sign", algorithm: "ES256" })

  // Then: usable keys resolve; non-signing keys and algorithm mismatches stay rejected.
  expect(rsa).toBeDefined()
  expect(ec).toBeDefined()
  expect(encryption).toBeUndefined()
  expect(wrongAlgorithm).toBeUndefined()
})
