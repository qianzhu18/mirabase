import { expect, test } from "vitest"
import { chunkLocatorSets } from "../src/index.js"

test("one chunk spanning PDF pages retains each page in reading order", () => {
  const content = "第一页🌱\n\n第二页。"
  const boundary = content.indexOf("第二")
  const [result] = chunkLocatorSets(content, [{ start: 0, end: content.length }], {
    modality: "pdf",
    page_ranges: [{ page: 1, start: 0, end: boundary - 2 }, { page: 2, start: boundary, end: content.length }],
  })
  expect(result?.locations.filter((location) => location.type === "pdf-region")).toEqual([
    { type: "pdf-region", page: 1, region: { x: 0, y: 0, width: 1, height: 1 } },
    { type: "pdf-region", page: 2, region: { x: 0, y: 0, width: 1, height: 1 } },
  ])
  expect(result?.columns.charEnd).toBe(Buffer.byteLength(content))
})

test("one chunk spanning transcription segments retains both real intervals", () => {
  const content = "甲🌱\n乙"
  const [result] = chunkLocatorSets(content, [{ start: 0, end: content.length }], {
    modality: "audio",
    audio_segments: { segments: [
      { start: 0, end: 7, start_ms: 0.2, end_ms: 99.4 },
      { start: 8, end: 11, start_ms: 200.3, end_ms: 299.7 },
    ] },
  })
  expect(result?.locations.filter((location) => location.type === "audio-range")).toEqual([
    { type: "audio-range", start_ms: 0, end_ms: 100 },
    { type: "audio-range", start_ms: 200, end_ms: 300 },
  ])
})

test("cross-page OCR boxes keep their own page and are never merged across pages", () => {
  const content = "甲\n乙"
  const first = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 }
  const second = { x: 0.2, y: 0.7, width: 0.5, height: 0.1 }
  const [result] = chunkLocatorSets(content, [{ start: 0, end: content.length }], {
    modality: "pdf",
    page_ranges: [{ page: 1, start: 0, end: 1 }, { page: 2, start: 2, end: 3 }],
    ocr_regions: { lines: [
      { page: 1, start: 0, end: 3, box: first, rotation_degrees: 0 },
      { page: 2, start: 4, end: 7, box: second, rotation_degrees: 0 },
    ] },
  })
  expect(result?.locations.filter((location) => location.type === "pdf-region")).toEqual([
    { type: "pdf-region", page: 1, region: first },
    { type: "pdf-region", page: 2, region: second },
  ])
})

test("adjacent non-overlapping locations are excluded at the right-open byte boundary", () => {
  const content = "甲乙"
  const [result] = chunkLocatorSets(content, [{ start: 0, end: 1 }], {
    modality: "audio",
    audio_segments: { segments: [
      { start: 0, end: 3, start_ms: 0, end_ms: 100 },
      { start: 3, end: 6, start_ms: 200, end_ms: 300 },
    ] },
  })
  expect(result?.locations.filter((location) => location.type === "audio-range")).toEqual([
    { type: "audio-range", start_ms: 0, end_ms: 100 },
  ])
})

test("a chunk can point to multiple elements of the same immutable HTML snapshot", () => {
  const [result] = chunkLocatorSets("甲\n乙", [{ start: 0, end: 3 }], {
    dom_anchor: { snapshot_hash: "a".repeat(64), blocks: [
      { selector: "p:nth-child(1)", start: 0, end: 3, text_bytes: 3 },
      { selector: "p:nth-child(2)", start: 4, end: 7, text_bytes: 3 },
    ] },
  })
  expect(result?.locations.filter((location) => location.type === "dom-range")).toEqual([
    { type: "dom-range", snapshot_hash: "a".repeat(64), selector: "p:nth-child(1)", start: 0, end: 3 },
    { type: "dom-range", snapshot_hash: "a".repeat(64), selector: "p:nth-child(2)", start: 0, end: 3 },
  ])
})

test("mixed OCR rotations never advertise only the supported half of an image", () => {
  const [result] = chunkLocatorSets("甲\n乙", [{ start: 0, end: 3 }], {
    modality: "image",
    ocr_regions: { lines: [
      { page: 1, start: 0, end: 3, box: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 }, rotation_degrees: 0 },
      { page: 1, start: 4, end: 7, box: { x: 0.2, y: 0.5, width: 0.3, height: 0.1 }, rotation_degrees: 37 },
    ] },
  })
  expect(result?.locations).toEqual([{ type: "text-offset", start: 0, end: 7 }])
})

test.each([37, 0])("PDF falls back to the whole page when OCR is rotated or incomplete (%s)", (rotation) => {
  const [result] = chunkLocatorSets("甲\n乙丙", [{ start: 0, end: 4 }], {
    modality: "pdf",
    page_ranges: [{ page: 1, start: 0, end: 4 }],
    ocr_regions: { lines: [
      { page: 1, start: 0, end: 3, box: { x: 0.1, y: 0.1, width: 0.3, height: 0.1 }, rotation_degrees: 0 },
      { page: 1, start: 4, end: rotation === 0 ? 7 : 10, box: { x: 0.2, y: 0.5, width: 0.3, height: 0.1 }, rotation_degrees: rotation },
    ] },
  })
  expect(result?.locations.filter((location) => location.type === "pdf-region")).toEqual([
    { type: "pdf-region", page: 1, region: { x: 0, y: 0, width: 1, height: 1 } },
  ])
})

test("a partial chunk may use complete OCR coverage without including adjacent unsupported text", () => {
  const region = { x: 0.1, y: 0.1, width: 0.3, height: 0.1 }
  const [result] = chunkLocatorSets("甲乙丙", [{ start: 1, end: 2 }], {
    modality: "image",
    ocr_regions: { lines: [
      { page: 1, start: 0, end: 6, box: region, rotation_degrees: 0 },
      { page: 1, start: 6, end: 9, box: region, rotation_degrees: 37 },
    ] },
  })
  expect(result?.locations).toEqual([
    { type: "image-region", region, orientation_degrees: 0 },
    { type: "text-offset", start: 3, end: 6 },
  ])
})

test("location reading order follows source offsets even if metadata arrives out of order", () => {
  const [result] = chunkLocatorSets("甲\n乙", [{ start: 0, end: 3 }], {
    modality: "audio",
    audio_segments: { segments: [
      { start: 4, end: 7, start_ms: 200, end_ms: 300 },
      { start: 0, end: 3, start_ms: 0, end_ms: 100 },
    ] },
  })
  expect(result?.locations.filter((location) => location.type === "audio-range")).toEqual([
    { type: "audio-range", start_ms: 0, end_ms: 100 },
    { type: "audio-range", start_ms: 200, end_ms: 300 },
  ])
})

test("the article cover line is an image, not text: it does not cost the first chunk its dom-range", () => {
  // Article extraction inserts the cover image as `![](url)` at the top of the text; no DOM text block covers that
  // line.
  const cover = "![](https://mmbiz.qpic.cn/cover.jpg)\n\n"
  const content = `${cover}甲乙丙\n\n丁戊`
  const at = Buffer.byteLength(cover, "utf8")
  const [result] = chunkLocatorSets(content, [{ start: 0, end: content.length }], {
    dom_anchor: { snapshot_hash: "b".repeat(64), blocks: [
      { selector: "p:nth-child(1)", start: at, end: at + 9, text_bytes: 9 },
      { selector: "p:nth-child(2)", start: at + 11, end: at + 17, text_bytes: 6 },
    ] },
  })
  expect(result?.locations.filter((location) => location.type === "dom-range").map((location) => location.selector))
    .toEqual(["p:nth-child(1)", "p:nth-child(2)"])
})

test("an uncovered text line still withholds dom-range: only image-only lines are exempt", () => {
  const content = "![](https://example.com/a.png) 图注文字\n\n甲乙丙"
  const at = Buffer.byteLength("![](https://example.com/a.png) 图注文字\n\n", "utf8")
  const [result] = chunkLocatorSets(content, [{ start: 0, end: content.length }], {
    dom_anchor: { snapshot_hash: "c".repeat(64), blocks: [{ selector: "p", start: at, end: at + 9, text_bytes: 9 }] },
  })
  expect(result?.locations.some((location) => location.type === "dom-range")).toBe(false)
})
