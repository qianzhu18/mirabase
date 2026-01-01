/**
 * Lexical floor for the `fast` tier: whether a chunk's text covers the task.
 *
 * The candidate layer's criterion (`compileLexicalCoverage`) needs at least 60% of the query bigrams in the chunk. It
 * suits keyword queries: the function words of a full Chinese question push the ratio below 60%, and when a sentence
 * asks two things each file covers only half.
 *
 * This measure works per clause and per character, and runs only when the original criterion fails:
 * - The task is split into clauses at punctuation and conjunctions; the whole sentence also counts as a clause.
 * - Question phrases and function characters are removed; a clause is covered when the matched bigrams cover at least
 *   60% of the remaining characters.
 * - With more than four remaining characters, at least two bigrams must match.
 * - A clause with fewer than four remaining characters does not count on its own; the whole sentence is exempt.
 *
 * Only Chinese bigrams are considered; English and digits stay with the original criterion. Pure function that reads no
 * flags; only the `/v2` context router calls it, in the `fast` tier.
 */

const CJK_CHAR = /[々-〇㐀-䶿一-鿿豈-﫿]/u
/**
 * Characters from question words and particles. The set is kept small: a larger one would break content words such as
 * “会议” and “不要”.
 */
const FUNCTION_CHARS = new Set([..."的了是吗呢吧啊么什哪怎何谁几"])
const BREAK = /[\s，。；：、！？,.;:!?()（）【】[\]"'“”‘’《》<>|/\\]+/u
/** A conjunction splits only with at least two characters on each side, so “世界和平” stays whole. */
const CONJUNCTION = /(?<=[^\s]{2})(?:以及|还有|并且|和|与|及|或)(?=[^\s]{2})/u
/** Question phrases, which are not content to find. Longer phrases come first so that they are removed whole. */
const QUESTION_PHRASES = /多长时间|什么时候|有没有|有多少|怎么样|是什么|是多少|多少|什么|哪天|哪个|哪些|哪里|怎么|如何|是否|多久|几天|几个/gu
const MIN_CLAUSE_CHARS = 4
const MIN_COVERAGE = 0.6
const MIN_MATCHED_BIGRAMS = 2

/**
 * The Chinese characters left after removing question phrases and function characters: the content the sentence asks
 * for. `task-clauses.ts` uses it to decide whether a clause is searched separately.
 */
export function contentChars(text: string): readonly string[] {
  return [...text.normalize("NFKC").replace(QUESTION_PHRASES, " ")].filter((char) => CJK_CHAR.test(char) && !FUNCTION_CHARS.has(char))
}

function clausesOf(task: string): readonly string[] {
  return task.split(BREAK).flatMap((part) => [part, ...part.split(CONJUNCTION)]).filter((part) => part !== "")
}

/** Returns a predicate that tells whether the matched terms cover the task. */
export function taskLexicalCoverage(task: string): (matchedTerms: readonly string[]) => boolean {
  const whole = contentChars(task)
  const clauses = [
    ...(whole.length >= 2 ? [whole] : []),
    ...[...new Set(clausesOf(task))].map(contentChars).filter((chars) => chars.length >= MIN_CLAUSE_CHARS),
  ]
  if (clauses.length === 0) return () => false
  return (matchedTerms) => {
    const bigrams = new Set(matchedTerms.filter((term) => {
      const chars = [...term]
      return chars.length === 2 && chars.every((char) => CJK_CHAR.test(char))
    }))
    if (bigrams.size === 0) return false
    return clauses.some((chars) => {
      const covered = new Set<number>()
      let matched = 0
      for (let index = 0; index + 1 < chars.length; index += 1) {
        if (!bigrams.has(`${chars[index] ?? ""}${chars[index + 1] ?? ""}`)) continue
        covered.add(index)
        covered.add(index + 1)
        matched += 1
      }
      const enough = chars.length > MIN_CLAUSE_CHARS ? MIN_MATCHED_BIGRAMS : 1
      return matched >= enough && covered.size / chars.length >= MIN_COVERAGE
    })
  }
}
