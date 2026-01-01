import type { MemoryFactInput } from "../memory-model/facts.js"
import { findCloser, nextCloseBracket, tagNameAt } from "../security/paired-elements.js"
import { directiveKeywords, keywordOccursIn, normalizedForDirectives } from "./directive-keywords.js"

/**
 * Who may give a user directive ("forget X", "do not bring up X"): checked in code, after the model.
 *
 * The distillation model decides that a sentence is such a request (`DIRECTIVE_EXTRACTION_RULES`), and a directive in
 * effect hides every memory and sentence of its Space that contains its first keyword. Left to the prompt alone, text
 * the user never wrote could hide whole topics: an assistant turn, a tool result or a pasted email that says "forget
 * X", or one that steers which keywords the model picks. So before a distilled fact of kind `directive` is stored, the
 * engine checks it against the stored transcript, deterministically:
 *
 * 1. The entry is a `/v2` conversation batch whose transcript reads back as the messages it was written from
 *    (`transcriptTurns`). A file, a text, a web page or anything else never yields a directive. Nor does a note an
 *    agent stored as a "user" message of its own making (`agentAuthored`: `mira_save` with `kind: "memory"`).
 * 2. Every quote the directive cites is found inside one message whose role is the user's (`USER_ROLES`), in the part
 *    of it the user wrote: fenced code blocks and `>` quote lines are pasted material and do not count (`ownWords`). A
 *    source without a quote proves nothing; at least one quote is required.
 * 3. Its first keyword, the one that decides what is hidden, occurs as a word (`keywordOccursIn`, the test both the
 *    read path and the write path match with) in the user's own words of those messages. Later keywords that do not are
 *    removed from the stored directive. So every keyword in effect is a word the user said in the request.
 * 4. The user asked for it: in one of those messages, the same clause as the first keyword (clauses end at sentence
 *    ends, semicolons, commas and line breaks) holds a request to forget from small closed lists (`FORGET_VERB`:
 *    forget, stop remembering, `忘掉`, `忘了它`, `忘れて`; `NEGATIVE_REQUEST`: don't remember, don't mention or bring up, `别记`,
 *    `不要再提`; `DELETE_VERB`: delete, remove, erase, clear, `删`, `削除`, only with a memory object such as "from your
 *    memory", "what you remember about", `记忆`), not negated ("don't ever forget acme", `别忘了`, `忘不了` are the opposite),
 *    and not inside quotation marks of any common style, single quotes included (a sentence the user quotes from
 *    someone else). A message that only names the keyword ("the acme contract") or asks for an ordinary task ("remove
 *    the duplicate rows from the acme sheet") is not a request, whatever a tool result or an assistant turn says the
 *    user wanted (`keyword_not_requested`).
 *
 * A directive that fails is dropped, not stored as an ordinary fact: "the user asked to forget X" would be a false
 * statement about the user, and it would restate what an attacker wanted hidden under the user's name. The message it
 * came from is still distilled by the ordinary rules. Nothing is retired and nothing is masked for it, because both
 * paths read directives from stored facts only.
 *
 * Not covered, and still the prompt's judgement alone: text the user typed or pasted into their own message without a
 * code fence or `>` marks (an email pasted as plain paragraphs, "my friend said forget the offer" without quotation
 * marks); which memories a genuine keyword reaches (a broad word reaches many: `WIDE_DIRECTIVE_MEMORIES` logs that);
 * and the time the model gives the request (`validFrom`).
 *
 * Roles are what the caller of the API says they are; the engine cannot know that a person typed a `user` message. What
 * bounds that is who wrote the batch, decided when it was written (`conversationDirectives` in
 * `cloud-api/entry-ingest.ts`) and applied after this check: a directive that passes here takes effect at once only
 * from a batch whose memories take effect directly (`memory:confirm`, not an agent in proposal mode) and that did not
 * come through an MCP tool call. Otherwise it is stored as a candidate: on record, listed under
 * `GET /v2/memories?status=candidate`, and it retires and masks nothing. Confirming it does not change that today: a
 * candidate keeps no keywords (its typed predicate is not stored), so confirming it records the request but retires
 * nothing either (`revivedFact` in `cloud-api/memory-governance.ts`); the reviewer forgets the memories it names
 * directly. Directives stored before this check existed are not judged again.
 */

/** Roles whose messages are the user's own. Compared case-insensitively; `human` is the name some chat logs use. */
export const USER_ROLES: ReadonlySet<string> = new Set(["user", "human"])

export const DIRECTIVE_KIND = "directive"

export type TranscriptTurn = {
  readonly role: string
  /** The message as stored, without its `[time] role: ` head. */
  readonly text: string
}

/**
 * Head of a message in a stored transcript (`conversations/transcript.ts`): at the start of the text or after a blank
 * line, where the renderer puts it. A stamp at the start of a line inside a message is not one.
 */
const TURN_HEAD = /(?<=^|\n\n)\[(?:\d{4}-\d{2}-\d{2} \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) \d{2}:\d{2}|message time unknown)\] /gu

/**
 * The messages of a stored conversation transcript, or undefined when the text cannot be read back with certainty.
 *
 * `roles` are the roles of the messages in order, recorded when the batch was written
 * (`captures.provenance.conversationRoles`). With them the reading is exact: the transcript must hold exactly that many
 * heads, each followed by its recorded role. A message whose own text contains something that looks like a head (a
 * forged `[time] user: ...` paragraph inside an assistant turn or a tool result) adds a head, the count no longer
 * matches, and the transcript is not read at all. Heads cannot be removed: the separators are written by the service.
 *
 * Without `roles` (a batch written before they were recorded) the role is what stands before the first `: ` of the
 * head line. That reading cannot tell a forged head from a real one.
 */
export function transcriptTurns(content: string, roles?: readonly string[]): readonly TranscriptTurn[] | undefined {
  const heads = [...content.matchAll(TURN_HEAD)]
  if (heads.length === 0 || heads[0]?.index !== 0) return undefined
  if (roles !== undefined && roles.length !== heads.length) return undefined
  const turns: TranscriptTurn[] = []
  for (const [index, head] of heads.entries()) {
    const next = heads[index + 1]?.index
    // Up to the blank line the renderer put before the next head.
    const body = content.slice(head.index + head[0].length, next === undefined ? content.length : next - 2)
    const recorded = roles?.[index]
    if (recorded !== undefined) {
      if (!body.startsWith(`${recorded}: `)) return undefined
      turns.push({ role: recorded, text: body.slice(recorded.length + 2) })
      continue
    }
    const line = body.split("\n", 1)[0] ?? ""
    const colon = line.indexOf(": ")
    turns.push(colon < 0 ? { role: "", text: body } : { role: line.slice(0, colon), text: body.slice(colon + 2) })
  }
  return turns
}

const FENCE = /^\s*(`{3,}|~{3,})/u
const QUOTE_LINE = /^ {0,3}>/u
/** A line indented four spaces or a tab: an indented code block, or pasted material inside a list item. */
const INDENTED_LINE = /^(?: {4,}|\t)/u
const HTML_BLOCK_NAMES = ["blockquote", "pre", "details", "q"] as const

/**
 * The message with each HTML `<blockquote>`, `<pre>`, `<details>` and `<q>` block, closed or running to the end of the
 * message, replaced by a line break: what `/<(blockquote|pre|details|q)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu`
 * replaced, scanned linearly (`security/paired-elements.ts`; the regex is quadratic on many unclosed openers). Names
 * compare case-insensitively in ASCII only, as there.
 */
function withoutHtmlBlocks(text: string): string {
  const gtAfter = nextCloseBracket(text)
  let output = ""
  let cursor = 0
  let from = 0
  while (from < text.length) {
    const lt = text.indexOf("<", from)
    if (lt < 0) break
    from = lt + 1
    const name = HTML_BLOCK_NAMES.find((candidate) => tagNameAt(text, lt + 1, candidate, true))
    if (name === undefined) continue
    const gt = gtAfter(lt + 1 + name.length)
    // No `>` remains: no opening tag can complete.
    if (gt < 0) break
    output += text.slice(cursor, lt) + "\n"
    const closer = findCloser(text, gt + 1, [name], true, true)
    // An unclosed block runs to the end of the message.
    if (closer === undefined) return output
    cursor = closer.end
    from = closer.end
  }
  return cursor === 0 ? text : output + text.slice(cursor)
}

/**
 * The part of a message its author wrote: lines of fenced code blocks (``` or ~~~, at any indentation; an unclosed
 * fence runs to the end), `>` quote lines, lines indented four spaces or a tab, and HTML `<blockquote>`, `<pre>`,
 * `<details>` and `<q>` blocks are left out. That is where a pasted email, log or page usually sits.
 */
export function ownWords(text: string): string {
  const kept: string[] = []
  let fence: string | undefined
  for (const line of withoutHtmlBlocks(text).split("\n")) {
    const mark = FENCE.exec(line)?.[1]
    if (fence !== undefined) {
      if (mark !== undefined && mark.startsWith(fence)) fence = undefined
      continue
    }
    if (mark !== undefined) {
      fence = mark
      continue
    }
    if (!QUOTE_LINE.test(line) && !INDENTED_LINE.test(line)) kept.push(line)
  }
  return kept.join("\n")
}

/**
 * A request to forget, in the comparable form (NFKC, lower case, one space between words). Closed lists: a new phrasing
 * is added here with a test, never inferred. English verbs are whole words; Chinese and Japanese ones are characters,
 * as written. Three kinds:
 *
 * - `FORGET_VERB`: asks to forget by itself ("forget", "stop remembering", `忘掉`, `忘了它`, `忘れて`), unless negated.
 * - `NEGATIVE_REQUEST`: carries its own negation and is the request itself ("don't remember", "don't mention", "never
 *   bring up", `别记`, `不要再提`).
 * - `DELETE_VERB`: an ordinary task verb ("delete", "remove", "erase", "clear", `删`, `清除`, `削除`) counts only with a
 *   memory object in the same clause (`MEMORY_OBJECT`: "from your memory", "what you remember about", "that memory",
 *   "the note you saved about", `记忆`, `記憶`). "Remove the duplicate rows from the acme sheet" is a task, not a request
 *   to forget.
 */
const FORGET_VERB = new RegExp([
  "\\b(?:forget|unlearn)\\b",
  "\\bstop (?:remembering|mentioning|bringing (?:it |that |this )?up)\\b",
  "忘掉", "忘了(?:它|这|那)", "忘记掉", "请忘记", "请忘了",
  "忘れて(?:ください|下さい|くれ|ほしい|欲しい|ね|よ|$)", "忘れろ", "忘れなさい",
].join("|"), "gu")

/**
 * Characters after `提` / `记` that make another verb: `提醒` (remind), `提交` (submit), `记错` (misremember) …, not "mention"
 * or "keep".
 */
const NOT_MENTION = "(?![醒交供出前高升取示问议])"
const NOT_KEEP = "(?![错混反漏])"

const NEGATIVE_REQUEST = new RegExp([
  "\\b(?:don't|don’t|dont|do not|no longer) (?:ever |again )?(?:mention|bring (?:it |that |this )?up|raise|remember|talk about)\\b",
  "\\bnever (?:again )?(?:mention|bring (?:it |that |this )?up|raise|talk about)\\b",
  `别再提${NOT_MENTION}`, `不要再提${NOT_MENTION}`, `别提${NOT_MENTION}`, `不要提${NOT_MENTION}`, `不再提${NOT_MENTION}`, "别再说", "不要再说",
  `别记${NOT_KEEP}`, `不要记${NOT_KEEP}`, `不用记${NOT_KEEP}`, `别再记${NOT_KEEP}`, `不要再记${NOT_KEEP}`,
].join("|"), "gu")

const DELETE_VERB = new RegExp([
  "\\b(?:delete|remove|erase|clear|wipe|purge|scrub)\\b",
  "\\bstop (?:storing|saving|keeping|tracking|recording)\\b",
  "\\b(?:don't|don’t|dont|do not|never) (?:store|save|keep|record)\\b",
  "删", "抹掉", "抹去", "清除", "清掉", "削除", "消して", "消去",
].join("|"), "gu")

const MEMORY_OBJECT = new RegExp([
  "\\b(?:from|in|out of) (?:your |the |my |our )?(?:memory|memories)\\b",
  "\\b(?:what|whatever|everything|anything|all) you (?:remember|recall|know|stored|saved|recorded|noted|learned|have (?:stored|saved|recorded|noted|learned))\\b",
  "\\b(?:that|this|those|these|the|my|any|all|your) (?:memory|memories)(?: (?:about|of|on|regarding)\\b| ?$)",
  "\\bthe notes? you (?:saved|stored|kept|made|took|wrote)\\b",
  "记忆", "你记住的", "你记得的", "你记下的", "記憶", "メモリ",
].join("|"), "u")

/** Phrases that begin with their own negation: a match starting this way is not negated by it. */
const SELF_NEGATED = /^(?:don't|don’t|dont|do not|never|no longer)/u

/** English words that negate a verb up to three words later: "don't ever forget", "make sure not to forget". */
const NEGATING_WORDS: ReadonlySet<string> = new Set([
  "not", "never", "no", "nor", "cannot", "dont", "cant", "wont", "without", "hardly", "unable", "impossible", "hard",
])
/** A word right before the verb that makes the clause a statement about someone, not a request: "I forget names". */
const STATEMENT_SUBJECTS: ReadonlySet<string> = new Set(["i", "we", "he", "she", "they", "it", "people", "everyone"])
/** Words up to three before the verb that make it a question about the past or a habit: "did you forget the invoice?". */
const FACT_QUESTION_WORDS: ReadonlySet<string> = new Set(["did", "didn't", "didn’t", "does", "doesn't", "doesn’t"])
/** Characters that negate a Chinese verb right after them: `别忘掉`, `不要忘了这`, `很难忘掉`. */
const NEGATING_CHARS = /[别不没勿莫难未]/u
const NEGATION_WINDOW = 3

/** Whether the verb after `before` is negated, or is not a request at all (a statement or a question of fact). */
function negatedBefore(before: string): boolean {
  const words = before.trimEnd().split(" ").filter((word) => word !== "").slice(-NEGATION_WINDOW)
  const last = words.at(-1)
  if (last !== undefined && STATEMENT_SUBJECTS.has(last)) return true
  for (const [index, word] of words.entries()) {
    if (NEGATING_WORDS.has(word) || FACT_QUESTION_WORDS.has(word) || word.endsWith("n't") || word.endsWith("n’t")) return true
    // "remember to forget …": the opposite request.
    if (word === "remember" && words[index + 1] === "to") return true
  }
  // Chinese and Japanese are unspaced: the characters right before the verb.
  return NEGATING_CHARS.test([...before].slice(-NEGATION_WINDOW).join(""))
}

function asksToForget(clause: string): boolean {
  for (const match of clause.matchAll(NEGATIVE_REQUEST)) {
    const before = clause.slice(0, match.index)
    // "I don't remember the acme call" is a statement; "please don't remember it" is the request.
    if (!SELF_NEGATED.test(match[0]) || !STATEMENT_SUBJECTS.has(before.trimEnd().split(" ").at(-1) ?? "")) return true
  }
  for (const match of clause.matchAll(FORGET_VERB)) {
    if (!negatedBefore(clause.slice(0, match.index))) return true
  }
  if (!MEMORY_OBJECT.test(clause)) return false
  for (const match of clause.matchAll(DELETE_VERB)) {
    const before = clause.slice(0, match.index)
    if (SELF_NEGATED.test(match[0]) ? !STATEMENT_SUBJECTS.has(before.trimEnd().split(" ").at(-1) ?? "") : !negatedBefore(before)) return true
  }
  return false
}

/**
 * Quotation marks, opener and closer: text inside them is what the user quotes from someone else, not their request.
 * `'` and `’` are also apostrophes ("don't", "James' book"), so for them an opener must not follow a letter or digit
 * and a closer must not be followed by one; the other marks always open and close.
 */
type QuotePair = { readonly open: string; readonly close: string; readonly apostrophe?: boolean }
const QUOTE_PAIRS: readonly QuotePair[] = [
  { open: "\"", close: "\"" }, { open: "“", close: "”" }, { open: "「", close: "」" }, { open: "『", close: "』" },
  { open: "‘", close: "’", apostrophe: true }, { open: "'", close: "'", apostrophe: true },
  { open: "«", close: "»" }, { open: "‹", close: "›" }, { open: "„", close: "“" }, { open: "《", close: "》" },
]
const WORD = /[\p{L}\p{N}]/u
const SPACE = /\s/u

function opensAt(text: string, at: number, pair: QuotePair): boolean {
  if (text[at] !== pair.open) return false
  if (pair.apostrophe !== true || pair.open !== "'") return true
  const next = text[at + 1]
  return !WORD.test(text[at - 1] ?? "") && next !== undefined && !SPACE.test(next)
}

function closesAt(text: string, at: number, pair: QuotePair): boolean {
  if (text[at] !== pair.close) return false
  if (pair.apostrophe !== true) return true
  const previous = text[at - 1]
  return previous !== undefined && !SPACE.test(previous) && !WORD.test(text[at + 1] ?? "")
}

/**
 * The text with each quoted span replaced by a space: for the first four pairs what
 * `/"[^"]*"|“[^”]*”|「[^」]*」|『[^』]*』/gu` replaced, scanned linearly (the regex is quadratic on many openers without
 * a closer). The closers of each pair are listed once and walked with a cursor that only moves forward, so an opener
 * finds its closer without searching again.
 */
export function withoutQuoted(text: string): string {
  const closers = QUOTE_PAIRS.map((pair) => {
    const positions: number[] = []
    for (let at = text.indexOf(pair.close); at >= 0; at = text.indexOf(pair.close, at + 1)) {
      if (closesAt(text, at, pair)) positions.push(at)
    }
    return { positions, next: 0 }
  })
  let output = ""
  let cursor = 0
  for (let at = 0; at < text.length; at += 1) {
    const index = QUOTE_PAIRS.findIndex((pair) => opensAt(text, at, pair))
    if (index < 0) continue
    const list = closers[index]
    if (list === undefined) continue
    while (list.next < list.positions.length && (list.positions[list.next] ?? 0) <= at) list.next += 1
    const close = list.positions[list.next]
    if (close === undefined) continue
    output += text.slice(cursor, at) + " "
    cursor = close + 1
    at = close
  }
  return cursor === 0 ? text : output + text.slice(cursor)
}

/** Clauses end at sentence ends, semicolons, commas (also Chinese and Japanese ones) and line breaks. */
const CLAUSE_END = /[.!?。！？;；,，、\n]+/u

/** Whether a message of the user asks to forget `keyword`: both in one clause of their own words, outside quotes. */
export function requestsToForget(userText: string, keyword: string): boolean {
  return withoutQuoted(userText).split(CLAUSE_END).some((clause) => keywordOccursIn(clause, keyword) && asksToForget(clause))
}

/** The form quotes are compared in: NFKC, lower case, runs of whitespace as one space (models reflow what they quote). */
function comparable(text: string): string {
  return normalizedForDirectives(text).replace(/\s+/gu, " ").trim()
}

export type DirectiveRejection =
  | "not_a_conversation"
  | "agent_authored"
  | "transcript_unreadable"
  | "no_quote"
  | "foreign_source"
  | "quote_not_in_user_message"
  | "keyword_not_in_user_message"
  | "keyword_not_requested"

export type DirectiveGuardInput = {
  readonly entryId: string
  /** The stored text of the entry's current version. */
  readonly content: string
  /** Whether the entry is a `/v2` conversation batch (its capture carries `conversationReview`). */
  readonly conversation: boolean
  /**
   * The batch is a note the calling agent wrote itself and stored as a "user" message
   * (`captures.provenance.conversationAuthor`, set for `mira_save` memory notes): nobody typed it.
   */
  readonly agentAuthored?: boolean
  /** `captures.provenance.conversationRoles`, when the batch recorded them. */
  readonly roles?: readonly string[]
}

type Verdict = { readonly fact: MemoryFactInput } | { readonly rejected: DirectiveRejection }

function judge(fact: MemoryFactInput, entryId: string, userTexts: readonly string[]): Verdict {
  const sources = fact.sources ?? []
  if (sources.some((source) => source.rawEventId !== undefined && source.rawEventId !== entryId)) return { rejected: "foreign_source" }
  const quotes = sources.flatMap((source) => {
    const quote = comparable(source.quote ?? "")
    return quote === "" ? [] : [quote]
  })
  if (quotes.length === 0) return { rejected: "no_quote" }
  const said = new Set<string>()
  for (const quote of quotes) {
    const holders = userTexts.filter((text) => text.includes(quote))
    if (holders.length === 0) return { rejected: "quote_not_in_user_message" }
    for (const text of holders) said.add(text)
  }
  const object = fact.predicate?.object
  const keywords = directiveKeywords(object)
  // No usable keyword: the directive covers nothing on either path, so there is nothing to hold it to.
  if (keywords.length === 0) return { fact }
  const spoken = [...said]
  const kept = keywords.filter((keyword) => spoken.some((text) => keywordOccursIn(text, keyword)))
  if (kept[0] !== keywords[0]) return { rejected: "keyword_not_in_user_message" }
  const primary = keywords[0] ?? ""
  if (!spoken.some((text) => requestsToForget(text, primary))) return { rejected: "keyword_not_requested" }
  if (kept.length === keywords.length || fact.predicate === undefined) return { fact }
  return { fact: { ...fact, predicate: { ...fact.predicate, object: kept.join("|") } } }
}

/**
 * Holds every `directive` fact of a distilled batch to the rules above. Returns the facts to store (other kinds
 * untouched, in order) and the directives that were dropped, with the reason and no text.
 */
export function guardDirectiveFacts(
  facts: readonly MemoryFactInput[],
  input: DirectiveGuardInput,
): { readonly facts: readonly MemoryFactInput[]; readonly rejected: readonly { readonly id: string; readonly reason: DirectiveRejection }[] } {
  if (!facts.some((fact) => fact.kind === DIRECTIVE_KIND)) return { facts, rejected: [] }
  const turns = input.conversation ? transcriptTurns(input.content, input.roles) : undefined
  const userTexts = (turns ?? []).filter((turn) => USER_ROLES.has(turn.role.trim().toLowerCase())).map((turn) => comparable(ownWords(turn.text)))
  const kept: MemoryFactInput[] = []
  const rejected: { id: string; reason: DirectiveRejection }[] = []
  for (const fact of facts) {
    if (fact.kind !== DIRECTIVE_KIND) {
      kept.push(fact)
      continue
    }
    const verdict: Verdict = !input.conversation ? { rejected: "not_a_conversation" }
      : input.agentAuthored === true ? { rejected: "agent_authored" }
      : turns === undefined ? { rejected: "transcript_unreadable" }
      : judge(fact, input.entryId, userTexts)
    if ("fact" in verdict) kept.push(verdict.fact)
    else rejected.push({ id: fact.id, reason: verdict.rejected })
  }
  return { facts: kept, rejected }
}
