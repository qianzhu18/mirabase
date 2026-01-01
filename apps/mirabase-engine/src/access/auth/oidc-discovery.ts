import { z } from "zod"

import { log } from "../../observability/logger.js"

import {
  DEFAULT_OIDC_DOCUMENT_FETCHER,
  type OidcDocumentFetcher,
} from "./document-fetcher.js"

/**
 * OIDC Discovery: `${issuer}/.well-known/openid-configuration` yields `jwks_uri`.
 *
 * There is no fallback path. `${issuer}/.well-known/jwks.json` is not in any specification: Keycloak uses
 * `/realms/x/protocol/openid-connect/certs` and Google serves keys from another host. A wrong guess shows up as an
 * unknown kid and a 401, which points at the keys instead of the configuration. When discovery fails, the error names
 * the missing part and the operator sets `MIRABASE_CLOUD_AUTH_JWKS_URI` (internal IdPs often do not expose the
 * discovery document).
 */

const MAX_URL_LENGTH = 2_048

export const DISCOVERY_PATH = "/.well-known/openid-configuration"

/**
 * Failure reasons are a closed enum: they are logged for operators to filter on, and free text cannot be filtered and
 * has unbounded cardinality.
 */
export type DiscoveryFailureReason =
  | "unreachable"
  | "malformed_document"
  | "issuer_mismatch"
  | "missing_jwks_uri"
  | "insecure_jwks_uri"

export type DiscoveryResult =
  | { readonly ok: true; readonly jwksUri: URL }
  | { readonly ok: false; readonly reason: DiscoveryFailureReason }

/**
 * Declares only the two fields that are used. Declaring any of the other discovery fields would be a promise to parse
 * them.
 */
const DiscoveryDocumentSchema = z.object({
  issuer: z.string().min(1).max(MAX_URL_LENGTH).optional(),
  jwks_uri: z.string().min(1).max(MAX_URL_LENGTH).optional(),
}).passthrough()

/**
 * Minimum requirements for a key source address. It is deliberately not required to share the issuer's origin: Google's
 * issuer is `https://accounts.google.com` and its jwks_uri is on `https://www.googleapis.com/...`.
 *
 * Trust comes from the exact issuer comparison below: the specification requires the issuer in the discovery document
 * to equal the issuer used to request it.
 */
export function secureDocumentUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    if (
      url.protocol !== "https:"
      || url.username !== ""
      || url.password !== ""
      || url.hash !== ""
    ) return undefined
    return url
  } catch (error) {
    if (error instanceof TypeError) return undefined
    throw error
  }
}

/**
 * Builds the discovery URL. The well-known suffix follows the issuer directly. An Auth0 issuer ends with a slash
 * (`https://tenant.auth0.com/`), so the trailing slash is removed here to avoid `//.well-known/…`. Identity comparison
 * must keep it; see the handling of `iss` in `oidc-verifier.ts`.
 *
 * The caller has already validated that the issuer is an https URL.
 */
export function discoveryUrl(issuer: string): URL {
  return new URL(`${issuer.replace(/(?<!\/)\/+$/, "")}${DISCOVERY_PATH}`)
}

export function jwksUriFromDocument(document: unknown, issuer: string): DiscoveryResult {
  const parsed = DiscoveryDocumentSchema.safeParse(document)
  if (!parsed.success) return { ok: false, reason: "malformed_document" }

  // An exact match is required by OIDC Discovery §4.3 and is the only check that stops a substituted document, and with
  // it substituted public keys. It also catches a misconfigured Auth0 trailing slash before signature verification.
  if (parsed.data.issuer !== issuer) return { ok: false, reason: "issuer_mismatch" }

  const jwksUri = parsed.data.jwks_uri
  if (jwksUri === undefined) return { ok: false, reason: "missing_jwks_uri" }

  const url = secureDocumentUrl(jwksUri)
  return url === undefined
    ? { ok: false, reason: "insecure_jwks_uri" }
    : { ok: true, jwksUri: url }
}

export type JwksUriDiscoveryOptions = {
  readonly issuer: string
  readonly fetcher?: OidcDocumentFetcher
  readonly fetchTimeoutMs: number
}

/**
 * Fetches `jwks_uri`. On failure returns `undefined` and logs an error that names the reason.
 *
 * The request path must fail closed (401, without IdP internals in the response), while the operator must be able to
 * tell an unreachable endpoint from a document without `jwks_uri`.
 */
export async function discoverJwksUri(options: JwksUriDiscoveryOptions): Promise<URL | undefined> {
  const fetcher = options.fetcher ?? DEFAULT_OIDC_DOCUMENT_FETCHER
  const url = discoveryUrl(options.issuer)
  const fetched = await fetcher.fetchDocument({
    url,
    signal: AbortSignal.timeout(options.fetchTimeoutMs),
  })
  const result: DiscoveryResult = fetched.ok
    ? jwksUriFromDocument(fetched.document, options.issuer)
    : { ok: false, reason: "unreachable" }

  if (!result.ok) {
    log.error("cloud_auth.oidc_discovery_failed", {
      reason: result.reason,
      issuer: options.issuer,
      discovery_url: url.href,
    })
    return undefined
  }

  // Success is logged too, so that an issuer pointing at the wrong realm can be spotted from the resolved `jwks_uri`.
  log.info("cloud_auth.oidc_discovery_resolved", {
    issuer: options.issuer,
    jwks_uri: result.jwksUri.href,
  })
  return result.jwksUri
}
