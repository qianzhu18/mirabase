import type { AnswerHistoryTurn } from "../adapters/llm.js"

/**
 * Multi-turn follow-ups: history goes to the model as real conversation turns, and retrieval uses one standalone query:
 * the current question, plus the previous user question when needed, never the text of a previous answer.
 *
 * A previous answer fed into retrieval, reranking and answering drags follow-ups back to the old topic and propagates
 * its mistakes.
 */

/** The label the App puts before the previous answer when it folds history into the query. */
export const FOLDED_ANSWER_LABEL = "上一轮回答："
/** Maximum length of the previous answer the App folds in. */
const FOLDED_ANSWER_MAX_CHARS = 1_200
/** Chinese statement endings (no question mark): answer sentences almost always end this way. */
const CJK_STATEMENT_END = /[。！…）」』”】]$/u
const CJK_QUESTION_END = /？$/u
const ASCII_SENTENCE_END = /[.!?)"\]]$/u
/**
 * The App collapses whitespace in the answer to single spaces, so a newline, tab or run of spaces can only be in the
 * current question.
 */
const RAW_WHITESPACE = /[\n\r\t]| {2}/u

/**
 * Recognizes a query folded by the App and splits it back into history and the current question (compatibility with
 * clients that do not send the `history` field).
 *
 * Folded form: `<previous two questions joined by spaces> 上一轮回答：<start of the answer, whitespace collapsed> <current
 * question>`. Only one space separates the answer from the current question, and both may contain spaces. The boundary
 * can only be:
 *
 * - within the answer's 1200-character limit and before the first newline, tab or run of spaces in the current question
 *   (the answer is collapsed);
 * - after a sentence end followed by a space. A Chinese statement ending (`。！…」`) is preferred because answers almost
 *   always end that way, unlike `. ` and `? ` in an English question or `？ ` in a Chinese follow-up. Failing that, a
 *   Chinese question mark. If only English sentence ends exist, a single one is used; with several, the query is not
 *   split;
 * - with none of these, the truncation point when the answer was cut at 1200 characters.
 *
 * An unrecognized query is treated as the current question with no history. A current question that itself contains `。
 * ` is still split wrongly.
 */
export function splitFoldedQuery(query: string): { readonly question: string; readonly history: readonly AnswerHistoryTurn[] } | undefined {
  const at = query.lastIndexOf(FOLDED_ANSWER_LABEL)
  if (at < 0) return undefined
  const before = query.slice(0, at).trim()
  const rest = query.slice(at + FOLDED_ANSWER_LABEL.length)
  const split = answerQuestionBoundary(rest)
  if (split === undefined) return undefined
  const answer = rest.slice(0, split).trim()
  const question = rest.slice(split).trim()
  if (answer === "" || question === "") return undefined
  return {
    question,
    history: [
      ...(before === "" ? [] : [{ role: "user" as const, content: before }]),
      { role: "assistant" as const, content: answer },
    ],
  }
}

function answerQuestionBoundary(rest: string): number | undefined {
  const raw = rest.search(RAW_WHITESPACE)
  const last = Math.min(FOLDED_ANSWER_MAX_CHARS, rest.length - 1, raw < 0 ? Number.POSITIVE_INFINITY : raw)
  const spaces: number[] = []
  for (let index = 1; index <= last; index += 1) if (rest[index] === " ") spaces.push(index)
  const endingWith = (pattern: RegExp): number[] => spaces.filter((index) => pattern.test(rest.slice(0, index)))
  const statement = endingWith(CJK_STATEMENT_END).at(-1) ?? endingWith(CJK_QUESTION_END).at(-1)
  if (statement !== undefined) return statement + 1
  const ascii = endingWith(ASCII_SENTENCE_END)
  if (ascii.length === 1 && ascii[0] !== undefined) return ascii[0] + 1
  // The answer was cut at the limit with no sentence end: the truncation point is the boundary.
  if (rest.length > FOLDED_ANSWER_MAX_CHARS && rest[FOLDED_ANSWER_MAX_CHARS] === " " && (raw < 0 || raw >= FOLDED_ANSWER_MAX_CHARS)) {
    return FOLDED_ANSWER_MAX_CHARS + 1
  }
  return undefined
}

/** An explicit topic switch: history takes no part in retrieval. */
const TOPIC_SWITCH = /^(?:换个话题|换个问题|另外问|顺便问|题外话|说点别的|另一个问题)/u
const EN_TOPIC_SWITCH =
  /^(?:(?:on\s+)?a\s+(?:different|separate|new)\s+(?:topic|note|question|subject)|chang(?:e|ing)\s+(?:the\s+)?(?:topic|subject)|switching\s+(?:topics|gears)|(?:an\s+)?unrelated\s+question|another\s+question|new\s+question|by\s+the\s+way|btw)\b/iu
/**
 * The current question is incomplete and needs its subject from earlier turns: it starts with `那`, `这`, `它` or `还有`,
 * ends with `呢`, uses an ordinal reference (`第二点`) or phrases such as `之前`, `刚才说的` or `确定吗`, or is only a few
 * characters long.
 */
const REFERENTIAL =
  /^(?:那|那么|这|它|他|她|还有|继续|然后|接着|再|所以)|呢[？?]?$|第[一二三四五六七八九十\d]+[点条个项步]|之前|前面|上面|刚才|你说的|这个|那个|它们|展开|具体说|确定|为什么|怎么回事/u
const SHORT_QUESTION_CHARS = 6
/**
 * English follow-ups: starting with "and", "so", "what about" or "are you sure", or a bare "why"; asking to elaborate;
 * ordinal references ("the second point"); "you said" or "earlier"; or it / its / they / them / those referring to an
 * earlier subject. "that" counts only at the end of a sentence or after a preposition or verb (not in "the article that
 * I saved").
 */
const EN_REFERENTIAL = new RegExp(
  [
    "^(?:and|so|then|also|but|what about|how about|really|are you sure|is that (?:right|true|correct)|tell me more|go on|continue)\\b",
    // "why" and "how come" count only when bare ("Why?", "Why not?", "How come?"). "Why does PostgreSQL need VACUUM?"
    // names its own subject and is not a follow-up. "Why is that?" and "Why does it…" are caught by the that / it
    // patterns.
    "^(?:why(?:\\s+(?:not|so))?|how\\s+come)\\s*[?.!]*$",
    "\\b(?:elaborate|expand on|more details?|in more detail|explain further)\\b",
    "\\b(?:the\\s+)?(?:first|second|third|fourth|fifth|last|previous|next)\\s+(?:point|one|item|step|option|part)\\b",
    "\\b(?:you\\s+(?:said|mentioned)|mentioned\\s+(?:above|earlier|before)|earlier|above)\\b",
    "\\b(?:it|its|they|them|their|those|these)\\b",
    "\\b(?:on|about|of|with|for|in|from|to|by|explain|mean|means|meant|do|does|did|is|was)\\s+that\\b",
    "\\bthat\\s*[?.!]*$",
  ].join("|"),
  "iu",
)
/**
 * A short question of Latin letters only ("Any risks?", "Pricing?"): with so few words the subject can only be in
 * earlier turns.
 */
const EN_SHORT_QUESTION_WORDS = 3

/** Whether the question (Chinese or English) is incomplete and needs its subject from earlier turns. */
function isFollowUp(current: string): boolean {
  const compact = current.replace(/[\s\p{P}]/gu, "")
  return REFERENTIAL.test(current) || (compact.length < SHORT_QUESTION_CHARS && !namesOwnSubject(current)) || isEnglishFollowUp(current)
}

/**
 * A short question that names its own subject ("What is PostgreSQL?", "Why use PostgreSQL?", `讲讲 Go`) introduces a new
 * subject and is not a follow-up. The test is a Latin word with an uppercase letter anywhere but the start of the
 * sentence (PostgreSQL, Kubernetes, AWS, Go). "Any risks?" and "Pricing?" have only ordinary words and still get
 * earlier context.
 */
function namesOwnSubject(current: string): boolean {
  if (STANDALONE_FORM.test(current.trim())) return true
  const tokens = current.split(/[\s\p{P}]+/u).filter((token) => token !== "")
  return tokens.slice(1).some((token) => /^[\p{Script=Latin}\p{N}]*\p{Lu}[\p{Script=Latin}\p{N}]*$/u.test(token))
}

/**
 * Short self-contained forms ("What is inflation?", "Explain photosynthesis", `什么是通胀`) ask about a new subject, even
 * with a lowercase name. An object such as more / further / again does not count, and neither does this / that / these
 * / those ("What is this?"), which refers to earlier turns.
 */
const STANDALONE_FORM = new RegExp(
  [
    "^(?:what|who)\\s+(?:is|are|was|were)\\s+(?!(?:more|further|again|next|else|this|that|these|those)\\b)[\\p{Script=Latin}\\p{N}]",
    "^(?:explain|define|describe|why\\s+use)\\s+(?!(?:more|further|again|next|else|this|that|these|those)\\b)[\\p{Script=Latin}\\p{N}]",
    "^(?:什么是|何为|解释一下?|介绍一下?)[\\p{L}\\p{N}]",
  ].join("|"),
  "iu",
)

function isTopicSwitch(current: string): boolean {
  return TOPIC_SWITCH.test(current) || EN_TOPIC_SWITCH.test(current)
}

function isEnglishFollowUp(current: string): boolean {
  if (EN_REFERENTIAL.test(current)) return true
  if (/[^\p{Script=Latin}\p{N}\s\p{P}\p{S}]/u.test(current)) return false
  const words = current.split(/[\s\p{P}]+/u).filter((word) => word !== "")
  return words.length > 0 && words.length <= EN_SHORT_QUESTION_WORDS && !namesOwnSubject(current)
}

/**
 * Builds the standalone retrieval query: the current question alone when it is self-contained; when it refers to
 * earlier turns, the earlier user questions (never answers) are put in front. Short factual and exact-name questions
 * are therefore retrieved unchanged.
 *
 * For consecutive follow-ups, walks back to the latest self-contained question (or explicit topic switch) and includes
 * every question from there on.
 *
 * The result never exceeds `maxChars`, the limit of the request `query`. The current question is kept whole; when space
 * runs out, the follow-ups in between are dropped first and the topic question keeps only its end.
 */
export function standaloneRetrievalQuery(
  question: string,
  history: readonly AnswerHistoryTurn[] | undefined,
  maxChars: number,
): string {
  const current = question.trim()
  const [topic, ...between] = followUpAntecedents(current, history)
  if (topic === undefined) return current
  const room = maxChars - current.length - 1
  if (room <= 0) return current
  const full = [topic, ...between].join(" ")
  const kept = (full.length <= room ? full : tailUnits(topic, room)).trim()
  return kept === "" ? current : `${kept} ${current}`
}

/**
 * The earlier user questions that a follow-up continues, topic question first and latest last. Empty when the question
 * is not a follow-up, switches topic explicitly, or there is no history. Walks back from the latest turn, collecting
 * consecutive follow-ups, and stops at the first self-contained question (or explicit topic switch), which is the
 * topic.
 */
export function followUpAntecedents(question: string, history: readonly AnswerHistoryTurn[] | undefined): readonly string[] {
  const current = question.trim()
  if (history === undefined || history.length === 0 || isTopicSwitch(current) || !isFollowUp(current)) return []
  const asked = history.filter((turn) => turn.role === "user").map((turn) => turn.content.trim()).filter((text) => text !== "")
  const chain: string[] = []
  for (const text of [...asked].reverse()) {
    chain.unshift(text)
    if (isTopicSwitch(text) || !isFollowUp(text)) break
  }
  return chain
}

/** At most `max` trailing UTF-16 code units of the string, never cutting inside a surrogate pair. */
function tailUnits(text: string, max: number): string {
  if (text.length <= max) return text
  const tail = text.slice(-max)
  const first = tail.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? tail.slice(1) : tail
}
