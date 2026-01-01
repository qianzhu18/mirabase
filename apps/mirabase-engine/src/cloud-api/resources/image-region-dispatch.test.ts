import { describe, expect, test } from "vitest"

import type { ChunkLocatorFacts } from "@mirabase/evidence"
import type { ChunkHit } from "../../recall/chunk-hit.js"
import { EvidenceLocatorSchema, LOCATOR_TYPES, type LocatorType } from "../../contracts/recall-contract.js"
import { locatorFor } from "@mirabase/evidence"

// `image-region` locators are produced from OCR regions. Locating a hit in an image and comparing a scan with its OCR
// text both use `documents.meta.ocr_regions`.

const ALL: ReadonlySet<LocatorType> = new Set(LOCATOR_TYPES)

const NO_FACTS: ChunkLocatorFacts = {
  page: null,
  startMs: null,
  endMs: null,
  charStart: null,
  charEnd: null,
  modality: null,
  dom: null,
  region: null,
}

function hit(locator?: Partial<ChunkLocatorFacts>): ChunkHit {
  return {
    chunk_id: "chk_1",
    entry_id: "ent_1",
    version_id: "ver_1",
    seq: 0,
    text: "发票金额 128 元",
    title: "发票",
    source_type: "clip",
    source_id: null,
    space_id: null,
    tier: "knowledge",
    content_role: null,
    user_relation: null,
    relation_reason: null,
    score: 0.5,
    ...(locator === undefined ? {} : { locator: { ...NO_FACTS, ...locator } }),
  }
}

const BOX = { x: 0.1, y: 0.2, width: 0.5, height: 0.1 } as const

describe("image-region dispatch", () => {
  test("image: the OCR line boxes a chunk covers merge into one region and keep the orientation", () => {
    const locator = locatorFor(
      hit({ modality: "image", charStart: 0, charEnd: 40, region: { box: BOX, orientationDegrees: 90 } }),
      ALL,
    )

    expect(locator).toEqual({ type: "image-region", region: BOX, orientation_degrees: 90 })
    expect(EvidenceLocatorSchema.parse(locator)).toEqual(locator)
  })

  test("scan: pdf-region does not fall back to the full page when real layout boxes exist", () => {
    const locator = locatorFor(
      hit({ modality: "pdf", page: 3, charStart: 0, charEnd: 40, region: { box: BOX, orientationDegrees: 0 } }),
      ALL,
    )

    expect(locator).toEqual({ type: "pdf-region", page: 3, region: BOX })
  })

  test("text-layer PDF without layout boxes: pdf-region still returns the full page as an upper bound", () => {
    const locator = locatorFor(hit({ modality: "pdf", page: 3, charStart: 0, charEnd: 40 }), ALL)

    expect(locator).toEqual({ type: "pdf-region", page: 3, region: { x: 0, y: 0, width: 1, height: 1 } })
  })

  test("falls back when the caller did not declare image-region and never emits an undeclared, more precise locator", () => {
    const declared: ReadonlySet<LocatorType> = new Set<LocatorType>(["heading", "text-offset"])
    const locator = locatorFor(
      hit({ modality: "image", charStart: 10, charEnd: 90, region: { box: BOX, orientationDegrees: 0 } }),
      declared,
    )

    expect(locator).toEqual({ type: "text-offset", start: 10, end: 90 })
  })

  // Negative case 1: the orientation is not 0/90/180/270. The wire `orientation_degrees` is a union of these four
  // literals while recognition allows 0–359; the locator is not emitted instead of snapping to the nearest value, which
  // would skew the client's highlight.
  test("an orientation outside 0/90/180/270 emits no image-region and falls back to the next level", () => {
    const locator = locatorFor(
      hit({ modality: "image", charStart: 10, charEnd: 90, region: { box: BOX, orientationDegrees: 37 } }),
      ALL,
    )

    expect(locator).toEqual({ type: "text-offset", start: 10, end: 90 })
  })

  // Negative case 2: the box has no area (zero width or height). `RegionSchema` requires an area, so emitting it would
  // fail response validation.
  test("a box without area emits no image-region and falls back to the next level", () => {
    const locator = locatorFor(
      hit({
        modality: "image",
        charStart: 10,
        charEnd: 90,
        region: { box: { x: 0.1, y: 0.2, width: 0, height: 0.1 }, orientationDegrees: 0 },
      }),
      ALL,
    )

    expect(locator).toEqual({ type: "text-offset", start: 10, end: 90 })
  })

  test("a box out of bounds emits no image-region and falls back to the next level", () => {
    const locator = locatorFor(
      hit({
        modality: "image",
        charStart: 10,
        charEnd: 90,
        region: { box: { x: 0.9, y: 0.2, width: 0.5, height: 0.1 }, orientationDegrees: 0 },
      }),
      ALL,
    )

    expect(locator).toEqual({ type: "text-offset", start: 10, end: 90 })
  })

  test("the office modality emits no image-region even with boxes, because it has no original image to compare", () => {
    const locator = locatorFor(
      hit({ modality: "office", charStart: 10, charEnd: 90, region: { box: BOX, orientationDegrees: 0 } }),
      ALL,
    )

    expect(locator).toEqual({ type: "text-offset", start: 10, end: 90 })
  })
})
