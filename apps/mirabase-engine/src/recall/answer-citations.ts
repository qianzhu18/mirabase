import type { RecallHistoryTurn } from "../contract.js"

// Citation markers in answers.
//
// Evo answer path (`recall.ts`): the model writes [n] by evidence number, and clients number citation pills by index
// into the `citations` array. So a displayed [n] must be `citations[n-1]`: numbers follow the first appearance of each
// entry in the answer, chunks of one entry share a number, and `citations` uses the same order.
//
// Cloud answer path (the `/v1` answer route and `/v2` answers): evidence carries a citation label (c1, c2, ...) and the
// model writes [cN]. Labels are fixed for the turn and never renumbered. Only [cN] for this turn's library evidence
// reaches the user; every other marker is removed. See `sanitizeLabeledAnswer` and `createLabeledCitationStream`.
//
// Both paths skip code: `rows[2]` in inline code or a code block is a subscript, not a citation.

type Range = { readonly start: number; readonly end: number }

// Half-width [n] and full-width `【n】` and `［n］` are markers. At most three digits, so years are not taken for numbers.
const NUMBERED_MARKER = /\[(\d{1,3})\]|【(\d{1,3})】|［(\d{1,3})］/g
const FENCE = /^ {0,3}(`{3,}|~{3,})/

/** Ranges of code blocks and inline code in the text. An unclosed code block extends to the end. */
function codeRanges(text: string): readonly Range[] {
  const ranges: Range[] = []
  let fence: { readonly start: number; readonly marker: string } | undefined
  let lineStart = 0
  const inlineCandidates: Range[] = []
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart)
    const lineEnd = newline === -1 ? text.length : newline
    const line = text.slice(lineStart, lineEnd)
    const marker = FENCE.exec(line)?.[1]
    if (fence !== undefined) {
      if (marker !== undefined && marker[0] === fence.marker[0] && marker.length >= fence.marker.length && line.trim() === marker) {
        ranges.push({ start: fence.start, end: lineEnd })
        fence = undefined
      }
    } else if (marker !== undefined) {
      fence = { start: lineStart, marker }
    } else {
      inlineCandidates.push({ start: lineStart, end: lineEnd })
    }
    if (newline === -1) break
    lineStart = newline + 1
  }
  if (fence !== undefined) ranges.push({ start: fence.start, end: text.length })
  // Inline code closes with a backtick run of the same length (CommonMark). Searched only on lines outside code blocks.
  for (const line of inlineCandidates) {
    const segment = text.slice(line.start, line.end)
    const opener = /`+/g
    for (let open = opener.exec(segment); open !== null; open = opener.exec(segment)) {
      const closer = new RegExp(`(?<!\`)${open[0]}(?!\`)`, "g")
      closer.lastIndex = open.index + open[0].length
      const close = closer.exec(segment)
      if (close === null) continue
      ranges.push({ start: line.start + open.index, end: line.start + close.index + close[0].length })
      opener.lastIndex = close.index + close[0].length
    }
  }
  return ranges
}

function inside(ranges: readonly Range[], index: number): boolean {
  return ranges.some((range) => range.start <= index && index < range.end)
}

export type RenumberedAnswer = {
  /** The display text after renumbering. */
  readonly text: string
  /** Cited local entries in display order: the nth is the displayed [n]. */
  readonly citedEntryIds: readonly string[]
  /** Whether the answer has at least one valid marker pointing to local evidence or a web source. */
  readonly marked: boolean
  /**
   * Display number of the web source at `index`. Cited ones follow the local citations in order of first appearance;
   * the rest come after.
   */
  readonly webNumber: (index: number) => number
}

/**
 * Renumbers markers for the evo answer path. `localEntryIds[i]` is the entry of the (i+1)th piece of local evidence the
 * model saw; the model sees web sources numbered L+1..L+W.
 */
export function renumberAnswerCitations(input: {
  readonly body: string
  readonly localEntryIds: readonly string[]
  readonly webCount: number
}): RenumberedAnswer {
  const { body, localEntryIds, webCount } = input
  const code = codeRanges(body)
  const local = localEntryIds.length
  const markers = [...body.matchAll(NUMBERED_MARKER)]
    .filter((match) => !inside(code, match.index))
    .map((match) => ({ match, internal: Number(match[1] ?? match[2] ?? match[3]) }))

  const citedEntryIds: string[] = []
  const citedWeb: number[] = []
  for (const { internal } of markers) {
    if (internal >= 1 && internal <= local) {
      const entryId = localEntryIds[internal - 1]
      if (entryId !== undefined && !citedEntryIds.includes(entryId)) citedEntryIds.push(entryId)
    } else if (internal > local && internal <= local + webCount && !citedWeb.includes(internal - local - 1)) {
      citedWeb.push(internal - local - 1)
    }
  }
  const webOrder = [...citedWeb, ...Array.from({ length: webCount }, (_u, index) => index).filter((index) => !citedWeb.includes(index))]
  const webNumber = (index: number): number => citedEntryIds.length + webOrder.indexOf(index) + 1
  const displayFor = (internal: number): number | undefined => {
    if (internal >= 1 && internal <= local) {
      const entryId = localEntryIds[internal - 1]
      return entryId === undefined ? undefined : citedEntryIds.indexOf(entryId) + 1
    }
    if (internal > local && internal <= local + webCount) return webNumber(internal - local - 1)
    return undefined
  }

  let text = ""
  let cursor = 0
  let previous: { readonly number: number; readonly end: number } | undefined
  for (const { match, internal } of markers) {
    const display = displayFor(internal)
    const between = body.slice(cursor, match.index)
    // Adjacent occurrences of the same display number (two chunks of one entry written as [1][2]) collapse to one.
    const repeated = display !== undefined && previous?.number === display && previous.end === match.index - between.length &&
      between.trim() === ""
    text += repeated ? "" : between
    if (display !== undefined && !repeated) text += `[${display}]`
    cursor = match.index + match[0].length
    if (display !== undefined) previous = { number: display, end: cursor }
  }
  text += body.slice(cursor)
  return { text, citedEntryIds, marked: citedEntryIds.length + citedWeb.length > 0, webNumber }
}

/**
 * The labels of this turn. The model may cite labels in `hidden` (external sources), but they do not appear in the
 * user-facing text.
 */
export type LabeledCitationSet = {
  readonly known: ReadonlySet<string>
  readonly hidden?: ReadonlySet<string>
}

export type SanitizedAnswer = {
  /** The user-facing text: only [cN] for this turn's library evidence, normalized to single half-width markers. */
  readonly text: string
  /**
   * Labels of this turn that the answer cited (including hidden ones), in order of first appearance. The zero-citation
   * check reads this.
   */
  readonly cited: readonly string[]
  /** Number of stray markers removed: bare numbers and unknown cN. */
  readonly strayRemoved: number
}

// A marker: leading whitespace, a bracket pair (half-width, `【】` or `［］`) and one or more numbers. cN has at most four
// digits and a bare number at most three (years are not markers). List forms such as [c1, c3] also match.
const ANY_MARKER =
  /(?<![ \t])([ \t]*)(\[|【|［)[ \t]*((?:c\d{1,4}|\d{1,3})(?:[ \t]*[,，、;；][ \t]*(?:c\d{1,4}|\d{1,3}))*)[ \t]*(\]|】|］)/g
const CLOSING: Readonly<Record<string, string>> = { "[": "]", "【": "】", "［": "］" }
const MARKER_TOKEN_SEPARATOR = /(?<![ \t])[ \t]*[,，、;；][ \t]*/

/**
 * Sanitizes citations for the cloud answer path.
 *
 * - cN of this turn's library evidence is kept; full-width and list forms are normalized to `[c1][c3]`, the only form
 *   clients accept.
 * - Unknown cN and bare numbers in any bracket style are removed, not rewritten to [c1]: a bare number may come from
 *   web results or from a source's own references, and guessing by position would cite the wrong source.
 * - `hidden` labels (external sources) count as cited but are removed from the text: they are not in the contract's
 *   evidence, so clients cannot open them.
 * - A removed marker takes its preceding space with it.
 * - Square brackets in code and Markdown link text `[1](…)` are left alone.
 */
export function sanitizeLabeledAnswer(answer: string, labels: LabeledCitationSet): SanitizedAnswer {
  const code = codeRanges(answer)
  const cited: string[] = []
  let strayRemoved = 0
  const text = answer.replace(
    ANY_MARKER,
    (whole: string, space: string, open: string, inner: string, close: string, offset: number) => {
      const markerStart = offset + space.length
      if (inside(code, markerStart)) return whole
      if (CLOSING[open] !== close) return whole
      if (open === "[" && answer[offset + whole.length] === "(") return whole
      const kept: string[] = []
      for (const token of inner.split(MARKER_TOKEN_SEPARATOR)) {
        if (!labels.known.has(token)) {
          strayRemoved += 1
          continue
        }
        if (!cited.includes(token)) cited.push(token)
        if (labels.hidden?.has(token) !== true && !kept.includes(token)) kept.push(token)
      }
      return kept.length === 0 ? "" : space + kept.map((label) => `[${label}]`).join("")
    },
  )
  return { text, cited, strayRemoved }
}

// Maximum characters held back for one possible marker while streaming; anything longer is not a marker (for example
// Markdown link text).
const MAX_PENDING_MARKER_CHARS = 48

/** Length of the received prefix whose sanitized result can no longer change with later input. */
function settledLength(raw: string): number {
  const lineStart = raw.lastIndexOf("\n") + 1
  // Inline code and fences can only be judged on a whole line: the line is held from its first backtick until it ends.
  const backtick = raw.indexOf("`", lineStart)
  let end = backtick === -1 ? raw.length : backtick
  const tail = raw.slice(lineStart, end)
  const open = Math.max(tail.lastIndexOf("["), tail.lastIndexOf("【"), tail.lastIndexOf("［"))
  if (open >= 0) {
    const after = tail.slice(open + 1)
    const close = after.search(/[\]】］]/)
    // Waits for an unclosed marker to close, and one more character after a marker that closes at the end, in case a
    // link `(` follows.
    if (close === -1 ? after.length <= MAX_PENDING_MARKER_CHARS : close === after.length - 1) end = lineStart + open
  }
  // A removed marker takes its preceding spaces with it, so trailing spaces also wait for the next character.
  while (end > 0 && (raw[end - 1] === " " || raw[end - 1] === "\t")) end -= 1
  return end
}

export type LabeledCitationStream = {
  push(chunk: string): void
  /** End of generation: emits the held-back tail using the sanitized result of the whole text. */
  end(): void
}

/**
 * Sanitizes citations in stream deltas with the same rules as `sanitizeLabeledAnswer`, so stray numbers never appear in
 * the stream. Holds back possibly unfinished markers, lines containing a backtick and trailing spaces.
 *
 * Each push sanitizes the whole received prefix and emits only the new part. If the result no longer starts with the
 * emitted text, streaming stops and the final frame is authoritative.
 */
export function createLabeledCitationStream(
  labels: LabeledCitationSet,
  emit: (text: string) => void,
): LabeledCitationStream {
  let raw = ""
  let emitted = ""
  let released = 0
  let halted = false
  const release = (length: number): void => {
    if (halted) return
    // A released prefix is never taken back; only the unreleased tail is held.
    released = Math.max(released, length)
    const text = sanitizeLabeledAnswer(raw.slice(0, released), labels).text
    if (!text.startsWith(emitted)) {
      halted = true
      return
    }
    if (text.length > emitted.length) {
      const delta = text.slice(emitted.length)
      emitted = text
      emit(delta)
    }
  }
  return {
    push(chunk) {
      raw += chunk
      release(settledLength(raw))
    },
    end() {
      release(raw.length)
    },
  }
}

// Limits on the conversation history sent to the answering model. Only recent turns are kept: a follow-up needs the
// referent, not the whole chat, and history competes with the numbered evidence for the model's attention.
const MAX_HISTORY_TURNS = 12
const MAX_HISTORY_CHARS = 12_000
const MAX_TURN_CHARS = 4_000

/**
 * Collects from the most recent turn backwards, truncating each turn to its limit, until the total limit is reached.
 */
export function clampAnswerHistory(
  history: readonly RecallHistoryTurn[] | undefined,
): readonly RecallHistoryTurn[] | undefined {
  if (history === undefined) return undefined
  const kept: RecallHistoryTurn[] = []
  let chars = 0
  for (let index = history.length - 1; index >= 0 && kept.length < MAX_HISTORY_TURNS; index -= 1) {
    const turn = history[index]
    if (turn === undefined) continue
    const content = turn.content.length > MAX_TURN_CHARS ? turn.content.slice(0, MAX_TURN_CHARS) : turn.content
    if (chars + content.length > MAX_HISTORY_CHARS) break
    chars += content.length
    kept.unshift(content === turn.content ? turn : { ...turn, content })
  }
  return kept
}
