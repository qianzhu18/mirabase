import { expect, test } from "vitest"

import { parallelRerankBatch, withParallelRerankBatches, type Reranker } from "./rerank.js"

// `MIRABASE_RERANK_PARALLEL_BATCH`: split the pool, send batches at once, merge by score.

function scoring(calls: number[][]): Reranker {
  return {
    model: "test:scoring",
    async rerank(_query, candidates, topN) {
      calls.push(candidates.map((candidate) => candidate.index))
      return candidates.map((candidate) => ({ index: candidate.index, score: candidate.index / 100 }))
        .toSorted((left, right) => right.score - left.score).slice(0, topN)
    },
  }
}

test("batches run concurrently and merge to the same order as one call", async () => {
  const calls: number[][] = []
  const batched = withParallelRerankBatches(scoring(calls), 4)
  const candidates = Array.from({ length: 10 }, (_, index) => ({ index, text: `t${String(index)}` }))
  const result = await batched.rerank("q", candidates, 5)
  expect(calls).toEqual([[0, 1, 2, 3], [4, 5, 6, 7], [8, 9]])
  expect(result.map((item) => item.index)).toEqual([9, 8, 7, 6, 5])
  expect(batched.model).toBe("test:scoring")
})

test("a pool that fits one batch is one call; an unscored reranker gets the whole pool once more", async () => {
  const calls: number[][] = []
  await withParallelRerankBatches(scoring(calls), 16).rerank("q", [{ index: 0, text: "a" }, { index: 1, text: "b" }], 2)
  expect(calls).toHaveLength(1)
  const seen: number[] = []
  const noop: Reranker = { model: "noop", async rerank(_query, candidates, topN) { seen.push(candidates.length); return candidates.slice(0, topN).map((candidate) => ({ index: candidate.index })) } }
  const result = await withParallelRerankBatches(noop, 2).rerank("q", Array.from({ length: 5 }, (_, index) => ({ index, text: "x" })), 5)
  expect(result.map((item) => item.index)).toEqual([0, 1, 2, 3, 4])
  expect(seen.at(-1)).toBe(5)
})

test("one failed batch fails the rerank", async () => {
  let n = 0
  const flaky: Reranker = { model: "f", async rerank(_q, candidates) { n += 1; if (n === 2) throw new Error("upstream"); return candidates.map((c) => ({ index: c.index, score: 0.5 })) } }
  await expect(withParallelRerankBatches(flaky, 2).rerank("q", Array.from({ length: 6 }, (_, index) => ({ index, text: "x" })), 6)).rejects.toThrow("upstream")
})

test("the setting is unset by default and validated", () => {
  expect(parallelRerankBatch({})).toBeUndefined()
  expect(parallelRerankBatch({ MIRABASE_RERANK_PARALLEL_BATCH: "16" })).toBe(16)
  for (const bad of ["1", "0", "x", "1001"]) expect(() => parallelRerankBatch({ MIRABASE_RERANK_PARALLEL_BATCH: bad })).toThrow(/PARALLEL_BATCH/)
})
