import { parseHtml } from "./dom.js"

// Paragraph anchors for web page text.
//
// An anchor must resolve against the stored HTML snapshot, not only against the rearranged text, so it is built in two
// steps:
//
// 1. Before Readability runs, mark blocks in the original DOM (`data-mira-block`) and compute each block's CSS selector
//    and DOM text byte count. Readability mutates the document in place, so selectors can only be computed before it.
// 2. After the markdown is produced, convert each block to markdown and locate it in the full markdown by exact
//    substring match in document order. A block that does not match gets no anchor: a missing anchor is better than a
//    misplaced one.
//
// Selectors use only `#id` and `tag:nth-of-type(n)`. `hardenSnapshotMarkup` strips script/iframe/link/meta tags before
// the snapshot is stored; `nth-of-type` counts by tag name and is unaffected, whereas `nth-child` would shift.

export type ArticleBlockAnchor = {
  /** Selector for `querySelector` on the snapshot HTML. */
  readonly selector: string
  /**
   * Half-open range of this block in the markdown text, in UTF-8 bytes: the same coordinates as `chunks.char_start`, so
   * retrieval can compare them directly.
   */
  readonly start: number
  readonly end: number
  /**
   * UTF-8 byte count of the element's trimmed `textContent` in the snapshot; the wire dom-range interval is [0,
   * textBytes).
   */
  readonly textBytes: number
}

export type BlockSource = {
  readonly selector: string
  readonly textBytes: number
}

const MARKER = "data-mira-block"
/** Limit of the wire `DomRangeLocator.selector`. A block whose selector is longer gets no anchor. */
const MAX_SELECTOR_CHARS = 512
/** Blocks deeper than this are not marked: the selector would be too long and unstable. */
const MAX_DEPTH = 48
/** Maximum anchors per document, so a malformed page cannot grow `documents.meta` to megabytes. */
const MAX_BLOCKS = 5_000

const BLOCK_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "pre", "li", "dd", "dt", "figure", "figcaption",
  "table", "td", "th", "ul", "ol",
  "div", "section", "article", "main", "aside", "header", "footer",
])

const USABLE_ID = /^[A-Za-z][\w-]*$/

function uniqueIds(document: Document): ReadonlySet<string> {
  const seen = new Map<string, number>()
  for (const element of document.querySelectorAll("[id]")) {
    const id = element.getAttribute("id")
    if (id === null || !USABLE_ID.test(id)) continue
    seen.set(id, (seen.get(id) ?? 0) + 1)
  }
  return new Set([...seen].filter(([, count]) => count === 1).map(([id]) => id))
}

/**
 * Marks blocks in the original DOM and records each block's selector and text byte count. Must be called before
 * Readability, which mutates the document in place. Returns marker -> block source.
 */
export function markArticleBlocks(document: Document): ReadonlyMap<string, BlockSource> {
  const sources = new Map<string, BlockSource>()
  const body = document.body
  if (body === null || body === undefined) return sources
  const ids = uniqueIds(document)
  const stack: { readonly element: Element; readonly prefix: string; readonly depth: number }[] = [
    { element: body, prefix: "body", depth: 0 },
  ]
  let serial = 0
  while (stack.length > 0) {
    const frame = stack.pop()
    if (frame === undefined) break
    if (frame.depth >= MAX_DEPTH) continue
    const counts = new Map<string, number>()
    const children = [...frame.element.children]
    for (const child of children) {
      const tag = child.tagName.toLowerCase()
      const index = (counts.get(tag) ?? 0) + 1
      counts.set(tag, index)
      const id = child.getAttribute("id")
      const anchoredById = id !== null && ids.has(id)
      const path = anchoredById ? `#${id}` : `${frame.prefix} > ${tag}:nth-of-type(${index})`
      if (BLOCK_TAGS.has(tag) && path.length <= MAX_SELECTOR_CHARS && sources.size < MAX_BLOCKS) {
        const text = (child.textContent ?? "").trim()
        if (text !== "") {
          const marker = `b${serial}`
          serial += 1
          child.setAttribute(MARKER, marker)
          sources.set(marker, { selector: path, textBytes: Buffer.byteLength(text, "utf8") })
        }
      }
      stack.push({ element: child, prefix: path, depth: frame.depth + 1 })
    }
  }
  return sources
}

/** Returns the innermost marked elements; an outer container counts as a block only when it directly contains text. */
function leafBlocks(root: ParentNode): readonly Element[] {
  const leaves: Element[] = []
  const visit = (element: Element): void => {
    const marked = element.hasAttribute(MARKER)
    const nested = element.querySelector(`[${MARKER}]`) !== null
    const ownsText = [...element.childNodes].some(
      (node) => node.nodeType === 3 && (node.textContent ?? "").trim() !== "",
    )
    if (marked && (!nested || ownsText)) {
      leaves.push(element)
      return
    }
    for (const child of element.children) visit(child)
  }
  for (const child of root.children) visit(child)
  return leaves
}

/**
 * Locates each block's markdown in the full text by exact match, in document order.
 *
 * The cursor only moves forward, so repeated paragraphs match their own occurrence. A block that does not match is
 * skipped without moving the cursor and gets no anchor.
 */
export function alignArticleBlocks(input: {
  readonly articleHtml: string
  readonly markdown: string
  readonly sources: ReadonlyMap<string, BlockSource>
  readonly toMarkdown: (html: string) => string
}): readonly ArticleBlockAnchor[] {
  if (input.sources.size === 0) return []
  let root: ParentNode
  try {
    // A full document skeleton is required: linkedom parses a bare `<body>…</body>` fragment into an empty body.
    const { document } = parseHtml(`<!DOCTYPE html><html><body>${input.articleHtml}</body></html>`)
    const body = (document as unknown as Document).body
    if (body === null) return []
    root = body as unknown as ParentNode
  } catch {
    return []
  }
  const anchors: ArticleBlockAnchor[] = []
  let cursor = 0
  // UTF-16 index -> UTF-8 bytes. `at` only moves forward, so one scan suffices instead of slicing a prefix per block
  // (O(n²) on long documents).
  let scannedAt = 0
  let scannedBytes = 0
  const byteAt = (index: number): number => {
    scannedBytes += Buffer.byteLength(input.markdown.slice(scannedAt, index), "utf8")
    scannedAt = index
    return scannedBytes
  }
  for (const leaf of leafBlocks(root)) {
    const marker = leaf.getAttribute(MARKER)
    const source = marker === null ? undefined : input.sources.get(marker)
    if (source === undefined) continue
    let block: string
    try {
      block = input.toMarkdown(leaf.outerHTML).trim()
    } catch {
      continue
    }
    if (block === "") continue
    const at = input.markdown.indexOf(block, cursor)
    if (at < 0) continue
    anchors.push({
      selector: source.selector,
      start: byteAt(at),
      end: byteAt(at + block.length),
      textBytes: source.textBytes,
    })
    cursor = at + block.length
  }
  return anchors
}
