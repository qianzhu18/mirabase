import type { Engine } from "../engine.js"
import { directiveKeywords, directiveTime, keywordOccursIn, normalizedForDirectives } from "../memory/directive-keywords.js"
import { entriesInDirectiveReach } from "../memory/directive-reach.js"
import { compileCandidateFilter, type CandidateFilter } from "./recall-scope.js"

/**
 * User directives on the read path (`MIRABASE_MEMORY_DIRECTIVES=apply`).
 *
 * Distillation records "forget X" / "do not bring up X" as a fact of kind `directive` whose predicate carries 1–3
 * keywords that occur verbatim in what is to be forgotten (`DIRECTIVE_EXTRACTION_RULES`). The model decided that the
 * sentence is a request to the assistant and what it points at; here the engine only applies it, deterministically:
 * in evidence of the same Space written before the request, every sentence that contains the directive's first
 * (identifying) keyword is replaced by `MASKED_SENTENCE`, in entries within the directive's reach
 * (`memory/directive-reach.ts`: memory scope, label lane and what the writer of the request could read; the same rule
 * as retirement). The stored text is untouched, so turning the switch off (or retracting the
 * directive) brings it back; this is masking on the way out, not deletion.
 *
 * Deliberately conservative: a keyword only covers whole words (`keywordOccursIn`), one too short to be specific is
 * ignored (`directiveKeywords`), a directive
 * with no usable keyword masks nothing, and text written after the request is never masked (the user may say it
 * again on purpose).
 */

export const MASKED_SENTENCE = "[removed at the user's request]"

export type Directive = {
  readonly spaceId: string
  readonly keywords: readonly string[]
  /** When the request was made (ms). */
  readonly at: number
  /**
   * Entries, among those the read named (`entryIds` of `readDirectives`), that the directive does not reach: their
   * text is not masked. An entry the read did not name is masked as before, so a missed id errs on hiding.
   */
  readonly outside?: ReadonlySet<string>
}

const MAX_DIRECTIVES = 200

/** Stamp at the start of a conversation line (`conversations/transcript.ts`), UTC. */
const TURN_STAMP = /^\[(\d{4})-(\d{2})-(\d{2}) \((?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\) (\d{2}):(\d{2})\] /u
/** Sentence ends in English and Chinese text; the separator stays with the sentence before it. */
const SENTENCE_ENDS: ReadonlySet<string> = new Set([".", "!", "?", "。", "！", "？", "；", ";"])

/** Splits a line into sentences, each with its trailing end marks; a plain scan, no backtracking. */
function sentencesOf(line: string): readonly { readonly body: string; readonly end: string }[] {
  const out: { body: string; end: string }[] = []
  let body = ""
  let end = ""
  for (const char of line) {
    if (SENTENCE_ENDS.has(char)) {
      end += char
      continue
    }
    if (end !== "") {
      out.push({ body, end })
      body = ""
      end = ""
    }
    body += char
  }
  if (body !== "" || end !== "") out.push({ body, end })
  return out
}

const normalized = normalizedForDirectives

export { directiveKeywords }

/**
 * Directives in effect in the scope: live `directive` facts with a current claim, one row per (fact, Space of a live
 * source). Scope clauses are the candidate filter's, so a directive said in a Space only applies to that Space.
 */
export async function readDirectives(engine: Engine, filter: CandidateFilter, entryIds: readonly string[] = []): Promise<readonly Directive[]> {
  const scope = compileCandidateFilter(filter)
  return readDirectivesWhere(engine, scope.clauses, scope.params, entryIds)
}

/**
 * Directives in effect in these Spaces, for reads that are not a retrieval (the text of a conversation entry): the
 * same rows as `readDirectives`, scoped by Space only.
 */
export async function readDirectivesInSpaces(engine: Engine, spaceIds: readonly string[], entryIds: readonly string[] = []): Promise<readonly Directive[]> {
  if (spaceIds.length === 0) return []
  return readDirectivesWhere(engine, ["en.tenant = $1", "en.deleted = FALSE", "en.collection_id = ANY($2::text[])"], [engine.tenant, [...new Set(spaceIds)]], entryIds)
}

async function readDirectivesWhere(
  engine: Engine,
  clauses: readonly string[],
  scopeParams: readonly unknown[],
  entryIds: readonly string[],
): Promise<readonly Directive[]> {
  const scope = { clauses, params: scopeParams }
  const params = [...scope.params, MAX_DIRECTIVES]
  const rows = await engine.db.query<{ readonly space_id: string; readonly keywords: string | null; readonly said_at: string; readonly entry_id: string; readonly fact_id: string }>(
    `SELECT DISTINCT en.collection_id AS space_id, c.predicate ->> 'object' AS keywords, split_part(f.id, ':', 2) AS entry_id, f.id AS fact_id,
            COALESCE(f.valid_from, c.valid_from, f.created_at)::text AS said_at
       FROM facts f
       JOIN claims c ON c.tenant = f.tenant AND c.source_fact_id = f.id AND c.recorded_to IS NULL
       JOIN memory_provenance p ON p.tenant = f.tenant AND p.memory_kind = 'fact' AND p.memory_id = f.id AND p.state = 'live'
       JOIN entries en ON en.tenant = p.tenant AND en.id = p.entry_id
      WHERE ${scope.clauses.join(" AND ")}
        AND f.tenant = en.tenant AND f.kind = 'directive' AND f.status = 'active'
      LIMIT $${String(params.length)}`,
    params,
  )
  const named = [...new Set(entryIds)]
  const reach = new Map<string, ReadonlySet<string>>()
  const directives: Directive[] = []
  for (const row of rows.rows) {
    const keywords = directiveKeywords(row.keywords)
    const at = directiveTime(row.said_at)
    if (keywords.length === 0 || Number.isNaN(at)) continue
    let inReach = reach.get(row.fact_id)
    if (inReach === undefined) {
      inReach = await entriesInDirectiveReach(engine.db, engine.tenant, { factId: row.fact_id, entryId: row.entry_id }, named)
      reach.set(row.fact_id, inReach)
    }
    const reached = inReach
    const outside = new Set(named.filter((id) => !reached.has(id)))
    directives.push({ spaceId: row.space_id, keywords, at, ...(outside.size === 0 ? {} : { outside }) })
  }
  return directives
}

function stampTime(line: string): number | undefined {
  const match = TURN_STAMP.exec(line)
  if (match === null) return undefined
  const [, y, mo, d, h, mi] = match
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi))
}

/**
 * A sentence is covered when it contains the directive's first keyword as a word (`keywordOccursIn`), the one the
 * prompt asks to be the name or noun that identifies the target. Requiring every keyword missed real targets: the model adds loose companions ("她的") that
 * the forgotten sentence does not contain.
 */
function covers(directive: Directive, normalizedSentence: string): boolean {
  const primary = directive.keywords[0]
  return primary !== undefined && keywordOccursIn(normalizedSentence, primary)
}

function maskLine(line: string, directives: readonly Directive[]): string {
  const stamp = TURN_STAMP.exec(line)?.[0] ?? ""
  const parts = sentencesOf(line.slice(stamp.length))
  let changed = false
  const masked = parts.map(({ body, end }) => {
    if (body.trim() === "" || !directives.some((directive) => covers(directive, normalized(body)))) return body + end
    changed = true
    const lead = body.length - body.trimStart().length
    return `${body.slice(0, lead)}${MASKED_SENTENCE}${end === "" ? "" : " "}`
  })
  return changed ? stamp + masked.join("").trimEnd() : line
}

/**
 * Masks the sentences of one piece of evidence that a directive covers. `itemTime` (ms) dates lines that carry no
 * message stamp; when it is unknown, unstamped lines are treated as older than every directive.
 */
export function maskByDirectives(text: string, directives: readonly Directive[], itemTime: number | undefined): string {
  if (directives.length === 0) return text
  let lineTime = itemTime ?? Number.NEGATIVE_INFINITY
  let changed = false
  const lines = text.split("\n").map((line) => {
    lineTime = stampTime(line) ?? lineTime
    const applicable = directives.filter((directive) => lineTime < directive.at)
    if (applicable.length === 0) return line
    const masked = maskLine(line, applicable)
    if (masked !== line) changed = true
    return masked
  })
  return changed ? lines.join("\n") : text
}

/** Masks every item of a pack that a directive of its own Space covers. Items without a Space are left alone. */
export function maskItemsByDirectives<T extends { readonly text: string; readonly space_id?: string | undefined; readonly entry_id?: string | undefined; readonly occurred_at?: string | undefined; readonly modified_at?: string | undefined }>(
  items: readonly T[],
  directives: readonly Directive[],
): readonly T[] {
  if (directives.length === 0) return items
  return items.map((item) => {
    const own = directives.filter((directive) => directive.spaceId === item.space_id
      && !(item.entry_id !== undefined && directive.outside?.has(item.entry_id) === true))
    if (own.length === 0) return item
    const dated = Date.parse(item.occurred_at ?? item.modified_at ?? "")
    const text = maskByDirectives(item.text, own, Number.isNaN(dated) ? undefined : dated)
    return text === item.text ? item : { ...item, text }
  })
}

function isSentenceBreak(char: string): boolean {
  return char === "\n" || SENTENCE_ENDS.has(char)
}

/** The part of `text` after its last sentence end or line break: the start of a sentence that runs on past `text`. */
function openSentenceTail(text: string): string {
  const chars = [...text]
  let index = chars.length
  while (index > 0 && !isSentenceBreak(chars[index - 1] ?? "")) index -= 1
  return chars.slice(index).join("")
}

/** The part of `text` before its first sentence end or line break: the rest of a sentence that began before `text`. */
function openSentenceHead(text: string): string {
  const chars = [...text]
  let index = 0
  while (index < chars.length && !isSentenceBreak(chars[index] ?? "")) index += 1
  return chars.slice(0, index).join("")
}

/**
 * `text` without a sentence cut off at one of its ends: `leading` drops everything up to and including the first
 * sentence end or line break, `trailing` everything after the last one. A text with no break at all becomes empty.
 * For text cut out of a document at an arbitrary place, before it is masked: a sentence is only judged whole, so a
 * fragment whose other half (and perhaps its keyword) was not read is not shown at all.
 */
export function wholeSentences(text: string, cut: { readonly leading: boolean; readonly trailing: boolean }): string {
  let chars = [...text]
  if (cut.leading) {
    const first = chars.findIndex(isSentenceBreak)
    chars = first === -1 ? [] : chars.slice(first + 1)
  }
  if (cut.trailing) {
    let last = chars.length - 1
    while (last >= 0 && !isSentenceBreak(chars[last] ?? "")) last -= 1
    chars = chars.slice(0, last + 1)
  }
  return chars.join("")
}

/**
 * The text before and after a quote, masked like retrieval masks a passage, for reads that return the surroundings of
 * a quote but not the quote (the evidence windows of the knowledge layer). The three parts are one run of text: a
 * sentence that begins in `before` and runs through the quote, or begins in the quote and ends in `after`, is judged
 * as a whole, so the half outside the quote is masked when the keyword stands in the other half.
 */
export function maskAroundQuote(
  parts: { readonly before: string; readonly quote: string; readonly after: string },
  directives: readonly Directive[],
  itemTime: number | undefined,
): { readonly before: string; readonly after: string } {
  if (directives.length === 0) return { before: parts.before, after: parts.after }
  const applicable = directives.filter((directive) => (itemTime ?? Number.NEGATIVE_INFINITY) < directive.at)
  const covered = (sentence: string): boolean => sentence.trim() !== "" && applicable.some((directive) => covers(directive, normalized(sentence)))
  let before = maskByDirectives(parts.before, directives, itemTime)
  let after = maskByDirectives(parts.after, directives, itemTime)
  const tail = openSentenceTail(parts.before)
  const head = openSentenceHead(parts.after)
  const quoteHead = openSentenceHead(parts.quote)
  const quoteTail = openSentenceTail(parts.quote)
  // The quote within one sentence: the sentence is tail + quote + head. Otherwise the two ends are separate sentences.
  const single = quoteHead === parts.quote
  const opening = single ? tail + parts.quote + head : tail + quoteHead
  const closing = single ? opening : quoteTail + head
  if (tail.trim() !== "" && before.endsWith(tail) && covered(opening)) {
    const lead = tail.length - tail.trimStart().length
    before = `${before.slice(0, before.length - tail.length)}${tail.slice(0, lead)}${MASKED_SENTENCE} `
  }
  if (head.trim() !== "" && after.startsWith(head) && covered(closing)) {
    after = ` ${MASKED_SENTENCE}${after.slice(head.length)}`
  }
  return { before, after }
}
