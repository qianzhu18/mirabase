// Word and sentence boundary snapping, shared by the overlap tail of chunks and the excerpt windows of retrieval. Cut
// points
// only fall on segment starts from Intl.Segmenter (cutting before a segment start never splits a segment). CJK relies
// on
// ICU dictionary segmentation; Node 24 and newer ship full-icu, so the process LANG/LC_* settings do not matter.

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" })
const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" })

// Segment the window, not the whole text: word and sentence boundaries depend on local context, so with a margin around
// the
// window the boundaries inside it match those of the full text, and large documents (a surface row's content can reach
// megabytes) do not cost O(n).
const WINDOW_MARGIN = 120

const EXCERPT_MAX_LENGTH = 280
// How far a tail cut may move back to find a boundary; short windows (titles, 40) use half the window length so that
// most of
// the content is not cut away.
const EXCERPT_SLACK = 60

function boundariesBetween(
  text: string,
  granularity: "word" | "sentence",
  from: number,
  to: number,
): number[] {
  const windowStart = Math.max(0, from - WINDOW_MARGIN)
  const windowEnd = Math.min(text.length, to + WINDOW_MARGIN)
  const segmenter = granularity === "word" ? wordSegmenter : sentenceSegmenter
  const out: number[] = []
  for (const segment of segmenter.segment(text.slice(windowStart, windowEnd))) {
    const absolute = windowStart + segment.index
    if (absolute > to) break
    // The window's own start is not a real boundary (it may fall in the middle of a word), so only segment starts
    // inside the
    // window count.
    if (absolute >= from && absolute > windowStart) out.push(absolute)
  }
  return out
}

// Looks forward in [index, index+slack] for the nearest sentence start, then a word start; with neither, returns index
// unchanged (a hard cut that never goes past slack and never drops content).
export function snapStart(text: string, index: number, slack: number): number {
  if (index <= 0) return 0
  if (index >= text.length) return text.length
  const to = Math.min(text.length, index + slack)
  for (const granularity of ["sentence", "word"] as const) {
    const first = boundariesBetween(text, granularity, index, to)[0]
    if (first !== undefined) return first
  }
  return index
}

// Looks back in [index-slack, index] for the nearest sentence start (cutting just after a complete sentence), then a
// word
// start; with neither, returns index unchanged.
export function snapEnd(text: string, index: number, slack: number): number {
  if (index <= 0) return 0
  if (index >= text.length) return text.length
  const from = Math.max(0, index - slack)
  for (const granularity of ["sentence", "word"] as const) {
    const last = boundariesBetween(text, granularity, from, index).at(-1)
    if (last !== undefined) return last
  }
  return index
}

// The excerpt shared by retrieval and surfacing: flattens line breaks, then cuts at a boundary and never splits a word
// or a
// sentence (excerpts that started mid-word, such as "ung people...", were seen before this existed).
export function excerpt(text: string, maxLength = EXCERPT_MAX_LENGTH): string {
  const collapsed = text.replaceAll("\n", " ").trim()
  if (collapsed.length <= maxLength) return collapsed
  const slack = Math.min(EXCERPT_SLACK, Math.floor(maxLength / 2))
  const cut = snapEnd(collapsed, maxLength, slack)
  return `${collapsed.slice(0, cut).trimEnd()}…`
}
