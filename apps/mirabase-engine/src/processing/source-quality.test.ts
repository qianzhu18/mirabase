import { describe, expect, test } from "vitest"

import { isCitationReferenceText, isMirabaseAnswerSelfReference } from "./source-quality.js"

describe("self-reference detection of the Mirabase answer UI", () => {
  test("requires at least two distinct UI markers to classify an old answer screenshot", () => {
    expect(isMirabaseAnswerSelfReference("在产品资料里找的。\n可核验来源")).toBe(true)
    expect(isMirabaseAnswerSelfReference("可核验来源\n可核验来源")).toBe(false)
    expect(isMirabaseAnswerSelfReference("产品架构图：这里给出了正文片段的字段定义。")).toBe(false)
    expect(isMirabaseAnswerSelfReference("")).toBe(false)
  })

  test("matches English UI markers case-insensitively and in mixed Chinese and English text", () => {
    expect(isMirabaseAnswerSelfReference("VERIFIABLE SOURCES\nSave As Note")).toBe(true)
    expect(isMirabaseAnswerSelfReference("正文片段\nSAVE AS NOTE")).toBe(true)
    expect(isMirabaseAnswerSelfReference("SEARCHED IN Product\nGood Evening")).toBe(true)
    expect(isMirabaseAnswerSelfReference("Searched in Product\n可核验来源")).toBe(true)
  })

  test.each(["晚上好", "早上好", "下午好", "稍后阅读", "最近打开"])("recognizes a long poster with one answer marker and the home-page word \"%s\"", (home) => {
    expect(isMirabaseAnswerSelfReference(`x-product是什么\n在“产品”里找的\n${home}`)).toBe(true)
  })

  test("home-page words and a repeated single marker do not trigger alone", () => {
    expect(isMirabaseAnswerSelfReference("早上好\n稍后阅读\n最近打开")).toBe(false)
    expect(isMirabaseAnswerSelfReference("Searched in Product\nSearched in Product")).toBe(false)
    expect(isMirabaseAnswerSelfReference("晚上好\n晚上好")).toBe(false)
  })
})

describe("internal citation links do not count as text evidence", () => {
  test("recognizes an old chunk with only internal links, a title and numbering", () => {
    expect(isCitationReferenceText("## 引用\n\n1. [提纲](mirabase-citation:eyJlbnRyeV9pZCI6InN5bnRoZXRpYyJ9)")).toBe(true)
    expect(isCitationReferenceText("### 来源 2：[业务回顾](mirabase-citation:synthetic)")).toBe(true)
    expect(isCitationReferenceText("[业务回顾](mirabase-citation:synthetic)")).toBe(true)
    expect(isCitationReferenceText("mirabase-citation:synthetic")).toBe(true)
  })

  test("does not classify a chunk with its own text or an ordinary source URL as internal citation links", () => {
    expect(isCitationReferenceText("这段独立正文介绍产品定位。[提纲](mirabase-citation:synthetic)")).toBe(false)
    expect(isCitationReferenceText("## 来源\n[官网](https://example.invalid)")).toBe(false)
    expect(isCitationReferenceText("引用来源的判断方法。")).toBe(false)
    expect(isCitationReferenceText("")).toBe(false)
  })
})
