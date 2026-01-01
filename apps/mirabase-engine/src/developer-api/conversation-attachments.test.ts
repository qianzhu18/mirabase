import { afterEach, describe, expect, test } from "vitest"

import type { ExtractionResult, FactExtractor } from "../adapters/llm.js"
import {
  ATTACHMENT_MAX_BYTES, ATTACHMENTS_MAX_COUNT, ATTACHMENTS_MAX_TOTAL_BYTES, extractConversationAttachments,
} from "../cloud-api/conversation-attachments.js"
import { processUntilIdle } from "../ingest.js"
import { promptEvent, scriptedClassifier, textParsers } from "../ingest/distill-test-support.js"
import { FakeEntryCentroidIndex, FakeSearchIndex } from "../testing/fake-search-index.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import { FILE_ENV } from "./file-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Images and files inside conversation messages: each base64 attachment becomes its own file Entry, written in the
// conversation's transaction, and leaves a placeholder in the text the distiller reads.

const ENV = {
  ...FILE_ENV,
  MIRABASE_AUTO_SUMMARIZE: "off",
  MIRABASE_AUTO_CLASSIFY_DELAY_SECONDS: "0",
  MIRABASE_AUTO_DISTILL_DELAY_SECONDS: "0",
}
const INGEST = `/v2/spaces/${TREE_SPACE}/ingest`
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "latin1")
const NOTES = Buffer.from("# Trip notes\n\nThe ferry to Naoshima leaves at 9:12.\n", "utf8")

function dataUrl(mediaType: string, bytes: Buffer): string {
  return `data:${mediaType};base64,${bytes.toString("base64")}`
}
const image = (bytes: Buffer = PNG, mediaType = "image/png") => ({ type: "image_url", image_url: { url: dataUrl(mediaType, bytes) } })
const file = (filename: string | undefined, mediaType: string, bytes: Buffer) => ({
  type: "file", file: { ...(filename === undefined ? {} : { filename }), file_data: dataUrl(mediaType, bytes) },
})

let fixture: ApiKeyFixture | undefined
const prompts: string[] = []
const distiller: FactExtractor = {
  configured: true,
  extractFacts: (prompt: string): Promise<ExtractionResult> => {
    prompts.push(promptEvent(prompt).text)
    return Promise.resolve({ kind: "generated", json: JSON.stringify({ memoryFacts: [], episodeRelations: [] }) })
  },
}

afterEach(async () => {
  await fixture?.close()
  fixture = undefined
  prompts.length = 0
})

type Receipt = {
  entry_id: string
  version_id: string
  attachments?: { entry_id: string; version_id: string; job_id: string; kind: string; message_index: number; part_index: number; filename: string; media_type: string; size_bytes: number }[]
  attachments_skipped?: { message_index: number; part_index: number; reason: string }[]
}

async function open() {
  const opened = await createApiKeyFixture({
    engineEnv: ENV, searchIndex: new FakeSearchIndex(), entryCentroidIndex: new FakeEntryCentroidIndex(),
    parsers: textParsers(), classifier: scriptedClassifier(), engineOverrides: { distiller },
  })
  fixture = opened
  await opened.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  const key = await opened.seedKey({ principalId: "principal-alice" })
  const app = opened.appWithEnv(ENV)
  const request = (path: string, init: RequestInit = {}): Promise<Response> => Promise.resolve(app.request(path, { ...init, headers: { ...keyHeaders(key.token), ...init.headers } }))
  return {
    opened, request,
    ingest: (messages: unknown[], extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> => request(INGEST, {
      method: "POST", headers, body: JSON.stringify({ kind: "conversation", session_id: "trip-1", messages, ...extra }),
    }),
    usage: async (metric: string): Promise<number> => Number((await opened.admin.query<{ used: string }>(
      "SELECT coalesce(sum(used), 0)::text AS used FROM api_usage_counters WHERE space_id = $1 AND metric = $2", [TREE_SPACE, metric],
    )).rows[0]?.used ?? "0"),
  }
}

const MESSAGES = [
  { role: "user", content: [{ type: "text", text: "Here is the ferry timetable." }, image(), file("plans/Trip notes.md", "text/markdown", NOTES)] },
  { role: "assistant", content: "Got it." },
  { role: "user", content: [file(undefined, "application/pdf", PDF)] },
]

describe("stored attachments", () => {
  test("each attachment is its own file Entry, tied to the conversation, with a placeholder in the text", async () => {
    const client = await open()
    const response = await client.ingest(MESSAGES, { metadata: { trip: "naoshima" } })
    expect(response.status, await response.clone().text()).toBe(202)
    const receipt = await response.json() as Receipt
    expect(receipt.attachments?.map(({ entry_id: _e, version_id: _v, job_id: _j, ...rest }) => rest)).toEqual([
      { kind: "image", message_index: 0, part_index: 1, filename: "image-1.png", media_type: "image/png", size_bytes: PNG.byteLength },
      { kind: "file", message_index: 0, part_index: 2, filename: "Trip notes.md", media_type: "text/markdown", size_bytes: NOTES.byteLength },
      { kind: "file", message_index: 2, part_index: 0, filename: "file-3.pdf", media_type: "application/pdf", size_bytes: PDF.byteLength },
    ])
    expect(receipt.attachments_skipped).toBeUndefined()
    const attachments = receipt.attachments ?? []

    // The stored conversation names each attachment where it was sent; a message that only carried a file is kept.
    const text = await (await client.request(`/v2/entries/${receipt.entry_id}/content`)).text()
    expect(text).toContain("Here is the ferry timetable.\n[image: image-1.png]\n[file: Trip notes.md]")
    expect(text).toContain("user: [file: file-3.pdf]")

    const rows = await client.opened.admin.query<{ id: string; source_type: string; labels: string[]; session: string | null }>(
      `SELECT e.id, e.source_type, e.labels, cap.provenance ->> 'sessionId' AS session
         FROM entries e JOIN versions v ON v.id = e.latest_version_id JOIN captures cap ON cap.version_id = v.id
        WHERE e.id = ANY($1::text[]) ORDER BY e.id`,
      [attachments.map((attachment) => attachment.entry_id)],
    )
    expect(rows.rows).toHaveLength(3)
    for (const row of rows.rows) {
      expect(row.source_type).toBe("file")
      expect([...row.labels].sort()).toEqual([`attachment_of=${receipt.entry_id}`, "session_id=trip-1", "trip=naoshima"])
      expect(row.session).toBe("trip-1")
    }
    const titles = await Promise.all(attachments.map(async (attachment) => (await (await client.request(`/v2/entries/${attachment.entry_id}`)).json() as { title: string }).title))
    expect(titles).toEqual(["image-1.png", "Trip notes.md", "file-3.pdf"])

    // Charged like file writes: one write each, plus the conversation; storage counts every byte.
    expect(await client.usage("writes")).toBe(4)
    expect(await client.usage("storage_bytes")).toBe(Buffer.byteLength(text, "utf8") + PNG.byteLength + NOTES.byteLength + PDF.byteLength)

    // Listed with their conversation by metadata, readable byte for byte, and deletable like any Entry.
    const listed = await (await client.request(`/v2/entries?metadata=${encodeURIComponent(JSON.stringify({ attachment_of: receipt.entry_id }))}`)).json() as { data: { id: string }[] }
    expect(listed.data.map((entry) => entry.id).sort()).toEqual(attachments.map((attachment) => attachment.entry_id).sort())
    const png = attachments[0]
    if (png === undefined) throw new Error("no attachment")
    const raw = await client.request(`/v2/entries/${png.entry_id}/content?view=raw`)
    expect(raw.status, await raw.clone().text()).toBe(200)
    expect(Buffer.from(await raw.arrayBuffer()).equals(PNG)).toBe(true)

    await processUntilIdle(client.opened.engine)
    const statuses = await client.opened.admin.query<{ status: string }>(
      "SELECT v.status FROM versions v WHERE v.id = ANY($1::text[])", [attachments.map((attachment) => attachment.version_id)],
    )
    expect(statuses.rows.map((row) => row.status)).toEqual(["published", "published", "published"])
    // The distiller read the placeholders, not the bytes.
    expect(prompts.some((prompt) => prompt.includes("[image: image-1.png]") && !prompt.includes("base64"))).toBe(true)

    const deleted = await client.request(`/v2/entries/${png.entry_id}`, { method: "DELETE" })
    expect(deleted.status, await deleted.clone().text()).toBeLessThan(300)
  })

  test("an idempotent retry answers with the same receipt and writes nothing twice", async () => {
    const client = await open()
    const headers = { "idempotency-key": "attach-1" }
    const first = await (await client.ingest(MESSAGES, {}, headers)).json() as Receipt
    const again = await client.ingest(MESSAGES, {}, headers)
    expect(again.status).toBe(202)
    expect((await again.json() as Receipt).attachments).toEqual(first.attachments)
    expect((await client.opened.admin.query("SELECT 1 FROM entries WHERE source_type = 'file'")).rows).toHaveLength(3)
    expect(await client.usage("writes")).toBe(4)
  })

  test("memory_exclude on the batch covers its attachments", async () => {
    const client = await open()
    const response = await client.ingest([{ role: "user", content: [image()] }], { memory_exclude: true })
    expect(response.status, await response.clone().text()).toBe(202)
    const rows = await client.opened.admin.query<{ memory_exclude: boolean }>("SELECT memory_exclude FROM entries WHERE source_type = 'file'")
    expect(rows.rows).toEqual([{ memory_exclude: true }])
  })

  test("a batch without attachments stores exactly what it stored before", async () => {
    const client = await open()
    const receipt = await (await client.ingest([{ role: "user", content: [{ type: "text", text: "plain" }, { type: "input_audio", input_audio: { data: "AAAA" } }] }])).json() as Receipt
    expect(receipt.attachments).toBeUndefined()
    expect(await (await client.request(`/v2/entries/${receipt.entry_id}/content`)).text()).toBe("[message time unknown] user: plain")
    expect(await client.usage("writes")).toBe(1)
  })
})

describe("references that are not fetched", () => {
  test("a remote URL or a provider file id is skipped and reported; the transcript is still accepted", async () => {
    const client = await open()
    const response = await client.ingest([{ role: "user", content: [
      { type: "text", text: "see these" },
      { type: "image_url", image_url: { url: "https://example.com/a.png" } },
      { type: "file", file: { file_id: "file-abc123" } },
      image(),
    ] }])
    expect(response.status, await response.clone().text()).toBe(202)
    const receipt = await response.json() as Receipt
    expect(receipt.attachments_skipped).toEqual([
      { message_index: 0, part_index: 1, reason: "remote_url" },
      { message_index: 0, part_index: 2, reason: "file_id" },
    ])
    expect(receipt.attachments).toHaveLength(1)
  })
})

describe("rejected attachments", () => {
  const cases: readonly [string, unknown, number, string, string][] = [
    ["not a data: URL", { type: "image_url", image_url: { url: "ftp://example.com/a.png" } }, 422, "validation_error", "messages[0].content[0].image_url.url"],
    ["no url", { type: "image_url", image_url: {} }, 422, "validation_error", "messages[0].content[0].image_url.url"],
    ["not base64", { type: "image_url", image_url: { url: "data:image/png;base64,@@@@" } }, 422, "validation_error", "messages[0].content[0].image_url.url"],
    ["not base64-encoded", { type: "image_url", image_url: { url: "data:image/png,rawbytes" } }, 422, "validation_error", "messages[0].content[0].image_url.url"],
    ["unsupported image type", image(PNG, "image/tiff"), 422, "validation_error", "messages[0].content[0].image_url.url"],
    ["bytes are not the declared type", image(PDF, "image/png"), 422, "validation_error", "messages[0].content[0].image_url.url"],
    ["unsupported file type", file("a.exe", "application/x-msdownload", PNG), 422, "validation_error", "messages[0].content[0].file.file_data"],
    ["binary bytes declared as text", file("a.txt", "text/plain", Buffer.from([0x41, 0x00, 0x42])), 422, "validation_error", "messages[0].content[0].file.file_data"],
    ["file without data", { type: "file", file: { filename: "a.pdf" } }, 422, "validation_error", "messages[0].content[0].file.file_data"],
    ["over the per-attachment limit", image(Buffer.concat([PNG, Buffer.alloc(ATTACHMENT_MAX_BYTES)])), 413, "payload_too_large", "messages[0].content[0].image_url.url"],
  ]

  test.each(cases)("%s", async (_label, part, status, code, field) => {
    const client = await open()
    const response = await client.ingest([{ role: "user", content: [part] }])
    expect(response.status, await response.clone().text()).toBe(status)
    expect((await response.json() as { error: { code: string; field?: string } }).error).toMatchObject({ code, field })
    expect((await client.opened.admin.query("SELECT 1 FROM entries")).rows).toHaveLength(0)
    expect(await client.usage("writes")).toBe(0)
  })

  test("count and total size are limited per batch", () => {
    const one = { type: "image_url", image_url: { url: dataUrl("image/png", PNG) } }
    expect(() => extractConversationAttachments([{ content: Array.from({ length: ATTACHMENTS_MAX_COUNT + 1 }, () => one) }]))
      .toThrowError(expect.objectContaining({ code: "validation_error", status: 422, field: "messages" }))
    const big = { type: "image_url", image_url: { url: dataUrl("image/png", Buffer.concat([PNG, Buffer.alloc(ATTACHMENT_MAX_BYTES - PNG.byteLength)])) } }
    const fitting = Math.floor(ATTACHMENTS_MAX_TOTAL_BYTES / ATTACHMENT_MAX_BYTES)
    expect(extractConversationAttachments([{ content: Array.from({ length: fitting }, () => big) }]).attachments).toHaveLength(fitting)
    expect(() => extractConversationAttachments([{ content: Array.from({ length: fitting + 1 }, () => big) }]))
      .toThrowError(expect.objectContaining({ code: "payload_too_large", status: 413, field: "messages" }))
  })

  test("messages without attachments come back untouched", () => {
    const messages = [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] }, { role: "user", content: "plain" }]
    const extracted = extractConversationAttachments(messages)
    expect(extracted.messages).toBe(messages)
    expect(extracted.skipped).toEqual([{ messageIndex: 0, partIndex: 1, reason: "remote_url" }])
  })
})
