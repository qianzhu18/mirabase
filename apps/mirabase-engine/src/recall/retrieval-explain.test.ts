import { expect, test } from "vitest"

import { answerSentences, createExplainRecorder, mergeHitExplains } from "./retrieval-explain.js"

test("maps citations per sentence: a trailing citation belongs to its sentence and a decimal point does not split", () => {
  expect(answerSentences("线上是 5c9c20b4。[c1] 之前是 ee417259。[c2][c3]\nVersion 3.5 shipped. [c1] Done")).toEqual([
    { text: "线上是 5c9c20b4。[c1]", citation_ids: ["c1"] },
    { text: "之前是 ee417259。[c2][c3]", citation_ids: ["c2", "c3"] },
    { text: "Version 3.5 shipped. [c1]", citation_ids: ["c1"] },
    { text: "Done", citation_ids: [] },
  ])
  expect(answerSentences("")).toEqual([])
})

test("recorder: best branch rank wins, the whole-question rerank beats sub-questions, strongest lexical match wins", () => {
  const recorder = createExplainRecorder()
  recorder.branch("lexical", [{ chunkId: "b" }, { chunkId: "a" }])
  recorder.branch("lexical", [{ chunkId: "a" }])
  recorder.branch("dense", [{ chunkId: "a" }])
  recorder.fused([{ chunkId: "a", score: 0.0327868 }, { chunkId: "b", score: 0.016 }])
  recorder.authorized(["a", "b"])
  recorder.lexical("a", ["core"], "partial")
  recorder.lexical("a", ["版本"], "strong")
  recorder.rerank("clause_1", [{ chunkId: "a", score: 0.5 }])
  recorder.rerank("task", [{ chunkId: "b", score: 0.9 }, { chunkId: "a", score: 0.7 }])
  recorder.admitted("a", "lexical_match")
  recorder.admitted("a", "score")
  recorder.boost("a", "time_window")
  expect(recorder.hit("a")).toEqual({
    found_by: [{ branch: "lexical", rank: 1 }, { branch: "dense", rank: 1 }],
    fused: { rank: 1, score: 0.032787 },
    rerank: { rank: 2, score: 0.7 },
    matched_terms: ["core", "版本"],
    lexical: "strong",
    admitted_by: "lexical_match",
    boosts: ["time_window"],
  })
  expect(recorder.hit("missing")).toBeUndefined()
  expect(recorder.summary()).toMatchObject({ candidates: [{ branch: "lexical", count: 2 }, { branch: "dense", count: 1 }], fused_count: 2 })
})

test("unreadable candidates are in no number: counts, branch ranks, fused ranks and fused scores cover authorized chunks only", () => {
  const recorder = createExplainRecorder()
  // h1 and h2 are chunks the caller cannot read (outside the read root, another agent's private memory) and rank ahead
  // of a.
  recorder.branch("lexical", [{ chunkId: "h1" }, { chunkId: "h2" }, { chunkId: "a" }])
  recorder.branch("dense", [{ chunkId: "h1" }, { chunkId: "a" }])
  recorder.branch("named_file", [{ chunkId: "h2" }])
  recorder.fused([{ chunkId: "h1", score: 0.0328 }, { chunkId: "h2", score: 0.0161 }, { chunkId: "a", score: 0.0318 }])
  recorder.authorized(["a"])
  expect(recorder.summary()).toMatchObject({ candidates: [{ branch: "lexical", count: 1 }, { branch: "dense", count: 1 }], fused_count: 1 })
  // Identical to the case where only a exists and everything is readable: the numbers do not reveal whether unreadable
  // candidates exist.
  const alone = createExplainRecorder()
  alone.branch("lexical", [{ chunkId: "a" }])
  alone.branch("dense", [{ chunkId: "a" }])
  alone.fused([{ chunkId: "a", score: 2 / 61 }])
  alone.authorized(["a"])
  expect(recorder.hit("a")).toEqual(alone.hit("a"))
  expect(recorder.hit("a")).toEqual({ found_by: [{ branch: "lexical", rank: 1 }, { branch: "dense", rank: 1 }], fused: { rank: 1, score: 0.032787 } })
  expect(recorder.summary()).toEqual(alone.summary())
  // No chunk is authorized (the recheck rejected all): nothing is reported.
  const none = createExplainRecorder()
  none.branch("lexical", [{ chunkId: "h1" }])
  none.fused([{ chunkId: "h1", score: 0.016 }])
  expect(none.summary()).toMatchObject({ candidates: [], fused_count: 0 })
})

test("chunks merged into one entry: branches are unioned and the best chunk rank wins", () => {
  const merged = mergeHitExplains([
    { found_by: [{ branch: "dense", rank: 4 }], rerank: { rank: 3, score: 0.4 } },
    { found_by: [{ branch: "lexical", rank: 2 }, { branch: "dense", rank: 1 }], rerank: { rank: 1, score: 0.9 }, matched_terms: ["x"], lexical: "covered" },
  ])
  expect(merged).toEqual({
    found_by: [{ branch: "lexical", rank: 2 }, { branch: "dense", rank: 1 }],
    rerank: { rank: 1, score: 0.9 }, matched_terms: ["x"], lexical: "covered",
  })
  expect(mergeHitExplains([])).toBeUndefined()
})
