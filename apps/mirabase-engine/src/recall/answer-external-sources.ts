import type { LabeledExternalSource, UntrustedPageContext } from "../adapters/llm.js"

/**
 * Turns the ephemeral context of a cloud answer into this turn's external sources.
 *
 * Web results share this turn's cN labels with library evidence: the library is c1…cL and external sources continue
 * from c(L+1). The results are split per item and labeled by the server so the model cites them with the same [cN]; the
 * App's own `[1]…[5]` never reach the model.
 *
 * The App defines the web result format: a fixed title, one line of notice, then for each result `[i]
 * title\n网址：…\n摘要：…`, separated by blank lines. An unrecognized format becomes a single web source rather than being
 * split by guesswork. Any other ephemeral context (the current page from the browser extension) is one source.
 */
export const WEB_SEARCH_CONTEXT_TITLE = "联网搜索结果"

const ITEM_HEADER = /^\[(\d{1,2})\] (.*)$/
const URL_LINE = "网址："
const SNIPPET_LINE = "摘要："

type ParsedWebItem = { title: string; url: string; lines: string[] }

function parseWebItems(text: string): readonly ParsedWebItem[] {
  const lines = text.split("\n")
  const items: ParsedWebItem[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ""
    const header = ITEM_HEADER.exec(line)
    const urlLine = lines[index + 1] ?? ""
    const snippetLine = lines[index + 2] ?? ""
    // Only headers numbered in sequence and followed by a URL line and a summary line count; a `[2] …` that happens to
    // appear in the text does not.
    if (
      header !== null && Number(header[1]) === items.length + 1 &&
      urlLine.startsWith(URL_LINE) && snippetLine.startsWith(SNIPPET_LINE)
    ) {
      items.push({
        title: header[2] ?? "",
        url: urlLine.slice(URL_LINE.length),
        lines: [snippetLine.slice(SNIPPET_LINE.length)],
      })
      index += 2
      continue
    }
    items.at(-1)?.lines.push(line)
  }
  return items
}

/** `firstIndex`: the number of the first external source (library evidence count + 1). */
export function labelExternalSources(
  page: UntrustedPageContext | undefined,
  firstIndex: number,
): readonly LabeledExternalSource[] {
  if (page === undefined) return []
  if (page.title?.trim() !== WEB_SEARCH_CONTEXT_TITLE) {
    return [{ label: `c${firstIndex}`, kind: "page", title: page.title, text: page.text }]
  }
  const items = parseWebItems(page.text)
  if (items.length === 0) return [{ label: `c${firstIndex}`, kind: "web", text: page.text }]
  return items.map((item, offset) => ({
    label: `c${firstIndex + offset}`,
    kind: "web",
    title: item.title,
    url: item.url,
    text: item.lines.join("\n").trim(),
  }))
}
