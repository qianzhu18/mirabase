import { PermanentProcessingError } from "@mirabase/document-parsing"
import { Parser } from "htmlparser2"
import { DOMParser, parseHTML as linkedomParseHTML } from "linkedom"

/**
 * The only place that builds a DOM from document markup (HTML pages, e-book chapters, Office and XMind XML parts). Every
 * other module goes through `parseHtml` / `parseXml` here; `adapters/extraction-isolation.test.ts` fails on a direct
 * `linkedom` import anywhere else.
 *
 * Why: building the tree is superlinear in the nesting depth. `linkedom` keeps the nodes in one linked list and its parser,
 * `htmlparser2`, keeps the open elements in an array it `unshift`s, so every element opened inside n others costs O(n).
 * Measured on: 256 KiB of `<div>` with no closers took 2.7 s to parse as HTML, a
 * 2 MiB worksheet of `<a>` took 81 s through the table path, and Readability on 8 KiB of nested `<div>` took 32 s. Real
 * documents nest a few dozen levels deep: OOXML parts under 20, web pages under 100 even with framework wrappers.
 *
 * So before the tree is built, `markupShape` reads the same markup with the same tokenizer and options `linkedom` uses
 * (`htmlparser2.Parser`, `decodeEntities`, `xmlMode` for XML, attribute names as written), counting what `linkedom` would
 * build: it nests one level on every open tag and returns to the parent on every close tag, implied or not. That makes the
 * count exact, not an estimate. It stops at the first limit it passes, so its own cost stays linear: the tokenizer's
 * open-element array never grows beyond the depth limit.
 *
 * Passing a limit throws `MarkupTooComplexError`, a permanent `unsupported_input` failure. Callers that have a cheaper
 * way to read the same text (the plain-text fallback for HTML) catch it; the rest let it fail the file.
 *
 * This is the first guard. The second is that every parser of uploaded or fetched bytes runs in an isolated worker with a
 * wall-clock and memory budget (`extraction.ts`), so a shape nobody thought of costs one failed file, not a stalled process.
 */
export const MARKUP_LIMITS = {
  html: { depth: 256, elements: 1_000_000, attributes: 1_024 },
  xml: { depth: 256, elements: 4_000_000, attributes: 1_024 },
} as const

export type MarkupKind = keyof typeof MARKUP_LIMITS
export type MarkupLimit = "depth" | "elements" | "attributes"

export class MarkupTooComplexError extends PermanentProcessingError {
  readonly limit: MarkupLimit
  constructor(kind: MarkupKind, limit: MarkupLimit) {
    const bound = MARKUP_LIMITS[kind][limit]
    const what = limit === "depth"
      ? `nests elements more than ${String(bound)} levels deep`
      : limit === "elements" ? `has more than ${String(bound)} elements` : `has an element with more than ${String(bound)} attributes`
    super(`unsupported_input: the ${kind === "html" ? "HTML" : "XML"} markup ${what}, which no real document needs`)
    this.limit = limit
  }
}

/** What `linkedom` would build from `markup`: the deepest nesting and the element count, up to the limits. */
export type MarkupShape = { readonly depth: number; readonly elements: number }

/** Throws `MarkupTooComplexError` at the first limit `markup` passes; otherwise returns its shape. Linear in `markup`. */
export function markupShape(markup: string, kind: MarkupKind): MarkupShape {
  const limits = MARKUP_LIMITS[kind]
  let depth = 0
  let deepest = 0
  let elements = 0
  let attributes = 0
  const parser = new Parser({
    onopentagname() {
      attributes = 0
      depth += 1
      elements += 1
      if (depth > limits.depth) throw new MarkupTooComplexError(kind, "depth")
      if (elements > limits.elements) throw new MarkupTooComplexError(kind, "elements")
      if (depth > deepest) deepest = depth
    },
    onattribute() {
      attributes += 1
      if (attributes > limits.attributes) throw new MarkupTooComplexError(kind, "attributes")
    },
    onclosetag() {
      depth -= 1
    },
  }, { lowerCaseAttributeNames: false, decodeEntities: true, xmlMode: kind === "xml" })
  parser.write(markup)
  parser.end()
  return { depth: deepest, elements }
}

/** `linkedom`'s `parseHTML`, after `markupShape` has passed. */
export function parseHtml(html: string): ReturnType<typeof linkedomParseHTML> {
  markupShape(html, "html")
  return linkedomParseHTML(html)
}

/** An XML document from `linkedom`'s `DOMParser`, after `markupShape` has passed. DTDs and entities are the caller's to refuse. */
export function parseXml(xml: string): ReturnType<DOMParser["parseFromString"]> {
  markupShape(xml, "xml")
  return new DOMParser().parseFromString(xml, "text/xml")
}
