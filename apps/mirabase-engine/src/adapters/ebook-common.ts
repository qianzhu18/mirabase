import { parseHtml, parseXml } from "./dom.js"
import TurndownService from "turndown"
import { PermanentProcessingError, type FilePayload, type ParsedDocument } from "@mirabase/document-parsing"
import { CONTENT_MAX_CHARS } from "../contract.js"

export const EBOOK_LIMITS = {
  fileBytes: 64 * 1024 * 1024,
  entryBytes: 64 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024,
  entries: 2048,
  textChars: CONTENT_MAX_CHARS,
} as const

export type EbookFailureCode = "drm_protected" | "unsupported_compression" | "document_too_large" | "parse_failed"

/**
 * A failure inherent to the input, routed to the permanent-failure path. The stable code is also kept in the error
 * message.
 */
export class EbookProcessingError extends PermanentProcessingError {
  constructor(readonly code: EbookFailureCode, detail: string) {
    super(`${code}: ${detail}`)
  }
}

export function ebookFailure(detail: string): never {
  throw new EbookProcessingError("parse_failed", detail)
}

export function checkEbookSize(file: FilePayload): void {
  if (file.bytes.length > EBOOK_LIMITS.fileBytes) {
    throw new EbookProcessingError("document_too_large", `ebook ${file.filename} exceeds the 64 MiB limit`)
  }
}

export function checkEbookText(text: string): string {
  if (text.length > EBOOK_LIMITS.textChars) {
    throw new EbookProcessingError("document_too_large", `ebook text exceeds ${EBOOK_LIMITS.textChars} characters; split it into smaller documents`)
  }
  return text
}

/** XML is read by local name, because publishers choose their own prefixes for the OPF dc/container namespaces. */
export type EbookXmlNode = {
  readonly localName: string
  readonly textContent: string | null
  getAttribute(name: string): string | null
  querySelectorAll(selectors: string): Iterable<EbookXmlNode>
}
export type EbookXmlDocument = Pick<EbookXmlNode, "querySelectorAll">

export function xmlDocument(text: string): EbookXmlDocument {
  if (/<!DOCTYPE|<!ENTITY/iu.test(text)) ebookFailure("ebook XML contains an unsupported DTD or entity declaration")
  return parseXml(text)
}

export function namedElements(document: EbookXmlDocument, name: string): EbookXmlNode[] {
  return [...document.querySelectorAll("*")].filter((element) => element.localName.split(":").at(-1) === name)
}

export function xmlText(document: EbookXmlDocument, name: string): string | undefined {
  const value = namedElements(document, name)[0]?.textContent?.trim()
  return value === "" ? undefined : value
}

export type EbookChapter = { readonly markdown: string; readonly title?: string }

/**
 * Converts ebook HTML to a chapter without the Readability length threshold used for web pages: short prefaces and
 * footnotes are part of the book. Removes only active content and images; keeps aside/epub:type=footnote and headings.
 * No image URLs are produced because there is no attachment store to serve them.
 */
export function ebookHtml(html: string, fallbackTitle?: string): EbookChapter {
  const { document } = parseHtml(/<html[\s>]/iu.test(html) ? html : `<html><head></head><body>${html}</body></html>`)
  for (const element of document.querySelectorAll("script,style,iframe,object,embed,svg,img")) element.remove()
  const heading = document.querySelector("h1,h2,h3,h4,h5,h6")?.textContent?.trim()
  const title = heading || document.querySelector("title")?.textContent?.trim() || fallbackTitle
  const converter = new TurndownService({ headingStyle: "atx", bulletListMarker: "-" })
  // Local links depend on the original ZIP and must not look like openable attachments; the anchor text is still
  // content.
  converter.addRule("ebook-local-links", {
    filter: (node) => node.nodeName === "A" && !/^(?:https?:|mailto:)/iu.test(node.getAttribute("href") ?? ""),
    replacement: (content) => content,
  })
  let markdown = converter.turndown(document.body.innerHTML).trim()
  if (heading === undefined && title !== undefined && markdown !== "") markdown = `# ${title.replaceAll(/[\r\n]+/gu, " ")}\n\n${markdown}`
  checkEbookText(markdown)
  return { markdown, ...(title === undefined ? {} : { title }) }
}

export function ebookDocument(
  file: FilePayload,
  content: string,
  ebook: { readonly format: "epub" | "mobi" | "azw3"; readonly title?: string; readonly authors?: readonly string[]; readonly language?: string },
  meta: Record<string, unknown>,
): ParsedDocument {
  checkEbookText(content)
  const empty = content.trim() === ""
  return {
    ...(ebook.title === undefined ? {} : { title: ebook.title }),
    content,
    format: "markdown",
    meta: { filename: file.filename, modality: "ebook", ebook, ...(ebook.title === undefined ? {} : { title_source: "metadata" }), ...meta, ...(empty ? { outcome: "no_recallable_content" } : {}) },
    ...(empty ? { noRecallableContent: "ebook has no searchable text" } : {}),
  }
}
