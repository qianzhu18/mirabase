/**
 * The only outbound seam of the OIDC code: fetches a JSON document from a URL.
 *
 * The discovery document and the JWKS are fetched the same way (GET, JSON only, no redirects, with a timeout), so one
 * port serves both and the timeout rule is enforced in one place. It knows nothing about the structure of either
 * document; their parsers validate the shape.
 */

export type OidcFetchRequest = {
  readonly url: URL
  readonly signal: AbortSignal
}

export type OidcFetchResult =
  | { readonly ok: true; readonly document: unknown }
  | { readonly ok: false }

export interface OidcDocumentFetcher {
  fetchDocument(request: OidcFetchRequest): Promise<OidcFetchResult>
}

export const DEFAULT_OIDC_DOCUMENT_FETCHER = Object.freeze({
  async fetchDocument(request: OidcFetchRequest): Promise<OidcFetchResult> {
    try {
      const response = await fetch(request.url, {
        headers: { accept: "application/json" },
        // Redirects are not followed: these documents are the root of identity trust, and a redirect would let anyone
        // who can change `Location` decide whose public keys are trusted.
        redirect: "error",
        signal: request.signal,
      })
      if (!response.ok) return { ok: false }
      const document: unknown = await response.json()
      return { ok: true, document }
    } catch (error) {
      if (error instanceof Error) return { ok: false }
      throw error
    }
  },
} satisfies OidcDocumentFetcher)
