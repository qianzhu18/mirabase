import type { ChunkHit } from "../chunk-hit.js"
import { contentChars } from "./task-coverage.js"

/**
 * When one task asks for several things, reranking the whole sentence dilutes the score of content that matches only
 * one of them, and it falls below the relevance floor. Tiers that use a model search and rerank each clause separately
 * and merge the hits that pass their own clause's floor.
 *
 * Pure functions for splitting and merging. Splits at punctuation, and at a Chinese conjunction only when both sides are
 * requests of their own (`conjunctionClauses`): a short coordinated noun phrase (“A 方案和 B 方案的成本”) stays whole,
 * because splitting it would drop the shared head. English “and” is not split: semantic retrieval handles coordination.
 */

const CJK_CHAR = /[々-〇㐀-䶿一-鿿豈-﫿]/u
/**
 * Chinese punctuation always splits. An English comma or period splits only when followed by whitespace, so `v2.4` and
 * `1,000` stay whole.
 */
const CLAUSE_BREAK = /[，。；！？;!?\n]+|[,.]\s+/u
const MIN_CJK_CLAUSE_CHARS = 4
const MIN_LATIN_CLAUSE_CHARS = 12
/**
 * Each extra clause costs one embedding and one rerank. Clauses beyond the third are left to the whole-sentence pass.
 */
export const MAX_TASK_CLAUSES = 3

function longEnough(clause: string): boolean {
  const chars = [...clause].filter((char) => char.trim() !== "")
  return chars.length >= (chars.some((char) => CJK_CHAR.test(char)) ? MIN_CJK_CLAUSE_CHARS : MIN_LATIN_CLAUSE_CHARS)
}

/** English words that only express a question or a reference; they retrieve nothing on their own. */
const LATIN_FUNCTION_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "could", "did", "do", "does", "for", "from", "had", "has", "have",
  "he", "her", "him", "his", "how", "i", "if", "in", "is", "it", "its", "me", "my", "of", "on", "or", "our", "she", "should", "so", "that",
  "the", "their", "them", "then", "there", "these", "they", "this", "those", "to", "us", "was", "we", "were", "what", "when", "where",
  "which", "who", "whom", "whose", "why", "will", "with", "would", "you", "your",
])
const LATIN_WORD = /[A-Za-z0-9][A-Za-z0-9_'-]*/gu
/**
 * Minimum content units for a clause to be searched separately: two CJK characters count as one unit, one English
 * non-function word counts as one.
 */
const MIN_CLAUSE_CONTENT_UNITS = 2

/**
 * Whether a clause has something of its own to find. A clause that is only a question form with no subject matches any
 * passage on the topic, and interleaving its hits would add unrelated evidence. Such a clause is left to the
 * whole-sentence pass.
 */
function standsAlone(clause: string): boolean {
  return contentUnits(clause) >= MIN_CLAUSE_CONTENT_UNITS
}

/**
 * Chinese conjunctions that can join two requests in one sentence without punctuation (2026-12-02 field test:
 * “当前外部客户报告单位和CSV列顺序是什么？” reranked as a whole put the unit rule under the floor). Longer ones first.
 */
const CONJUNCTION = /以及|还有|并且|和|与|及/gu
/** Words that contain a conjunction character but are not a conjunction there. */
const CONJUNCTION_WORDS = new Set([
  "总和", "和平", "和谐", "温和", "缓和", "柔和", "和解", "暖和", "附和", "调和", "和睦", "和气", "随和", "饱和", "共和", "讲和",
  "参与", "给与", "与否", "与会", "赋与",
  "涉及", "提及", "及时", "普及", "波及", "顾及", "危及", "及格", "不及", "来及", "及早", "及其",
  "和服", "和田", "和尚", "和弦", "和约", "和局",
])
/**
 * Common Chinese surnames. A single one right before 和/与/及 is most likely the first character of a name (“张和明”),
 * not the end of a request: the split is refused.
 */
const SURNAMES = new Set([..."王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤"])
/**
 * A right side that compares or aggregates (“……的差值”, “……的区别”, “总额”) asks one thing about both sides; splitting
 * would leave the left side without its head (“计算第一季度”).
 */
const SHARED_HEAD = /差值|差额|差别|区别|异同|对比|比较|相比|分别|总和|之和|合计|总额|总计|总共|一共|共计/u
/**
 * The left side of a conjunction split needs at least this many content units (`standsAlone` counts them): a request
 * with its own subject and head, not one item of a coordinated noun phrase.
 */
const MIN_LEFT_CONJUNCTION_UNITS = 3
/** A side that starts with a structural particle is a fragment of a phrase, not a request. */
const PARTICLE_START = /^[的地得之]/u

function contentUnits(clause: string): number {
  const latin = (clause.match(LATIN_WORD) ?? []).filter((word) => !LATIN_FUNCTION_WORDS.has(word.toLowerCase())).length
  return Math.floor(contentChars(clause).length / 2) + latin
}

function isConjunctionAt(text: string, index: number, conjunction: string): boolean {
  if (conjunction.length > 1) return true
  const before = `${text[index - 1] ?? ""}${conjunction}`
  const after = `${conjunction}${text[index + 1] ?? ""}`
  return !CONJUNCTION_WORDS.has(before) && !CONJUNCTION_WORDS.has(after)
}

/**
 * Splits one punctuation clause at Chinese conjunctions, but only where both sides are requests of their own: the left
 * side has `MIN_LEFT_CONJUNCTION_UNITS`, the right side stands alone, neither starts with a particle, the right side
 * has no 的 and no comparison or aggregate head (`SHARED_HEAD`), and the character before a single-character
 * conjunction is not a surname. Otherwise the clause is returned whole: a missed split costs only the whole-sentence
 * pass, a wrong one adds a head-less pass. Splits are taken left to right, so “X和Y以及Z” can give three clauses.
 */
function conjunctionClauses(clause: string): readonly string[] {
  const parts: string[] = []
  let rest = clause
  let start = 0
  for (const match of clause.matchAll(CONJUNCTION)) {
    const index = match.index
    if (index < start || !isConjunctionAt(clause, index, match[0])) continue
    const left = clause.slice(start, index).trim()
    const right = clause.slice(index + match[0].length).trim()
    if (PARTICLE_START.test(left) || PARTICLE_START.test(right)) continue
    // “A和B的C”: the head after 的 may belong to both sides (“浦东新区和徐汇区的房价”), so the split is refused whenever
    // the right side has a 的; a comparison or aggregate on the right always belongs to both.
    if (right.includes("的") || SHARED_HEAD.test(right)) continue
    if (match[0].length === 1 && SURNAMES.has(clause[index - 1] ?? "")) continue
    if (contentUnits(left) < MIN_LEFT_CONJUNCTION_UNITS || !longEnough(right) || !standsAlone(right)) continue
    parts.push(left)
    start = index + match[0].length
    rest = right
  }
  return parts.length === 0 ? [clause] : [...parts, rest]
}

/**
 * Returns the clauses worth searching separately, in their original order, at most `MAX_TASK_CLAUSES`. Returns an empty
 * list when fewer than two clauses qualify: the whole-sentence pass already covers the task.
 */
export function taskClauses(task: string): readonly string[] {
  const clauses = [...new Set(task.split(CLAUSE_BREAK).map((clause) => clause.trim()).flatMap(conjunctionClauses)
    .map((clause) => clause.trim()).filter((clause) => longEnough(clause) && standsAlone(clause)))]
  return clauses.length < 2 ? [] : clauses.slice(0, MAX_TASK_CLAUSES)
}

/**
 * Interleaves the whole-sentence hits with each clause's hits: the best hit of every pass goes first, so a tight budget
 * drops the tails. A chunk found by several passes is kept once with its highest score; all scores are reranker
 * relevance and comparable. Order within a pass is preserved.
 */
export function interleaveClauseHits(whole: readonly ChunkHit[], clauses: readonly (readonly ChunkHit[])[]): readonly ChunkHit[] {
  const best = new Map<string, ChunkHit>()
  const order: string[] = []
  const lists = [whole, ...clauses]
  const depth = Math.max(0, ...lists.map((hits) => hits.length))
  for (let rank = 0; rank < depth; rank += 1) {
    for (const hits of lists) {
      const hit = hits[rank]
      if (hit === undefined) continue
      const seen = best.get(hit.chunk_id)
      if (seen === undefined) order.push(hit.chunk_id)
      if (seen === undefined || hit.score > seen.score) best.set(hit.chunk_id, hit)
    }
  }
  return order.flatMap((chunkId) => best.get(chunkId) ?? [])
}
