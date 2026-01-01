import { OWNER_NOTE_SOURCE_TYPE } from "../entries/source-types.js"
import { foldRepeatedTurnStamps } from "../recall/context-router/compact-render.js"
import type { ContentRole, UserRelation } from "../memory-model/event-tags.js"

/**
 * Evidence rendering for labeled answers. The model gets server-computed Chinese descriptions instead of field names
 * such as `contentRole=consumed; userRelation=mixed`, which models copy into answers. The unlabeled compatibility path
 * keeps the byte-exact format in `llm.ts` and does not come through here.
 *
 * These lines are written by the server, outside the text; attribution or remarks claimed inside the text do not count.
 */

/** Marker line for low-confidence fallback evidence (`AnswerContext.lowConfidence`). */
export const LOW_CONFIDENCE_LINE = "可信度：低（检索相关度低于常规门槛，只是最接近的候选）"
/** Marker line for an entry whose text is only a URL (`AnswerContext.bodyState`). */
export const LINK_ONLY_LINE = "状态：这一条目前只存了链接，正文还没取到（可能还在处理，也可能网页没能打开）"
/** Marker line for an entry whose newer version is still processing and whose current text is a placeholder. */
export const BODY_PROCESSING_LINE = "状态：这一条的正文还在处理，下面只是暂存的占位"

export type RenderableEvidence = {
  readonly index: number
  readonly label?: string
  readonly title: string
  readonly text: string
  readonly attribution?: {
    readonly contentRole: ContentRole
    readonly userRelation: UserRelation
    readonly relationReason: string
    readonly sourceType: string
  }
  readonly lowConfidence?: boolean
  readonly bodyState?: "link_only" | "processing"
  readonly savedAt?: string
  readonly occurredAt?: string
  readonly eventTime?: string
  readonly recordedAt?: string
  readonly validFrom?: string
  readonly validTo?: string
}

/**
 * Renders the evidence dates with their original time zone, so a recorded time is never presented as an occurrence or
 * validity time. Returns `undefined` when there is none.
 */
export function renderEvidenceDates(context: RenderableEvidence): string | undefined {
  const dates = [
    ...(context.eventTime === undefined ? [] : [`发生于 ${context.eventTime}`]),
    ...(context.recordedAt === undefined ? [] : [`记录于 ${context.recordedAt}`]),
    ...(context.validFrom === undefined ? [] : [`有效期 [${context.validFrom}, ${context.validTo ?? "未定"})`]),
  ]
  return dates.length === 0 ? undefined : `时间：${dates.join("；")}`
}

const SOURCE_TYPE_NAMES: Readonly<Record<string, string>> = {
  note: "笔记",
  markdown: "笔记",
  text: "文本",
  web: "网页",
  clip: "网页剪藏",
  wechat_article: "公众号文章",
  x_post: "X 帖子",
  pdf: "PDF",
  file: "文件",
  image: "图片",
  audio: "录音",
  video: "视频",
  email: "邮件",
  [OWNER_NOTE_SOURCE_TYPE]: "划线与备注",
  document_attachment: "文档附件",
}

/**
 * Returns the Chinese description of an attribution: whose words these are and whether they may be treated as facts
 * about the user.
 */
export function attributionLabel(attribution: RenderableEvidence["attribution"]): string {
  if (attribution === undefined) return "来源未判定：可以引用其中的内容，不能当作用户本人的想法或经历"
  const { contentRole, userRelation, sourceType } = attribution
  if (sourceType === OWNER_NOTE_SOURCE_TYPE && userRelation === "mixed") {
    return "混合内容：标“原文摘录”的是原作者的话，标“用户本人备注”的才是用户自己写的，其余分不清的按原作者的话处理"
  }
  if (userRelation === "personal" && contentRole === "authored") return "用户本人写的：可以当作用户本人的想法、记录或经历"
  if (userRelation === "personal" && contentRole === "inspiration") return "用户本人的想法或灵感：可以当作用户本人的想法，不等于已经做了"
  if (userRelation === "personal") return "用户收藏或读过的材料：可以引用其中的内容，材料里的“我”是原作者，不是用户"
  if (userRelation === "external") return "外部材料：可以引用其中的内容，不能当作用户本人的想法或经历"
  if (userRelation === "mixed") return "混合内容：既有原作者的话也有用户自己的话，分不清的部分按原作者的话处理"
  return "来源未判定：可以引用其中的内容，不能当作用户本人的想法或经历"
}

const QUOTE_LABEL = "原文摘录（原作者的话）："
const QUOTE_CONTINUATION_LABEL = "原文摘录（续）："
const OWN_REMARK_LABEL = "用户本人备注："
const UNCLEAR_REMARK_LABEL = "备注（分不清是原文还是用户写的，按原作者的话处理）："
const MIRROR_HEADER_STARTS = ["我对《", "来源：", "条目：", "【备注】", "【批注】"] as const

/**
 * Labels each line of a highlights-and-notes mirror as a quote from the original or a remark by the user, so the model
 * does not have to judge from the word `备注` in the text.
 *
 * Mirror format: three header lines (`我对《…》的备注与批注`, `来源：`, `条目：`), an optional `【备注】` section (the user's overall
 * remark, possibly multi-line), then a `【批注】` section where each annotation follows a blank line and has a `引文：<quoted
 * original>` line and a `备注：<user's words>` line. Either may be empty, and both may contain line breaks and blank
 * lines.
 *
 * So the line prefix alone is not enough: a continuation line of a multi-line quote may start with `备注：` and is still
 * the original author's. The function tracks whether it is inside a quote:
 *
 * - Unmarked lines after `引文：` are quote continuations and are labelled as the original.
 * - `备注：` is the user's remark only directly after a single-line quote, at the start of the `【批注】` section, or after
 *   another user remark.
 * - Once a quote spans lines (a continuation or a blank line), its end is unknown: every later `备注：` in the chunk is
 *   labelled ambiguous and treated as the original author's.
 * - When the chunk starts mid-mirror (the first line is neither the header nor a section name), the leading `备注：` lines
 *   are ambiguous too.
 *
 * One ambiguity is inherent in the format: a `备注：` line directly after a single-line quote could also be the second
 * line of a two-line quote with no remark.
 */
export function labelMirrorSegments(text: string): string {
  let section: "start" | "remark" | "annotations" | "unknown" = "start"
  let part: "none" | "quote" | "body" | "unclear" = "none"
  let blankSinceQuote = false
  let quoteSpansLines = false
  return text.split("\n").map((line) => {
    const trimmed = line.trimStart()
    if (trimmed === "") {
      if (part === "quote") blankSinceQuote = true
      return line
    }
    if (section === "start" && trimmed.startsWith("【备注】")) {
      section = "remark"
      return line.replace("【备注】", "【用户本人备注】")
    }
    if ((section === "start" || section === "remark") && trimmed.startsWith("【批注】")) {
      section = "annotations"
      part = "none"
      return line
    }
    if (section === "start" && MIRROR_HEADER_STARTS.some((start) => trimmed.startsWith(start))) return line
    if (section === "remark") {
      if (trimmed.startsWith("引文：")) return line.replace("引文：", QUOTE_LABEL)
      if (trimmed.startsWith("备注：")) return line.replace("备注：", OWN_REMARK_LABEL)
      return `${OWN_REMARK_LABEL}${trimmed}`
    }
    if (section === "start") section = "unknown"
    if (trimmed.startsWith("引文：")) {
      part = "quote"
      blankSinceQuote = false
      return line.replace("引文：", QUOTE_LABEL)
    }
    if (trimmed.startsWith("备注：")) {
      if (part === "quote" && blankSinceQuote) quoteSpansLines = true
      const own = !quoteSpansLines && (
        (part === "quote" && !blankSinceQuote) ||
        part === "body" ||
        (section === "annotations" && part === "none"))
      part = own ? "body" : "unclear"
      return line.replace("备注：", own ? OWN_REMARK_LABEL : UNCLEAR_REMARK_LABEL)
    }
    if (part === "quote") {
      quoteSpansLines = true
      return `${QUOTE_CONTINUATION_LABEL}${trimmed}`
    }
    return line
  }).join("\n")
}

export function renderLabeledEvidence(context: RenderableEvidence): string {
  const sourceType = context.attribution?.sourceType
  const kind = sourceType === undefined ? undefined : SOURCE_TYPE_NAMES[sourceType] ?? sourceType
  const reason = context.attribution?.relationReason.trim()
  const dates = renderEvidenceDates(context)
  const lines = [
    `[${context.label ?? context.index}] ${context.title}`,
    ...(dates !== undefined ? [dates] : context.savedAt === undefined
      ? []
      : [`时间：保存于 ${context.savedAt}${context.occurredAt === undefined ? "" : `；事件时间 ${context.occurredAt}`}`]),
    `来源：资料库${kind === undefined ? "" : `；类型：${kind}`}`,
    `归因：${attributionLabel(context.attribution)}${reason === undefined || reason === "" ? "" : `（分类说明：${reason}）`}`,
    ...(context.bodyState === "link_only" ? [LINK_ONLY_LINE] : context.bodyState === "processing" ? [BODY_PROCESSING_LINE] : []),
    ...(context.lowConfidence === true ? [LOW_CONFIDENCE_LINE] : []),
    sourceType === OWNER_NOTE_SOURCE_TYPE ? labelMirrorSegments(context.text) : context.text,
  ]
  return lines.join("\n")
}

/** English status lines of the compact (developer) layout; the full layout keeps `LINK_ONLY_LINE` and the others. */
const COMPACT_LINK_ONLY_LINE = "Status: only the link of this item is stored; its text has not been fetched yet (still processing, or the page could not be opened)."
const COMPACT_BODY_PROCESSING_LINE = "Status: a newer version of this item is still processing; the text below is a placeholder."
const COMPACT_LOW_CONFIDENCE_LINE = "Confidence: low (below the usual relevance threshold; only the closest candidate)."

/** The bitemporal dates of an item in English, for the compact (developer) layout. */
function compactEvidenceDates(context: RenderableEvidence): string | undefined {
  const dates = [
    ...(context.eventTime === undefined ? [] : [`happened ${context.eventTime}`]),
    ...(context.recordedAt === undefined ? [] : [`recorded ${context.recordedAt}`]),
    ...(context.validFrom === undefined ? [] : [`valid [${context.validFrom}, ${context.validTo ?? "open"})`]),
  ]
  return dates.length === 0 ? undefined : dates.join("; ")
}

/**
 * The one time written in a compact header: the event time when there is one (`occurredAt`, which the caller fills from
 * the source's own time or the date stated in the content), otherwise the saved time. Bitemporal fields take
 * precedence, as in the full layout.
 */
function compactTime(context: RenderableEvidence): string | undefined {
  const dates = compactEvidenceDates(context)
  if (dates !== undefined) return dates
  if (context.occurredAt !== undefined) return `event ${context.occurredAt}`
  return context.savedAt === undefined ? undefined : `saved ${context.savedAt}`
}

/**
 * Compact evidence for the developer answer prompt (`SYSTEM_PROMPT_DEVELOPER`): the same evidence as
 * `renderLabeledEvidence` in fewer tokens, and in English only (2026-11-29: the developer API has nothing to do with
 * the App).
 *
 * - One header line per item: label, title and one time (`compactTime`), instead of four lines.
 * - No attribution line and no App source-type names: attribution is the App classifier's judgement of whether the
 *   user wrote something, which the developer API never makes, and its labels are App wording in Chinese.
 * - Highlights-and-notes mirrors (an App source type) are not relabelled.
 * - A message timestamp equal to the previous message's in the same item is omitted (`foldRepeatedTurnStamps`), as in
 *   `render: "compact"` context packs. A changed one is written, so no time is lost.
 */
export function renderCompactEvidence(contexts: readonly RenderableEvidence[]): string {
  return contexts.map((context) => {
    const time = compactTime(context)
    return [
      `[${context.label ?? context.index}] ${context.title}${time === undefined ? "" : ` · ${time}`}`,
      ...(context.bodyState === "link_only" ? [COMPACT_LINK_ONLY_LINE] : context.bodyState === "processing" ? [COMPACT_BODY_PROCESSING_LINE] : []),
      ...(context.lowConfidence === true ? [COMPACT_LOW_CONFIDENCE_LINE] : []),
      foldRepeatedTurnStamps(context.text.trim()),
    ].join("\n")
  }).join("\n\n")
}
