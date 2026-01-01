import { lexicalQuery, type LexicalQueryOptions } from "@mirabase/lexical"

// Same CJK range as the lexical tokenizer. A single coincidental bigram cannot stand for a whole Chinese query.
const CJK = /[々-〇㐀-䶿一-鿿豈-﫿぀-ヿ가-힯]/u
const MIN_CJK_COVERAGE = 0.6

/**
 * Shared by both FTS read paths: a short query must be fully covered, a long one needs at least 60% of its Chinese
 * terms.
 */
export function compileLexicalCoverage(query: string, vector: string, params: unknown[], options?: LexicalQueryOptions): string {
  const lexical = lexicalQuery(query, undefined, options)
  const cjk = lexical.terms.filter((term) => CJK.test(term))
  // A phrase is already fully constrained by the main tsquery; a one- or two-character query has a single term.
  if (lexical.phrased || cjk.length < 2) return "TRUE"

  params.push(cjk)
  const termsParam = `$${params.length}::text[]`
  const minimum = cjk.length <= 3 ? cjk.length : Math.ceil(cjk.length * MIN_CJK_COVERAGE)
  const coverage = `(SELECT count(*) FROM unnest(${termsParam}) AS coverage_term(value)
    WHERE ${vector} @@ to_tsquery('simple', coverage_term.value)) >= ${minimum}`

  // Keeps English OR semantics and mixed Chinese-English queries. Latin terms from old indexes go through the same
  // lexical builder for compatibility.
  const alternative = lexicalQuery(lexical.terms.filter((term) => !CJK.test(term)).join(" ")).match
  if (alternative === "") return coverage
  params.push(alternative)
  return `(${coverage} OR ${vector} @@ to_tsquery('simple', $${params.length}))`
}
