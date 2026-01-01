import { expect, test } from "vitest"
import { createSpatialOcrExtractor } from "../src/index.js"

test("a scanned PDF page keeps the replacement provider's position and unknown confidence", async () => {
  const extract = createSpatialOcrExtractor({
    input: { parse: () => ({ processing_id: "processing:1", artifact_id: "artifact:1", modality: "pdf", pages: [{ page: 3, rotation_degrees: 0 }] }) },
    result: { safeParse: () => ({ success: true, data: { lines: [{ text: "中😀", order: 2, rotation_degrees: 90, box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }] } }) },
    document: { parse: (document) => document },
  })
  const result = await extract({}, { recognize: async () => "replacement provider payload" })
  expect(result).toEqual({ kind: "success", document: {
    processing_id: "processing:1", artifact_id: "artifact:1", modality: "pdf", original_text: "中😀", normalized_text: "中😀",
    fragments: [{ text: "中😀", page: 3, reading_order: 2, rotation_degrees: 90, anchor: { kind: "pdf-page", artifact_id: "artifact:1", page: 3, box: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } } }],
  } })
})
