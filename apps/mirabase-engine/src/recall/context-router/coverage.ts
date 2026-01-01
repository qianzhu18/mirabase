import type { RoutedItem } from "./assemble.js"

/**
 * Coverage check of the `deep` tier (a pure function): after the first packing pass, which needs of the plan have no
 * supporting item in the pack.
 *
 * No model is called. A need is supported when either holds:
 * 1. a hit selected by the need's own retrieval (same entry and version) is in the pack;
 * 2. the title, path or text of one item in the pack contains most of the need's content terms (`COVERED_TERM_SHARE`).
 *
 * A model judgment would cost another generation, and the question here is only whether any item is related, not
 * whether the answer is right.
 */

/** A need is supported by an item when at least this share of its content terms occurs in that item. */
export const COVERED_TERM_SHARE = 0.6

const LATIN_STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from", "how", "i", "in", "is", "it", "its", "me", "my",
  "of", "on", "or", "our", "the", "their", "this", "to", "us", "was", "we", "what", "when", "where", "which", "who", "why", "with", "you", "your",
])
const CJK = /[㐀-䶿一-鿿豈-﫿]/u
const LATIN_WORD = /[A-Za-z0-9][A-Za-z0-9_.-]*/gu
/** Chinese characters that only mark the form of a question; they are not content terms. */
const CJK_FUNCTION = /[的了吗呢吧啊是在有和与及或把被给对从向要会能可该么什怎哪谁几多少个这那些我你他她它们]/u

/**
 * The content terms of a query: English non-stopwords (lowercased) and Chinese bigrams (after removing question
 * characters).
 */
export function needTerms(query: string): readonly string[] {
  const latin = (query.match(LATIN_WORD) ?? []).map((word) => word.toLowerCase()).filter((word) => word.length > 1 && !LATIN_STOPWORDS.has(word))
  const cjk = [...query].filter((char) => CJK.test(char) && !CJK_FUNCTION.test(char))
  const bigrams: string[] = []
  for (let index = 0; index + 1 < cjk.length; index += 1) bigrams.push(`${cjk[index] ?? ""}${cjk[index + 1] ?? ""}`)
  return [...new Set([...latin, ...bigrams])]
}

export type CoverageNeed = {
  readonly query: string
  /** Hits selected by this need's retrieval: `entry_id\0version_id`. */
  readonly hitVersions: ReadonlySet<string>
}

function itemCovers(item: Pick<RoutedItem, "title" | "text" | "path">, terms: readonly string[]): boolean {
  if (terms.length === 0) return false
  const haystack = `${item.title}\n${item.path ?? ""}\n${item.text}`.toLowerCase()
  const found = terms.filter((term) => haystack.includes(term)).length
  return found / terms.length >= COVERED_TERM_SHARE
}

/** Indexes, in plan order, of the needs with no supporting item in the pack. */
export function uncoveredNeeds(
  needs: readonly CoverageNeed[],
  items: readonly Pick<RoutedItem, "entry_id" | "version_id" | "title" | "text" | "path">[],
): readonly number[] {
  const packed = new Set(items.map((item) => `${item.entry_id}\0${item.version_id}`))
  return needs.flatMap((need, index) => {
    if ([...need.hitVersions].some((key) => packed.has(key))) return []
    const terms = needTerms(need.query)
    return items.some((item) => itemCovers(item, terms)) ? [] : [index]
  })
}
