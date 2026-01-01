import type { FilePayload, ParsedDocument } from "@mirabase/document-parsing"
import { parseHtml } from "./dom.js"
import { checkEbookSize, EBOOK_LIMITS, EbookProcessingError, ebookDocument, ebookFailure, ebookHtml, namedElements, xmlDocument, xmlText } from "./ebook-common.js"
import type { EbookXmlDocument } from "./ebook-common.js"
import { ebookResourcePath, readEbookArchive, safeEbookPath } from "./ebook-zip.js"
import { parseMobi } from "./ebook-mobi.js"

export { EbookProcessingError } from "./ebook-common.js"
export { parseMobi } from "./ebook-mobi.js"

export function classifyEbook(filename: string, mime: string): "epub" | "mobi" | undefined {
  const type = mime.toLowerCase().split(";", 1)[0]?.trim()
  if (type === "application/epub+zip") return "epub"
  if (type === "application/x-mobipocket-ebook" || type === "application/vnd.amazon.ebook") return "mobi"
  if (/\.epub$/iu.test(filename)) return "epub"
  if (/\.(?:mobi|azw3)$/iu.test(filename)) return "mobi"
  return undefined
}

type ManifestItem = { readonly id: string; readonly path: string; readonly mime: string; readonly properties: string }

function textPart(files: ReadonlyMap<string, Uint8Array>, path: string): string {
  const data = files.get(path)
  if (data === undefined) return ebookFailure(`EPUB is missing content part ${path}`)
  try { return new TextDecoder("utf-8", { fatal: true }).decode(data) } catch { return ebookFailure(`EPUB part ${path} is not valid UTF-8 text`) }
}

function manifestItems(opf: EbookXmlDocument, root: string): Map<string, ManifestItem> {
  const items = new Map<string, ManifestItem>()
  for (const element of namedElements(opf, "item")) {
    const id = element.getAttribute("id")
    const href = element.getAttribute("href")
    if (!id || !href || items.has(id)) return ebookFailure("EPUB manifest has a missing or duplicate resource id")
    items.set(id, { id, path: ebookResourcePath(root, href), mime: element.getAttribute("media-type") ?? "", properties: element.getAttribute("properties") ?? "" })
  }
  return items
}

const FONT_OBFUSCATION = new Set(["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"])

function checkEpubEncryption(files: ReadonlyMap<string, Uint8Array>, items: ReadonlyMap<string, ManifestItem>): void {
  if (!files.has("META-INF/encryption.xml")) return
  const encryption = xmlDocument(textPart(files, "META-INF/encryption.xml"))
  const encrypted = namedElements(encryption, "EncryptedData")
  if (encrypted.length === 0) return ebookFailure("EPUB encryption.xml has no encryption declarations")
  for (const entry of encrypted) {
    const algorithm = namedElements(entry, "EncryptionMethod")[0]?.getAttribute("Algorithm")
    const resource = namedElements(entry, "CipherReference")[0]?.getAttribute("URI")
    if (!algorithm || !FONT_OBFUSCATION.has(algorithm)) throw new EbookProcessingError("drm_protected", "this EPUB is DRM-encrypted; its text cannot be extracted")
    if (!resource) return ebookFailure("EPUB font obfuscation declaration has no resource path")
    const path = ebookResourcePath("package.opf", resource)
    const item = [...items.values()].find((candidate) => candidate.path === path)
    if (item === undefined || (!/font|opentype/iu.test(item.mime) && !/\.(?:otf|ttf|woff2?)$/iu.test(path))) {
      throw new EbookProcessingError("drm_protected", "EPUB non-font resources are encrypted; its text cannot be extracted")
    }
  }
}

function navigationTitles(files: ReadonlyMap<string, Uint8Array>, items: ReadonlyMap<string, ManifestItem>): Map<string, string> {
  const titles = new Map<string, string>()
  for (const item of items.values()) {
    if (item.properties.split(/\s+/u).includes("nav")) {
      const { document } = parseHtml(textPart(files, item.path))
      for (const link of document.querySelectorAll("a[href]")) {
        const href = link.getAttribute("href") ?? ""
        const title = link.textContent?.trim()
        if (title && href && !href.startsWith("#") && !/^[a-z][a-z\d+.-]*:/iu.test(href)) titles.set(ebookResourcePath(item.path, href), title)
      }
    } else if (item.mime === "application/x-dtbncx+xml") {
      const ncx = xmlDocument(textPart(files, item.path))
      for (const point of namedElements(ncx, "navPoint")) {
        const src = namedElements(point, "content")[0]?.getAttribute("src")
        const title = xmlText(point, "text")
        if (src && title) titles.set(ebookResourcePath(item.path, src), title)
      }
    }
  }
  return titles
}

function coverMetadata(opf: EbookXmlDocument, items: ReadonlyMap<string, ManifestItem>, files: ReadonlyMap<string, Uint8Array>): Record<string, unknown> | undefined {
  const coverId = namedElements(opf, "meta").find((element) => element.getAttribute("name") === "cover")?.getAttribute("content")
  const cover = [...items.values()].find((item) => item.properties.split(/\s+/u).includes("cover-image")) ?? (coverId ? items.get(coverId) : undefined)
  if (cover === undefined || !cover.mime.startsWith("image/")) return undefined
  const bytes = files.get(cover.path)?.length
  return bytes === undefined ? undefined : { archive_path: cover.path, mime: cover.mime, bytes, storage: "original_archive" }
}

/** Extracts in OPF spine reading order; ZIP entry order and file name order carry no reading semantics. */
export function parseEpub(file: FilePayload): ParsedDocument {
  checkEbookSize(file)
  const files = readEbookArchive(file.bytes)
  if (textPart(files, "mimetype").trim() !== "application/epub+zip") return ebookFailure("file is not a valid EPUB (mimetype does not match)")
  const container = xmlDocument(textPart(files, "META-INF/container.xml"))
  const roots = namedElements(container, "rootfile")
  const root = (roots.find((element) => element.getAttribute("media-type") === "application/oebps-package+xml") ?? roots[0])?.getAttribute("full-path")
  if (!root) return ebookFailure("EPUB container has no OPF path")
  safeEbookPath(root)
  const opf = xmlDocument(textPart(files, root))
  if (namedElements(opf, "package").length !== 1 || namedElements(opf, "spine").length !== 1) return ebookFailure("EPUB OPF is missing package or spine")
  const items = manifestItems(opf, root)
  checkEpubEncryption(files, items)
  const title = xmlText(opf, "title")
  const authors = namedElements(opf, "creator").map((element) => element.textContent?.trim() ?? "").filter(Boolean)
  const language = xmlText(opf, "language")
  const titles = navigationTitles(files, items)
  const chapters: { path: string; title?: string }[] = []
  const parts: string[] = []
  let characters = 0
  const orderedItems = namedElements(namedElements(opf, "spine")[0] ?? opf, "itemref").map((reference) => {
    const item = items.get(reference.getAttribute("idref") ?? "")
    if (item === undefined) return ebookFailure("EPUB spine references a missing resource")
    return item
  })
  const scheduled = new Set(orderedItems.map((item) => item.path))
  for (const item of orderedItems) {
    if (!/^(?:application\/xhtml\+xml|text\/html)$/iu.test(item.mime)) return ebookFailure(`EPUB spine content type is not supported: ${item.mime}`)
    const html = textPart(files, item.path)
    // Some EPUBs keep endnotes in an XHTML file outside the spine. Append them by noteref reference, reading only local
    // documents in the manifest; deduplication stops circular references from expanding.
    const { document } = parseHtml(html)
    for (const link of document.querySelectorAll("a[href]")) {
      if (!(link.getAttribute("epub:type") ?? "").split(/\s+/u).includes("noteref") && link.getAttribute("role") !== "doc-noteref") continue
      const href = link.getAttribute("href") ?? ""
      if (!href || href.startsWith("#") || /^[a-z][a-z\d+.-]*:/iu.test(href)) continue
      const path = ebookResourcePath(item.path, href)
      if (scheduled.has(path)) continue
      const note = [...items.values()].find((candidate) => candidate.path === path)
      if (note === undefined) return ebookFailure("EPUB footnote references a resource outside the manifest")
      scheduled.add(path)
      orderedItems.push(note)
    }
    const chapter = ebookHtml(html, titles.get(item.path))
    characters += chapter.markdown.length + 2
    if (characters > EBOOK_LIMITS.textChars) throw new EbookProcessingError("document_too_large", `ebook text exceeds ${EBOOK_LIMITS.textChars} characters; split it into smaller documents`)
    chapters.push({ path: item.path, ...(chapter.title === undefined ? {} : { title: chapter.title }) })
    if (chapter.markdown) parts.push(chapter.markdown)
  }
  const cover = coverMetadata(opf, items, files)
  const hasImages = [...items.values()].some((item) => item.mime.startsWith("image/"))
  return ebookDocument(file, parts.join("\n\n"), { format: "epub", ...(title === undefined ? {} : { title }), ...(authors.length === 0 ? {} : { authors }), ...(language === undefined ? {} : { language }) }, {
    extractor: "epub-spine",
    chapters,
    ...(cover === undefined ? {} : { cover }),
    ...(hasImages ? { downgrades: ["embedded images and the cover stay in the original EPUB; parsing creates no separate image attachments or thumbnails"] } : {}),
  })
}

export function parseEbook(file: FilePayload): ParsedDocument {
  return classifyEbook(file.filename, file.mime) === "epub" ? parseEpub(file) : parseMobi(file)
}
