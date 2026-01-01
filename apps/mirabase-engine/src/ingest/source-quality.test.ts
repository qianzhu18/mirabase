import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider } from "../adapters/llm.js"
import { createNoopReranker } from "../adapters/rerank.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { createEngine, type Engine } from "../engine.js"
import { createEntry } from "../entries/entries.js"
import { storeBlobBytes } from "../entries/l0.js"
import { NATIVE_NOTE_MEDIA_TYPE } from "../entries/native-note.js"
import { processUntilIdle } from "../ingest.js"

let root: string
let engine: Engine

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mirabase-source-quality-"))
  engine = await createEngine({ l0Dir: root, env: {
    MIRABASE_AUTO_CLASSIFY: "off", MIRABASE_AUTO_SUMMARIZE: "off", MIRABASE_DISTILL_ENABLED: "off",
  } }, {
    embedder: createHashEmbedder(), reranker: createNoopReranker(), answerer: createNoopAnswerProvider(),
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await engine.db.close()
  rmSync(root, { recursive: true, force: true })
})

async function ingestFile(bytes: Uint8Array, mime: string, filename: string, sourceType = "file") {
  const fileId = await storeBlobBytes(engine.l0, bytes, mime, filename)
  const receipt = await createEntry(engine, {
    input: { kind: "file", file_id: fileId }, source: { source_type: sourceType },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  await processUntilIdle(engine)
  const result = await engine.db.query<{ content: string; meta: Record<string, unknown>; status: string }>(
    `SELECT d.content, d.meta, v.status FROM documents d
       JOIN versions v ON v.id = d.version_id WHERE v.entry_id = $1`, [receipt.entry_id],
  )
  expect(result.rows[0]?.status).toBe("published")
  return result.rows[0]
}

test.each(["image", "file"])("an image is marked self_reference after OCR and keeps location metadata even with source_type=%s", async (sourceType) => {
  const content = "内测招募\n在产品里找的\n可核验来源\n存为笔记"
  vi.spyOn(engine.parsers, "parseImage").mockResolvedValue({
    content, format: "text", meta: { modality: "image", ocr_regions: { lines: [] } },
  })
  const document = await ingestFile(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "image/png", "poster.png", sourceType)
  expect(document?.content).toBe(content)
  expect(document?.meta).toMatchObject({ self_reference: true, modality: "image", ocr_regions: { lines: [] } })
})

test.each(["image", "file"])("a long poster with source_type=%s that has only one answer marker plus home-page copy is still marked", async (sourceType) => {
  const content = "内测招募\n晚上好\n稍后阅读\nx-product是什么\n在“产品”里找的"
  vi.spyOn(engine.parsers, "parseImage").mockResolvedValue({ content, format: "text" })
  const document = await ingestFile(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "image/png", "long-poster.png", sourceType)
  expect(document?.meta).toMatchObject({ self_reference: true, modality: "image" })
})

test("an ordinary image, a single repeated UI word and a text document with the same wording are not marked self_reference", async () => {
  vi.spyOn(engine.parsers, "parseImage").mockResolvedValue({
    content: "可核验来源 可核验来源\n产品架构包含存储、检索与权限。", format: "text", meta: { modality: "image" },
  })
  const image = await ingestFile(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "image/png", "architecture.png")
  expect(image?.meta["self_reference"]).toBeUndefined()
  const text = await ingestFile(new TextEncoder().encode("界面设计文稿：可核验来源，存为笔记；首页文案：晚上好，稍后阅读。"), "text/markdown", "ui.md")
  expect(text?.meta["self_reference"]).toBeUndefined()
})

test("a native note marks only the matching image section; the note and other images keep separate identities", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6z4sAAAAASUVORK5CYII=", "base64")
  const ocr = vi.spyOn(engine.parsers, "parseImage")
  ocr.mockResolvedValueOnce({ content: "在产品里找的\n稍后阅读\n旧回答截图", format: "text" })
  ocr.mockResolvedValueOnce({ content: "架构图：存储、索引、检索与权限组成独立的数据处理层。", format: "text" })
  const note = {
    format: "mirabase.note/1", draft_id: "source-quality", text: "🌟我的独立判断。",
    images: ["poster", "architecture"].map((assetId) => ({
      asset_id: assetId, file_name: `${assetId}.png`, media_type: "image/png",
      sha256: createHash("sha256").update(png).digest("hex"), bytes_base64: png.toString("base64"),
    })),
  }
  const document = await ingestFile(new TextEncoder().encode(JSON.stringify(note)), NATIVE_NOTE_MEDIA_TYPE, "note.json", "note")
  expect(document?.meta["self_reference"]).toBeUndefined()
  expect(document?.meta["native_note_sections"]).toEqual([
    { start: 0, end: 9 },
    expect.objectContaining({ asset_id: "poster", self_reference: true }),
    expect.objectContaining({ asset_id: "architecture" }),
  ])
  const sections = document?.meta["native_note_sections"] as { start: number; end: number; self_reference?: true }[]
  expect(sections[2]?.self_reference).toBeUndefined()
  expect(document?.content.slice(sections[1]?.start, sections[1]?.end)).toBe("在产品里找的\n稍后阅读\n旧回答截图")
  expect(document?.content.slice(sections[2]?.start, sections[2]?.end)).toBe("架构图：存储、索引、检索与权限组成独立的数据处理层。")
})

test.each([
  "## 引用\n[来源](mirabase-citation:alpha)",
  "[来源](mirabase-citation:alpha)",
])("a capture with only internal citation links ends as NRC, keeping the original text and skipping the index: %s", async (content) => {
  const receipt = await createEntry(engine, {
    input: { kind: "content", content }, source: { source_type: "note" },
  }, KNOWLEDGE_APPEND_AUTHORIZATION)
  expect(receipt.status).toBe("accepted")
  await processUntilIdle(engine)
  const result = await engine.db.query<{ status: string; error: string | null; content: string; meta: Record<string, unknown> }>(
    `SELECT v.status, v.error, d.content, d.meta FROM versions v
       JOIN documents d ON d.version_id = v.id WHERE v.id = $1`, [receipt.version_id],
  )
  expect(result.rows[0]).toMatchObject({ status: "no_recallable_content", error: null, content,
    meta: { outcome: "no_recallable_content", downgrades: ["the content is only internal reference links; nothing can be recalled on its own"] },
  })
  expect((await engine.db.query("SELECT id FROM jobs WHERE version_id = $1 AND stage = 'index'", [receipt.version_id])).rows).toHaveLength(0)
  expect((await engine.db.query("SELECT id FROM chunks WHERE version_id = $1", [receipt.version_id])).rows).toHaveLength(0)
})

test("real text with an appended citation section still publishes; the links stay out of chunks and the text is kept", async () => {
  const content = "产品定义：X-product 是 AI 时代的个人 Context 基础设施。\n\n## 引用\n[来源](mirabase-citation:alpha)"
  const document = await ingestFile(new TextEncoder().encode(content), "text/markdown", "definition.md", "note")
  expect(document?.content).toBe(content)
  expect(document?.meta["outcome"]).not.toBe("no_recallable_content")
  const chunks = await engine.db.query<{ text: string }>("SELECT text FROM chunks")
  expect(chunks.rows).toEqual([{ text: "产品定义：X-product 是 AI 时代的个人 Context 基础设施。" }])
})

test("a native note with only a citation section and images without text also ends as NRC", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6z4sAAAAASUVORK5CYII=", "base64")
  vi.spyOn(engine.parsers, "parseImage").mockResolvedValue({ content: "", format: "text", noRecallableContent: "image_has_no_text" })
  const content = "## 引用\n[来源](mirabase-citation:alpha)"
  const bytes = new TextEncoder().encode(JSON.stringify({
    format: "mirabase.note/1", draft_id: "references-only", text: content,
    images: [{ asset_id: "blank", file_name: "blank.png", media_type: "image/png",
      sha256: createHash("sha256").update(png).digest("hex"), bytes_base64: png.toString("base64"),
    }],
  }))
  const fileId = await storeBlobBytes(engine.l0, bytes, NATIVE_NOTE_MEDIA_TYPE, "note.json")
  const receipt = await createEntry(engine, { input: { kind: "file", file_id: fileId }, source: { source_type: "note" } }, KNOWLEDGE_APPEND_AUTHORIZATION)
  expect(receipt.status).toBe("accepted")
  await processUntilIdle(engine)
  const result = await engine.db.query<{ status: string; error: string | null; content: string }>(
    `SELECT v.status, v.error, d.content FROM versions v
       JOIN documents d ON d.version_id = v.id WHERE v.id = $1`, [receipt.version_id],
  )
  expect(result.rows[0]).toEqual({ status: "no_recallable_content", error: null, content })
  expect((await engine.db.query("SELECT id FROM jobs WHERE version_id = $1 AND stage = 'index'", [receipt.version_id])).rows).toHaveLength(0)
})
