/**
 * Keywords of a user directive ("forget X", "do not bring up X"). Distillation stores 1–3 keywords in the claim's
 * `predicate.object`, separated by `|` or commas; the first is the name or noun that identifies the target. Shared by
 * the read path (`recall/directive-masking.ts`, which masks sentences) and the write path
 * (`consolidation/directive-retirement.ts`, which retires memories), so both cover the same things.
 *
 * A keyword covers a text only where it stands as a word (`keywordOccursIn`), never inside another word: `PIN` does not
 * cover "shopping" or "opinion", `Tom` does not cover "tomorrow". Words of space-separated scripts need a boundary on
 * both sides and may carry a regular English ending ("salary" covers "salaries", "shop" covers "shopping"). A Chinese or
 * Japanese keyword of two characters must start and end on word boundaries of the segmented text (`小明` covers
 * "王小明昨天去了北京" but not "我不小明白"); three or more characters are specific enough to match as a phrase.
 */

/** NFKC and lower case: the form both sides compare in. */
export function normalizedForDirectives(text: string): string {
  return text.normalize("NFKC").toLowerCase()
}

/** Scripts written without spaces between words: their keywords follow the segmenter, not letter boundaries. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
/** A character that continues a word of a space-separated script. */
const WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u
/** Shortest usable keyword: a short Latin keyword ("al", "it") stands for too many unrelated words. */
const MIN_SPACED_LENGTH = 3
const MIN_UNSPACED_LENGTH = 2
/** From this length a Chinese or Japanese keyword matches as a phrase without consulting the segmenter. */
const UNSPACED_PHRASE_LENGTH = 3

function unspaced(word: string): boolean {
  return UNSPACED.test(word)
}

function usable(word: string): boolean {
  const length = [...word].length
  return unspaced(word) ? length >= MIN_UNSPACED_LENGTH : length >= MIN_SPACED_LENGTH && WORD_CHAR.test(word)
}

/**
 * The keywords in the model's order. The first is kept as the model gave it (it identifies the target); a later keyword
 * that repeats or contains an earlier one adds nothing and is dropped. Keywords too short to be specific are ignored.
 */
export function directiveKeywords(raw: string | null | undefined): readonly string[] {
  if (raw === null || raw === undefined) return []
  const kept: string[] = []
  for (const word of raw.split(/[|,，、]/u).map((part) => normalizedForDirectives(part.trim()))) {
    if (!usable(word) || kept.some((earlier) => word.includes(earlier))) continue
    kept.push(word)
    if (kept.length === 3) break
  }
  return kept
}

/** Regular English endings a keyword may carry where it occurs ("salary" → "salaries", "move" → "moving"). */
function endingsOf(keyword: string): readonly string[] {
  const last = keyword.at(-1) ?? ""
  const endings = ["", "s", "es", "ed", "ing", "er", "ers"]
  if (last === "e") endings.push("d", "r", "rs")
  return endings
}

/** Forms of the keyword whose stem drops or changes its last letter ("salary" → "salari", "move" → "mov"). */
function stemsOf(keyword: string): readonly { readonly stem: string; readonly endings: readonly string[] }[] {
  const stems: { stem: string; endings: readonly string[] }[] = [{ stem: keyword, endings: endingsOf(keyword) }]
  const last = keyword.at(-1) ?? ""
  const before = keyword.at(-2) ?? ""
  if (last === "y" && !/[aeiou]/u.test(before)) stems.push({ stem: keyword.slice(0, -1), endings: ["ies", "ied"] })
  if (last === "e") stems.push({ stem: keyword.slice(0, -1), endings: ["ing"] })
  if (/[bdgklmnprt]/u.test(last) && /[aeiou]/u.test(before)) stems.push({ stem: keyword + last, endings: ["ing", "ed", "er", "ers"] })
  return stems
}

/**
 * The part of a keyword that every text it covers contains, for narrowing rows in SQL before `keywordOccursIn` decides
 * ("salary" → "salar", which "salaries" contains).
 */
export function keywordNeedle(keyword: string): string {
  if (unspaced(keyword)) return keyword
  return stemsOf(keyword).reduce((shortest, { stem }) => (stem.length < shortest.length && keyword.startsWith(stem) ? stem : shortest), keyword)
}

/** The character that ends just before `index` (a whole code point). */
function charBefore(text: string, index: number): string {
  const code = text.charCodeAt(index - 1)
  return code >= 0xdc00 && code <= 0xdfff && index >= 2 ? String.fromCodePoint(text.codePointAt(index - 2) ?? code) : String.fromCharCode(code)
}

/** A keyword of a space-separated script starts or ends here: the neighbour is not part of the same word. */
function boundary(char: string | undefined): boolean {
  return char === undefined || !WORD_CHAR.test(char) || UNSPACED.test(char)
}

function boundaryBefore(text: string, index: number): boolean {
  return boundary(index === 0 ? undefined : charBefore(text, index))
}

function boundaryAt(text: string, index: number): boolean {
  return boundary(index >= text.length ? undefined : String.fromCodePoint(text.codePointAt(index) ?? 0))
}

function spacedOccursIn(text: string, keyword: string): boolean {
  for (const { stem, endings } of stemsOf(keyword)) {
    let from = 0
    for (;;) {
      const at = text.indexOf(stem, from)
      if (at < 0) break
      from = at + 1
      if (!boundaryBefore(text, at)) continue
      const after = at + stem.length
      if (endings.some((ending) => text.startsWith(ending, after) && boundaryAt(text, after + ending.length))) return true
    }
  }
  return false
}

const segmenters = new Map<string, Intl.Segmenter>()

function wordBoundaries(text: string): ReadonlySet<number> {
  const locale = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text) ? "ja" : "zh"
  let segmenter = segmenters.get(locale)
  if (segmenter === undefined) {
    segmenter = new Intl.Segmenter(locale, { granularity: "word" })
    segmenters.set(locale, segmenter)
  }
  const boundaries = new Set<number>([text.length])
  for (const { index } of segmenter.segment(text)) boundaries.add(index)
  return boundaries
}

function unspacedOccursIn(text: string, keyword: string): boolean {
  if (!text.includes(keyword)) return false
  if ([...keyword].length >= UNSPACED_PHRASE_LENGTH) return true
  const boundaries = wordBoundaries(text)
  for (let at = text.indexOf(keyword); at >= 0; at = text.indexOf(keyword, at + 1)) {
    if (boundaries.has(at) && boundaries.has(at + keyword.length)) return true
  }
  return false
}

/**
 * Whether a normalized text (`normalizedForDirectives`) contains the keyword as a word (see the module comment). The
 * one test both the read path and the write path apply.
 */
export function keywordOccursIn(normalizedText: string, keyword: string): boolean {
  if (keyword === "") return false
  return unspaced(keyword) ? unspacedOccursIn(normalizedText, keyword) : spacedOccursIn(normalizedText, keyword)
}

/**
 * Whether `text` contains, as a word, the first (identifying) keyword of any of these forget requests: the test the read
 * path applies to each sentence of evidence (`recall/directive-masking.ts`), here for a short text judged whole, such
 * as a topic's generated name or description.
 */
export function coveredByRequests(text: string, requests: readonly { readonly keywords: readonly string[] }[]): boolean {
  if (requests.length === 0 || text.trim() === "") return false
  const normalized = normalizedForDirectives(text)
  return requests.some((request) => {
    const primary = request.keywords[0]
    return primary !== undefined && keywordOccursIn(normalized, primary)
  })
}

/** Head of a message line in a stored transcript (`conversations/transcript.ts`): a UTC stamp, or the unknown-time mark. */
const TURN_STAMP = /^\[(?:(\d{4})-(\d{2})-(\d{2}) \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) (\d{2}):(\d{2})|message time unknown)\] /gmu

/**
 * When the message holding position `index` of a stored conversation transcript was sent (ms, UTC): the last message
 * stamp at or before it. Undefined when no stamp precedes it (not a transcript) or that message has no time.
 */
export function transcriptTimeAt(content: string, index: number): number | undefined {
  let found: RegExpExecArray | undefined
  TURN_STAMP.lastIndex = 0
  for (let match = TURN_STAMP.exec(content); match !== null && match.index <= index; match = TURN_STAMP.exec(content)) found = match
  if (found?.[1] === undefined) return undefined
  const [, y, mo, d, h, mi] = found
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi))
}

/**
 * When the request was made (ms), from the stored time text. A date without a time of day (the model gave only the day)
 * is read as the end of that day: the request is often in the same batch as what it points at, later the same day.
 */
export function directiveTime(saidAt: string): number {
  const parsed = Date.parse(saidAt)
  return Number.isNaN(parsed) || parsed % 86_400_000 !== 0 ? parsed : parsed + 86_400_000 - 1
}
