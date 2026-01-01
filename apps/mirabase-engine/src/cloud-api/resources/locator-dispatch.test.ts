import { describe, expect, test } from "vitest"

import type { ChunkLocatorFacts } from "@mirabase/evidence"
import type { ChunkHit } from "../../recall/chunk-hit.js"
import { EvidenceLocatorSchema, LOCATOR_TYPES, type LocatorType } from "../../contracts/recall-contract.js"
import { createRecallEvidenceProjection } from "./recall-evidence.js"
import { locatorFor } from "@mirabase/evidence"

// `locatorFor` dispatches on content modality. It emits only locator types the caller declared, falls back to heading
// when no position is known, and never treats a `page` value as a PDF page: pptx never yields pdf-region.

const ALL: ReadonlySet<LocatorType> = new Set(LOCATOR_TYPES)
const HEADING_ONLY: ReadonlySet<LocatorType> = new Set<LocatorType>(["heading"])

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

function hit(locator?: Partial<ChunkLocatorFacts>, text = "## 小标题\n正文一段。"): ChunkHit {
  return {
    chunk_id: "chk_1",
    entry_id: "ent_1",
    version_id: "ver_1",
    seq: 0,
    text,
    title: "样例",
    source_type: "api",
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

describe("locatorFor modality dispatch", () => {
  test("falls back to heading with a chunk-level self-verifying range when no position is known", () => {
    const locator = locatorFor(hit(), ALL)
    expect(locator.type).toBe("heading")
    expect(locator).toMatchObject({ heading_path: ["小标题"], block_id: "chk_1" })
  })

  test("falls back to heading without an error for legacy rows whose locator columns are all NULL", () => {
    expect(locatorFor(hit({}), ALL).type).toBe("heading")
  })

  test("web page: emits dom-range whose range is the byte length of the paragraph DOM text", () => {
    const locator = locatorFor(
      hit({
        charStart: 10,
        charEnd: 90,
        dom: { snapshotHash: "a".repeat(64), selector: "#js_content > p:nth-of-type(2)", textBytes: 137 },
      }),
      ALL,
    )
    expect(locator).toEqual({
      type: "dom-range",
      snapshot_hash: "a".repeat(64),
      selector: "#js_content > p:nth-of-type(2)",
      start: 0,
      end: 137,
    })
  })

  test("PDF: emits pdf-region covering the whole page when the page is known but the box is not", () => {
    const locator = locatorFor(hit({ modality: "pdf", page: 7, charStart: 10, charEnd: 90 }), ALL)
    expect(locator).toEqual({
      type: "pdf-region",
      page: 7,
      region: { x: 0, y: 0, width: 1, height: 1 },
    })
  })

  test("pptx slide N never emits pdf-region", () => {
    const locator = locatorFor(hit({ modality: "office", page: 3, charStart: 10, charEnd: 90 }), ALL)
    expect(locator.type).not.toBe("pdf-region")
    expect(locator).toEqual({ type: "text-offset", start: 10, end: 90 })
  })

  test("does not emit pdf-region when the modality is unknown", () => {
    const locator = locatorFor(hit({ modality: null, page: 2, charStart: 10, charEnd: 90 }), ALL)
    expect(locator.type).toBe("text-offset")
  })

  test("audio and video: emits audio-range with fractional milliseconds rounded outward", () => {
    const locator = locatorFor(hit({ startMs: 1200.6, endMs: 4800.2, charStart: 0, charEnd: 40 }), ALL)
    expect(locator).toEqual({ type: "audio-range", start_ms: 1200, end_ms: 4801 })
  })

  test("in-document offset: emits text-offset as a UTF-8 byte range", () => {
    expect(locatorFor(hit({ charStart: 512, charEnd: 1024 }), ALL)).toEqual({
      type: "text-offset",
      start: 512,
      end: 1024,
    })
  })

  test("does not emit text-offset for an empty range", () => {
    expect(locatorFor(hit({ charStart: 40, charEnd: 40 }), ALL).type).toBe("heading")
  })

  test("a caller that declares only heading gets heading even when precise positions exist", () => {
    const facts: Partial<ChunkLocatorFacts>[] = [
      { modality: "pdf", page: 3, charStart: 0, charEnd: 90 },
      { charStart: 0, charEnd: 90, dom: { snapshotHash: "h", selector: "#a", textBytes: 12 } },
      { startMs: 0, endMs: 900 },
      { charStart: 1, charEnd: 2 },
    ]
    for (const fact of facts) {
      expect(locatorFor(hit(fact), HEADING_ONLY).type).toBe("heading")
    }
  })

  test("a caller that declares heading and text-offset gets text-offset, not pdf-region", () => {
    const declared = new Set<LocatorType>(["heading", "text-offset"])
    const locator = locatorFor(hit({ modality: "pdf", page: 5, charStart: 8, charEnd: 99 }), declared)
    expect(locator).toEqual({ type: "text-offset", start: 8, end: 99 })
  })

  test("every emitted locator passes the wire schema", () => {
    const cases: Partial<ChunkLocatorFacts>[] = [
      {},
      { modality: "pdf", page: 1 },
      { startMs: 10, endMs: 20 },
      { charStart: 0, charEnd: 5 },
      { dom: { snapshotHash: "h".repeat(64), selector: "body > p:nth-of-type(1)", textBytes: 9 } },
    ]
    for (const fact of cases) {
      expect(() => EvidenceLocatorSchema.parse(locatorFor(hit(fact), ALL))).not.toThrow()
    }
  })
})

describe("createRecallEvidenceProjection", () => {
  test("the default declared set emits only heading", () => {
    const project = createRecallEvidenceProjection()
    const evidence = project(hit({ modality: "pdf", page: 4, charStart: 0, charEnd: 30 }), 0)
    expect(evidence.locator.type).toBe("heading")
    expect(evidence.citation_id).toBe("c1")
  })

  test("with every type declared, dispatches by modality and numbers citations in result order", () => {
    const project = createRecallEvidenceProjection([...LOCATOR_TYPES])
    const evidence = [hit({ modality: "pdf", page: 4 }), hit({ charStart: 3, charEnd: 30 })].map(project)
    expect(evidence.map((item) => item.locator.type)).toEqual(["pdf-region", "text-offset"])
    expect(evidence.map((item) => item.citation_id)).toEqual(["c1", "c2"])
  })
})
