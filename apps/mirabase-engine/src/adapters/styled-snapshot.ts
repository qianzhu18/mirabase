import { parseHtml } from "./dom.js"

import { neutralizeUnclosedQuotes, replaceQuoted } from "../security/quoted-strings.js"

/** Same limit as clipping and the API, in UTF-8 bytes. A broken reading copy must not reject the content write. */
export const MAX_SNAPSHOT_HTML_BYTES = 6_000_000

export function snapshotHtmlInput(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "" || !value.isWellFormed() || value.includes("\0")) return undefined
  return Buffer.byteLength(value, "utf8") <= MAX_SNAPSHOT_HTML_BYTES ? value : undefined
}

const DROP_ELEMENTS = new Set([
  "script", "noscript", "template", "iframe", "object", "embed", "applet", "base",
  "frame", "frameset", "noframes", "noembed", "plaintext", "xmp",
  // SVG declarative animation can also change href and event entry points; a static copy must not become an active
  // document again.
  "animate", "animatemotion", "animatetransform", "set", "discard", "foreignobject",
])
const DROP_ATTRIBUTES = new Set([
  "action", "formaction", "form", "srcdoc", "ping", "manifest", "background", "lowsrc", "dynsrc", "data",
  "codebase", "archive", "classid", "profile", "attributionsrc", "autofocus", "autoplay",
])
const IMAGE_ELEMENTS = new Set(["img", "source", "picture"])
const SVG_IMAGES = new Set(["image", "use", "feimage"])

function isData(value: string): boolean {
  return /^data:/i.test(value.trim())
}

function isHttps(value: string): boolean {
  if (!/^https:\/\//i.test(value.trim())) return false
  try { return new URL(value).protocol === "https:" } catch { return false }
}

function isPassive(value: string): boolean {
  return isData(value) || isHttps(value)
}

function safeNavigation(value: string): boolean {
  // The DOM has already decoded HTML entities; URL parsing also ignores tabs and newlines in the protocol, so they are
  // collapsed before the check.
  const normalized = Array.from(value).filter((char) => char.charCodeAt(0) > 0x20).join("")
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(normalized)?.[1]?.toLowerCase()
  return scheme === undefined || ["http", "https", "mailto", "tel", "ftp"].includes(scheme)
}

/** A comma is part of a data: URL, so a plain split(',') would truncate inline images. */
function sanitizeSrcset(value: string): string {
  const kept: string[] = []
  let cursor = 0
  while (cursor < value.length) {
    while (/[\s,]/.test(value[cursor] ?? "") && cursor < value.length) cursor += 1
    const start = cursor
    while (cursor < value.length && !/\s/.test(value[cursor] ?? "")) cursor += 1
    const rawUrl = value.slice(start, cursor)
    const url = rawUrl.replace(/(?<!,),+$/, "")
    let descriptor = ""
    if (!rawUrl.endsWith(",")) {
      const descriptorStart = cursor
      while (cursor < value.length && value[cursor] !== ",") cursor += 1
      descriptor = value.slice(descriptorStart, cursor).trim()
    }
    if (isPassive(url) && (descriptor === "" || /^(?:\d+w|(?:\d+(?:\.\d+)?|\.\d+)x)$/.test(descriptor))) {
      kept.push(descriptor === "" ? url : `${url} ${descriptor}`)
    }
  }
  return kept.join(", ")
}

function decodeCss(value: string): string {
  return value.replace(/\\(?:([\da-f]{1,6})\s?|([\s\S]))/gi, (_match, hex: string | undefined, char: string | undefined) => {
    if (hex === undefined) return char === "\n" || char === "\r" || char === "\f" ? "" : char ?? ""
    const point = Number.parseInt(hex, 16)
    return point === 0 || point > 0x10ffff ? "\ufffd" : String.fromCodePoint(point)
  })
}

/**
 * The string patterns in the regexes below (`"(?:\\[\s\S]|[^"\\])*"`) are quadratic on input without a closing quote,
 * so they always run through `security/quoted-strings.ts`.
 */
const QUOTES = ['"', "'"] as const

// Strings are kept as they are (data images and fonts live in them); only identifiers with security meaning are
// normalized.
const CSS_TOKEN = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?:\\[\da-f]{1,6}\s?|\\[^\r\n\f]|[\w-])+/gi
const CSS_NAMES = new Set(["url", "import", "expression", "-moz-binding", "behavior", "image", "image-set", "-webkit-image-set", "type", "var", "attr", "env"])

/** An image in image-set() can also be a string; type("image/avif") is a format declaration, not a URL. */
function sanitizeCssImages(css: string): string {
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\b(?:-webkit-)?image(?:-set)?\s*\(/gi
  // The regex runs on the copy with unclosed quotes neutralized (positions match one to one, see
  // `security/quoted-strings.ts`); bracket matching still reads the original text.
  const scanned = neutralizeUnclosedQuotes(css, QUOTES).text
  let output = ""
  let cursor = 0
  for (let match = tokens.exec(scanned); match !== null; match = tokens.exec(scanned)) {
    if (!match[0].endsWith("(")) continue
    let depth = 1
    let quote = ""
    let end = tokens.lastIndex
    for (; end < css.length; end += 1) {
      const char = css[end]
      if (char === "\\") { end += 1; continue }
      if (quote !== "") { if (char === quote) quote = ""; continue }
      if (char === '"' || char === "'") quote = char
      else if (char === "(") depth += 1
      else if (char === ")" && --depth === 0) break
    }
    const body = css.slice(tokens.lastIndex, end)
    // The final address of a dynamic string lives in CSS variables or the DOM and cannot be proven passive here, so the
    // whole item is disabled.
    if (depth !== 0 || /\b(?:var|attr|env)\s*\(/i.test(body)) {
      output += css.slice(cursor, match.index) + "none"
    } else {
      const safe = replaceQuoted(body, QUOTES, /\btype\(\s*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')\s*\)|"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'/gi,
        (token, double: string | undefined, single: string | undefined) => {
          if (double === undefined && single === undefined) return token
          return isPassive(decodeCss(double ?? single ?? "")) ? token : '"about:invalid"'
        })
      output += css.slice(cursor, tokens.lastIndex) + safe + ")"
    }
    cursor = Math.min(end + 1, css.length)
    tokens.lastIndex = cursor
  }
  return output + css.slice(cursor)
}

function sanitizeCss(input: string): string {
  const commentsRemoved = replaceQuoted(input, QUOTES, /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)/g,
    (token) => token.startsWith("/*") ? "" : token)
  let css = replaceQuoted(commentsRemoved, QUOTES, CSS_TOKEN, (token) => {
    const name = decodeCss(token).toLowerCase()
    return CSS_NAMES.has(name) ? name : token
  })
  css = sanitizeCssImages(css)
    .replace(/@import\b\s*(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s;)"']+))\s*\)?[^;{}]*;?/gi,
      (match, double: string | undefined, single: string | undefined, bare: string | undefined) =>
        isHttps(decodeCss(double ?? single ?? bare ?? "")) ? match : "")
    // Scan once from declaration boundaries. An unanchored .*expression would backtrack quadratically on large data
    // fonts.
    .replace(/(^|[;{}])([^;{}]*)/g, (match, boundary: string, declaration: string) => {
      const unsafe = /^\s*(?:-moz-binding|behavior)\s*:/i.test(declaration)
        || /\bexpression\s*\(/i.test(declaration)
      return unsafe ? boundary : match
    })
    .replace(/url\(\s*(?:(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|([^)'"\s]+))\s*)?\)/gi,
      (match, double: string | undefined, single: string | undefined, bare: string | undefined) =>
        isPassive(decodeCss(double ?? single ?? bare ?? "")) ? match : 'url("about:invalid")')
  // After comment removal no </style> may be formed, or the serialized raw text would become a new HTML entry point.
  return css.replace(/</g, "\\3c ")
}

/**
 * Defense-in-depth sanitization for the standalone reading copy. Only static DOM, inline data content and passive https
 * styles, fonts and images are kept. It does not reuse localizeSnapshot, which strips every link and whose image
 * rewriting would drop this copy's srcset.
 */
export function sanitizeStyledSnapshot(input: unknown): string | undefined {
  const html = snapshotHtmlInput(input)
  if (html === undefined) return undefined
  try {
    const { document } = parseHtml(html)
    const walker = document.createTreeWalker(document, 128 /* SHOW_COMMENT */)
    const comments: Node[] = []
    for (let comment = walker.nextNode(); comment !== null; comment = walker.nextNode()) comments.push(comment)
    for (const comment of comments) comment.parentNode?.removeChild(comment)
    for (const element of document.querySelectorAll("*")) {
      const tag = element.localName.toLowerCase()
      if (DROP_ELEMENTS.has(tag) || tag.startsWith("frame") || tag.includes(":") || (tag === "meta" && element.hasAttribute("http-equiv"))) {
        element.remove()
        continue
      }
      if (tag === "form") {
        while (element.firstChild !== null) element.parentNode?.insertBefore(element.firstChild, element)
        element.remove()
        continue
      }
      if (tag === "link" && (element.getAttribute("rel")?.trim().toLowerCase() !== "stylesheet" || !isHttps(element.getAttribute("href") ?? ""))) {
        element.remove()
        continue
      }
      if (tag === "style") element.textContent = sanitizeCss(element.textContent ?? "")
      if (tag === "meta" && element.hasAttribute("charset")) element.setAttribute("charset", "utf-8")
      const image = IMAGE_ELEMENTS.has(tag) && element.closest("video,audio") === null
      for (const attribute of [...element.attributes]) {
        const name = attribute.name.toLowerCase()
        const value = attribute.value
        if (name.startsWith("on") || DROP_ATTRIBUTES.has(name)) element.removeAttribute(attribute.name)
        else if (name === "style") element.setAttribute(attribute.name, sanitizeCss(value))
        else if (name === "srcset" || name === "imagesrcset") {
          const srcset = image ? sanitizeSrcset(value) : ""
          if (srcset === "") element.removeAttribute(attribute.name)
          else element.setAttribute(attribute.name, srcset)
        } else if (name === "src" || name === "poster") {
          if (name !== "src" || !image || !isPassive(value)) element.removeAttribute(attribute.name)
        } else if (name === "href" || name === "xlink:href") {
          const allowed = SVG_IMAGES.has(tag) ? isData(value)
            : tag === "a" ? safeNavigation(value) : tag === "link" && name === "href" && isHttps(value)
          if (!allowed) element.removeAttribute(attribute.name)
        }
      }
    }
    const result = document.toString()
    // A sanitization error, or a result with only removed content, falls back to the regular snapshot; the optional
    // copy must never fail the write or the snapshot job.
    if (document.documentElement === null || result.trim() === "") return undefined
    return result
  } catch {
    return undefined
  }
}
