export {
  chunkIndexText,
  documentTokens,
  escapeLikePattern,
  ftsDocument,
  ftsQuery,
  lexicalQuery,
  normalizeForMatch,
  segmentForFts,
  type LexicalQuery,
  type LexicalQueryOptions,
} from "./domain/tokenize.js"
export { pairedQuoteSpans, replacePairedQuotes, type QuotePair, type QuotedSpan } from "./domain/paired-quotes.js"
