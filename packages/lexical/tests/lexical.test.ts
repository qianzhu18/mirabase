import { describe, expect, test } from "vitest"
import { chunkIndexText, documentTokens, ftsDocument, ftsQuery, lexicalQuery, pairedQuoteSpans, replacePairedQuotes, segmentForFts } from "@mirabase/lexical"

describe("tokenize", () => {
  test("mixes ascii words and cjk bigrams", () => {
    expect(segmentForFts("evo引擎 v2")).toEqual(["evo", "引擎", "v2"])
    expect(segmentForFts("深海热液")).toEqual(["深海", "海热", "热液"])
  })

  test("query and document segmentation agree", () => {
    const doc = ftsDocument("管状蠕虫依靠化能合成")
    for (const token of segmentForFts("管状蠕虫")) {
      expect(doc).toContain(token)
    }
  })

  test("fts query joins tokens with OR and dedupes", () => {
    expect(ftsQuery("测试 测试")).toBe("测试")
    expect(ftsQuery("a b")).toBe("a | b")
  })
})

describe("chunkIndexText", () => {
  test("a title is joined on its own line before the text", () => {
    expect(chunkIndexText("离线同步方案", "第一段正文。")).toBe("离线同步方案\n第一段正文。")
  })

  test("whitespace around the title is trimmed", () => {
    expect(chunkIndexText("  离线同步方案  ", "正文。")).toBe("离线同步方案\n正文。")
  })

  test("a null title returns the text unchanged, without an extra line break", () => {
    expect(chunkIndexText(null, "正文。")).toBe("正文。")
  })

  test("an undefined title returns the text unchanged", () => {
    expect(chunkIndexText(undefined, "正文。")).toBe("正文。")
  })

  test("an empty title returns the text unchanged", () => {
    expect(chunkIndexText("", "正文。")).toBe("正文。")
  })

  test("a whitespace-only title counts as no title", () => {
    expect(chunkIndexText("   \n\t  ", "正文。")).toBe("正文。")
  })
})

describe("the index text from chunkIndexText lets title terms take part in FTS matching", () => {
  test("title bigrams overlap the query tokens while the text alone does not contain the term", () => {
    const title = "离线同步方案"
    const body = "这段内容完全没有提到那两个具体的领域词汇，只讲无关的家常。"
    const indexText = chunkIndexText(title, body)

    // Negative control: the text alone must not yield the title-only bigram `线同`; otherwise the overlap below would not
    // prove the title contributes.
    const bodyOnlyTokens = new Set(segmentForFts(body))
    expect(bodyOnlyTokens.has("线同")).toBe(false)

    const queryTokens = new Set(segmentForFts("离线同步"))
    const indexTokens = new Set(segmentForFts(indexText))
    const intersection = [...queryTokens].filter((token) => indexTokens.has(token))
    expect(intersection.length).toBeGreaterThan(0)
    expect(indexTokens.has("线同")).toBe(true)

    // The to_tsquery operand from ftsQuery also contains the title bigram, which is what
    // `to_tsquery('simple', …) @@ chunks.fts` matches on.
    expect(ftsQuery("离线同步")).toContain("线同")
  })

  test("without a title the index text and its tokens equal those of the text", () => {
    const body = "没有标题的一段正文。"
    expect(segmentForFts(chunkIndexText(null, body))).toEqual(segmentForFts(body))
  })
})


describe("non-ASCII alphabetic scripts", () => {
  test("Cyrillic, Greek, Arabic and Thai each form words, with case folding", () => {
    expect(segmentForFts("Привет мир")).toEqual(["привет", "мир"])
    expect(segmentForFts("Καλημέρα κόσμε")).toEqual(["καλημέρα", "κόσμε"])
    expect(segmentForFts("مرحبا بالعالم")).toEqual(["مرحبا", "بالعالم"])
    expect(segmentForFts("สวัสดี ครับ")).toEqual(["สวัสดี", "ครับ"])
  })

  test("an accented Latin word is not split at the accent (combining forms are composed by NFKC)", () => {
    expect(segmentForFts("café crème")).toEqual(["café", "crème"])
    expect(segmentForFts("café")).toEqual(["café"])
    expect(segmentForFts("Straße naïve")).toEqual(["straße", "naïve"])
  })

  test("next to CJK the word still splits at the boundary and CJK still yields bigrams", () => {
    expect(segmentForFts("café咖啡馆")).toEqual(["café", "咖啡", "啡馆"])
    expect(documentTokens("Москва北京")).toEqual(["москва", "北京", "北", "京"])
  })

  test("document and query sides agree on non-ASCII words", () => {
    const doc = ftsDocument("Встреча в кафе «Ромашка»")
    expect(segmentForFts("кафе Ромашка")).toEqual(["кафе", "ромашка"])
    for (const token of segmentForFts("кафе Ромашка")) expect(doc.split(" ")).toContain(token)
  })
})

describe("word-char edge cases", () => {
  test("`々〆〇` are handled as CJK", () => {
    expect(segmentForFts("人々")).toEqual(["人々"])
    expect(segmentForFts("時々刻々")).toEqual(["時々", "々刻", "刻々"])
    expect(segmentForFts("〇〇年")).toEqual(["〇〇", "〇年"])
    expect(segmentForFts("〆切")).toEqual(["〆切"])
    expect(documentTokens("人々")).toEqual(["人々", "人", "々"])
  })

  test("leading or isolated combining marks and selectors yield no token", () => {
    expect(segmentForFts("\u0301abc")).toEqual(["abc"])
    expect(segmentForFts("\u0301")).toEqual([])
    expect(segmentForFts("\u2764\uFE0F ok")).toEqual(["ok"])
    expect(segmentForFts("\uFE0F")).toEqual([])
    expect(segmentForFts("\u{E0100}")).toEqual([])
    expect(segmentForFts("ok \u0E31")).toEqual(["ok"])
  })

  test("a combining mark after a CJK character is a separator", () => {
    expect(segmentForFts("中\u0301文")).toEqual(["中", "文"])
  })

  test("variation selectors are dropped: a character yields the same token with or without one", () => {
    expect(segmentForFts("葛\u{E0100}城")).toEqual(segmentForFts("葛城"))
    expect(documentTokens("葛\u{E0100}城")).toEqual(["葛城", "葛", "城"])
    expect(documentTokens("深海\uFE0F热液")).toEqual(documentTokens("深海热液"))
  })

  test("a combining mark after a word stays in the word", () => {
    expect(segmentForFts("\u0E01\u0E31\u0E19")).toEqual(["\u0E01\u0E31\u0E19"])
    expect(segmentForFts("x\u0353y")).toEqual(["x\u0353y"])
  })

  test("a token has at most 64 code points, truncated the same way on both sides", () => {
    const thai = "\u0E01".repeat(3000)
    expect(segmentForFts(thai)).toEqual(["\u0E01".repeat(64)])
    expect(documentTokens(thai)).toEqual(["\u0E01".repeat(64)])
    expect(segmentForFts(`${"a".repeat(100)} b`)).toEqual(["a".repeat(64), "b"])
    // A run of combining marks cannot push a word past the limit either.
    expect([...(segmentForFts(`a${"\u0301".repeat(5000)}`)[0] ?? "")].length).toBe(64)
    for (const token of segmentForFts(thai)) expect(new TextEncoder().encode(token).byteLength).toBeLessThan(2047)
  })
})

describe("paired quotes", () => {
  const legacy = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((match) => `${match.index}:${match[0]}`)
  const pairs = [['"', '"'], ["“", "”"], ["「", "」"], ["『", "』"], ["《", "》"]] as const
  test("matches the former regex case by case", () => {
    const alphabet = ['"', "“", "”", "「", "」", "『", "』", "《", "》", "a", " ", "中"]
    let state = 11
    const next = (): number => { state = (state * 1_103_515_245 + 12_345) % 2_147_483_648; return state / 2_147_483_648 }
    for (let round = 0; round < 5_000; round += 1) {
      let text = ""
      for (let index = Math.floor(next() * 16); index > 0; index -= 1) text += alphabet[Math.floor(next() * alphabet.length)]
      expect(pairedQuoteSpans(text, pairs.slice(0, 3), true).map((span) => `${span.start}:${text.slice(span.start, span.end)}`), text)
        .toEqual(legacy(text, /"([^"]*)"|“([^”]*)”|「([^」]*)」/g))
      expect(pairedQuoteSpans(text, pairs, false).map((span) => `${span.start}:${text.slice(span.start, span.end)}`), text)
        .toEqual(legacy(text, /"([^"]+)"|“([^”]+)”|「([^」]+)」|『([^』]+)』|《([^》]+)》/gu))
    }
  })
  test("tens of thousands of unclosed quotes run in linear time", () => {
    const started = performance.now()
    for (const text of ["“".repeat(60_000), `${"「".repeat(30_000)}」${"“".repeat(30_000)}`, `"${"“".repeat(60_000)}`]) {
      replacePairedQuotes(text, pairs, true, () => " ")
      lexicalQuery(text)
    }
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})
