import { expect, test } from "vitest"

import { lexicalQuery } from "@mirabase/lexical"

import { isStrongLexicalMatch } from "./recall-candidates.js"

// A lexical hit bypasses the rerank floor only when it is strong: a phrase query, more than half of the terms matched,
// or a match on a mixed alphanumeric token. Lexical queries are OR queries and Chinese is split into bigrams, so a weak
// hit may match only a function word such as "什么".

test("phrase queries are always strong: every hit already matched every clause", () => {
  expect(isStrongLexicalMatch({ phrase: true, terms: ["端到端", "测试"], matched: ["端到端"] })).toBe(true)
})

test("a hit covering at least half of the query terms with two or more of them is strong", () => {
  expect(isStrongLexicalMatch({ phrase: false, terms: ["ldl", "多少"], matched: ["ldl", "多少"] })).toBe(true)
  expect(isStrongLexicalMatch({ phrase: false, terms: ["京都", "都旅", "旅行", "行预", "预算"], matched: ["京都", "旅行", "预算"] })).toBe(true)
})

test("touching only a couple of common bigrams is weak", () => {
  const terms = ["我对", "对推", "推送", "送方", "方案", "案写", "写过", "过什", "什么", "么意", "意见"]
  expect(isStrongLexicalMatch({ phrase: false, terms, matched: ["什么"] })).toBe(false)
  expect(isStrongLexicalMatch({ phrase: false, terms, matched: ["什么", "写过"] })).toBe(false)
})

test("a matched letter+digit token (passcodes, model names, ids) is strong on its own", () => {
  const terms = ["知识", "识库", "库材", "材料", "料里", "口令", "mira", "7q2", "kx9"]
  expect(isStrongLexicalMatch({ phrase: false, terms, matched: ["7q2"] })).toBe(true)
  // Tokens that are only letters, only digits or too short are not distinctive.
  expect(isStrongLexicalMatch({ phrase: false, terms, matched: ["mira"] })).toBe(false)
  expect(isStrongLexicalMatch({ phrase: false, terms: [...terms, "q3"], matched: ["q3"] })).toBe(false)
})

test("no terms means no lexical evidence at all", () => {
  expect(isStrongLexicalMatch({ phrase: false, terms: [], matched: [] })).toBe(false)
})

// A single common bigram is not strong. Phrase queries are identified by `lexicalQuery().phrased`, not by the text of
// the match expression.
test("a single matched term is never strong on its own, even when it is half of a two-term query", () => {
  expect(isStrongLexicalMatch({ phrase: false, terms: ["ldl", "多少"], matched: ["多少"] })).toBe(false)
  expect(isStrongLexicalMatch({ phrase: false, terms: ["ldl", "多少"], matched: ["ldl"] })).toBe(false)
  // The whole question is one common bigram.
  const lone = lexicalQuery("什么")
  expect(isStrongLexicalMatch({ phrase: lone.phrased, terms: lone.terms, matched: ["什么"] })).toBe(false)
  // The whole question is one long non-CJK word, so the word itself is the question.
  const word = lexicalQuery("Tailscale")
  expect(isStrongLexicalMatch({ phrase: word.phrased, terms: word.terms, matched: ["tailscale"] })).toBe(true)
})

test("a quoted phrase whose clause carries a legacy alternative (and therefore a |) is still a phrase query", () => {
  const query = lexicalQuery("\"café crème\" 价格")
  expect(query.match).toContain(" | ")
  expect(isStrongLexicalMatch({ phrase: query.phrased, terms: query.terms, matched: ["café"] })).toBe(true)
  // An unquoted multi-word query is still an OR query and is judged by coverage.
  const plain = lexicalQuery("café crème 价格")
  expect(isStrongLexicalMatch({ phrase: plain.phrased, terms: plain.terms, matched: ["café"] })).toBe(false)
})

test("strength uses the same stop-word-filtered terms as FTS, so matching only function words is not strong", () => {
  const query = lexicalQuery("What did I say about my sister's new job?", undefined, { dropStopwords: true })
  expect(isStrongLexicalMatch({ phrase: query.phrased, terms: query.terms, matched: ["sister", "job"] })).toBe(true)
  expect(isStrongLexicalMatch({ phrase: query.phrased, terms: query.terms, matched: ["sister"] })).toBe(false)
})
