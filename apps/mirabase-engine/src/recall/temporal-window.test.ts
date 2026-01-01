import { describe, expect, test } from "vitest"

import type { ChunkHit } from "./chunk-hit.js"
import { TEMPORAL_WINDOW_BOOST, boostWindowHits, inTemporalWindow, temporalWindowOf } from "./temporal-window.js"

const WINDOW = { from: "2023-05-01T00:00:00.000Z", to: "2023-05-08T00:00:00.000Z", boost: 0.2 }

function hit(id: string, score: number, eventTime?: string, validFrom?: string): ChunkHit {
  return {
    chunk_id: id, entry_id: id, version_id: "v", seq: 0, text: id, title: null, source_type: "note", source_id: null,
    space_id: null, tier: "memory", content_role: null, user_relation: null, relation_reason: null, score,
    ...(eventTime === undefined ? {} : { event_time: eventTime }),
    ...(validFrom === undefined ? {} : { projection: { kind: "fact", fact_id: "f", statement: "s", source_quote: "q", valid_from: validFrom } as ChunkHit["projection"] }),
  } as ChunkHit
}

describe("inTemporalWindow", () => {
  test.each([
    ["窗内", "2023-05-03T10:00:00Z", undefined, true],
    ["下界", "2023-05-01T00:00:00Z", undefined, true],
    ["上界，和候选过滤一样含端点", "2023-05-08T00:00:00Z", undefined, true],
    ["窗前", "2023-04-30T23:59:59Z", undefined, false],
    ["窗后", "2023-05-08T00:00:01Z", undefined, false],
    ["没有时间", undefined, undefined, false],
    ["坏时间", "not a time", undefined, false],
    ["事实生效时间在窗内，来源块在窗外", "2023-06-01T00:00:00Z", "2023-05-03T00:00:00Z", true],
  ])("%s", (_name, eventTime, validFrom, expected) => {
    expect(inTemporalWindow(hit("a", 0, eventTime, validFrom), WINDOW)).toBe(expected)
  })

  test("a window with one bound", () => {
    expect(inTemporalWindow(hit("a", 0, "2030-01-01T00:00:00Z"), { from: WINDOW.from, boost: 0.2 })).toBe(true)
    expect(inTemporalWindow(hit("a", 0, "2020-01-01T00:00:00Z"), { from: WINDOW.from, boost: 0.2 })).toBe(false)
  })
})

describe("boostWindowHits", () => {
  test("a low-scoring chunk inside the window passes a higher-scoring one outside, with a fixed boost", () => {
    const { hits, boosted } = boostWindowHits([hit("out", 0.5, "2023-01-01T00:00:00Z"), hit("in", 0.4, "2023-05-03T00:00:00Z")], WINDOW)
    expect(hits.map((row) => row.chunk_id)).toEqual(["in", "out"])
    expect(hits[0]?.score).toBeCloseTo(0.6)
    expect(hits[1]?.score).toBe(0.5)
    expect(boosted).toBe(1)
  })

  test("does not flip the order when the score gap exceeds the boost", () => {
    const { hits } = boostWindowHits([hit("out", 0.9, "2023-01-01T00:00:00Z"), hit("in", 0.4, "2023-05-03T00:00:00Z")], WINDOW)
    expect(hits.map((row) => row.chunk_id)).toEqual(["out", "in"])
  })

  test("returns the input unchanged when no hit is inside the window", () => {
    const input = [hit("b", 0.1, "2023-01-01T00:00:00Z"), hit("a", 0.9, "2023-01-02T00:00:00Z")]
    expect(boostWindowHits(input, WINDOW)).toEqual({ hits: input, boosted: 0 })
  })

  test("empty input", () => {
    expect(boostWindowHits([], WINDOW)).toEqual({ hits: [], boosted: 0 })
  })
})

test("temporalWindowOf carries the boost and omits the missing bound", () => {
  expect(temporalWindowOf({ matched: "today", from: WINDOW.from }, TEMPORAL_WINDOW_BOOST)).toEqual({ from: WINDOW.from, boost: TEMPORAL_WINDOW_BOOST })
})
