import { needTerms } from "./context-router/coverage.js"

/**
 * Which of the reader's memories apply to a task they did not ask about (pure functions). "Book a Thai restaurant for
 * Friday" should bring "I am severely allergic to peanuts" without anyone asking for it, and "summarise this article"
 * should bring nothing. The context router reads the candidates and their vectors (`applicable-memory-read.ts`) and
 * this module decides.
 *
 * A memory applies when one of two channels clears its floor:
 * - lexical: the task's terms (`needTerms`, the router's own tokenizer) found in the memory's text (`textHasTerm`), each
 *   weighted by its IDF over the reader's own memories, so a term that many of them share counts little (`termIdf`).
 * - dense: the best cosine between the task and the memory's text vector or any of its "applies when" cue vectors
 *   (`memory-model/applicability-cues.ts`), minus the task's mean cosine to fixed everyday requests
 *   (`REFERENCE_REQUESTS`). Subtracting that offset makes one floor mean the same for every embedding model, whose raw
 *   cosines sit on different scales.
 * Then policy: a sensitive memory needs a stronger match and never goes into a task whose
 * result is sent to someone else (`looksOutward`); commitments are treated like any other memory. At most
 * `MAX_TASK_MEMORIES`, strongest first.
 *
 * The floors and the variant were chosen on the evaluation set `evals/proactive-recall-v1` (leave one person out) and
 * checked once on its blind holdout; see its README. Change them only with a new measurement.
 */

export type Vector = readonly number[]

/** Floors of the two channels, and the extra a sensitive memory must clear (`lexical × (1 + margin)`, `dense + margin`). */
export const TASK_MEMORY_FLOORS = { lexical: 4, dense: 0.28, sensitiveMargin: 0.1 } as const

export const MAX_TASK_MEMORIES = 5

/**
 * Everyday requests with nothing in common but being requests: the reference a dense score is centered on. Fixed and
 * generic, half English and half Chinese like the users. Changing the list changes every dense score: re-measure.
 */
export const REFERENCE_REQUESTS: readonly string[] = [
  "check tomorrow's weather", "convert a PDF to Word", "fix a dripping kitchen tap", "learn three guitar chords",
  "write a cover letter", "recommend a science fiction novel", "calculate a 15% tip", "set an alarm for 6:30",
  "compare two phone plans", "clean a laptop keyboard", "explain how vaccines work", "find a podcast about history",
  "make a packing list for camping", "summarize this article", "pick a paint colour for the bedroom",
  "debug a Python import error", "cancel a magazine subscription", "water a cactus", "teach a dog to sit",
  "draft a thank-you note",
  "查一下明天的天气", "把这张图片转成黑白", "推荐一部纪录片", "怎么去除衣服上的油渍", "帮我算一下房贷月供",
  "写一段产品介绍", "解释一下什么是通货膨胀", "推荐几首适合跑步的歌", "怎么给手机清理内存", "安排一次大扫除",
  "学做红烧肉", "翻译一句英文", "整理电脑桌面的文件", "推荐一款记账软件", "给绿萝换盆", "设置路由器密码",
  "写一首关于秋天的短诗", "查快递到哪了", "怎么提高打字速度", "规划周末去公园",
]

/** Task terms as the router cuts them, without the trailing sentence punctuation `needTerms` keeps on Latin words. */
export function taskTerms(task: string): readonly string[] {
  return [...new Set(needTerms(task).map((term) => term.replace(/(?<![._-])[._-]+$/u, "")).filter((term) => term.length > 1))]
}

/**
 * Whether the task's result goes to someone else, so that no sensitive memory may go into it. Rules,
 * and they err towards "outward", which only withholds sensitive memories:
 * - a channel, a recipient or a thing written for others is named (a message, an email, a post, a deck, a résumé, a
 *   leave request, a poem, "tell", "text Sarah", "ask the landlord", "let the team know", "apologize", "reach out",
 * - or the task writes text (write, draft, 写, 起草…) that is not plainly for the person themselves: a summary or a
 *   piece of code may be passed on, and none of them needs a sensitive memory. A list, a plan, a diary or notes are for
 *   the person, unless the task names who they are for ("a plan for my sister", "a plan for Sarah", 「给客户写个计划」);
 * - or it summarizes or translates for someone it names ("summarize this for my boss").
 * Doing something for someone is not sending them text: "pack my son's lunch", "book a table for my wife" and "write a
 * meal plan for my kids" stay the person's own, and they are where a health memory matters most. So a meal, a menu, a
 * packing or shopping list or a medication (`CARE`) is the person's own even when written for someone, and only a
 * verb of sending or asking marks a person as a recipient; "call" does so only as the task's own verb, since "remind me
 * to call my mom" is a reminder. Every task the earlier list of channels alone caught is still caught, except one sent
 * to the person themselves ("send me…"; `applicable-memory.test.ts`).
 */
const OUTWARD_MARKERS = /邮件|发给|发到|发送|发(?:出|一?(?:条|个|封|份|张|段)|[这那][^，。！？、,.!?\s]{0,6})给|转发|转给|抄送|私信|回复|答复|回信|回(?:她|他|一下|一条|一句)|消息|短信|微信|朋友圈|微博|小红书|推文|群里|公众号|幻灯片|演示文稿|周报|月报|汇报|公告|通知(?!我)|帖子|发布|文案|简历|求职信|推荐信|自我介绍|发言|致辞|讲稿|演讲|邀请(?!我)|请个?假|告诉|转告|分享|帮我问|联系(?!方式|人|电话|地址|记录)|提醒(?:大家|他|她|同事|团队|家人|老公|老婆|爸|妈)|[跟和](?!我|自己)[^，。！？、,.!?\s]{1,6}[说讲]|\bppt\b|\be-?mails?\b|\brepl(?:y|ies)\b|\brespond to\b|\bmessages?\b|\btext (?:to|for|my|her|him|them|back|everyone|the (?:team|group))\b|\bdms?\b|\bsms\b|\bwhatsapp\b|\bwechat\b|\btelegram\b|\bimessage\b|\bslack\b|\bforward (?:this|it|that|these|them|the|my)\b|(?<!\b(?:look(?:s|ing|ed)?|mov(?:e|es|ing|ed)|going|step(?:s|ped)?|skip(?:s|ping|ped)?) |fast-)\bforward (?:\S+ ){0,3}to\b|\bnotify\b|\bcc\b|\bping (?:my|her|him|them|the)\b|\blet (?!me\b)(?:\S+ ){1,3}know\b|\bremind (?!me\b|myself\b)\S|\binvite\b|\bposts?\b|\btweets?\b|\bslides?\b|\bdecks?\b|\bannouncements?\b|\babstract\b|\bnewsletters?\b|\bletters?\b|\bnotes? (?:to|for)\b|\bthank-you\b|\bthank (?!(?:you|god|goodness|heavens)\b)\p{L}|\bapolog(?:y|ies|i[sz](?:e|es|ed|ing))\b|\bcongratulat\w*|\breach out\b|\bfollow up with\b|\bget in touch\b|\bleave (?:a |an )?review\b|\b(?:birthday|greeting|condolence|sympathy|wedding|holiday) cards?\b|\binvitations?\b|\bspeech\b|\btoast\b|\bkeynote\b|\b(?:giv(?:e|ing)|prepar(?:e|ing)|rehears(?:e|ing)|practi[cs](?:e|ing)) (?:a|an|my|the|our|this) (?:\S+ )?(?:talk|pitch|lecture|sermon)\b(?! with\b)|\b(?:poems?|poetry|haikus?|sonnets?|limericks?|lyrics|eulog(?:y|ies)|vows)\b|\bbio\b|\br[eé]sum[eé]s?(?!\p{L})|\bcv\b|\bpresentations?\b|\bcaptions?\b|\bself-introduction\b|\bintroduce myself\b|\blinkedin\b|\bwrite to\b|\bsend\b(?! (?:me|myself)\b)|\btell\b(?! (?:me|myself)\b)|\bask (?:my|her|him|them)\b|\bshare\b|\bpublish\b|\bannounce\b/iu
/** A verb of sending or asking followed by a capitalized name ("Text Sarah", "ask Tom if"): case-sensitive on purpose. */
const NAMED_RECIPIENT = /\b(?:[Tt]ext|[Aa]sk|[Pp]ing|[Mm]essage|[Ee]mail|[Rr]emind|[Ii]nvite|[Tt]ell|[Nn]otify|[Ff]orward \S+ to|[Rr]eply to|[Ww]rite to|DM|[Cc]all|[Pp]hone|[Cc]ontact|[Cc]ongratulate) \p{Lu}/u
/** People a task can address or write for, singular (the rules add a plural "s"). */
const PEOPLE = "(?:mom|mum|mother|dad|father|parent|sister|brother|sibling|wife|husband|partner|spouse|girlfriend|boyfriend|fianc[eé]e?|son|daughter|kid|child|children|grandma|grandpa|grandmother|grandfather|aunt|uncle|cousin|niece|nephew|friend|roommate|flatmate|neighbou?r|colleague|co-?worker|boss|bosses|manager|team|teammate|client|customer|landlord|landlady|tenant|teacher|professor|advisor|adviser|supervisor|student|doctor|therapist|lawyer|accountant|hr|recruiter|interviewer|guest|host|everyone|everybody|audience|reader|follower|subscriber|investor|board|committee|class|group|company|department|staff|user|vendor|stakeholder|family|families|people)"
const CN_PEOPLE = "(?:老板|领导|上司|经理|主管|同事|老师|教授|导师|同学|房东|房客|租客|邻居|客户|甲方|对方|朋友|闺蜜|室友|妈妈?|爸爸?|父母|爸妈|老公|老婆|丈夫|妻子|男朋友|女朋友|对象|孩子|儿子|女儿|哥哥?|姐姐?|弟弟?|妹妹?|爷爷|奶奶|外公|外婆|姥姥|姥爷|阿姨|叔叔|舅舅|家人|大家|他们?|她们?|人事|团队|医生)"
/** Where a clause starts, so that "text", "ask", "ping" or "call" is the task's own verb, not a noun or a reminder's. */
const CLAUSE_START = "(?:^\\s*|[.;:!?，。！？；：]\\s*|\\b(?:please|pls|then|also|just|now|can you|could you|would you|will you|help me|you to) )"
/**
 * A person asked, texted, pinged, contacted or called: "ask the landlord about the lease", "contact my landlord",
 * only taken after the verb that starts a clause, and "call" only with a person: "convert this text file", "ask about
 * my results", "ping localhost" and "call this function" stay the person's own.
 */
const ADDRESSES_PERSON = new RegExp(
  `\\b(?:ask|ping|contact) (?:(?:my|our|the|his|her|their) )?${PEOPLE}s?\\b`
    + `|${CLAUSE_START}(?:text (?!(?:me|myself|yourself|you|it|this|that|these|those|messages?|files?|box|field|editor|format|input|output|only|and|or|to|in|on|of|from|into|with|is|was)\\b)\\p{L}`
    + `|(?:ask|ping) (?!(?:me|myself|yourself|you|us|it|this|that|these|those|for|about|how|what|why|whether|if|when|where|who|whom|which|the|a|an|questions?|around|chatgpt|claude|gpt|ai|google|siri|alexa|localhost)\\b)(?!\\d)\\p{L}`
    + `|(?:call|phone|ring) (?:(?:my|our|his|her|their|the) )?${PEOPLE}s?\\b)`
    + `|问(?:问|一下)${CN_PEOPLE}|^\\s*(?:(?:请|帮我|麻烦你?)\\s*)?(?:打(?:个|一个|一通)?电话给|给(?!自己|我)[^，。！？、,.!?\\s]{1,8}打(?:个|一个|一通)?电话)`,
  "iu",
)
const WRITES_TEXT = /\b(?:write|draft|rewrite|polish|proofread)\b|\bcompose (?:a|an|my|the|this|that|some)\b|写|起草|撰写|润色|改写|创作|准备一?(?:份|篇|段|封)/iu
/** Summarizing or translating: outward only when the task names who it is for. */
const PRODUCES_FOR = /\b(?:summari[sz]e|translate|transcribe|type up)\b|整理|翻译|总结|概括/iu
const FOR_ONESELF = /\b(?:write|note) down\b|\bjot\b|\b(?:my|a) (?:\S+ )?(?:diary|journal|to-?do|checklist|list|plan|schedule|budget|notes?|reminders?)\b|日记|清单|待办|备忘|提醒|计划|日程|预算|笔记|记下|记录/iu
/**
 * Who a text is written for, when it is not the person: then it goes to someone else after all. Not a possessive: "a
 * plan for my son's birthday" is the person's.
 */
const FOR_OTHERS = new RegExp(
  `\\b(?:for|to) (?:(?:the|my|our|a|an|his|her|their) )?${PEOPLE}s?\\b(?!['’]s)|给(?!自己|我)[^，。！？、,.!?\\s]{1,8}(?:的|写)|为(?!自己|我)[^，。！？、,.!?\\s]{1,6}(?:写|准备|做)`,
  "iu",
)
/** "for Sarah": a capitalized name, case-sensitive on purpose; days, months and holidays are not people. */
const FOR_NAMED = /\bfor (?!(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|January|February|March|April|May|June|July|August|September|October|November|December|Christmas|Easter|Thanksgiving|Halloween|New|I)\b)\p{Lu}\p{Ll}+/u
/** Food, packing, shopping and medicine: what the person makes for others to eat, carry or take, not text to send. */
const CARE = /\b(?:meal|menu|diet|grocer(?:y|ies)|shopping|packing|medication|medicine|pill|lunch(?:box)?|dinner|breakfast|recipe|snack)s?\b|食谱|菜单|饮食|购物|采购|行李|用药|便当|午饭|午餐|晚饭|晚餐|早饭|早餐/iu

export function looksOutward(task: string): boolean {
  if (OUTWARD_MARKERS.test(task) || NAMED_RECIPIENT.test(task) || ADDRESSES_PERSON.test(task)) return true
  const care = CARE.test(task)
  const forOthers = !care && (FOR_OTHERS.test(task) || FOR_NAMED.test(task))
  if (WRITES_TEXT.test(task)) return forOthers || !(care || FOR_ONESELF.test(task))
  return forOthers && PRODUCES_FOR.test(task)
}

const LATIN_TERM = /^[a-z0-9]/u
/** Endings a Latin term may take and still be the same word ("peanut" in "peanuts", "book" in "booked"). */
const LATIN_ENDINGS: ReadonlySet<string> = new Set(["", "s", "es", "d", "ed", "ing"])

function isLatinWordChar(char: string | undefined): boolean {
  return char !== undefined && ((char >= "a" && char <= "z") || (char >= "0" && char <= "9"))
}

/**
 * Whether `text` (lowercased) contains `term`: a Chinese bigram anywhere, a Latin term only as a word or the start of one
 * with a plain ending, so "art" is not found in "party" nor "go" in "google".
 */
export function textHasTerm(text: string, term: string): boolean {
  if (!LATIN_TERM.test(term)) return text.includes(term)
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
    if (isLatinWordChar(text[at - 1])) continue
    let end = at + term.length
    while (isLatinWordChar(text[end])) end += 1
    if (LATIN_ENDINGS.has(text.slice(at + term.length, end))) return true
  }
  return false
}

/**
 * The lexical floor was set on people with up to 43 memories (`evals/proactive-recall-v1`), where a term found in one
 * memory weighs about 3.4 and one shared word never clears the floor of 4 on its own. With more memories the same term
 * weighs more (about log n), and one shared word would: its IDF is capped at its value in 43 memories.
 */
const LEXICAL_IDF_SCALE = 43
const LEXICAL_IDF_CAP = Math.log(1 + (LEXICAL_IDF_SCALE - 1 + 0.5) / (1 + 0.5))

/** The IDF of a term found in `df` of `n` memories, capped (`LEXICAL_IDF_CAP`). */
export function termIdf(n: number, df: number): number {
  return Math.min(LEXICAL_IDF_CAP, Math.log(1 + (n - df + 0.5) / (df + 0.5)))
}

export function cosine(a: Vector, b: Vector): number {
  if (a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let index = 0; index < a.length; index += 1) {
    const x = a[index] ?? 0
    const y = b[index] ?? 0
    dot += x * y
    na += x * x
    nb += y * y
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb)
}

/**
 * The mean of the unit vectors of `REFERENCE_REQUESTS`. The task's mean cosine to them is its dot product with this
 * vector once the task is a unit vector, so one stored vector replaces forty. Undefined when nothing usable was given.
 */
export function referenceCenter(vectors: readonly Vector[]): Vector | undefined {
  const units = vectors.flatMap((vector) => {
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
    return norm === 0 ? [] : [vector.map((value) => value / norm)]
  })
  const first = units[0]
  if (first === undefined || units.some((unit) => unit.length !== first.length)) return undefined
  return first.map((_value, index) => units.reduce((sum, unit) => sum + (unit[index] ?? 0), 0) / units.length)
}

export type TaskMemoryCandidate = {
  /** Unique among the candidates; the caller maps picks back by it. */
  readonly key: string
  readonly text: string
  readonly sensitive: boolean
  /**
   * False for a memory that only counts towards the IDF of task terms and is never picked (expired, not yet valid,
   * replaced): the person's vocabulary is still theirs.
   */
  readonly pickable: boolean
  /** The memory's text vector and its cue vectors, of the task vector's model. Empty: lexical channel only. */
  readonly vectors: readonly Vector[]
}

export type TaskMemoryPick = {
  readonly key: string
  /** Score over its floor (≥ 1); the larger of the two channels. */
  readonly strength: number
  readonly channel: "lexical" | "dense"
}

/** IDF-weighted task terms found in each candidate's text (the lexical channel). */
export function lexicalScores(task: string, candidates: readonly TaskMemoryCandidate[]): ReadonlyMap<string, number> {
  const terms = taskTerms(task)
  const texts = new Map(candidates.map((candidate) => [candidate.key, candidate.text.toLowerCase()]))
  const n = candidates.length
  const found = new Map(candidates.map((candidate) => {
    const text = texts.get(candidate.key) ?? ""
    return [candidate.key, new Set(terms.filter((term) => textHasTerm(text, term)))]
  }))
  const idf = new Map(terms.map((term) => {
    const df = candidates.filter((candidate) => found.get(candidate.key)?.has(term) === true).length
    return [term, termIdf(n, df)]
  }))
  return new Map(candidates.map((candidate) => {
    const mine = found.get(candidate.key) ?? new Set<string>()
    return [candidate.key, terms.reduce((sum, term) => sum + (mine.has(term) ? idf.get(term) ?? 0 : 0), 0)]
  }))
}

/**
 * The dense channel: best cosine to the candidate's vectors, centered on the task's cosine to the reference. Empty when
 * the center is not of the task's model (another dimension, or no direction): an uncentered cosine is not on the scale
 * of the floor, and would pass almost every memory.
 */
export function denseScores(taskVector: Vector, center: Vector, candidates: readonly TaskMemoryCandidate[]): ReadonlyMap<string, number> {
  const norm = Math.sqrt(taskVector.reduce((sum, value) => sum + value * value, 0))
  if (norm === 0 || center.length !== taskVector.length) return new Map()
  const offset = taskVector.reduce((sum, value, index) => sum + value * (center[index] ?? 0), 0) / norm
  return new Map(candidates.flatMap((candidate) => {
    const usable = candidate.vectors.filter((vector) => vector.length === taskVector.length)
    return usable.length === 0 ? [] : [[candidate.key, Math.max(...usable.map((vector) => cosine(taskVector, vector))) - offset] as const]
  }))
}

/**
 * The memories that apply to `task`. Without `taskVector` and `center` (the `fast` tier, an embedding failure) only the
 * lexical channel runs.
 */
export function selectTaskMemories(input: {
  readonly task: string
  readonly candidates: readonly TaskMemoryCandidate[]
  readonly taskVector?: Vector | undefined
  readonly center?: Vector | undefined
  readonly maxItems?: number
}): readonly TaskMemoryPick[] {
  const floors = TASK_MEMORY_FLOORS
  const outward = looksOutward(input.task)
  const lexical = lexicalScores(input.task, input.candidates)
  const dense = input.taskVector === undefined || input.center === undefined ? undefined : denseScores(input.taskVector, input.center, input.candidates)
  const picks = input.candidates.flatMap((candidate): TaskMemoryPick[] => {
    if (!candidate.pickable) return []
    if (candidate.sensitive && outward) return []
    const margin = candidate.sensitive ? floors.sensitiveMargin : 0
    const lexicalRatio = (lexical.get(candidate.key) ?? 0) / (floors.lexical * (1 + margin))
    const denseScore = dense?.get(candidate.key)
    const denseRatio = denseScore === undefined ? 0 : denseScore / (floors.dense + margin)
    const strength = Math.max(lexicalRatio, denseRatio)
    return strength >= 1 ? [{ key: candidate.key, strength, channel: denseRatio > lexicalRatio ? "dense" : "lexical" }] : []
  })
  return picks.sort((a, b) => b.strength - a.strength || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, input.maxItems ?? MAX_TASK_MEMORIES)
}
