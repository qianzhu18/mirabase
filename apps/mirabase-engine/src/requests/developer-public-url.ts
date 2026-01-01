import { AsyncLocalStorage } from "node:async_hooks"

import type { MiddlewareHandler } from "hono"

/**
 * The public base URL of this deployment's developer API: what `/llms.txt` names as the base URL and what every error's
 * `remediation.doc_url` points at (`<base>/llms.txt`). Before 2026-11-22 both were hard-coded to the hosted service, so a
 * self-hosted server sent its callers to Mirabase Cloud's guide.
 *
 * Order: `MIRABASE_PUBLIC_BASE_URL` when set; otherwise the hosted service's URL on the hosted build (its extension
 * supplies it); otherwise **relative links** (`/llms.txt`, `/v2/openapi.yaml`). Never the
 * request's own origin: `Host` and `X-Forwarded-Proto` are the client's to write, and `/llms.txt` is cacheable, so one
 * poisoned response would send every later reader, with its key, to another host.
 */
export const PUBLIC_BASE_URL_ENV = "MIRABASE_PUBLIC_BASE_URL"

/** `undefined`: no fixed URL, use the origin of each request. */
export function resolvePublicBaseUrl(env: Readonly<Record<string, string | undefined>>, fallback: string | undefined): string | undefined {
  const raw = env[PUBLIC_BASE_URL_ENV]?.trim()
  if (raw === undefined || raw === "") return fallback
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`${PUBLIC_BASE_URL_ENV} must be an absolute http(s) URL, such as https://mirabase.example.com`)
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error(`${PUBLIC_BASE_URL_ENV} must be an http(s) URL without credentials, query or fragment`)
  }
  return withoutTrailingSlashes(url.toString())
}

export function withoutTrailingSlashes(text: string): string {
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 0x2f) end -= 1
  return text.slice(0, end)
}

type DocTargets = { readonly base: string; readonly errorDocs: string | undefined }

const requestBase = new AsyncLocalStorage<DocTargets>()

/**
 * Puts this deployment's base URL (`""` when there is none: relative links) in scope for the error remediation
 * (`developer-remediation.ts`), which runs deep in route handlers and in the error middleware. It depends on the
 * configuration only, never on the request.
 *
 * `errorDocs` is the page that lists every error code with an anchor per code (the hosted build's
 * `https://mirabase.io/developers/errors`). With it, an error's `doc_url` is that code's row
 * (`…/errors#rate_limited`) instead of the whole guide.
 */
export function developerPublicBaseUrl(configured: string | undefined, errorDocs?: string): MiddlewareHandler {
  const targets: DocTargets = { base: configured ?? "", errorDocs: errorDocs === undefined || errorDocs === "" ? undefined : errorDocs }
  return async (_context, next) => {
    await requestBase.run(targets, next)
  }
}

/**
 * Where a `remediation.doc_url` points: the error code's row on the error catalogue when the deployment has one and a
 * code is given; otherwise `<base>/llms.txt`, or the path alone without a configured base.
 */
export function developerDocUrl(code?: string): string {
  const targets = requestBase.getStore()
  if (code !== undefined && targets?.errorDocs !== undefined) return `${targets.errorDocs}#${encodeURIComponent(code)}`
  return `${targets?.base ?? ""}/llms.txt`
}
