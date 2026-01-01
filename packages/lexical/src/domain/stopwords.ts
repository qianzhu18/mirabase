// English function words. Used only for optional filtering on the query side; document indexing is unchanged, and terms
// in other scripts are unaffected.
//
// Only topic-free words are listed: pronouns, articles, prepositions, auxiliaries. `may` and `will` are also a month
// and a name, which memory retrieval cannot afford to lose, so they are left out on purpose. `s`, `t`, `ll` are
// fragments the tokenizer leaves after splitting contractions.
const ENGLISH_STOPWORDS: ReadonlySet<string> = new Set([
  "a", "about", "above", "after", "again", "against", "all", "am", "an", "and", "any", "are", "as", "at",
  "be", "because", "been", "before", "being", "below", "between", "both", "but", "by",
  "can", "could",
  "d", "did", "do", "does", "doing", "don", "down", "during",
  "each",
  "few", "for", "from", "further",
  "had", "has", "have", "having", "he", "her", "here", "hers", "herself", "him", "himself", "his", "how",
  "i", "if", "in", "into", "is", "it", "its", "itself",
  "just",
  "ll",
  "m", "me", "might", "more", "most", "must", "my", "myself",
  "no", "nor", "not", "now",
  "of", "off", "on", "once", "only", "onto", "or", "other", "our", "ours", "ourselves", "out", "over", "own",
  "re",
  "s", "same", "shall", "she", "should", "so", "some", "such",
  "t", "than", "that", "the", "their", "theirs", "them", "themselves", "then", "there", "these", "they",
  "this", "those", "through", "to", "too",
  "under", "until", "up", "us",
  "ve", "very",
  "was", "we", "were", "what", "when", "where", "which", "while", "who", "whom", "whose", "why", "with",
  "would",
  "you", "your", "yours", "yourself", "yourselves",
])

export function isStopword(token: string): boolean {
  return ENGLISH_STOPWORDS.has(token)
}
