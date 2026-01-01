import { expect, test } from "vitest"

import { captureLogs } from "../../observability/logger.js"

import type { OidcDocumentFetcher } from "./document-fetcher.js"
import {
  discoverJwksUri,
  discoveryUrl,
  jwksUriFromDocument,
  secureDocumentUrl,
} from "./oidc-discovery.js"

const KEYCLOAK_ISSUER = "https://keycloak.example.com/realms/mirabase"
const KEYCLOAK_JWKS = "https://keycloak.example.com/realms/mirabase/protocol/openid-connect/certs"

function documentFetcher(document: unknown): OidcDocumentFetcher {
  return { fetchDocument: async () => ({ ok: true, document }) }
}

test("appends the well-known suffix without doubling an issuer's trailing slash", () => {
  // Keycloak issuers have no trailing slash; Auth0 issuers always have one.

  expect(discoveryUrl(KEYCLOAK_ISSUER).href)
    .toBe(`${KEYCLOAK_ISSUER}/.well-known/openid-configuration`)
  expect(discoveryUrl("https://tenant.auth0.com/").href)
    .toBe("https://tenant.auth0.com/.well-known/openid-configuration")
})

test("takes the jwks_uri the provider publishes instead of a guessed path", async () => {
  // Keycloak's key endpoint is not at `/.well-known/jwks.json`.
  const requested: string[] = []
  const fetcher: OidcDocumentFetcher = {
    async fetchDocument(request) {
      requested.push(request.url.href)
      return { ok: true, document: { issuer: KEYCLOAK_ISSUER, jwks_uri: KEYCLOAK_JWKS } }
    },
  }

  const resolved = await discoverJwksUri({ issuer: KEYCLOAK_ISSUER, fetcher, fetchTimeoutMs: 5_000 })

  // The address comes from the document, and only the discovery URL is requested.
  expect(resolved?.href).toBe(KEYCLOAK_JWKS)
  expect(requested).toEqual([`${KEYCLOAK_ISSUER}/.well-known/openid-configuration`])
})

test("accepts a jwks_uri on another host once the document proves its issuer", () => {
  // Google's issuer is on accounts.google.com and its keys are on googleapis.com.
  const document = {
    issuer: "https://accounts.google.com",
    jwks_uri: "https://www.googleapis.com/oauth2/v3/certs",
  }

  const result = jwksUriFromDocument(document, "https://accounts.google.com")

  // A different host is valid. Trust comes from the exact issuer match, not from same-origin.
  expect(result).toMatchObject({ ok: true })
  expect(result.ok ? result.jwksUri.href : undefined).toBe("https://www.googleapis.com/oauth2/v3/certs")
})

const REJECTED_DOCUMENTS = [
  {
    label: "a document published by a different issuer",
    reason: "issuer_mismatch",
    document: { issuer: "https://evil.example.com", jwks_uri: KEYCLOAK_JWKS },
  },
  {
    label: "a document that never states its issuer",
    reason: "issuer_mismatch",
    document: { jwks_uri: KEYCLOAK_JWKS },
  },
  {
    label: "a document without jwks_uri",
    reason: "missing_jwks_uri",
    document: { issuer: KEYCLOAK_ISSUER },
  },
  {
    label: "a cleartext jwks_uri",
    reason: "insecure_jwks_uri",
    document: { issuer: KEYCLOAK_ISSUER, jwks_uri: "http://keycloak.example.com/certs" },
  },
  {
    label: "a jwks_uri that is not a URL",
    reason: "insecure_jwks_uri",
    document: { issuer: KEYCLOAK_ISSUER, jwks_uri: "not a url" },
  },
  {
    label: "a non-string jwks_uri",
    reason: "malformed_document",
    document: { issuer: KEYCLOAK_ISSUER, jwks_uri: 42 },
  },
  {
    label: "an error page served as the document",
    reason: "malformed_document",
    document: "an html error page",
  },
] as const

test.each(REJECTED_DOCUMENTS)("blames $reason on $label instead of falling back", async ({ reason, document }) => {
  const captured = captureLogs()

  const resolved = await discoverJwksUri({
    issuer: KEYCLOAK_ISSUER,
    fetcher: documentFetcher(document),
    fetchTimeoutMs: 5_000,
  })
  captured.restore()

  // There is no key source and no fallback to `${issuer}/.well-known/jwks.json`. The log names which part is missing.
  expect(resolved).toBeUndefined()
  expect(captured.lines()).toContainEqual(expect.objectContaining({
    event: "cloud_auth.oidc_discovery_failed",
    reason,
    issuer: KEYCLOAK_ISSUER,
    discovery_url: `${KEYCLOAK_ISSUER}/.well-known/openid-configuration`,
  }))
})

test("reports an unreachable discovery endpoint as its own reason", async () => {
  // The discovery endpoint is unreachable, as with an internal IdP that does not expose it.
  const captured = captureLogs()

  const resolved = await discoverJwksUri({
    issuer: KEYCLOAK_ISSUER,
    fetcher: { fetchDocument: async () => ({ ok: false }) },
    fetchTimeoutMs: 5_000,
  })
  captured.restore()

  // "Unreachable" and "no jwks_uri in the document" are reported separately: the first is a network problem, the second
  // is fixed by setting MIRABASE_CLOUD_AUTH_JWKS_URI.
  expect(resolved).toBeUndefined()
  expect(captured.lines()).toContainEqual(expect.objectContaining({
    event: "cloud_auth.oidc_discovery_failed",
    reason: "unreachable",
  }))
})

test("records the resolved jwks_uri so a misconfigured realm is self-serve to spot", async () => {
  const captured = captureLogs()

  await discoverJwksUri({
    issuer: KEYCLOAK_ISSUER,
    fetcher: documentFetcher({ issuer: KEYCLOAK_ISSUER, jwks_uri: KEYCLOAK_JWKS }),
    fetchTimeoutMs: 5_000,
  })
  captured.restore()

  // The resolved address is logged so that a misconfigured realm is visible before the first sign-in fails.
  expect(captured.lines()).toContainEqual(expect.objectContaining({
    event: "cloud_auth.oidc_discovery_resolved",
    jwks_uri: KEYCLOAK_JWKS,
  }))
})

const REJECTED_URLS = [
  "http://idp.example.com/certs",
  "https://user:pw@idp.example.com/certs",
  "https://idp.example.com/certs#fragment",
  "idp.example.com/certs",
  "",
] as const

test.each(REJECTED_URLS)("refuses %s as a key source", (value) => {

  // Plain HTTP, credentials, fragments and non-URLs are all rejected: this chain fetches the public keys to trust.
  expect(secureDocumentUrl(value)).toBeUndefined()
})
