import { isStopword } from "./stopwords.js"
import { replacePairedQuotes, type QuotePair } from "./paired-quotes.js"

// Dependency-free FTS segmentation: letter/number words as-is, CJK runs as bigrams. Both documents and queries go
// through the same normalization and the same run splitting, so Postgres FTS on the 'simple' config matches Chinese
// text without a native tokenizer.
//
// The document side adds one thing: a unigram for every CJK character. On the query side only a CJK character standing
// alone yields a unigram; longer runs yield bigrams only, because making every character an OR option would match the
// whole library. Document unigrams are appended after all other tokens, so bigram positions stay adjacent and phrase
// queries (`<->`) still work.

// `々〆〇` (U+3005–U+3007) are characters of CJK writing: they are included in CJK so they are not taken for letter words
// that split a CJK run.
const CJK = "々-〇㐀-䶿一-鿿豈-﫿぀-ヿ가-힯"
const CJK_RANGE = new RegExp(`[${CJK}]`)
// Non-CJK word characters: letters and digits of any script. CJK is tested first, so the bigram and unigram rules are
// unaffected.
const WORD_CHAR = /[\p{L}\p{N}_]/u
// Combining marks (Thai and Arabic vowel signs, for example) only attach to a preceding word; leading, isolated or
// post-CJK marks are separators and yield no token. Variation selectors (including U+FE0F and ideographic variation
// selectors) only choose a glyph and are dropped, so a character yields the same token with or without one.
const MARK = /\p{M}/u
const VARIATION_SELECTOR = /[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u
// Maximum code points per token; the rest is dropped (same on the document and query side). Scripts written without
// spaces, such as Thai, would otherwise form one word longer than PostgreSQL's 2047-byte lexeme limit.
const MAX_WORD_CODE_POINTS = 64

// Soft hyphen, zero-width space, word joiner, BOM: invisible typesetting characters, not word boundaries.
const INVISIBLE = /[\u00AD\u200B\u2060\uFEFF]/g
// Rejoins a CJK word split by a single line break (PDF/OCR line wrapping, hard breaks on web pages). A blank line is a
// paragraph boundary and is not joined.
const CJK_LINE_BREAK = new RegExp(`([${CJK}])[ \\t\\u3000]*(?:\\r\\n|\\r|\\n)[ \\t\\u3000]*(?=[${CJK}])`, "g")

// Quoted text is searched as a phrase. Only paired quotes count; a lone quote is an ordinary separator.
const QUOTES: readonly QuotePair[] = [['"', '"'], ["“", "”"], ["「", "」"]]

const MAX_QUERY_TOKENS = 32

function isCjk(char: string): boolean {
  return CJK_RANGE.test(char)
}

/**
 * Normalization before matching: NFKC (folds full-width Latin and digits and compatibility ideographs), removal of
 * invisible characters, and rejoining of CJK words split by a single line break. Applied to both documents and queries.
 */
export function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "").replace(CJK_LINE_BREAK, "$1")
}

type Segmented = { readonly tokens: string[]; readonly unigrams: string[] }

function segment(text: string): Segmented {
  const tokens: string[] = []
  const unigrams: string[] = []
  let word = ""
  let wordCodePoints = 0
  let cjkRun: string[] = []

  const flushWord = (): void => {
    if (word.length > 0) tokens.push(word.toLowerCase())
    word = ""
    wordCodePoints = 0
  }
  const flushCjk = (): void => {
    if (cjkRun.length === 1) tokens.push(cjkRun[0] ?? "")
    for (let index = 0; index + 1 < cjkRun.length; index += 1) {
      tokens.push(`${cjkRun[index]}${cjkRun[index + 1]}`)
    }
    if (cjkRun.length > 1) unigrams.push(...cjkRun)
    cjkRun = []
  }

  for (const char of normalizeForMatch(text)) {
    if (VARIATION_SELECTOR.test(char)) continue
    if (isCjk(char)) {
      flushWord()
      cjkRun.push(char)
    } else if (WORD_CHAR.test(char) || (word.length > 0 && MARK.test(char))) {
      flushCjk()
      if (wordCodePoints < MAX_WORD_CODE_POINTS) {
        word += char
        wordCodePoints += 1
      }
    } else {
      flushWord()
      flushCjk()
    }
  }
  flushWord()
  flushCjk()
  return { tokens, unigrams }
}

/**
 * Query-side tokens: alphanumeric words of any script and CJK bigrams; a CJK character standing alone yields a unigram.
 */
export function segmentForFts(text: string): string[] {
  return segment(text).tokens
}

/** Document-side tokens: all query-side tokens plus a unigram for every CJK character in multi-character runs. */
export function documentTokens(text: string): string[] {
  const { tokens, unigrams } = segment(text)
  return [...tokens, ...unigrams]
}

export function ftsDocument(text: string): string {
  return documentTokens(text).join(" ")
}

/**
 * The text that is indexed: the title accompanies every chunk.
 *
 * A chunk may never repeat the title, yet queries such as "the note about X" depend on it. `chunks.text` still stores
 * the verbatim text; this string is for indexing only.
 *
 * It is a shared function because it has two consumers: `stage-index.ts` computes `fts` and the embedding from it, and
 * `search-projection/materialize.ts` computes the projection's sparse vector. Separate copies would let the external
 * lexical channel silently lose title terms.
 */
export function chunkIndexText(title: string | null | undefined, chunkText: string): string {
  const trimmed = title?.trim() ?? ""
  return trimmed === "" ? chunkText : `${trimmed}\n${chunkText}`
}

/**
 * One lexical query.
 *
 * - `match`: the argument of `to_tsquery('simple', …)`. Quoted phrases must match (several phrases are ANDed); without
 *   phrases it is the OR of all terms. An empty string means nothing to search; callers must not pass it to
 *   `to_tsquery`.
 * - `terms`: deduplicated terms, at most 32, for ranking by the number of distinct terms matched. Each is a valid
 *   `to_tsquery` argument on its own.
 * - `phrased`: `match` is a conjunction of quoted phrases. Do not infer this from the text of `match`: a phrase clause
 *   with the legacy tokenization also contains ` | ` (`((café <-> crème) | (caf <-> cr <-> me))`), and a single
 *   unquoted term has no operator at all.
 */
export type LexicalQuery = {
  readonly match: string
  readonly terms: readonly string[]
  readonly phrased: boolean
}

function splitPhrases(text: string): { readonly phrases: readonly string[]; readonly rest: string } {
  const phrases: string[] = []
  const rest = replacePairedQuotes(text, QUOTES, true, ({ inner }) => {
    phrases.push(inner)
    return " "
  })
  return { phrases, rest }
}

// Compatibility with existing indexes.
//
// The word-character rules changed (letters and digits of any script, combining marks, the 64-code-point limit). On the
// document side the new rules apply only to text indexed afterwards; existing `chunks.fts` is recomputed by the
// engine's `retrieval-index-backfill`, a separate operator command, so old and new chunks can coexist for a long time.
// Old chunks store café as caf and index long words whole, which new query terms would never match.
//
// The query string therefore also carries the legacy form; either form may match. Only alphanumeric words get a legacy
// form: legacy forms of CJK text would add unigrams, which match the whole library in an OR. Legacy forms are not added
// to `terms`, so ranking is unchanged.
// This section can be removed once every deployment has finished the backfill.

const LEGACY_CJK_RANGE = /[㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/
const LEGACY_WORD_CHAR = /[a-zA-Z0-9_]/
/** PostgreSQL's limit for one lexeme, in bytes; under the legacy rules longer words were never indexed. */
const MAX_LEXEME_BYTES = 2047

/** The legacy query-side tokenization (ASCII word characters only, no length limit). */
function legacySegmentForFts(text: string): string[] {
  const tokens: string[] = []
  let ascii = ""
  let cjkRun: string[] = []
  const flushAscii = (): void => {
    if (ascii.length > 0) tokens.push(ascii.toLowerCase())
    ascii = ""
  }
  const flushCjk = (): void => {
    if (cjkRun.length === 1) tokens.push(cjkRun[0] ?? "")
    for (let index = 0; index + 1 < cjkRun.length; index += 1) tokens.push(`${cjkRun[index]}${cjkRun[index + 1]}`)
    cjkRun = []
  }
  for (const char of normalizeForMatch(text)) {
    if (LEGACY_WORD_CHAR.test(char)) {
      flushCjk()
      ascii += char
    } else if (LEGACY_CJK_RANGE.test(char)) {
      flushAscii()
      cjkRun.push(char)
    } else {
      flushAscii()
      flushCjk()
    }
  }
  flushAscii()
  flushCjk()
  return tokens.filter((token) => token.length <= MAX_LEXEME_BYTES)
}

function hasCjk(token: string): boolean {
  return [...token].some(isCjk)
}

function phraseClause(tokens: readonly string[]): string {
  return tokens.length === 1 ? tokens[0] ?? "" : `(${tokens.join(" <-> ")})`
}

function sameTokens(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((token, index) => token === right[index])
}

export type LexicalQueryOptions = {
  /**
   * Removes English stopwords, falling back to the original terms when all would be removed. Words inside quoted
   * phrases are kept. Off by default.
   */
  readonly dropStopwords?: boolean
}

type TokenFilter = (token: string) => boolean

const keepEveryToken: TokenFilter = () => true
const keepContentToken: TokenFilter = (token) => !isStopword(token)

function compileLexicalQuery(text: string, context: string | undefined, keep: TokenFilter): LexicalQuery {
  // NFKC first: a full-width quote (U+FF02) is only recognized after folding to ASCII.
  const { phrases, rest } = splitPhrases(text.normalize("NFKC"))
  const phraseTokens = phrases
    .map((phrase) => ({
      current: segmentForFts(phrase).slice(0, MAX_QUERY_TOKENS),
      legacy: legacySegmentForFts(phrase).slice(0, MAX_QUERY_TOKENS),
    }))
    .filter((tokens) => tokens.current.length > 0)
  const terms = [
    ...new Set([
      ...phraseTokens.flatMap((tokens) => tokens.current),
      ...segmentForFts(rest).filter(keep),
      ...segmentForFts(context ?? "").filter(keep),
    ]),
  ].slice(0, MAX_QUERY_TOKENS)
  if (phraseTokens.length > 0) {
    const clauses = phraseTokens.map(({ current, legacy }) =>
      legacy.length === 0 || sameTokens(current, legacy) || legacy.some(hasCjk)
        ? phraseClause(current)
        : `(${phraseClause(current)} | ${phraseClause(legacy)})`)
    return { match: clauses.join(" & "), terms, phrased: true }
  }
  const known = new Set(terms)
  const legacy = [...new Set([...legacySegmentForFts(rest), ...legacySegmentForFts(context ?? "")])]
    .filter((token) => !known.has(token) && !hasCjk(token) && keep(token))
    .slice(0, MAX_QUERY_TOKENS)
  return { match: [...terms, ...legacy].join(" | "), terms, phrased: false }
}

/**
 * `text` is the current question; the optional `context` is lower-priority supplementary text such as conversation
 * history.
 *
 * The 32-term budget is filled by priority: phrase terms, terms of the current question, then context, so long history
 * cannot crowd out the question. Quotes in context do not form phrases: they are not constraints of this turn.
 */
export function lexicalQuery(text: string, context?: string, options?: LexicalQueryOptions): LexicalQuery {
  if (options?.dropStopwords !== true) return compileLexicalQuery(text, context, keepEveryToken)
  const content = compileLexicalQuery(text, context, keepContentToken)
  return content.match === "" ? compileLexicalQuery(text, context, keepEveryToken) : content
}

export function ftsQuery(text: string, context?: string): string {
  return lexicalQuery(text, context).match
}

/** Literal matching for `LIKE`/`ILIKE`: `%`, `_` and the escape character itself are treated as ordinary characters. */
export function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, "\\$&")
}
