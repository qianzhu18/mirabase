/**
 * The language a stored document is written in, for the memories distilled from it (`documentMemory` in
 * `consolidation/entry-distillation.ts`).
 *
 * Deterministic and cheap: letters are counted by script over the first part of the text, and the language is named only
 * when one script clearly dominates. Latin text is named English only when common English function words make up a fair
 * share of its words; other Latin-script languages (French, Spanish, German…) are left unnamed, and the prompt then asks
 * for the document's own language without naming it. Code, numbers and punctuation count for nothing.
 */

const SAMPLE_CHARS = 6_000
/** Share of counted letters one script needs before the document is said to be in it. */
const DOMINANT_SHARE = 0.6
/** Below this many letters there is nothing to judge. */
const MIN_LETTERS = 12

const SCRIPTS: readonly { readonly tag: string; readonly pattern: RegExp }[] = [
  { tag: "ja", pattern: /[\p{Script=Hiragana}\p{Script=Katakana}]/u },
  { tag: "ko", pattern: /\p{Script=Hangul}/u },
  { tag: "zh", pattern: /\p{Script=Han}/u },
  { tag: "ru", pattern: /\p{Script=Cyrillic}/u },
  { tag: "ar", pattern: /\p{Script=Arabic}/u },
  { tag: "latin", pattern: /\p{Script=Latin}/u },
]

const ENGLISH_WORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is", "are", "was", "were", "be", "by", "at", "as",
  "it", "this", "that", "from", "we", "our", "not", "will", "can", "should", "must", "when", "if", "has", "have", "use",
])
/** Share of Latin words that must be English function words. English prose is about 0.3–0.5; French or German under 0.1. */
const ENGLISH_SHARE = 0.15

/**
 * A language tag (`en`, `zh`, `ja`, `ko`, `ru`, `ar`) when the document is clearly in that language, `undefined` when it
 * cannot be told (mixed, too short, or a Latin-script language other than English).
 */
export function documentLanguage(text: string): string | undefined {
  const sample = text.slice(0, SAMPLE_CHARS)
  const counts = new Map<string, number>()
  let letters = 0
  for (const char of sample) {
    if (!/\p{L}/u.test(char)) continue
    const script = SCRIPTS.find((candidate) => candidate.pattern.test(char))
    if (script === undefined) continue
    letters += 1
    counts.set(script.tag, (counts.get(script.tag) ?? 0) + 1)
  }
  if (letters < MIN_LETTERS) return undefined
  // Japanese mixes kana with Han: any real share of kana makes it Japanese.
  const kana = counts.get("ja") ?? 0
  const han = counts.get("zh") ?? 0
  if (kana >= 0.1 * (kana + han) && kana + han >= DOMINANT_SHARE * letters) return "ja"
  const [tag, count] = [...counts].filter(([name]) => name !== "ja").sort((a, b) => b[1] - a[1])[0] ?? ["", 0]
  if (count < DOMINANT_SHARE * letters) return undefined
  if (tag !== "latin") return tag
  const words = sample.toLowerCase().match(/\p{Script=Latin}+/gu) ?? []
  if (words.length === 0) return undefined
  const english = words.filter((word) => ENGLISH_WORDS.has(word)).length
  return english >= ENGLISH_SHARE * words.length ? "en" : undefined
}
