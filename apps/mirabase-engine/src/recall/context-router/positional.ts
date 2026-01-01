/**
 * Tasks that locate their answer by position in a document ("in chapter 2", "the second paragraph", "at the end of the
 * report", 「第二段」「小说开头」). Similarity cannot find such a passage: the words of the task name a place, and the
 * passage at that place usually contains none of them. So the place is resolved against the document's own structure
 * and the chunks there are nominated (`positionChunkCandidates` in `sources.ts`, wired in `route-context.ts`).
 *
 * Pure functions, no model: `positionalReference` reads the task, `resolvePosition` finds the range in the stored text
 * of one document. Both are conservative: a phrase that could mean something else ("第二段婚姻", "at the end of the
 * day", "part of the plan") is not a reference, and a reference whose unit the document does not have resolves to
 * nothing, in which case packing is unchanged.
 */

/** The structural unit a task names. `numbered` is not named by tasks: it is how a document may mark its sections. */
export type PositionUnit = "chapter" | "section" | "part" | "paragraph"

export type PositionalReference =
  | {
    readonly kind: "unit"
    readonly unit: PositionUnit
    /** 1-based, or `"last"`. */
    readonly ordinal: number | "last"
    /** The unit word as written in a Chinese task (章, 回, 节, 段, 部分 …), matched literally against heading lines. */
    readonly word?: string
    /** The task without the positional phrase: what is asked about that place. */
    readonly residual: string
  }
  | { readonly kind: "edge"; readonly edge: "start" | "end"; readonly residual: string }

/** A range of the stored text, in UTF-16 code units, and how it was found (fixed words, for `rules_fired`). */
export type ResolvedPosition = { readonly start: number; readonly end: number; readonly how: "heading" | "numbered" | "ordinal" | "edge" }

/**
 * Whether the document itself marks the place: a heading names or numbers it. A counted paragraph or an edge exists in
 * any document, so finding one says nothing about whether this is the document the task means.
 */
export function markedByDocument(position: ResolvedPosition): boolean {
  return position.how === "heading" || position.how === "numbered"
}

const ZH_DIGITS: Readonly<Record<string, number>> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

/** Chinese numerals up to 999 ("十二", "二十", "一百零三"), or digits (full-width included). `undefined` when unreadable. */
export function numeralOf(text: string): number | undefined {
  const value = text.normalize("NFKC").trim().toLowerCase()
  if (/^\d{1,3}$/u.test(value)) return Number(value)
  if (EN_NUMBERS.has(value)) return EN_NUMBERS.get(value)
  if (/^[ivx]{1,5}$/u.test(value)) return romanOf(value)
  if (!/^[零〇一二两三四五六七八九十百]{1,7}$/u.test(value)) return undefined
  let total = 0
  let current = 0
  let seen = false
  for (const char of value) {
    if (char === "百") { total += (seen ? current : 1) * 100; current = 0; seen = false }
    else if (char === "十") { total += (seen ? current : 1) * 10; current = 0; seen = false }
    else { current = ZH_DIGITS[char] ?? 0; seen = true }
  }
  return total + (seen ? current : 0)
}

function romanOf(text: string): number | undefined {
  const values: Readonly<Record<string, number>> = { i: 1, v: 5, x: 10 }
  let total = 0
  for (let at = 0; at < text.length; at += 1) {
    const value = values[text[at] ?? ""] ?? 0
    const next = values[text[at + 1] ?? ""] ?? 0
    total += value < next ? -value : value
  }
  // Only canonical numerals: "iiii" or "vx" are not numbers.
  return total > 0 && total <= 39 && toRoman(total) === text ? total : undefined
}

function toRoman(value: number): string {
  let rest = value
  let out = ""
  for (const [amount, symbol] of [[10, "x"], [9, "ix"], [5, "v"], [4, "iv"], [1, "i"]] as const) {
    while (rest >= amount) { out += symbol; rest -= amount }
  }
  return out
}

const EN_CARDINALS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"]
const EN_ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth", "twentieth"]
const EN_NUMBERS: ReadonlyMap<string, number> = new Map([...EN_CARDINALS, ...EN_ORDINALS].map((word, index) => [word, (index % 20) + 1]))

const ZH_UNITS: Readonly<Record<string, PositionUnit>> = {
  章: "chapter", 回: "chapter", 卷: "chapter", 幕: "chapter", 节: "section", 小节: "section", 部分: "part", 段: "paragraph", 自然段: "paragraph",
}
/**
 * What may not follow a Chinese unit word: with these the phrase counts something else (第二段婚姻, 第一节课, 第三回合,
 * 第一章程, 第二卷纸, 第一幕后).
 */
const ZH_NOT_AFTER: Readonly<Record<string, RegExp>> = {
  段: /^(?:婚姻|感情|恋|关系|时间|时期|路|距离|经历|旅|话|视频|录|代码|位|子|日子|岁月|历史|对话)/u,
  自然段: /^$/u,
  节: /^(?:课|目|点|日|奏|约|省|能|庆|气|车)/u,
  小节: /^$/u,
  回: /^(?:合|来|去|答|复|家|国|头|应)/u,
  章: /^(?:程|鱼|法)/u,
  卷: /^(?:子|纸|烟|发)/u,
  幕: /^(?:后|布|僚)/u,
  部分: /^$/u,
}
const ZH_NUMERAL = "[0-9０-９]{1,3}|[零〇一二两三四五六七八九十百]{1,7}"
const ZH_UNIT = new RegExp(`第\\s*(${ZH_NUMERAL})\\s*(自然段|小节|部分|章|回|卷|幕|节|段)`, "u")
const ZH_LAST_UNIT = /(?:最后一|末)(自然段|小节|部分|章|回|卷|幕|节|段)/u
/** A word for a document. An edge word (开头, 结尾) is a reference only next to one: 「项目的开头」 is not a place in a text. */
const ZH_DOCUMENT = "小说|文章|故事|文档|文件|本文|全文|文中|这本书|那本书|本书|书的|报告|手册|论文|材料|纪要|记录|邮件|信的|合同|文本|正文|全篇|课文|讲稿|稿子|帖子|博客|日记|笔记|说明书|章|篇"
const ZH_START = new RegExp(`(?:${ZH_DOCUMENT})(?:的|里|中|在)?\\s*(?:最)?(?:开头|开篇|开端|起首|一开始|文首|篇首)(?:部分|处|那里|的地方)?`, "u")
const ZH_END = new RegExp(`(?:${ZH_DOCUMENT})(?:的|里|中|在)?\\s*(?:最)?(?:结尾|末尾|文末|篇末|最后一段|最后部分|收尾)(?:部分|处|那里|的地方)?`, "u")
const ZH_WRITING = /(?:怎么|如何|怎样|帮我|替我|给我)[^，。？！,.?!]{0,6}?(?:写|撰写|起草|润色|改写)/u

const EN_UNIT = "chapter|section|part|paragraph"
const EN_NUMBER_WORD = `${EN_CARDINALS.join("|")}`
const EN_ORDINAL_WORD = `${EN_ORDINALS.join("|")}`
/** "chapter 4", "section three". */
const EN_UNIT_NUMBER = new RegExp(`\\b(${EN_UNIT})\\s+(?:(\\d{1,3})\\b|(${EN_NUMBER_WORD})\\b)`, "iu")
/** "Part IV": a Roman numeral only in capitals ("part i wrote" is not one). */
const EN_UNIT_ROMAN = /\b([Cc]hapter|[Ss]ection|[Pp]art|CHAPTER|SECTION|PART)\s+([IVX]{1,5})\b/u
/** "the second paragraph", "3rd chapter", "the last section". */
/**
 * What may follow "the second section": the end, punctuation, or a word that goes on about the place. A noun there
 * makes the unit word part of a name ("the first section chief", "the second part payment").
 */
const EN_AFTER_ORDINAL_UNIT = "(?=\\s*(?:$|[,.;:?!)]|(?:of|in|from|about|is|was|says?|said|states?|mentions?|describes?|covers?|talks?|discuss(?:es)?|explains?|where|which|that|and|or|do|does|did|what|who|whom|whose|how|why|when)\\b))"
const EN_ORDINAL_UNIT = new RegExp(`\\b(?:(${EN_ORDINAL_WORD})|(\\d{1,3})(?:st|nd|rd|th)|(last|final))\\s+(${EN_UNIT})\\b${EN_AFTER_ORDINAL_UNIT}`, "iu")
const EN_DOCUMENT = "story|document|doc|file|novel|book|article|report|handbook|manual|paper|letter|email|text|page|notes?|transcript|essay|guide|memo|contract|post|readme|chapter|section|minutes|spec|proposal|plan"
/** "at the beginning of the story", "near the end of the handbook". "At the end of the day/year" names no document. */
const EN_EDGE = new RegExp(`\\b(?:at|in|near|from|towards?)\\s+the\\s+(?:very\\s+)?(beginning|start|opening|end|ending|close)\\s+of\\s+(?:the|this|that|my|our)\\s+(?:[\\w'’.-]+\\s+){0,3}?(?:${EN_DOCUMENT})\\b`, "iu")
/** "how does the story begin/end", "the story's opening". */
const EN_EDGE_VERB = new RegExp(`\\b(?:the|this|that)\\s+(?:[\\w'’.-]+\\s+){0,2}?(?:${EN_DOCUMENT})\\s+(begins?|starts?|opens?|ends?|closes?|concludes?)\\b`, "iu")

function without(task: string, match: RegExpExecArray): string {
  const rest = `${task.slice(0, match.index)} ${task.slice(match.index + match[0].length)}`
  return rest.replace(/\s+/gu, " ")
    // "In [chapter 4] of the story" leaves "In of the story": the preposition that led to the place goes with it.
    .replace(/\b(?:in|at|from|on|within)\s+(?:the\s+)?(?=of\b|[,.?!]|$)/iu, "").replace(/^\s*of\s+/iu, "")
    .replace(/^[\s,，、:：;；.。]+/u, "").replace(/ ([,，.。?？!！])/gu, "$1").trim()
}

/**
 * The positional reference in a task, or `undefined`. The first reference wins; a task with two ("compare chapter 1
 * and chapter 2") is read as the first, and the other still reaches retrieval as words.
 */
export function positionalReference(task: string): PositionalReference | undefined {
  const text = task.normalize("NFKC")
  const zhLast = ZH_LAST_UNIT.exec(text)
  if (zhLast !== null) {
    const word = zhLast[1] ?? ""
    const unit = ZH_UNITS[word]
    const after = text.slice(zhLast.index + zhLast[0].length)
    if (unit !== undefined && !(ZH_NOT_AFTER[word]?.test(after) ?? false)) return { kind: "unit", unit, ordinal: "last", word, residual: without(text, zhLast) }
  }
  const zh = ZH_UNIT.exec(text)
  if (zh !== null) {
    const word = zh[2] ?? ""
    const unit = ZH_UNITS[word]
    const ordinal = numeralOf(zh[1] ?? "")
    const after = text.slice(zh.index + zh[0].length)
    if (unit !== undefined && ordinal !== undefined && ordinal >= 1 && !(ZH_NOT_AFTER[word]?.test(after) ?? false)) {
      return { kind: "unit", unit, ordinal, word, residual: without(text, zh) }
    }
  }
  // 「怎么写文章的开头」 asks how to write an opening, not what a document's opening says.
  const writing = ZH_WRITING.test(text)
  const zhStart = writing ? null : ZH_START.exec(text)
  const zhEnd = writing ? null : ZH_END.exec(text)
  if (zhStart !== null && (zhEnd === null || zhStart.index <= zhEnd.index)) return { kind: "edge", edge: "start", residual: without(text, zhStart) }
  if (zhEnd !== null) return { kind: "edge", edge: "end", residual: without(text, zhEnd) }
  const numbered = EN_UNIT_NUMBER.exec(text)
  const roman = numbered === null ? EN_UNIT_ROMAN.exec(text) : null
  const unitNumber = numbered ?? roman
  if (unitNumber !== null) {
    const ordinal = numeralOf(roman !== null ? (roman[2] ?? "").toLowerCase() : unitNumber[2] ?? unitNumber[3] ?? "")
    // "part of", "section in" never reach here (a number must follow); "paragraph 2" and "chapter 4" do.
    if (ordinal !== undefined && ordinal >= 1) {
      return { kind: "unit", unit: (unitNumber[1] ?? "").toLowerCase() as PositionUnit, ordinal, residual: without(text, unitNumber) }
    }
  }
  const ordinalUnit = EN_ORDINAL_UNIT.exec(text)
  if (ordinalUnit !== null) {
    const ordinal = ordinalUnit[3] !== undefined ? "last" as const : numeralOf(ordinalUnit[1] ?? ordinalUnit[2] ?? "")
    if (ordinal !== undefined && (ordinal === "last" || ordinal >= 1)) {
      return { kind: "unit", unit: (ordinalUnit[4] ?? "").toLowerCase() as PositionUnit, ordinal, residual: without(text, ordinalUnit) }
    }
  }
  const edge = EN_EDGE.exec(text)
  if (edge !== null) {
    return { kind: "edge", edge: /^(?:beginning|start|opening)$/iu.test(edge[1] ?? "") ? "start" : "end", residual: without(text, edge) }
  }
  const verb = EN_EDGE_VERB.exec(text)
  if (verb !== null) return { kind: "edge", edge: /^(?:begin|start|open)/iu.test(verb[1] ?? "") ? "start" : "end", residual: text.trim() }
  return undefined
}

/** How much of a document "the beginning" or "the end" is, in UTF-16 code units: about two chunks. */
export const EDGE_CHARS = 1_700
/** A heading line is short. Longer lines that start like a heading are sentences. */
const HEADING_MAX_CHARS = 80

type Line = { readonly start: number; readonly end: number; readonly text: string }

function linesOf(content: string): readonly Line[] {
  const lines: Line[] = []
  let start = 0
  while (start <= content.length) {
    const next = content.indexOf("\n", start)
    const end = next < 0 ? content.length : next
    lines.push({ start, end, text: content.slice(start, end) })
    if (next < 0) break
    start = next + 1
  }
  return lines
}

type Heading = { readonly line: Line; readonly ordinal: number; readonly level: number }

const AFTER_HEADING_WORD = "(?:$|[\\s:：、.．—–\\-|·])"

/** Heading lines that name the unit themselves: 「第二段」, 「第三章 归来」, "Chapter 4", "## Section 2: Storage". */
function namedHeadings(lines: readonly Line[], reference: Extract<PositionalReference, { kind: "unit" }>): readonly Heading[] {
  const pattern = reference.word !== undefined
    ? new RegExp(`^(?:(#{1,6})\\s*)?第\\s*(${ZH_NUMERAL})\\s*${reference.word}${AFTER_HEADING_WORD}`, "u")
    : new RegExp(`^(?:(#{1,6})\\s*)?${reference.unit}\\s+(\\d{1,3}|${EN_NUMBER_WORD}|[ivx]{1,5})\\b${AFTER_HEADING_WORD}`, "iu")
  return lines.flatMap((line) => {
    const text = line.text.trim()
    if (text.length > HEADING_MAX_CHARS) return []
    const match = pattern.exec(text.normalize("NFKC"))
    const ordinal = match === null ? undefined : numeralOf(match[2] ?? "")
    return match === null || ordinal === undefined ? [] : [{ line, ordinal, level: match[1]?.length ?? 0 }]
  })
}

/**
 * Heading lines that carry only a number: Markdown headings "## 3. Cold storage", or short unpunctuated lines
 * "3. Cold storage", 「三、冷库」. Used for chapters, sections and parts when no heading names the unit. A numbered list
 * item is a sentence or sits among other items; to stay out of lists, plain numbered lines count only when a blank
 * line (or the start of the text) precedes them, and Markdown headings always count.
 */
function numberedHeadings(lines: readonly Line[]): readonly Heading[] {
  const markdown = /^\s*(#{1,6})\s*(\d{1,3})[.)、．]?\s+\S/u
  const plain = /^\s*(\d{1,3}|[一二三四五六七八九十]{1,3})[.、．]\s*\S/u
  const closed = /[。！？.!?…;；,，]\s*$/u
  const found = lines.flatMap((line, index): Heading[] => {
    const text = line.text.normalize("NFKC")
    if (text.trim().length > HEADING_MAX_CHARS) return []
    const hashed = markdown.exec(text)
    if (hashed !== null) return [{ line, ordinal: Number(hashed[2]), level: hashed[1]?.length ?? 1 }]
    const bare = plain.exec(text)
    const ordinal = bare === null ? undefined : numeralOf(bare[1] ?? "")
    if (bare === null || ordinal === undefined || closed.test(text)) return []
    if (index > 0 && (lines[index - 1]?.text.trim() ?? "") !== "") return []
    return [{ line, ordinal, level: 0 }]
  })
  // Markdown and plain numbering are not mixed: the form with more headings is the document's.
  const hashes = found.filter((heading) => heading.level > 0)
  return hashes.length >= found.length - hashes.length ? hashes : found.filter((heading) => heading.level === 0)
}

/** The section a heading opens: up to the next heading of its family at the same or a shallower level. */
function sectionOf(headings: readonly Heading[], ordinal: number | "last", length: number): { readonly start: number; readonly end: number } | undefined {
  const spans = headings.map((heading, index) => {
    const next = headings.slice(index + 1).find((other) => other.level <= heading.level)
    return { heading, start: heading.line.start, end: next?.line.start ?? length }
  })
  if (ordinal === "last") {
    const last = spans.at(-1)
    return last === undefined ? undefined : { start: last.start, end: last.end }
  }
  // A table of contents repeats the headings in consecutive lines; the real one has the body, so the longest wins.
  const matching = spans.filter((span) => span.heading.ordinal === ordinal).toSorted((left, right) => (right.end - right.start) - (left.end - left.start))
  const best = matching[0]
  return best === undefined ? undefined : { start: best.start, end: best.end }
}

/** A line that is a heading rather than a paragraph: Markdown `#`, or short and not closed like a sentence. */
function headingLike(text: string): boolean {
  const trimmed = text.trim()
  if (/^#{1,6}\s/u.test(trimmed)) return true
  return trimmed.length <= 60 && !trimmed.includes("\n") && !/[。！？.!?…:：;；,，”"’'）)]$/u.test(trimmed)
}

/** A line longer than this was not wrapped by hand: in such a text every line is a paragraph of its own. */
const UNWRAPPED_LINE_CHARS = 160

/**
 * Paragraphs of the body, headings left out: blocks between blank lines when the text is hard-wrapped (blank lines and
 * no long line); otherwise each line. Prose is often stored one paragraph per line with blank lines only between
 * chapters, and there a block between blank lines is a whole chapter.
 */
function paragraphsOf(content: string): readonly { readonly start: number; readonly end: number }[] {
  const blocks: { start: number; end: number }[] = []
  const wrapped = /\n[ \t　]*\n/u.test(content) && !content.split("\n").some((line) => line.length > UNWRAPPED_LINE_CHARS)
  const separator = wrapped ? /\n[ \t　]*\n\s*/gu : /\n\s*/gu
  let start = 0
  for (const match of content.matchAll(separator)) {
    blocks.push({ start, end: match.index })
    start = match.index + match[0].length
  }
  blocks.push({ start, end: content.length })
  return blocks.filter((block) => content.slice(block.start, block.end).trim() !== "" && !headingLike(content.slice(block.start, block.end)))
}

/**
 * Where a reference points in one document's stored text. Order: a heading that names the unit (「第二段」, "Chapter
 * 4"); for chapters, sections and parts, a numbered heading ("## 3. Cold storage"); for paragraphs, the n-th paragraph
 * of the body. A chapter the document has no heading for resolves to nothing. `start`/`end` edges are the first or last
 * `EDGE_CHARS` of the text.
 */
export function resolvePosition(content: string, reference: PositionalReference): ResolvedPosition | undefined {
  if (content.trim() === "") return undefined
  if (reference.kind === "edge") {
    return reference.edge === "start"
      ? { start: 0, end: Math.min(content.length, EDGE_CHARS), how: "edge" }
      : { start: Math.max(0, content.length - EDGE_CHARS), end: content.length, how: "edge" }
  }
  const lines = linesOf(content)
  const named = sectionOf(namedHeadings(lines, reference), reference.ordinal, content.length)
  if (named !== undefined) return { ...named, how: "heading" }
  if (reference.unit === "paragraph") {
    const paragraphs = paragraphsOf(content)
    const paragraph = reference.ordinal === "last" ? paragraphs.at(-1) : paragraphs[reference.ordinal - 1]
    return paragraph === undefined ? undefined : { ...paragraph, how: "ordinal" }
  }
  const numbered = sectionOf(numberedHeadings(lines), reference.ordinal, content.length)
  return numbered === undefined ? undefined : { ...numbered, how: "numbered" }
}

const PLACE_FILLER = new RegExp(`${ZH_DOCUMENT}|\\b(?:${EN_DOCUMENT}|in|of|the|this|that|at|from|a|an)\\b|[\\p{P}\\p{Z}\\s的在里中]`, "giu")

/**
 * Whether a clause only names a place ("小说第二段", "In chapter 4 of the story"): it has a positional reference and
 * nothing else to search for. Retrieving such a clause on its own finds every document that has a second chapter.
 */
export function namesOnlyAPlace(clause: string): boolean {
  const reference = positionalReference(clause)
  return reference !== undefined && reference.residual.replace(PLACE_FILLER, "").length < 2
}
