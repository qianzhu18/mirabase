import { afterEach, describe, expect, test } from "vitest"

import { clearQueryEmbeddingCache, embedQueryShared, readCachedQueryEmbedding, startEarlyQueryEmbedding } from "./query-embedding-cache.js"

afterEach(() => { clearQueryEmbeddingCache() })

function embedder(model = "m1") {
  const calls: string[] = []
  let next: (() => Promise<number[][]>) | undefined
  return {
    calls,
    answerWith(work: () => Promise<number[][]>) { next = work },
    model,
    async embed(texts: readonly string[], _kind: "query", _signal?: AbortSignal): Promise<number[][]> {
      calls.push(texts.join("|"))
      const work = next
      next = undefined
      return work === undefined ? texts.map(() => [1, 2, 3]) : work()
    },
  }
}

describe("one embedding per query", () => {
  test("the second call uses the cache; a different query or model sends its own request", async () => {
    const first = embedder()
    expect(await embedQueryShared(first, "线上的版本")).toEqual([1, 2, 3])
    expect(await embedQueryShared(first, "线上的版本")).toEqual([1, 2, 3])
    expect(first.calls).toEqual(["线上的版本"])
    await embedQueryShared(first, "另一句")
    expect(first.calls).toEqual(["线上的版本", "另一句"])
    const other = embedder("m2")
    await embedQueryShared(other, "线上的版本")
    expect(other.calls).toEqual(["线上的版本"])
  })

  test("a later call awaits the in-flight request for the same query instead of sending another", async () => {
    const shared = embedder()
    let release!: (value: number[][]) => void
    shared.answerWith(() => new Promise<number[][]>((resolve) => { release = resolve }))
    const early = embedQueryShared(shared, "问题")
    const late = embedQueryShared(shared, "问题")
    release([[9, 9]])
    expect(await early).toEqual([9, 9])
    expect(await late).toEqual([9, 9])
    expect(shared.calls).toEqual(["问题"])
  })

  test("a failed embedding is not cached, and a failed awaited request is sent again once", async () => {
    const flaky = embedder()
    flaky.answerWith(async () => [])
    expect(await embedQueryShared(flaky, "问题")).toBeUndefined()
    expect(readCachedQueryEmbedding("m1", "问题")).toBeUndefined()

    let fail!: (error: Error) => void
    flaky.answerWith(() => new Promise<number[][]>((_resolve, reject) => { fail = reject }))
    const early = embedQueryShared(flaky, "问题")
    const late = embedQueryShared(flaky, "问题")
    fail(new Error("cancelled by its own caller"))
    await expect(early).rejects.toThrow("cancelled")
    expect(await late).toEqual([1, 2, 3])
    expect(flaky.calls).toEqual(["问题", "问题", "问题"])
  })

  test("does not resend for another caller when already canceled", async () => {
    const shared = embedder()
    let fail!: (error: Error) => void
    shared.answerWith(() => new Promise<number[][]>((_resolve, reject) => { fail = reject }))
    const early = embedQueryShared(shared, "问题")
    const aborted = new AbortController()
    const late = embedQueryShared(shared, "问题", aborted.signal)
    aborted.abort()
    fail(new Error("upstream"))
    await expect(early).rejects.toThrow("upstream")
    expect(await late).toBeUndefined()
    expect(shared.calls).toEqual(["问题"])
  })
})

describe("early query embedding", () => {
  /** An upstream that never answers and only honors cancellation; records every abort signal it receives. */
  function hanging() {
    const signals: (AbortSignal | undefined)[] = []
    return {
      signals,
      model: "m1",
      embed(_texts: readonly string[], _kind: "query", signal?: AbortSignal): Promise<number[][]> {
        signals.push(signal)
        return new Promise<number[][]>((_resolve, reject) => {
          signal?.addEventListener("abort", () => { reject(new Error("aborted")) }, { once: true })
        })
      },
    }
  }

  test("cancel aborts the upstream request when the main retrieval fails before starting", async () => {
    const upstream = hanging()
    const early = startEarlyQueryEmbedding(upstream, "问题", new AbortController().signal)
    expect(upstream.signals).toHaveLength(1)
    expect(upstream.signals[0]?.aborted).toBe(false)
    early.cancel()
    expect(upstream.signals[0]?.aborted).toBe(true)
    // A canceled request is not cached; the next call sends as usual.
    await Promise.resolve()
    expect(readCachedQueryEmbedding("m1", "问题")).toBeUndefined()
  })

  test("canceling the caller's request cancels it too, and an already canceled signal sends a canceled request", () => {
    const upstream = hanging()
    const request = new AbortController()
    startEarlyQueryEmbedding(upstream, "问题", request.signal)
    request.abort()
    expect(upstream.signals[0]?.aborted).toBe(true)
    const other = hanging()
    startEarlyQueryEmbedding(other, "另一句", AbortSignal.abort())
    expect(other.signals[0]?.aborted).toBe(true)
  })

  test("without cancel, the main retrieval receives the result of the same request", async () => {
    const shared = embedder()
    let release!: (value: number[][]) => void
    shared.answerWith(() => new Promise<number[][]>((resolve) => { release = resolve }))
    startEarlyQueryEmbedding(shared, "问题")
    const main = embedQueryShared(shared, "问题")
    release([[4, 5]])
    expect(await main).toEqual([4, 5])
    expect(shared.calls).toEqual(["问题"])
  })
})

describe("per-tenant partition in the developer API", () => {
  test("the same query misses in another tenant's partition and shares no in-flight request; unpartitioned (`/v1`) reads do not see partitioned entries", async () => {
    const shared = embedder()
    await embedQueryShared(shared, "猜一句别人问过的话", undefined, "tenant-a")
    await embedQueryShared(shared, "猜一句别人问过的话", undefined, "tenant-a")
    expect(shared.calls).toEqual(["猜一句别人问过的话"])
    await embedQueryShared(shared, "猜一句别人问过的话", undefined, "tenant-b")
    expect(shared.calls).toEqual(["猜一句别人问过的话", "猜一句别人问过的话"])
    expect(readCachedQueryEmbedding("m1", "猜一句别人问过的话")).toBeUndefined()
    expect(readCachedQueryEmbedding("m1", "猜一句别人问过的话", "tenant-a")).toEqual([1, 2, 3])

    const racing = embedder()
    let release!: (value: number[][]) => void
    racing.answerWith(() => new Promise<number[][]>((resolve) => { release = resolve }))
    const mine = embedQueryShared(racing, "在途", undefined, "tenant-a")
    const theirs = embedQueryShared(racing, "在途", undefined, "tenant-b")
    release([[7]])
    expect(await mine).toEqual([7])
    expect(await theirs).toEqual([1, 2, 3])
    expect(racing.calls).toEqual(["在途", "在途"])
  })
})
