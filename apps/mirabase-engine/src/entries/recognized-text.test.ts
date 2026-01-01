import { expect, test } from "vitest"
import { RecognizedTextSchema } from "../contracts/entry-contract.js"
import { recognizedText } from "./recognized-text.js"

test.each([
  {
    name: "图片按字节读中文与 emoji，不使用 OCR 元数据里的文本副本",
    content: "购物🛒\n牛奶\n鸡蛋",
    meta: { modality: "image", extractor: "native-ocr", ocr_regions: { lines: [
      { page: 1, order: 2, start: 18, end: 24, text: "wrong" },
      { page: 1, order: 0, start: 0, end: 10 },
      { page: 1, order: 1, start: 11, end: 17 },
    ] } },
    expected: { recognized: true, text: "购物🛒\n牛奶\n鸡蛋", pages: [{ page: null, text: "购物🛒\n牛奶\n鸡蛋" }] },
  },
  {
    name: "混合 PDF 只返回两张 OCR 页，排除中间的文字层",
    content: "扫描一\n甲\n\n文字层\n\n扫描三\n乙",
    meta: { modality: "pdf", extractor: "pdf-text+native-ocr",
      page_ranges: [{ page: 1, start: 0, end: 5 }, { page: 2, start: 7, end: 10 }, { page: 3, start: 12, end: 17 }],
      ocr_regions: { lines: [
        { page: 3, order: 0, start: 26, end: 35 }, { page: 3, order: 1, start: 36, end: 39 },
        { page: 1, order: 0, start: 0, end: 9 }, { page: 1, order: 1, start: 10, end: 13 },
      ] },
    },
    expected: { recognized: true, text: "扫描一\n甲\n\n扫描三\n乙", pages: [{ page: 1, text: "扫描一\n甲" }, { page: 3, text: "扫描三\n乙" }] },
  },
  {
    name: "纯文本 OCR 片与已知页的 OCR 可以混合，保持正文顺序和空格",
    content: "  回落🛒  \n\n扫描\n\n文字层\n\n尾片  ",
    meta: { modality: "pdf", extractor: "pdf-text+native-ocr",
      page_ranges: [{ page: 3, start: 10, end: 12 }, { page: 4, start: 14, end: 17 }],
      ocr_regions: { lines: [{ page: 3, order: 0, start: 16, end: 22 }] },
    },
    expected: { recognized: true, text: "  回落🛒  \n\n扫描\n\n尾片  ", pages: [
      { page: null, text: "  回落🛒  " }, { page: 3, text: "扫描" }, { page: null, text: "尾片  " },
    ] },
  },
  {
    name: "图片纯文本回落原样保留",
    content: "  第一行\n第二行  ", meta: { modality: "image", extractor: "native-ocr" },
    expected: { recognized: true, text: "  第一行\n第二行  ", pages: [{ page: null, text: "  第一行\n第二行  " }] },
  },
  {
    name: "视觉描述永远不是 OCR",
    content: "一张清单的照片", meta: { modality: "image", extractor: "vision" },
    expected: { recognized: false, text: "", pages: [] },
  },
  {
    name: "纯文字层 PDF 没有 OCR 页",
    content: "普通 PDF", meta: { modality: "pdf", extractor: "pdf-text", page_ranges: [{ page: 1, start: 0, end: 6 }] },
    expected: { recognized: false, text: "", pages: [] },
  },
])("$name", ({ content, meta, expected }) => {
  const actual = recognizedText(content, meta, "published")
  expect(actual).toEqual(expected)
  expect(actual.pages.map((page) => page.text).join("\n\n")).toBe(actual.text)
  for (const page of actual.pages) expect(content).toContain(page.text)
  expect(RecognizedTextSchema.parse({ entry_id: "ent_1", version_id: "ver_1", ...actual })).toMatchObject(expected)
})

test.each(["image", "pdf", "text"])("NRC %s does not need a backfilled extractor", (modality) => {
  expect(recognizedText("", { modality, outcome: "no_recallable_content" }, "no_recallable_content"))
    .toEqual({ recognized: modality !== "text", text: "", pages: [] })
})

test("wrong byte boundaries produce no mojibake and no fallback to the whole mixed PDF", () => {
  expect(recognizedText("扫描\n\n文字层", {
    modality: "pdf", extractor: "pdf-text+native-ocr",
    ocr_regions: { lines: [{ page: 1, order: 0, start: 1, end: 6 }] },
  }, "published")).toEqual({ recognized: true, text: "", pages: [] })
})
