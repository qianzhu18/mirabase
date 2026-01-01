/** ECMAScript whitespace, also supplied to PostgreSQL's btrim by source routing. */
export const SOURCE_QUOTE_WHITESPACE = " \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

/** A derived projection cannot cite an Entry without a verbatim, nonblank source quote. */
export function sourceQuoteMatches(content: string, quote: unknown): quote is string {
  return typeof quote === "string" && quote.trim().length > 0 && content.includes(quote)
}
