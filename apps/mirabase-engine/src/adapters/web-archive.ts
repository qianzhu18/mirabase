import { extname } from "node:path"

import { decodeTextBytes, firstLineTitle, normalizeDocumentText, noRecallableDocument } from "@mirabase/document-parsing"
import type { DecodedText, FilePayload, ParsedDocument } from "@mirabase/document-parsing"

import { decodeXmlEntities } from "./office.js"
import { replaceClosed } from "../security/closed-spans.js"
import { pairedElements, replacePairedElements, type PairedElementOptions } from "../security/paired-elements.js"

// Two markup formats that fall into the text modality but must not be stored as plain text:
//
// - MHTML ("Webpage, Single File" in Chrome/Edge): the file is a MIME message whose body is quoted-printable HTML.
//   Stored as text, the MIME headers, escapes such as `=E6=98=8E` and tags would all be chunked and embedded, and
//   searches for the actual text would not match.
// - SVG: the text labels (`<text>` / `<title>` / `<desc>`) are the content; path data (`M10 10 L190 10…`) is geometry.
//
// Both are parsed synchronously, because the caller `parseTextFile` is synchronous.

const MHTML_EXT = new Set([".mhtml", ".mht"])
const MHTML_MIME = new Set(["multipart/related", "application/x-mimearchive"])

function bareMime(mime: string): string {
  return (mime.split(";")[0] ?? "").trim().toLowerCase()
}

export function isMhtmlFile(file: Pick<FilePayload, "filename" | "mime">): boolean {
  return MHTML_MIME.has(bareMime(file.mime)) || MHTML_EXT.has(extname(file.filename).toLowerCase())
}

export function isSvgFile(file: Pick<FilePayload, "filename" | "mime">): boolean {
  return bareMime(file.mime) === "image/svg+xml" || extname(file.filename).toLowerCase() === ".svg"
}

type MimePart = { readonly headers: ReadonlyMap<string, string>; readonly body: string }

/** Splits at the first blank line between headers and body; both CRLF and bare LF are accepted. */
function splitHeaders(raw: string): { readonly head: string; readonly body: string } {
  const match = /\r?\n\r?\n/u.exec(raw)
  if (match === null) return { head: raw, body: "" }
  return { head: raw.slice(0, match.index), body: raw.slice(match.index + match[0].length) }
}

/** Header names are lowercased; folded lines (the next line starts with whitespace) are joined into the same header. */
function parseHeaders(head: string): ReadonlyMap<string, string> {
  const headers = new Map<string, string>()
  const unfolded = head.replace(/\r?\n[ \t]+/gu, " ")
  for (const line of unfolded.split(/\r?\n/u)) {
    const colon = line.indexOf(":")
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    if (!headers.has(name)) headers.set(name, line.slice(colon + 1).trim())
  }
  return headers
}

function headerParam(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined
  const match = new RegExp(`;\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "iu").exec(value)
  const found = match?.[1] ?? match?.[2]
  return found === undefined || found.trim() === "" ? undefined : found.trim()
}

/** Converts a latin1 string (one character per byte) to bytes. A MIME body is 7-bit or 8-bit bytes before decoding. */
function latin1Bytes(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, "latin1"))
}

function decodeQuotedPrintable(text: string): Uint8Array {
  const joined = text.replace(/=\r?\n/gu, "")
  const out: number[] = []
  for (let index = 0; index < joined.length; index += 1) {
    const char = joined.charCodeAt(index)
    if (char === 0x3d && /^[0-9A-Fa-f]{2}$/u.test(joined.slice(index + 1, index + 3))) {
      out.push(Number.parseInt(joined.slice(index + 1, index + 3), 16))
      index += 2
      continue
    }
    out.push(char & 0xff)
  }
  return Uint8Array.from(out)
}

function decodeTransfer(part: MimePart): Uint8Array {
  const encoding = part.headers.get("content-transfer-encoding")?.trim().toLowerCase()
  if (encoding === "quoted-printable") return decodeQuotedPrintable(part.body)
  if (encoding === "base64") return Uint8Array.from(Buffer.from(part.body.replace(/\s+/gu, ""), "base64"))
  return latin1Bytes(part.body)
}

function multipartParts(body: string, boundary: string): readonly MimePart[] {
  const parts: MimePart[] = []
  const delimiter = `--${boundary}`
  for (const segment of body.split(delimiter).slice(1)) {
    if (segment.startsWith("--")) break
    const trimmed = segment.replace(/^\r?\n/u, "").replace(/\r?\n$/u, "")
    const { head, body: partBody } = splitHeaders(trimmed)
    parts.push({ headers: parseHeaders(head), body: partBody })
  }
  return parts
}

/** Returns the main page HTML of an MHTML file (the first text/html part), decoded with its declared charset. */
export function mhtmlMainDocument(
  file: FilePayload,
): { readonly decoded: DecodedText; readonly location?: string } | undefined {
  const raw = Buffer.from(file.bytes).toString("latin1")
  const top = splitHeaders(raw)
  const headers = parseHeaders(top.head)
  const type = headers.get("content-type") ?? ""
  const boundary = headerParam(type, "boundary")
  const candidates: readonly MimePart[] = bareMime(type).startsWith("multipart/") && boundary !== undefined
    ? multipartParts(top.body, boundary)
    : [{ headers, body: top.body }]
  const main = candidates.find((part) => bareMime(part.headers.get("content-type") ?? "") === "text/html")
  if (main === undefined) return undefined
  const charset = headerParam(main.headers.get("content-type"), "charset")
  const decoded = decodeTextBytes({
    bytes: decodeTransfer(main),
    filename: file.filename,
    mime: charset === undefined ? "text/html" : `text/html; charset=${charset}`,
  })
  const location = main.headers.get("content-location") ?? headers.get("snapshot-content-location")
  return { decoded, ...(location === undefined ? {} : { location }) }
}

/**
 * `<title>`, `<desc>`, `<text>`. Paired elements are scanned by `security/paired-elements.ts`, because a regex is
 * quadratic on unclosed input.
 */
const SVG_TEXT_ELEMENTS: PairedElementOptions = { names: ["title", "desc", "text"], ignoreCase: true, opener: "tag", closerSpace: true }
/**
 * From `<script` or `<style` to the closing tag of the same name; the opening does not require `>` (equivalent to
 * `<(script|style)\b[\s\S]*?<\/\1\s*>`).
 */
const SVG_DROPPED_ELEMENTS: PairedElementOptions = { names: ["script", "style"], ignoreCase: true, opener: "name", closerSpace: true }

/**
 * Parses the human-readable text of an SVG: `<title>`, `<desc>` and `<text>` (including nested `<tspan>`). Paths,
 * styles and scripts are dropped. A `<title>`, when present, is the title of the image.
 */
export function parseSvgFile(file: FilePayload): ParsedDocument {
  const decoded = decodeTextBytes(file)
  const source = replacePairedElements(decoded.text, SVG_DROPPED_ELEMENTS, () => "")
  const lines: string[] = []
  let title: string | undefined
  for (const element of pairedElements(source, SVG_TEXT_ELEMENTS)) {
    const inner = replaceClosed(source.slice(element.bodyStart, element.bodyEnd).replace(/<\/tspan\s*>/giu, "\n"), ">", /<[^>]*>/gu, "")
    const text = normalizeDocumentText(decodeXmlEntities(inner).replace(/[ \t]+/gu, " "))
    if (text === "") continue
    if (title === undefined && element.name.toLowerCase() === "title") title = text
    lines.push(text)
  }
  const content = normalizeDocumentText(lines.join("\n"))
  if (content === "") return noRecallableDocument(file, "text", [...decoded.notes, "SVG has no text elements (graphics only)"])
  const resolvedTitle = title ?? firstLineTitle(content)
  return {
    content,
    format: "text",
    meta: {
      filename: file.filename,
      modality: "text",
      extractor: "svg-text",
      encoding: decoded.encoding,
      encoding_source: decoded.source,
      ...(decoded.notes.length === 0 ? {} : { downgrades: decoded.notes }),
    },
    ...(resolvedTitle === undefined ? {} : { title: resolvedTitle }),
  }
}
