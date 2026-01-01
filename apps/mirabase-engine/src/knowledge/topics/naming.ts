import { createHash } from "node:crypto"

/**
 * Naming decisions of topics, pure functions.
 *
 * - `labelKeyOf`: the naming cache key, SHA-256 of the prompt version, model, language and the representatives'
 *   `fact@statement-hash`. A topic whose key is unchanged is not sent to the model again; a fact rewritten under the
 *   same id (a later distillation) changes the key.
 * - `keepsLabel`: whether a topic keeps its current generated label. It keeps it while every input of the label is
 *   still a member with the statement it was named from, and at least three of the current representatives are among
 *   those inputs. So a topic that grows or loses a few facts is not renamed on every run; one whose core changed is.
 * - `neutralTerm`: the deterministic replacement shown to a caller who cannot read every input of the generated text
 *   (§8.1 rule 3): the most common title word among the source files of the facts that caller can read. Computed on
 *   the read path from visible titles only.
 */

/** A naming input: a fact and the SHA-256 of its statement as stored. */
export type FactInput = { readonly factId: string; readonly textKey: string }

export function labelKeyOf(promptVersion: number, model: string | undefined, language: string | undefined, inputs: readonly FactInput[]): string {
  const parts = [...inputs].map((input) => `${input.factId}@${input.textKey}`).sort()
  return createHash("sha256")
    .update(JSON.stringify(["topic-label", promptVersion, model ?? "", language ?? "", parts]))
    .digest("hex")
}

export type CurrentLabel = {
  readonly labelSource: "model" | "owner" | null
  readonly labelLocked: boolean
  readonly labelKey: string | null
  readonly labelLanguage: string | null
  readonly derivedFrom: readonly string[]
}

/** Minimum overlap between the current representatives and the inputs of the current label to keep it. */
export const KEEP_LABEL_OVERLAP = 3

export function keepsLabel(
  current: CurrentLabel,
  representatives: readonly FactInput[],
  /** Current members: fact id -> statement hash. */
  textKeyOf: ReadonlyMap<string, string>,
  promptVersion: number,
  model: string | undefined,
): boolean {
  if (current.labelLocked || current.labelSource === "owner") return true
  if (current.labelSource !== "model" || current.labelKey === null || current.derivedFrom.length === 0) return false
  const inputs: FactInput[] = []
  for (const factId of current.derivedFrom) {
    const textKey = textKeyOf.get(factId)
    if (textKey === undefined) return false
    inputs.push({ factId, textKey })
  }
  // Same inputs with the same statements, prompt and model as when it was named.
  if (labelKeyOf(promptVersion, model, current.labelLanguage ?? undefined, inputs) !== current.labelKey) return false
  const named = new Set(current.derivedFrom)
  const overlap = representatives.filter((representative) => named.has(representative.factId)).length
  return overlap >= Math.min(KEEP_LABEL_OVERLAP, representatives.length, named.size)
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "this", "that", "notes", "note", "draft", "final", "copy", "new", "old",
  "doc", "docs", "file", "files", "page", "untitled", "readme", "index", "md", "txt", "pdf", "csv", "docx", "html", "json",
  "xlsx", "pptx", "v1", "v2", "v3", "about", "how", "what", "why", "use", "using", "our", "your",
])
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const LATIN_WORD = /\p{L}[\p{L}\p{N}]*/gu

function termsOf(title: string): string[] {
  const base = title.replace(/\.[A-Za-z0-9]{1,5}$/u, "")
  const terms = new Set<string>()
  for (const word of base.toLowerCase().replace(CJK_RUN, " ").match(LATIN_WORD) ?? []) {
    if (word.length >= 3 && !STOPWORDS.has(word) && !/^\d+$/u.test(word)) terms.add(word)
  }
  for (const run of base.match(CJK_RUN) ?? []) {
    const chars = [...run]
    for (let index = 0; index + 1 < chars.length; index += 1) terms.add(`${chars[index] as string}${chars[index + 1] as string}`)
  }
  return [...terms]
}

/**
 * The most common term among the titles (each title counts a term once), at least twice when there are two or more
 * titles; ties by length then code point order. Undefined when nothing qualifies.
 */
export function neutralTerm(titles: readonly string[]): string | undefined {
  const counts = new Map<string, number>()
  for (const title of titles) for (const term of termsOf(title)) counts.set(term, (counts.get(term) ?? 0) + 1)
  const minimum = titles.length >= 2 ? 2 : 1
  let best: [string, number] | undefined
  for (const [term, count] of counts) {
    if (count < minimum) continue
    if (best === undefined || count > best[1] || (count === best[1] && (term.length > best[0].length
      || (term.length === best[0].length && term < best[0])))) best = [term, count]
  }
  return best?.[0]
}

/** The neutral label text: `Topic · <term>`, or `Topic` when no term qualifies. */
export function neutralLabel(titles: readonly string[]): string {
  const term = neutralTerm(titles)
  return term === undefined ? "Topic" : `Topic · ${term}`
}
