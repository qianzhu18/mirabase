import { describe, expect, test } from "vitest"
import {
  documentTokens,
  escapeLikePattern,
  ftsDocument,
  ftsQuery,
  lexicalQuery,
  normalizeForMatch,
  segmentForFts,
} from "@mirabase/lexical"

// Documents and queries must go through the same normalization, or the two sides never match.

const SOFT_HYPHEN = String.fromCodePoint(0xad)
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b)
const WORD_JOINER = String.fromCodePoint(0x2060)
const BOM = String.fromCodePoint(0xfeff)
const IDEOGRAPHIC_SPACE = String.fromCodePoint(0x3000)

describe("normalizeForMatch", () => {
  test("NFKC folds full-width Latin and digits to half-width", () => {
    expect(normalizeForMatch("ＳｗｉｆｔＵＩ ２０２４")).toBe("SwiftUI 2024")
  })

  test("soft hyphen, zero-width space, word joiner and BOM are not characters", () => {
    const input = `co${SOFT_HYPHEN}operate 深${ZERO_WIDTH_SPACE}海 a${WORD_JOINER}b ${BOM}猫`
    expect(normalizeForMatch(input)).toBe("cooperate 深海 ab 猫")
  })

  test("a CJK word split by a single line break is rejoined; a blank line is not", () => {
    expect(normalizeForMatch("深海\n热液")).toBe("深海热液")
    expect(normalizeForMatch(`深海  \r\n${IDEOGRAPHIC_SPACE}热液`)).toBe("深海热液")
    expect(normalizeForMatch("深海\n\n热液")).toBe("深海\n\n热液")
    expect(normalizeForMatch("iOS\n17")).toBe("iOS\n17")
  })
})

describe("document-side and query-side tokenization", () => {
  test("single CJK characters in the text are indexed, so a one-character query matches", () => {
    const doc = documentTokens("我家的猫很可爱")
    expect(segmentForFts("猫")).toEqual(["猫"])
    expect(doc).toContain("猫")
  })

  test("document bigrams stay adjacent in text order; unigrams are appended and do not break phrase positions", () => {
    expect(documentTokens("深海热液")).toEqual(["深海", "海热", "热液", "深", "海", "热", "液"])
    expect(ftsDocument("evo引擎")).toBe("evo 引擎 引 擎")
  })

  test("a multi-character query yields bigrams only, so an OR query does not match the whole library", () => {
    expect(segmentForFts("深海热液")).toEqual(["深海", "海热", "热液"])
  })

  test("a full-width query matches half-width text and vice versa", () => {
    expect(segmentForFts("ＳｗｉｆｔＵＩ")).toEqual(["swiftui"])
    expect(documentTokens("２０２４年计划")).toContain("2024")
    expect(segmentForFts("2024")).toEqual(["2024"])
  })

  test("invisible characters do not split a word", () => {
    expect(segmentForFts(`深${ZERO_WIDTH_SPACE}海`)).toEqual(["深海"])
    expect(segmentForFts(`in${SOFT_HYPHEN}formation`)).toEqual(["information"])
  })

  test("a CJK word broken across lines yields the same bigram on both sides", () => {
    expect(documentTokens("深海\n热液")).toContain("海热")
    expect(segmentForFts("深海热液")).toContain("海热")
  })
})

describe("lexicalQuery", () => {
  test("quoted text is a phrase: adjacent terms are joined by <-> and must match", () => {
    expect(lexicalQuery("\"深海热液\"").match).toBe("(深海 <-> 海热 <-> 热液)")
    expect(lexicalQuery("“深海热液” 论文").match).toBe("(深海 <-> 海热 <-> 热液)")
    expect(lexicalQuery("「沙丘」").match).toBe("沙丘")
  })

  test("phrased reflects quoted phrases only, not the text of match", () => {
    expect(lexicalQuery("\"深海热液\"").phrased).toBe(true)
    expect(lexicalQuery("\"café crème\"").match).toContain(" | ")
    expect(lexicalQuery("\"café crème\"").phrased).toBe(true)
    expect(lexicalQuery("「沙丘」").phrased).toBe(true)
    // No quotes: a single term with no operator in match is still not a phrase query.
    expect(lexicalQuery("什么").match).toBe("什么")
    expect(lexicalQuery("什么").phrased).toBe(false)
    expect(lexicalQuery("SwiftUI 性能").phrased).toBe(false)
  })

  test("without quotes the terms are ORed", () => {
    expect(lexicalQuery("SwiftUI 性能").match).toBe("swiftui | 性能")
    expect(ftsQuery("a b")).toBe("a | b")
    expect(ftsQuery("测试 测试")).toBe("测试")
  })

  test("ranking terms include phrase terms and free terms, deduplicated", () => {
    expect(lexicalQuery("\"深海热液\" 深海 论文").terms).toEqual(["深海", "海热", "热液", "论文"])
  })

  test("symbols alone give nothing to search", () => {
    expect(lexicalQuery("!!!")).toEqual({ match: "", terms: [], phrased: false })
    expect(ftsQuery("\"\"")).toBe("")
  })

  test("the 32-term budget goes to the current question first, then to conversation history", () => {
    const history =
      "我上周在读一些关于海洋生物学与深海热液喷口生态系统的文章特别是关于化能合成细菌和管状蠕虫共生关系的那部分内容"
    const query = lexicalQuery("另外那篇讲 LazyVStack 的呢", history)
    expect(query.terms).toContain("lazyvstack")
    expect(query.terms.length).toBeLessThanOrEqual(32)
    expect(query.terms.slice(0, 3)).toEqual(["另外", "外那", "那篇"])
    expect(query.match).toContain("lazyvstack")
  })

  test("quotes in conversation history do not become required phrases", () => {
    expect(lexicalQuery("价格呢", "我在看\"深海热液\"那篇").match).not.toContain("<->")
  })

  test("single quotes and tsquery operators are separators and never reach the query string", () => {
    expect(ftsQuery("a&b|c!d:e*(f)'g\\h<->")).toBe("a | b | c | d | e | f | g | h")
  })
})

describe("escapeLikePattern", () => {
  test("%, _ and backslash match literally in LIKE", () => {
    expect(escapeLikePattern("100%_a\\b")).toBe("100\\%\\_a\\\\b")
  })
})

describe("lexicalQuery compatibility with existing lexical indexes", () => {
  test("an accented Latin word also carries the term split by the legacy rules", () => {
    expect(lexicalQuery("café").match).toBe("café | caf")
    expect(lexicalQuery("café").terms).toEqual(["café"])
  })

  test("a word longer than 64 code points also carries the whole word of the legacy rules", () => {
    const long = "a".repeat(100)
    expect(lexicalQuery(long).match).toBe(`${"a".repeat(64)} | ${long}`)
  })

  test("a phrase also carries its legacy form, and either may match", () => {
    expect(lexicalQuery("\"café crème\"").match).toBe("((café <-> crème) | (caf <-> cr <-> me))")
  })

  test("a query that is the same under both rules is unchanged", () => {
    expect(lexicalQuery("SwiftUI 性能").match).toBe("swiftui | 性能")
    expect(lexicalQuery("\"深海热液\"").match).toBe("(深海 <-> 海热 <-> 热液)")
  })

  test("text with no terms under the legacy rules adds nothing", () => {
    expect(lexicalQuery("Привет мир").match).toBe("привет | мир")
  })
})

describe("lexicalQuery dropStopwords", () => {
  const drop = { dropStopwords: true }

  test("by default nothing is filtered and terms and tsquery are unchanged", () => {
    expect(lexicalQuery("What did I say").terms).toEqual(["what", "did", "i", "say"])
    expect(lexicalQuery("What did I say", undefined, {}).match).toBe("what | did | i | say")
  })

  test("English stopwords and contraction fragments are removed from terms and match", () => {
    const query = lexicalQuery("What did I say about my sister's new job?", undefined, drop)
    expect(query.terms).toEqual(["say", "sister", "new", "job"])
    expect(query.match).toBe("say | sister | new | job")
  })

  test("a query of only stopwords falls back to the original terms", () => {
    expect(lexicalQuery("What is it", undefined, drop)).toEqual(lexicalQuery("What is it"))
  })

  test("when the question has only stopwords, content words of context take over, without context's own stopwords", () => {
    expect(lexicalQuery("What is it", "the Paris trip", drop).terms).toEqual(["paris", "trip"])
  })

  test("Chinese terms are unchanged", () => {
    expect(lexicalQuery("我妹妹的新工作是什么", undefined, drop)).toEqual(lexicalQuery("我妹妹的新工作是什么"))
  })

  test("mixed Chinese and English text loses only English stopwords", () => {
    expect(lexicalQuery("the 深海 of Mariana", undefined, drop).terms).toEqual(["深海", "mariana"])
  })

  test("words inside quoted phrases are kept while stopwords outside are removed", () => {
    const query = lexicalQuery("\"to be or not\" what", undefined, drop)
    expect(query.phrased).toBe(true)
    expect(query.match).toBe("(to <-> be <-> or <-> not)")
    expect(query.terms).toEqual(["to", "be", "or", "not"])
  })

  test("months and names are not stopwords", () => {
    expect(lexicalQuery("what did Will do in May", undefined, drop).terms).toEqual(["will", "may"])
  })

  test("stopwords in legacy forms do not enter match either", () => {
    expect(lexicalQuery("the café", undefined, drop).match).toBe("café | caf")
  })

  test("stopwords do not use the 32-term budget", () => {
    const words = Array.from({ length: 32 }, (_, index) => `word${index}`).join(" the ")
    expect(lexicalQuery(words, undefined, drop).terms).toHaveLength(32)
    expect(lexicalQuery(words, undefined, drop).terms.at(-1)).toBe("word31")
  })
})
