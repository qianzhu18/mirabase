import { expect, test } from "vitest"

import { sparseTermId, sparseVectorFor } from "./sparse.js"
import { chunkIndexText, documentTokens, segmentForFts } from "@mirabase/lexical"

/**
 * The sparse vector is the lexical channel's representation in an external index. Its one correctness requirement is
 * using the same tokenizer as PostgreSQL FTS: otherwise a query hits on one side and not the other, and RRF fusion
 * hides the mismatch as a ranking difference.
 */

test("terms come exactly from the FTS document-side tokenizer", () => {
  const text = "分布式存储 and Postgres FTS 一起用"
  const vector = sparseVectorFor(text)

  // The expected terms are computed by the tokenizer, not copied by hand. The sparse vector is the document-side
  // representation, like `chunks.fts` (`ftsDocument`): bigrams plus a unigram for each Chinese character.
  const expected = new Set(documentTokens(text).map(sparseTermId))
  expect(new Set(vector.indices)).toEqual(expected)
  expect(vector.indices).toHaveLength(expected.size)
})

test("Chinese uses bigrams plus unigrams like the FTS document side, not whole sentences", () => {
  const vector = sparseVectorFor("知识库")
  // On the FTS document side "知识库" yields the bigrams `知识` / `识库` and the unigrams `知` / `识` / `库`, so a one-character
  // query can match the text.
  expect(new Set(vector.indices)).toEqual(new Set(["知识", "识库", "知", "识", "库"].map(sparseTermId)))
  // The query side emits only bigrams for a multi-character query.
  expect(segmentForFts("知识库")).toEqual(["知识", "识库"])
})

test("values are raw term frequencies, without BM25 weights or length normalization", () => {
  const vector = sparseVectorFor("cat cat cat dog")
  const at = (token: string): number => {
    const position = vector.indices.indexOf(sparseTermId(token))
    return position === -1 ? 0 : (vector.values[position] ?? 0)
  }
  // IDF and avgdl are corpus statistics that only the index knows for its current contents. Values computed in the
  // engine would reflect PostgreSQL document frequencies and be wrong while the index is partly filled.
  expect(at("cat")).toBe(3)
  expect(at("dog")).toBe(1)
})

test("indices are ascending and unique as part of the wire format", () => {
  const vector = sparseVectorFor("重复 重复 的 词 应该 只 出现 一次 repeat repeat")
  const sorted = [...vector.indices].sort((left, right) => left - right)
  expect(vector.indices).toEqual(sorted)
  expect(new Set(vector.indices).size).toBe(vector.indices.length)
  expect(vector.values).toHaveLength(vector.indices.length)
})

test("term ids are a pure function: a word maps to the same u32 in every process", () => {
  expect(sparseTermId("knowledge")).toBe(sparseTermId("knowledge"))
  expect(sparseTermId("knowledge")).not.toBe(sparseTermId("knowledg"))
  for (const token of ["a", "知识", "", "x".repeat(200), "混合mixed中英"]) {
    const id = sparseTermId(token)
    expect(Number.isInteger(id)).toBe(true)
    expect(id).toBeGreaterThanOrEqual(0)
    expect(id).toBeLessThanOrEqual(0xffffffff)
  }
})

test("empty text gives an empty vector, not an all-zero dense shape", () => {
  expect(sparseVectorFor("")).toEqual({ indices: [], values: [] })
  expect(sparseVectorFor("   \n\t  ")).toEqual({ indices: [], values: [] })
})

test("title terms are in the sparse vector because it uses the same input text as fts", () => {
  // `chunks.text` holds only the content, while `fts` is computed from title plus content. A sparse vector over the
  // content alone would systematically miss queries by title in the external index.
  const body = "第三节讲的是租约续期。"
  const withTitle = sparseVectorFor(chunkIndexText("分布式系统笔记", body))
  const bodyOnly = sparseVectorFor(body)

  const titleTerm = sparseTermId("分布")
  expect(withTitle.indices).toContain(titleTerm)
  expect(bodyOnly.indices).not.toContain(titleTerm)
})

test("chunkIndexText returns the text unchanged for an empty title, with no leading newline", () => {
  expect(chunkIndexText(null, "正文")).toBe("正文")
  expect(chunkIndexText("", "正文")).toBe("正文")
  expect(chunkIndexText("   ", "正文")).toBe("正文")
  expect(chunkIndexText(" 标题 ", "正文")).toBe("标题\n正文")
})
