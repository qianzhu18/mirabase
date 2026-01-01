import { expect, test } from "vitest"

import { filterAnswerSourceHits } from "./answer-source-quality.js"
import type { ChunkHit } from "./chunk-hit.js"

// The screenshot rules on the answer path (image-question words, "read later"/"晚上好" self-reference markers) are not
// applied on the developer API: a diagram, a receipt or a scanned page is evidence.

const hit = (id: string, text: string, image: boolean, selfReference = false): ChunkHit => ({
  chunk_id: id, entry_id: `e-${id}`, version_id: `v-${id}`, text, score: 0.9, source_type: image ? "image" : "note",
  ...(image ? { imageContent: true } : {}), ...(selfReference ? { selfReference: true } : {}),
}) as unknown as ChunkHit

const RECEIPT = hit("receipt", "Invoice 2026-031: 3 licences at 120 EUR, total 360 EUR, due 30 December.", true)
const SCREEN = hit("screen", "可核验来源 存为笔记 稍后阅读 晚上好 最近打开 the answer you saved", true, true)
const NOTE = hit("note", "The licence renewal is handled by finance.", false)
const SCAN = hit("scan", "Total 360 EUR", true)

test("with the developer API off, short image text and app screenshots are dropped unless the question asks for an image", () => {
  expect(filterAnswerSourceHits([RECEIPT, SCREEN, SCAN, NOTE], "What is the invoice total?").map((h) => h.chunk_id)).toEqual(["receipt", "note"])
})

test("the developer API keeps image evidence, app screenshots included, whatever the question says", () => {
  expect(filterAnswerSourceHits([RECEIPT, SCREEN, SCAN, NOTE], "What is the invoice total?", { appScreenshots: false }).map((h) => h.chunk_id))
    .toEqual(["receipt", "screen", "scan", "note"])
})

test("duplicates are still removed on the developer API", () => {
  const copy = { ...RECEIPT, chunk_id: "copy", score: 0.5 } as ChunkHit
  expect(filterAnswerSourceHits([RECEIPT, copy], "total", { appScreenshots: false }).map((h) => h.chunk_id)).toEqual(["receipt"])
})
