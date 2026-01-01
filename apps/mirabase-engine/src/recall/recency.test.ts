import { expect, test } from "vitest"

import { boostNewestOnTopic } from "./recency.js"
import type { ChunkHit } from "./chunk-hit.js"

const hit = (id: string, score: number, event_time?: string): ChunkHit =>
  ({ chunk_id: id, score, ...(event_time === undefined ? {} : { event_time }) }) as ChunkHit

const RECENCY = { boost: 0.1, band: 0.1 }
const OLD = "2023-05-08T00:00:00.000Z"
const NEW = "2023-11-24T00:00:00.000Z"

test("the newest hit inside the topic band gets a fixed boost and hits outside are unchanged", () => {
  const { hits, boosted } = boostNewestOnTopic([hit("old", 0.5, OLD), hit("new", 0.45, NEW), hit("far", 0.2, "2024-01-01T00:00:00.000Z")], RECENCY)
  expect(boosted).toBe(1)
  expect(hits.map((row) => [row.chunk_id, Number(row.score.toFixed(2))])).toEqual([["new", 0.55], ["old", 0.5], ["far", 0.2]])
})

test("uses event time, not input order", () => {
  expect(boostNewestOnTopic([hit("new", 0.5, NEW), hit("old", 0.5, OLD)], RECENCY).hits[0]?.chunk_id).toBe("new")
})

test("adds no boost when the band has one time or none", () => {
  const same = [hit("a", 0.5, OLD), hit("b", 0.45, OLD)]
  expect(boostNewestOnTopic(same, RECENCY)).toEqual({ hits: same, boosted: 0 })
  const undated = [hit("a", 0.5), hit("b", 0.45)]
  expect(boostNewestOnTopic(undated, RECENCY)).toEqual({ hits: undated, boosted: 0 })
})
