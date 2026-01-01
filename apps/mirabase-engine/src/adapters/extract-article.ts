import { Readability } from "@mozilla/readability"
import { parseHtml } from "./dom.js"
import TurndownService from "turndown"

import type { ArticleBlockAnchor, BlockSource } from "./article-anchors.js"
import { alignArticleBlocks, markArticleBlocks } from "./article-anchors.js"
import { replaceClosed } from "../security/closed-spans.js"
import { replaceMarkdownLinks } from "./markdown-links.js"

// Local article extraction: full-page HTML -> Readability -> turndown to markdown. Content that is too short counts as
// a failure, and the caller falls back.

export type ExtractedArticle = {
  readonly title?: string
  readonly markdown: string
  readonly coverUrl?: string
  /**
   * Anchors of content paragraphs on the original HTML. The markdown is unchanged: anchors are aligned afterwards by
   * exact match in document order, and a paragraph that does not align has none.
   */
  readonly blocks?: readonly ArticleBlockAnchor[]
}

// Below this many characters nothing counts as extracted (navigation shells, paywall notices).
const MIN_CONTENT_CHARS = 200

// Limits for rescuing the opening lede. The main stop condition is the next heading; these two caps only keep half an
// article from being moved to the top on a page without headings.
const MAX_LEDE_PARAGRAPHS = 6
const MAX_LEDE_CHARS = 2000
// Shared criteria for whether a paragraph is prose: very short lines are labels, and link-dense paragraphs are
// navigation. Lede rescue and the fallback merge both use them.
const MIN_PROSE_PARAGRAPH_CHARS = 60
const MAX_PROSE_LINK_DENSITY = 0.25
// The lede is prose in the main flow; text in these subtrees is controls or side content and is skipped.
const LEDE_SKIP_TAGS = new Set([
  "NAV",
  "ASIDE",
  "FOOTER",
  "DETAILS",
  "FORM",
  "FIGURE",
  "TABLE",
  "DIALOG",
  "TEMPLATE",
  "SELECT",
  "BUTTON",
])
const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"])
// Author bios and bylines often sit between the title and the lede and are metadata, not content. Uses Readability's
// own byline markers (Readability.js REGEXPS.byline) so both agree on what a byline is.
const BYLINE_HINT = /byline|author|dateline|writtenby|p-author/i

// DPUB-ARIA note roles and class names that are part of the document content. Generators such as Sphinx write footnotes
// as <aside role="doc-footnote">, and Readability's `_prepArticle` removes every <aside>, leaving only a bare
// "Footnotes" heading.
const DOCUMENT_NOTE_ROLES = new Set([
  "doc-footnote",
  "doc-endnote",
  "doc-endnotes",
  "doc-bibliography",
  "doc-biblioentry",
])
const DOCUMENT_NOTE_CLASS = /(?:^|[\s_-])(?:foot|end)note|bibliograph/i

// Second check for whether the result looks like an article. Readability only makes a relative judgment of content
// density; on a page without a main content area it can pick the footer, which passes the length threshold and would be
// published silently.
//
// Two criteria, one per failure shape:
//  - Image/link shell: rejected only when three conditions hold together: too little text for an article, the rest is
//    almost all image and link markup, and there is not a single paragraph-length line. The third condition spares real
//    posts that have many images and one complete paragraph.
//  - Copyright footer: a large share of the visible text is on lines with ICP, license or copyright wording.
const MIN_TEXT_RATIO = 0.35
const MAX_BOILERPLATE_SHARE = 0.4
const BOILERPLATE_MARKERS =
  /增值电信业务经营许可证|ICP\s*备|ICP证|违法和不良信息举报|网络文化经营许可证|广播电视节目制作经营许可证|公网安备|甲测资字|互联网宗教信息服务许可证|营业执照|版权所有|All Rights Reserved|Copyright\s*©/i

// Subtrees removed before the fallback merge: those that are semantically not content. Classes are not used for
// filtering, because real content is sometimes under a class that looks like page chrome.
const NON_CONTENT_TAGS = "script,style,noscript,template,nav,aside,footer,form,select,button,iframe,svg,dialog"
const NON_CONTENT_SELECTORS = [
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
  '[role="search"]',
  '[aria-hidden="true"]',
  "[hidden]",
]

function httpUrl(value: string | null | undefined, base: string): string | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined
  try {
    const resolved = new URL(value.trim(), base)
    return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.href : undefined
  } catch {
    return undefined
  }
}

function coverUrlFromDocument(document: Document, url: string): string | undefined {
  const declared = httpUrl(
    document.querySelector('meta[property="og:image"], meta[name="twitter:image"]')?.getAttribute("content"),
    url,
  )
  if (declared !== undefined) return declared
  const image = document.querySelector("img")
  return httpUrl(
    image?.getAttribute("data-src") ?? image?.getAttribute("data-original") ?? image?.getAttribute("src"),
    url,
  )
}

/** Recover the cover signal already present in a phone-synced raw page. */
export function extractCoverUrl(html: string, url: string): string | undefined {
  if (html.trim() === "") return undefined
  try {
    const { document } = parseHtml(html)
    return coverUrlFromDocument(document as unknown as Document, url)
  } catch {
    return undefined
  }
}

function linkDensity(element: Element): number {
  const total = element.textContent?.replace(/\s+/g, " ").trim().length ?? 0
  if (total === 0) return 1
  let linked = 0
  for (const anchor of element.querySelectorAll("a")) {
    linked += anchor.textContent?.replace(/\s+/g, " ").trim().length ?? 0
  }
  return linked / total
}

/**
 * Readability's `_prepArticle` removes every <aside>, including footnotes that Sphinx/DPUB-ARIA write as asides. Before
 * Readability runs, asides with footnote, endnote or bibliography semantics are replaced with divs; real sidebars
 * (table of contents, related reading) stay asides and are removed.
 */
function unwrapDocumentNoteAsides(document: Document): void {
  for (const aside of document.querySelectorAll("aside")) {
    const role = aside.getAttribute("role") ?? ""
    const className = aside.getAttribute("class") ?? ""
    if (!DOCUMENT_NOTE_ROLES.has(role) && !DOCUMENT_NOTE_CLASS.test(className)) continue
    const replacement = document.createElement("div")
    for (const attribute of Array.from(aside.attributes)) {
      replacement.setAttribute(attribute.name, attribute.value)
    }
    while (aside.firstChild !== null) replacement.appendChild(aside.firstChild)
    aside.replaceWith(replacement)
  }
}

/**
 * Readability makes relative links in the content absolute; lede rescue and the fallback merge bypass it and must do
 * the same, or links in one article would be inconsistent.
 */
function absolutizeLinks(element: Element, url: string): Element {
  for (const anchor of element.querySelectorAll("a")) {
    const absolute = httpUrl(anchor.getAttribute("href"), url)
    if (absolute !== undefined) anchor.setAttribute("href", absolute)
  }
  for (const image of element.querySelectorAll("img")) {
    const absolute = httpUrl(image.getAttribute("src"), url)
    if (absolute !== undefined) image.setAttribute("src", absolute)
  }
  return element
}

function nextInDocumentOrder(node: Element, skipChildren: boolean): Element | null {
  if (!skipChildren && node.firstElementChild !== null) return node.firstElementChild
  let current: Element | null = node
  while (current !== null) {
    if (current.nextElementSibling !== null) return current.nextElementSibling
    current = current.parentElement
  }
  return null
}

/**
 * Documentation sites put the h1 and the lede in one `*__header` container, which Readability's unlikelyCandidates
 * regex (it contains "header") strips before scoring, so the result starts at the first subheading and the lede is
 * lost.
 *
 * This saves the lede before Readability runs: from the h1, walk forward in document order and collect prose paragraphs
 * up to the next heading. It is added back only if the result lacks it.
 */
function collectLedeHtml(document: Document, url: string): readonly string[] {
  const heading = document.querySelector("h1")
  if (heading === null) return []
  const collected: string[] = []
  let chars = 0
  let node = nextInDocumentOrder(heading, true)
  while (node !== null) {
    const tag = node.tagName
    if (HEADING_TAGS.has(tag)) break
    if (LEDE_SKIP_TAGS.has(tag) || BYLINE_HINT.test(`${node.getAttribute("class") ?? ""} ${node.id}`)) {
      node = nextInDocumentOrder(node, true)
      continue
    }
    if (tag !== "P") {
      node = nextInDocumentOrder(node, false)
      continue
    }
    const text = node.textContent?.replace(/\s+/g, " ").trim() ?? ""
    if (text.length >= MIN_PROSE_PARAGRAPH_CHARS && linkDensity(node) < MAX_PROSE_LINK_DENSITY) {
      collected.push(absolutizeLinks(node, url).outerHTML)
      chars += text.length
      if (collected.length >= MAX_LEDE_PARAGRAPHS || chars >= MAX_LEDE_CHARS) break
    }
    node = nextInDocumentOrder(node, true)
  }
  return collected
}

/**
 * Plain-text fingerprint for comparison: links and images keep only visible text; inline markup and whitespace are
 * normalized.
 */
function textFingerprint(markup: string): string {
  return replaceMarkdownLinks(replaceClosed(markup, ">", /<[^>]*>/g, " "), { kind: "escaped" }, (label) => label)
    .replace(/[`*_~>#|\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * Restores the run of lede paragraphs missing at the start. Only the start is touched on purpose: a paragraph missing
 * in the middle was probably removed by Readability deliberately, and inserting it would break reading order.
 */
function prependMissingLede(
  markdown: string,
  ledeHtml: readonly string[],
  turndown: TurndownService,
): string {
  const body = textFingerprint(markdown)
  const missing: string[] = []
  for (const html of ledeHtml) {
    // The lede goes through the same markdown normalization as the content, so nested spans in quotes do not add
    // whitespace.
    const fingerprint = textFingerprint(turndown.turndown(html))
    if (fingerprint === "" || body.includes(fingerprint)) break
    missing.push(html)
  }
  if (missing.length === 0) return markdown
  const lede = turndown.turndown(missing.join("\n")).trim()
  return lede === "" ? markdown : `${lede}\n\n${markdown}`
}

/** Returns the lines of markdown that are text: images are dropped and links keep only their label. */
function visibleTextLines(markdown: string): readonly string[] {
  return markdown
    .split("\n")
    .map((line) =>
      replaceMarkdownLinks(replaceMarkdownLinks(line, { kind: "images" }, () => " "), { kind: "plain" }, (label) => label)
        .replace(/[`*_~>#|\\]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => line !== "")
}

/**
 * Returns whether the markdown looks like an article, not just whether it is long enough. A failing result is treated
 * as nothing extracted, so the fallback chain takes over instead of a copyright footer being published as content.
 */
function looksLikeArticle(markdown: string): boolean {
  if (markdown.length < MIN_CONTENT_CHARS) return false
  const lines = visibleTextLines(markdown)
  const textChars = lines.reduce((sum, line) => sum + line.length, 0)
  if (textChars === 0) return false
  // Image/link shell: too little text for an article, the rest is image and link markup, and no line is
  // paragraph-length.
  const longestLine = lines.reduce((longest, line) => (line.length > longest ? line.length : longest), 0)
  if (
    textChars < MIN_CONTENT_CHARS &&
    textChars / markdown.length < MIN_TEXT_RATIO &&
    longestLine < MIN_PROSE_PARAGRAPH_CHARS
  ) {
    return false
  }
  // Copyright, registration and license footer.
  const boilerplateChars = lines
    .filter((line) => BOILERPLATE_MARKERS.test(line))
    .reduce((sum, line) => sum + line.length, 0)
  return boilerplateChars / textChars < MAX_BOILERPLATE_SHARE
}

/**
 * Fallback extraction. Readability's scoring assumes a single continuous article; on layouts with many parallel short
 * summaries and no dominant node, its candidate is too small to pass the quality check.
 *
 * The fallback does not select a candidate: it joins subheadings and prose paragraphs in document order. It runs only
 * when the main path yields nothing, and its output passes the same second check, so portal home pages and SPA shells
 * still yield nothing.
 *
 * Results from this path have no paragraph anchors: anchors are marked on the original structure before Readability
 * runs, and this path rebuilds from a separate DOM.
 */
function mergeProseBlocks(html: string, url: string, turndown: TurndownService): string | undefined {
  let parts: string[]
  try {
    const { document } = parseHtml(html)
    for (const element of document.querySelectorAll(NON_CONTENT_TAGS)) element.remove()
    for (const selector of NON_CONTENT_SELECTORS) {
      for (const element of document.querySelectorAll(selector)) element.remove()
    }
    parts = []
    let pendingHeading: string | undefined
    for (const element of document.querySelectorAll("h1,h2,h3,h4,h5,h6,p")) {
      if (HEADING_TAGS.has(element.tagName)) {
        const heading = element.textContent?.replace(/\s+/g, " ").trim() ?? ""
        // Hold the heading until a prose paragraph follows it; otherwise the result would be a wall of navigation
        // headings.
        pendingHeading = heading === "" ? undefined : absolutizeLinks(element, url).outerHTML
        continue
      }
      const text = element.textContent?.replace(/\s+/g, " ").trim() ?? ""
      if (text.length < MIN_PROSE_PARAGRAPH_CHARS || linkDensity(element) >= MAX_PROSE_LINK_DENSITY) continue
      if (pendingHeading !== undefined) {
        parts.push(pendingHeading)
        pendingHeading = undefined
      }
      parts.push(absolutizeLinks(element, url).outerHTML)
    }
  } catch {
    return undefined
  }
  if (parts.length === 0) return undefined
  let markdown: string
  try {
    markdown = turndown.turndown(parts.join("\n")).trim()
  } catch {
    return undefined
  }
  return looksLikeArticle(markdown) ? markdown : undefined
}

/** A line made only of two or more Markdown links, with nothing but spaces or separators between them. */
const LINK_BAR = /^\s*(?:\[[^\]\n]*\]\([^)\s]+(?:\s+"[^"\n]*")?\)[\s|·•/–—-]*){2,}$/u

/**
 * Drops lines that are only a row of links: the buttons and menus of a page header ("[Connect](…)[Docs](…)[Sign
 * in](…)") that Readability keeps when they sit inside the content container (usability audit,: an
 * ingested page kept "Docs [mirabase.io/developers]…" and it came back in context packs). A line with any other text,
 * or a single link (a list item, a reference), stays.
 */
export function withoutLinkBars(markdown: string): string {
  const lines = markdown.split("\n")
  const kept = lines.filter((line) => !LINK_BAR.test(line))
  return kept.length === lines.length ? markdown : kept.join("\n").replace(/\n{3,}/gu, "\n\n").trim()
}

function createTurndown(): TurndownService {
  const service = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  })
  // Images keep their source; script/style are removed as a fallback (Readability usually removes them already).
  service.remove(["script", "style", "noscript"])
  // When a whole card (title, summary, "read more") is wrapped in one <a>, the default inlineLink rule still emits `[`
  // + content + `](url)`. The content has blank lines, so `[` and `](url)` land in different paragraphs and leave stray
  // lines such as `](https://…)[`. When the content contains a blank line, the link wrapper is dropped and the blocks
  // are kept; all other links go to the default rule unchanged.
  const inlineLink = defaultInlineLinkRule(service)
  service.addRule("blockWrappingLink", {
    filter: inlineLink.filter,
    replacement: (content, node, options) =>
      /\n[ \t]*\n/u.test(content)
        ? `\n\n${content.replace(/^\n+|(?<!\n)\n+$/gu, "")}\n\n`
        : inlineLink.replacement(content, node, options),
  })
  return service
}

type ReplacementRule = TurndownService.Rule & { readonly replacement: TurndownService.ReplacementFunction }

/**
 * turndown's built-in inlineLink rule (the type declarations do not expose `options.rules`, but it exists at runtime).
 */
function defaultInlineLinkRule(service: TurndownService): ReplacementRule {
  const rules = (service.options as { readonly rules?: Readonly<Record<string, TurndownService.Rule>> }).rules
  const rule = rules?.inlineLink
  if (rule?.replacement === undefined) throw new Error("turndown inlineLink rule not found")
  return { filter: rule.filter, replacement: rule.replacement }
}

type TitleEvidence = { readonly headings: readonly string[]; readonly siteNames: readonly string[] }

function collapsedText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/gu, " ").trim()
}

function siteTitleEvidence(document: Document): TitleEvidence {
  const headings = [...document.querySelectorAll("h1")].map((heading) => collapsedText(heading.textContent)).filter((text) => text !== "")
  const siteNames = [
    document.querySelector('meta[property="og:site_name"]')?.getAttribute("content"),
    document.querySelector('meta[name="application-name"]')?.getAttribute("content"),
  ].map(collapsedText).filter((text) => text !== "")
  return { headings, siteNames }
}

// Common separators between the page <title> and the site name, as in `问题 - 知乎`, `新闻_新浪新闻`, `文章 | 虎嗅网`.
const TITLE_SEPARATORS = [" - ", " | ", " – ", " — ", "_", " · ", " :: ", " » "]

/**
 * Removes the site suffix from a page title, only with evidence: the first part equals the page's `<h1>`, or the last
 * part equals the site's declared name (og:site_name / application-name). Without evidence the title is kept, because
 * many article titles contain " - " themselves.
 */
function stripSiteSuffix(title: string, evidence: TitleEvidence): string {
  for (const separator of TITLE_SEPARATORS) {
    const at = title.lastIndexOf(separator)
    if (at <= 0) continue
    const head = title.slice(0, at).trim()
    const tail = title.slice(at + separator.length).trim()
    if (head === "" || tail === "") continue
    if (evidence.headings.includes(collapsedText(head)) || evidence.siteNames.includes(collapsedText(tail))) return head
  }
  return title
}

/**
 * Readability's cost grows with the element count (about 4 seconds for 200,000 flat paragraphs). Above this limit
 * Readability throws, and the fallback merge and plain text take over. Nesting depth is checked by `dom.ts` before the
 * tree is built.
 */
export const ARTICLE_MAX_ELEMENTS = 200_000
/**
 * Maximum characters of a page sent to extraction, of the same order as the byte limit for pages the engine fetches
 * itself (4 MiB in `snapshot.ts`). Larger input skips Readability and is treated as having no article.
 */
export const ARTICLE_MAX_HTML_CHARS = 4 * 1024 * 1024

export function extractArticle(html: string, url: string): ExtractedArticle | undefined {
  if (html.trim() === "" || html.length > ARTICLE_MAX_HTML_CHARS) return undefined
  let articleTitle: string | undefined
  let articleContent: string | undefined
  let declaredCover: string | undefined
  let ledeHtml: readonly string[] = []
  let blockSources: ReadonlyMap<string, BlockSource> = new Map()
  try {
    const { document } = parseHtml(html)
    // Base for resolving relative links and images: inject the page URL when there is no <base>.
    if (document.querySelector("base") === null) {
      const base = document.createElement("base")
      base.setAttribute("href", url)
      document.head?.appendChild(base)
    }
    declaredCover = coverUrlFromDocument(document as unknown as Document, url)
    // The evidence for removing the site suffix must be read before Readability mutates the DOM.
    const titleEvidence = siteTitleEvidence(document as unknown as Document)
    // Uploaded HTML may still carry WeChat's lazy `data-src` instead of `src`. Readability and Turndown only read
    // `src`, so it is filled in before extraction.
    for (const image of document.querySelectorAll("img")) {
      const lazy = image.getAttribute("data-src") ?? image.getAttribute("data-original")
      const source = httpUrl(lazy, url)
      if (source !== undefined) image.setAttribute("src", source)
    }
    // WeChat articles set #js_content to visibility:hidden/opacity:0 and reveal it with JS. Readability drops invisible
    // nodes, so these two declarations are removed first (display:none stays; it usually means really hidden).
    for (const element of document.querySelectorAll("[style]")) {
      const style = element.getAttribute("style")
      if (style === null) continue
      const cleaned = style
        .replace(/visibility\s*:\s*hidden\s*;?/gi, "")
        .replace(/opacity\s*:\s*0(?:\.0*)?\s*;?/gi, "")
      if (cleaned !== style) element.setAttribute("style", cleaned)
    }
    // Paragraph anchors likewise: Readability moves nodes, removes children and clears classes in place, so selectors
    // must be computed on the original structure first. The marks are data-* attributes, which Readability keeps and
    // turndown does not copy into the markdown.
    blockSources = markArticleBlocks(document as unknown as Document)
    // Replacing footnote asides with divs changes `tag:nth-of-type` paths, so marking on the original structure comes
    // first. The replacement copies `data-mira-block`, so footnotes kept by Readability still map back to the original.
    unwrapDocumentNoteAsides(document as unknown as Document)
    // `Readability.parse()` mutates the document in place, so the lede must be saved before it.
    ledeHtml = collectLedeHtml(document as unknown as Document, url)
    const article = new Readability(document as unknown as Document, {
      // WeChat article content is in #js_content and often has visibility:hidden, so the candidate threshold is
      // lowered.
      charThreshold: 100,
      maxElemsToParse: ARTICLE_MAX_ELEMENTS,
    }).parse()
    // An empty Readability result does not return here: multi-summary pages fail at this step or at the quality check,
    // and the fallback merge still has to run.
    articleContent = article?.content ?? undefined
    // Title priority: og:title (the article title the site declares) > the <title> Readability infers > the page
    // <title> (the only source on the fallback merge path).
    const ogTitle = document
      .querySelector('meta[property="og:title"]')
      ?.getAttribute("content")
      ?.trim()
    const title =
      ogTitle !== undefined && ogTitle !== ""
        ? ogTitle
        : (article?.title?.trim() ?? document.title?.trim())
    articleTitle = title === undefined || title === "" ? undefined : stripSiteSuffix(title, titleEvidence)
  } catch {
    return undefined
  }
  let markdown: string
  let blocks: readonly ArticleBlockAnchor[] = []
  try {
    const turndown = createTurndown()
    // The quality check applies to Readability's own output first: the lede is a patch and must not lift a failing
    // result over the threshold. A result that does not look like an article is treated as nothing extracted.
    let primary = articleContent === undefined ? undefined : turndown.turndown(articleContent).trim()
    if (primary !== undefined && !looksLikeArticle(primary)) primary = undefined
    // The fallback merge runs only when the main path yields nothing (no candidate, a candidate that fails the check,
    // or a footer shell).
    const merged = primary ?? mergeProseBlocks(html, url, turndown)
    if (merged === undefined) return undefined
    const extracted = withoutLinkBars(merged)
    markdown = prependMissingLede(extracted, ledeHtml, turndown)
    // Only the main path produces paragraph anchors; the fallback merge rebuilds from a separate DOM. Restored lede
    // paragraphs have no anchors either (they are not in `articleContent`); alignment starts at cursor 0 in document
    // order, so the first content block lands after the lede.
    if (primary !== undefined && articleContent !== undefined) {
      blocks = alignArticleBlocks({
        articleHtml: articleContent,
        markdown,
        sources: blockSources,
        toMarkdown: (fragment) => turndown.turndown(fragment),
      })
    }
  } catch {
    return undefined
  }
  // The declared og:image cover is added to the markdown so clients can reuse it through the existing first-image path
  // without separate cover storage.
  if (declaredCover !== undefined && !markdown.includes(`](${declaredCover})`)) {
    const prefix = `![](${declaredCover})\n\n`
    markdown = `${prefix}${markdown}`
    // Anchor ranges are in UTF-8 bytes, so the prefix is measured in bytes too.
    const shift = Buffer.byteLength(prefix, "utf8")
    blocks = blocks.map((block) => ({ ...block, start: block.start + shift, end: block.end + shift }))
  }
  return {
    markdown,
    ...(articleTitle === undefined ? {} : { title: articleTitle }),
    ...(declaredCover === undefined ? {} : { coverUrl: declaredCover }),
    ...(blocks.length === 0 ? {} : { blocks }),
  }
}

/** Below this many visible characters a page has no text worth storing (an empty shell, a redirect notice). */
export const PAGE_TEXT_MIN_CHARS = 40
/** Container roles that hold a page's own content, preferred over the whole body when present. */
const MAIN_CONTENT_SELECTOR = "main, [role=\"main\"], article"
const PAGE_TEXT_BLOCKS = "address,article,blockquote,dd,div,dl,dt,fieldset,figcaption,h1,h2,h3,h4,h5,h6,hr,li,main,ol,p,pre,section,table,tbody,thead,tfoot,tr,td,th,ul,br"

export type PageText = { readonly title?: string; readonly text: string }

/**
 * The visible text of a page whose article could not be extracted: short pages (`example.com`), pages whose content is
 * one `<pre>` (plain-text RFCs) and other layouts Readability rejects (usability audit,: those URL
 * ingests failed with `url_no_readable_content`). It is the last level of `parseUrl`, after the article levels.
 *
 * Navigation, headers, footers, forms and hidden elements are removed first, and the main content container is
 * preferred when the page marks one. Whitespace inside `<pre>` is kept; elsewhere each block is one line.
 */
export function extractPageText(html: string, _url: string): PageText | undefined {
  if (html.trim() === "" || html.length > ARTICLE_MAX_HTML_CHARS) return undefined
  try {
    // A fragment without <html>/<body> (some servers send a bare `<pre>…</pre>`) parses with the fragment as the root
    // and no body; it is wrapped so the page has one.
    const parsed = parseHtml(html)
    const fragment = parsed.document.body === null || parsed.document.documentElement?.tagName.toUpperCase() !== "HTML"
    const { document } = fragment ? parseHtml(`<!doctype html><html><head></head><body>${html}</body></html>`) : parsed
    const title = collapsedText(
      document.querySelector('meta[property="og:title"]')?.getAttribute("content") ?? document.querySelector("title")?.textContent ?? document.querySelector("h1")?.textContent,
    )
    for (const element of document.querySelectorAll(`${NON_CONTENT_TAGS},header,head`)) element.remove()
    for (const selector of NON_CONTENT_SELECTORS) {
      for (const element of document.querySelectorAll(selector)) element.remove()
    }
    const root = document.querySelector(MAIN_CONTENT_SELECTOR) ?? document.body ?? document.documentElement
    if (root === null) return undefined
    for (const element of root.querySelectorAll("pre")) {
      element.textContent = `\n${(element.textContent ?? "").replace(/\r\n?/gu, "\n")}\n`
      element.setAttribute("data-mira-pre", "1")
    }
    for (const element of root.querySelectorAll(PAGE_TEXT_BLOCKS)) element.appendChild(document.createTextNode("\n"))
    const raw = root.textContent ?? ""
    const text = pageTextLines(raw, root.querySelector("[data-mira-pre]") !== null)
    if (text.replace(/\s+/gu, "").length < PAGE_TEXT_MIN_CHARS) return undefined
    return { text, ...(title === "" ? {} : { title }) }
  } catch {
    return undefined
  }
}

/**
 * Normalizes extracted text: trailing spaces go, runs of blank lines become one. With a `<pre>` on the page leading
 * spaces are kept (column layout of plain-text documents); otherwise each line is trimmed, since the indentation is the
 * HTML source's, not the page's.
 */
function pageTextLines(raw: string, keepIndent: boolean): string {
  return raw
    .replace(/\u00a0/gu, " ")
    .split("\n")
    .map((line) => keepIndent ? line.trimEnd() : line.replace(/[ \t]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim()
}
