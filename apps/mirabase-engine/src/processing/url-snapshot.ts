import { createHash } from "node:crypto"

import {
  SnapshotTransportError,
  createSnapshotTransport,
  type SnapshotResponse,
  type SnapshotTransport,
} from "../adapters/snapshot.js"
import { isolatedReadableArticle } from "../adapters/extraction.js"
import { replaceClosed, throughLast } from "../security/closed-spans.js"
import { firstPairedElement, replacePairedElements, type PairedElementOptions } from "../security/paired-elements.js"

// allow: SIZE_OK — sanitization and asset localization must share one immutable snapshot/hash pipeline.

export type SnapshotAssetStore = (bytes: Uint8Array, mime: string) => Promise<string>

export type UrlSnapshotFallbackResult = {
  readonly html: string
  readonly title?: string
  readonly finalUrl?: string
}

export type UrlSnapshotFallback = (url: string) => Promise<UrlSnapshotFallbackResult | undefined>

export type SnapshotDomAnchor = {
  readonly kind: "dom-locator"
  readonly artifact_id: string
  readonly snapshot_hash: string
  readonly selector: "article"
}

export type LocalizedSnapshotAsset = {
  readonly sourceUrl: string
  readonly ref: string
  readonly mime: string
  readonly bytes: number
}

export type UrlSnapshotOptions = {
  readonly transport?: SnapshotTransport
  readonly storeAsset?: SnapshotAssetStore
  readonly fallback?: UrlSnapshotFallback
  readonly maxAssets?: number
  readonly maxAssetBytes?: number
  readonly maxTotalAssetBytes?: number
}

export type UrlSnapshotResult = {
  readonly sourceUrl: string
  readonly finalUrl: string
  readonly title: string
  readonly text: string
  readonly html: string
  readonly bytes: Uint8Array
  readonly byteLength: number
  readonly snapshotHash: string
  readonly sha256: string
  readonly anchor: SnapshotDomAnchor
  readonly domAnchor: SnapshotDomAnchor
  readonly assets: readonly LocalizedSnapshotAsset[]
  readonly warnings: readonly string[]
}

const DEFAULT_MAX_ASSETS = 32
const DEFAULT_MAX_ASSET_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_TOTAL_ASSET_BYTES = 8 * 1024 * 1024
const SAFE_TAGS = new Set([
  "article", "blockquote", "br", "code", "dd", "div", "dl", "dt", "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "ol", "p", "pre", "section", "strong", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
])
const DROPPED_ELEMENT_NAMES = ["script", "style", "noscript", "template", "iframe", "frame", "frameset", "object", "embed", "applet", "form", "input", "button", "textarea", "select", "option", "svg", "math"] as const
/**
 * Elements removed together with their content. Paired elements are scanned with `security/paired-elements.ts`, not
 * with a regex such as `<(…)\b[^>]*>[\s\S]*?<\/\1\s*>`, which is quadratic on unterminated input; the page is
 * untrusted.
 */
const DROP_CONTENT_TAGS: PairedElementOptions = { names: DROPPED_ELEMENT_NAMES, ignoreCase: true, opener: "tag", closerSpace: true }
const htmlElement = (name: string): PairedElementOptions => ({ names: [name], ignoreCase: true, opener: "tag", closerSpace: true })
function firstElementMarkup(html: string, name: string): string | undefined {
  const element = firstPairedElement(html, htmlElement(name))
  return element === undefined ? undefined : html.slice(element.start, element.end)
}
function firstElementBody(html: string, name: string): string | undefined {
  const element = firstPairedElement(html, htmlElement(name))
  return element === undefined ? undefined : html.slice(element.bodyStart, element.bodyEnd)
}
const DROP_SELF_CLOSING_TAGS = /<\/?(?:script|style|noscript|template|iframe|frame|frameset|object|embed|applet|form|input|button|textarea|select|option|svg|math)\b[^>]*>/gi
const CSP = "default-src 'none'; img-src 'self'; style-src 'none'; script-src 'none'; object-src 'none'; frame-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'"

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;")
}

function decodeEntities(value: string): string {
  return value
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
}

function readAttribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)
  return match?.[1] ?? match?.[2] ?? match?.[3]
}

function removeUnsafeContent(html: string): string {
  return replaceClosed(replacePairedElements(html.replaceAll("<!--", "<!--"), DROP_CONTENT_TAGS, () => ""), ">", DROP_SELF_CLOSING_TAGS, "")
}

function sourceMarkup(html: string): string {
  const cleaned = removeUnsafeContent(html)
  const article = firstElementMarkup(cleaned, "article")
  if (article !== undefined) return article
  const main = firstElementMarkup(cleaned, "main")
  if (main !== undefined) return main
  const body = firstElementMarkup(cleaned, "body")
  return body ?? cleaned
}

function titleFromHtml(html: string): string {
  const title = firstElementBody(html, "title")
  const heading = firstElementBody(html, "h1")
  const candidate = decodeEntities(replaceClosed(title ?? heading ?? "", ">", /<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
  return candidate.slice(0, 240)
}

export function extractReadableArticle(html: string): { readonly title: string; readonly markup: string; readonly text: string } {
  const markup = sourceMarkup(html)
  const text = decodeEntities(replaceClosed(markup, ">", /<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
  return { title: titleFromHtml(html), markup, text }
}

function isLocalBlobRef(value: string): boolean {
  return /^\/v1\/blobs\/[A-Za-z0-9._:-]{1,128}$/.test(value)
}

function safeHref(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const href = value.trim()
  if (href.startsWith("#")) return href
  if (href.startsWith("http://") || href.startsWith("https://")) return href
  return undefined
}

function sanitizeMarkup(markup: string, imageRefs: ReadonlyMap<string, string>): string {
  const cleaned = removeUnsafeContent(markup).replace(/<!-->[\s\S]*?-->/g, "")
  const tokens = /<[^>]*>/g
  let output = ""
  let cursor = 0
  // Tags are searched only up to the last `>`; the rest contains no tag and is escaped as text after the loop (see
  // closed-spans.ts).
  const tagged = throughLast(cleaned, ">")
  for (let match = tokens.exec(tagged); match !== null; match = tokens.exec(tagged)) {
    output += escapeHtml(cleaned.slice(cursor, match.index))
    cursor = match.index + match[0].length
    const rawTag = match[0]
    const name = /^<\/?\s*([A-Za-z][\w:-]*)/.exec(rawTag)?.[1]?.toLowerCase()
    if (name === undefined) continue
    const closing = /^<\//.test(rawTag)
    if (name === "img" && !closing) {
      const rawSource = readAttribute(rawTag, "src") ?? readAttribute(rawTag, "data-src")
      const local = rawSource === undefined ? undefined : imageRefs.get(rawSource) ?? (isLocalBlobRef(rawSource) ? rawSource : undefined)
      if (local !== undefined) output += `<img src="${escapeHtml(local)}">`
      continue
    }
    if (name === "a" && !closing) {
      const href = safeHref(readAttribute(rawTag, "href"))
      output += href === undefined ? "" : `<a href="${escapeHtml(href)}" rel="noopener noreferrer">`
      continue
    }
    if (!SAFE_TAGS.has(name)) continue
    if (closing) output += `</${name}>`
    else if (name === "br" || name === "hr") output += `<${name}>`
    else output += `<${name}>`
  }
  output += escapeHtml(cleaned.slice(cursor))
  return output.replace(/\s{2,}/g, " ").trim()
}

function textFromSanitized(markup: string): string {
  return decodeEntities(replaceClosed(markup, ">", /<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
}

function absoluteAssetUrl(raw: string, baseUrl: string): string | undefined {
  const value = raw.trim()
  if (value === "" || value.startsWith("data:") || value.startsWith("javascript:") || value.startsWith("#")) return undefined
  try {
    const url = new URL(value, baseUrl)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

function normalizeBlobRef(ref: string): string | undefined {
  const value = ref.startsWith("/v1/blobs/") ? ref.slice("/v1/blobs/".length) : ref
  return /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? `/v1/blobs/${value}` : undefined
}

async function localizeImages(
  markup: string,
  pageUrl: string,
  transport: SnapshotTransport,
  storeAsset: SnapshotAssetStore | undefined,
  limits: { readonly maxAssets: number; readonly maxAssetBytes: number; readonly maxTotalAssetBytes: number },
): Promise<{ readonly markup: string; readonly refs: ReadonlyMap<string, string>; readonly assets: readonly LocalizedSnapshotAsset[]; readonly warnings: readonly string[] }> {
  const refs = new Map<string, string>()
  const assets: LocalizedSnapshotAsset[] = []
  const warnings: string[] = []
  let totalBytes = 0
  const imagePattern = /<img\b[^>]*>/gi
  const tagged = throughLast(markup, ">")
  for (let match = imagePattern.exec(tagged); match !== null; match = imagePattern.exec(tagged)) {
    const raw = readAttribute(match[0], "data-src") ?? readAttribute(match[0], "src")
    const absolute = raw === undefined ? undefined : absoluteAssetUrl(raw, pageUrl)
    if (absolute === undefined || refs.has(absolute) || assets.length >= limits.maxAssets || storeAsset === undefined) continue
    if (totalBytes >= limits.maxTotalAssetBytes) break
    try {
      const response: SnapshotResponse = await transport.request({ url: absolute, depth: 1, maxBytes: limits.maxAssetBytes, headers: { referer: pageUrl } })
      const mime = response.headers["content-type"]?.split(";", 1)[0]?.trim() ?? ""
      if (response.status < 200 || response.status >= 300 || !mime.startsWith("image/")) continue
      if (totalBytes + response.body.byteLength > limits.maxTotalAssetBytes) continue
      const stored = normalizeBlobRef(await storeAsset(response.body, mime))
      if (stored === undefined) {
        warnings.push(`asset ref rejected for ${absolute}`)
        continue
      }
      refs.set(absolute, stored)
      totalBytes += response.body.byteLength
      assets.push({ sourceUrl: absolute, ref: stored, mime, bytes: response.body.byteLength })
    } catch (error) {
      if (error instanceof SnapshotTransportError) {
        warnings.push(`asset skipped (${error.code})`)
        continue
      }
      throw error
    }
  }
  let rewritten = markup
  for (const [source, local] of refs) rewritten = rewritten.replaceAll(source, local)
  return { markup: rewritten, refs, assets, warnings }
}

function fallbackAllowed(error: SnapshotTransportError): boolean {
  switch (error.code) {
    case "network":
    case "dns_error":
    case "timeout":
      return true
    case "invalid_url":
    case "unsupported_protocol":
    case "private_host":
    case "private_address":
    case "redirect_limit":
    case "depth_limit":
    case "byte_limit":
      return false
    default:
      return false
  }
}

async function loadPage(url: string, options: UrlSnapshotOptions, transport: SnapshotTransport): Promise<{ readonly html: string; readonly finalUrl: string; readonly title?: string }> {
  try {
    const response = await transport.request({ url, headers: { accept: "text/html,application/xhtml+xml" } })
    const mime = response.headers["content-type"]?.toLowerCase() ?? ""
    if (response.status >= 200 && response.status < 300 && (mime === "" || mime.includes("html"))) {
      return { html: new TextDecoder().decode(response.body), finalUrl: response.url }
    }
    if (options.fallback === undefined) throw new SnapshotTransportError("network", `snapshot page returned HTTP ${response.status}`)
  } catch (error) {
    if (!(error instanceof SnapshotTransportError)) throw error
    if (options.fallback === undefined || !fallbackAllowed(error)) throw error
  }
  const fallback = await options.fallback?.(url)
  if (fallback === undefined) throw new SnapshotTransportError("network", "configured snapshot fallback returned no content")
  const finalUrl = fallback.finalUrl ?? url
  await transport.validateUrl(finalUrl)
  const byteLength = new TextEncoder().encode(fallback.html).byteLength
  if (byteLength > transport.limits.maxBytes) throw new SnapshotTransportError("byte_limit", `snapshot fallback exceeds ${transport.limits.maxBytes} bytes`)
  return { html: fallback.html, finalUrl, ...(fallback.title === undefined ? {} : { title: fallback.title }) }
}

export async function extractUrlSnapshot(url: string, options: UrlSnapshotOptions = {}): Promise<UrlSnapshotResult> {
  const transport = options.transport ?? createSnapshotTransport()
  const sourceUrl = (await transport.validateUrl(url)).toString()
  const page = await loadPage(sourceUrl, options, transport)
  // The fetched page is untrusted: tags are stripped in an isolated parser thread with time and memory limits
  // (`adapters/extraction.ts`).
  const readable = await isolatedReadableArticle(page.html)
  const localized = await localizeImages(readable.markup, page.finalUrl, transport, options.storeAsset, {
    maxAssets: options.maxAssets ?? DEFAULT_MAX_ASSETS,
    maxAssetBytes: options.maxAssetBytes ?? Math.min(DEFAULT_MAX_ASSET_BYTES, transport.limits.maxBytes),
    maxTotalAssetBytes: options.maxTotalAssetBytes ?? Math.min(DEFAULT_MAX_TOTAL_ASSET_BYTES, transport.limits.maxBytes),
  })
  const safeArticle = sanitizeMarkup(localized.markup, localized.refs)
  const title = (page.title ?? readable.title).trim().slice(0, 240)
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><title>${escapeHtml(title)}</title></head><body><article>${safeArticle}</article></body></html>`
  const bytes = new TextEncoder().encode(html)
  const snapshotHash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`
  const anchor: SnapshotDomAnchor = { kind: "dom-locator", artifact_id: `snapshot:${snapshotHash.slice(7, 39)}`, snapshot_hash: snapshotHash, selector: "article" }
  return {
    sourceUrl,
    finalUrl: page.finalUrl,
    title,
    text: textFromSanitized(safeArticle),
    html,
    bytes,
    byteLength: bytes.byteLength,
    snapshotHash,
    sha256: snapshotHash,
    anchor,
    domAnchor: anchor,
    assets: localized.assets,
    warnings: localized.warnings,
  }
}

export const createUrlSnapshot = extractUrlSnapshot
export const snapshotUrl = extractUrlSnapshot

export function resolveDomAnchor(snapshot: Pick<UrlSnapshotResult, "html" | "snapshotHash">, anchor: SnapshotDomAnchor): string | undefined {
  if (anchor.snapshot_hash !== snapshot.snapshotHash || anchor.selector !== "article") return undefined
  return firstElementMarkup(snapshot.html, "article")
}
