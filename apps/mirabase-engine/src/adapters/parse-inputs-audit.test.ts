import { execFileSync } from "node:child_process"

import { zipSync } from "fflate"
import { describe, expect, test } from "vitest"

import { CONTENT_MAX_CHARS } from "../contract.js"
import { PermanentProcessingError } from "../processing-contracts/permanent.js"
import { parseEmailFile } from "./email.js"
import { extractArticle } from "./extract-article.js"
import { readArchiveParts } from "./office.js"
import { runWithJobSignal } from "../jobs/job-signal.js"
import {
  classifyFilePayload,
  createParserAdaptersFromEnv,
  createRecognitionLimiter,
  detectVideoContainer,
  parseHtmlFile,
  parseOfficeFile,
  parseTextFile,
} from "./parsers.js"

const encoder = new TextEncoder()

function gbk(text: string): Uint8Array {
  return new Uint8Array(execFileSync("iconv", ["-f", "UTF-8", "-t", "GBK"], { input: text }))
}

describe("HTML files", () => {
  test("the encoding declared by <meta charset> takes precedence over sniffing", () => {
    const html = `<html><head><meta charset="gbk"><title>报销流程</title></head><body><p>报销流程：先填表，再找经理签字。</p></body></html>`
    const parsed = parseHtmlFile({ bytes: gbk(html), filename: "报销.html", mime: "text/html" })
    expect(parsed.content).toContain("报销流程：先填表，再找经理签字。")
    expect(parsed.meta?.["encoding"]).toBe("gbk")
    expect(parsed.meta?.["encoding_source"]).toBe("declared")
  })

  test("a charset in the mime still takes precedence over the page meta", () => {
    const html = `<html><head><meta charset="big5"></head><body><p>会议纪要：明天下午三点开会。</p></body></html>`
    const parsed = parseHtmlFile({ bytes: gbk(html), filename: "a.html", mime: "text/html; charset=gbk" })
    expect(parsed.content).toContain("会议纪要")
  })

  // Extraction of oversized HTML is synchronous and would block the event loop.
  test("HTML over the character limit is rejected permanently before extraction", () => {
    const html = `<html><body><p>${"字".repeat(CONTENT_MAX_CHARS + 1)}</p></body></html>`
    const started = performance.now()
    let error: unknown
    try {
      parseHtmlFile({ bytes: encoder.encode(html), filename: "big.html", mime: "text/html" })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(PermanentProcessingError)
    expect((error as Error).message).toMatch(/^document_too_large: /)
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

describe("text files", () => {
  test("text over the character limit is rejected permanently before it is stored", () => {
    const bytes = encoder.encode("字".repeat(CONTENT_MAX_CHARS + 1))
    expect(() => parseTextFile({ bytes, filename: "huge.txt", mime: "text/plain" })).toThrow(/^document_too_large: /)
    expect(() => parseTextFile({ bytes, filename: "huge.txt", mime: "text/plain" })).toThrow(PermanentProcessingError)
  })

  test("CR-only line endings: the text is split by line and the title is the first line", () => {
    const parsed = parseTextFile({ bytes: encoder.encode("Shopping list\rmilk\reggs"), filename: "list.txt", mime: "text/plain" })
    expect(parsed.title).toBe("Shopping list")
    expect(parsed.content).toBe("Shopping list\nmilk\neggs")
  })

  test("YAML front matter does not become the title ---", () => {
    const md = "---\ntitle: 读书笔记：系统设计\ntags: [reading]\n---\n\n# 读书笔记：系统设计\n\n第一章讲的是可扩展性。"
    expect(parseTextFile({ bytes: encoder.encode(md), filename: "notes.md", mime: "text/markdown" }).title).toBe("读书笔记：系统设计")
  })

  test(".mhtml: the main page HTML is decoded before the text is extracted", () => {
    const mhtml = [
      "From: <Saved by Blink>",
      "Snapshot-Content-Location: https://example.com/post",
      "Subject: =?utf-8?Q?=E4=BC=9A=E8=AE=AE=E7=BA=AA=E8=A6=81?=",
      "MIME-Version: 1.0",
      'Content-Type: multipart/related; type="text/html"; boundary="----MultipartBoundary--abc"',
      "",
      "------MultipartBoundary--abc",
      "Content-Type: text/html",
      "Content-Transfer-Encoding: quoted-printable",
      "Content-Location: https://example.com/post",
      "",
      '<!DOCTYPE html><html><head><meta http-equiv=3D"Content-Type" content=3D"text/html; charset=3DUTF-8"></head><body><p>=E6=98=8E=E5=A4=A9=E4=B8=8B=E5=8D=88=E4=B8=89=E7=82=B9=E5=BC=80=E4=BC=9A</p></body></html>',
      "------MultipartBoundary--abc",
      "Content-Type: image/png",
      "Content-Transfer-Encoding: base64",
      "",
      "iVBORw0KGgo=",
      "------MultipartBoundary--abc--",
    ].join("\r\n")
    const parsed = parseTextFile({ bytes: encoder.encode(mhtml), filename: "post.mhtml", mime: "application/octet-stream" })
    expect(parsed.content).toContain("明天下午三点开会")
    expect(parsed.content).not.toContain("=E6")
    expect(parsed.content).not.toContain("MultipartBoundary")
  })

  test(".svg: only the text in the image is kept, not path data or the XML declaration", () => {
    const svg = '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"><title>系统架构</title>'
      + '<path d="M10 10 L190 10 L190 90 Z" fill="#ccc"/><text x="20" y="50"><tspan>架构图：</tspan><tspan>接入层 &amp; 网关</tspan></text></svg>'
    const parsed = parseTextFile({ bytes: encoder.encode(svg), filename: "arch.svg", mime: "image/svg+xml" })
    expect(parsed.title).toBe("系统架构")
    expect(parsed.content).toContain("接入层 & 网关")
    expect(parsed.content).not.toContain("M10 10")
    expect(parsed.content).not.toContain("<?xml")
  })
})

describe("content sniffing with a generic mime and no extension", () => {
  test.each([
    ["PNG", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), "image"],
    ["JPEG", new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), "image"],
    ["PDF", encoder.encode("%PDF-1.4\n"), "pdf"],
    ["ID3", encoder.encode("ID3\u0004\u0000"), "audio"],
  ] as const)("%s bytes + application/octet-stream + no extension", (_label, bytes, modality) => {
    expect(classifyFilePayload({ bytes, filename: "download", mime: "application/octet-stream" })).toBe(modality)
  })

  test("unrecognized bytes still parse as text, and a specific declared mime is not overridden", () => {
    expect(classifyFilePayload({ bytes: encoder.encode("plain words"), filename: "download", mime: "" })).toBe("text")
    expect(classifyFilePayload({ bytes: encoder.encode("%PDF-1.4"), filename: "notes.txt", mime: "text/plain" })).toBe("text")
  })
})

/** A minimal ISO BMFF file: ftyp + moov/trak/mdia/hdlr, one handler per track. */
function isoBmff(brand: string, handlers: readonly string[]): Uint8Array {
  const box = (type: string, body: Uint8Array): Uint8Array => {
    const out = new Uint8Array(8 + body.length)
    new DataView(out.buffer).setUint32(0, out.length)
    out.set(encoder.encode(type), 4)
    out.set(body, 8)
    return out
  }
  const concat = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) {
      out.set(part, offset)
      offset += part.length
    }
    return out
  }
  const hdlr = (handler: string): Uint8Array => box("hdlr", concat(new Uint8Array(8), encoder.encode(handler), new Uint8Array(12)))
  const traks = handlers.map((handler) => box("trak", box("mdia", hdlr(handler))))
  return concat(box("ftyp", concat(encoder.encode(brand), new Uint8Array(4))), box("moov", concat(...traks)))
}

describe("Android recordings: audio-only isom/3gp brands are not video", () => {
  test("audio-only isom .m4a and 3gp4 .3gp are classified as audio", () => {
    expect(detectVideoContainer({ bytes: isoBmff("isom", ["soun"]), filename: "rec.m4a", mime: "audio/mp4" })).toBeUndefined()
    expect(detectVideoContainer({ bytes: isoBmff("3gp4", ["soun"]), filename: "rec.3gp", mime: "audio/3gpp" })).toBeUndefined()
  })

  test("a file with a video track stays video; without track information the brand decides video", () => {
    expect(detectVideoContainer({ bytes: isoBmff("isom", ["vide", "soun"]), filename: "v.mp4", mime: "video/mp4" })).toContain("video")
    expect(detectVideoContainer({ bytes: isoBmff("isom", []).subarray(0, 16), filename: "v.mp4", mime: "" })).toContain("video")
  })
})

describe("email body", () => {
  const eml = (head: string, body: Uint8Array): Uint8Array => {
    const headBytes = encoder.encode(head.replaceAll("\n", "\r\n"))
    const out = new Uint8Array(headBytes.length + body.length)
    out.set(headBytes)
    out.set(body, headBytes.length)
    return out
  }

  test("HTML-only email: line breaks between block elements", async () => {
    const html = "<html><body><div>Invoice ready</div><div>Your payment was received</div><p>Thanks</p></body></html>"
    const parsed = await parseEmailFile({
      bytes: eml("From: billing@example.com\nSubject: Receipt\nMIME-Version: 1.0\nContent-Type: text/html; charset=utf-8\n\n", encoder.encode(html)),
      filename: "m.eml",
      mime: "message/rfc822",
    })
    expect(parsed.content).not.toContain("readyYour")
    expect(parsed.content).toContain("Invoice ready\nYour payment was received")
  })

  test("a GBK 8bit body without a declared charset is decoded with the sniffed encoding, and the downgrade is recorded", async () => {
    const parsed = await parseEmailFile({
      bytes: eml("From: a@example.com\nSubject: test\nMIME-Version: 1.0\nContent-Type: text/plain\n\n", gbk("各位同事：本月报销请于周五前提交。")),
      filename: "m.eml",
      mime: "message/rfc822",
    })
    expect(parsed.content).toContain("本月报销请于周五前提交")
    expect(parsed.content).not.toContain("�")
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("；")).toContain("decoded as gbk")
  })

  test("an email over the size limit is a permanent failure", async () => {
    const error = await parseEmailFile({ bytes: new Uint8Array(33 * 1024 * 1024), filename: "big.eml", mime: "message/rfc822" })
      .then(() => undefined, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(PermanentProcessingError)
    expect((error as Error).message).toMatch(/^document_too_large: /)
  })
})

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

function docx(documentXml: string, extra: Record<string, string> = {}): Uint8Array {
  const parts: Record<string, string> = {
    "[Content_Types].xml":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + "</Types>",
    "_rels/.rels":
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
      + "</Relationships>",
    "word/document.xml": documentXml,
    ...extra,
  }
  const entries: Record<string, Uint8Array> = {}
  for (const [name, xml] of Object.entries(parts)) entries[name] = encoder.encode(xml)
  return zipSync(entries, { level: 9 })
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'

function paragraphDocx(text: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`
}

/** Lowers the inflated size declared for a part in both the local header and the central directory. */
function underDeclare(zip: Uint8Array, target: string, declared: number): Uint8Array {
  const out = zip.slice()
  const view = new DataView(out.buffer)
  for (let offset = 0; offset + 4 <= out.length; offset += 1) {
    const signature = view.getUint32(offset, true)
    if (signature === 0x04034b50) {
      const length = view.getUint16(offset + 26, true)
      if (new TextDecoder().decode(out.subarray(offset + 30, offset + 30 + length)) === target) view.setUint32(offset + 22, declared, true)
    } else if (signature === 0x02014b50) {
      const length = view.getUint16(offset + 28, true)
      if (new TextDecoder().decode(out.subarray(offset + 46, offset + 46 + length)) === target) view.setUint32(offset + 24, declared, true)
    }
  }
  return out
}

describe("Office", () => {
  test("a part whose header under-declares its inflated size is rejected before anydoc", async () => {
    const lying = underDeclare(docx(paragraphDocx("A".repeat(2 * 1024 * 1024))), "word/document.xml", 4096)
    expect(() => readArchiveParts(lying, () => true)).toThrow(/does not match the size or checksum declared in the package header/)
    await expect(parseOfficeFile({ bytes: lying, filename: "lying.docx", mime: DOCX_MIME })).rejects.toBeInstanceOf(PermanentProcessingError)
  })

  test("an honest document that inflates over the character limit is a permanent document_too_large, with no fallback", async () => {
    const huge = docx(paragraphDocx("A".repeat(CONTENT_MAX_CHARS + 10)))
    const error = await parseOfficeFile({ bytes: huge, filename: "huge.docx", mime: DOCX_MIME }).then(() => undefined, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(PermanentProcessingError)
    expect((error as Error).message).toMatch(/^document_too_large: /)
  }, 60_000)

  test("the title in the document properties takes precedence", async () => {
    const core = '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>季度经营报告</dc:title></cp:coreProperties>'
    const parsed = await parseOfficeFile({ bytes: docx(paragraphDocx("正文第一段"), { "docProps/core.xml": core }), filename: "r.docx", mime: DOCX_MIME })
    expect(parsed.title).toBe("季度经营报告")
  })

  test("the first heading in the text is used when there is no property title", async () => {
    const heading = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>`
      + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一部分 总览</w:t></w:r></w:p>'
      + "<w:p><w:r><w:t>正文。</w:t></w:r></w:p></w:body></w:document>"
    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}>`
      + '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style></w:styles>'
    const bytes = docx(heading, {
      "word/_rels/document.xml.rels":
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
      "word/styles.xml": styles,
    })
    const parsed = await parseOfficeFile({ bytes, filename: "r.docx", mime: DOCX_MIME })
    expect(parsed.content).toMatch(/^# 第一部分 总览/)
    expect(parsed.title).toBe("第一部分 总览")
  })
})

describe("site suffix in web page titles", () => {
  const body = Array.from({ length: 4 }, (_value, index) =>
    `<p>这是第${index + 1}个段落，讲述了一个足够长的中文句子，用来让正文抽取器相信这里确实是一篇文章的主体内容，而不是导航或页脚。</p>`).join("")

  test.each([
    ["如何评价某公司发布的新款手机？ - 知乎", "如何评价某公司发布的新款手机？"],
    ["全国多地迎来降温天气_新浪新闻", "全国多地迎来降温天气"],
    ["深度：大模型创业公司的下半场 | 虎嗅网", "深度：大模型创业公司的下半场"],
    ["Why Postgres is great - Example Blog", "Why Postgres is great"],
  ])("%s → %s (confirmed by the page h1)", (pageTitle, want) => {
    const html = `<html><head><title>${pageTitle}</title></head><body><article><h1>${want}</h1>${body}</article></body></html>`
    expect(extractArticle(html, "https://example.com/a/1")?.title).toBe(want)
  })

  test("without evidence the title is not cut and a dash separator in it is kept", () => {
    const html = `<html><head><title>React - 从入门到放弃</title></head><body><article><h1>另一个标题</h1>${body}</article></body></html>`
    expect(extractArticle(html, "https://example.com/a/2")?.title).toBe("React - 从入门到放弃")
  })

  test("a site name declared by the page also counts as evidence", () => {
    const html = `<html><head><title>一篇文章 - 少数派</title><meta property="og:site_name" content="少数派"></head><body><article>${body}</article></body></html>`
    expect(extractArticle(html, "https://example.com/a/3")?.title).toBe("一篇文章")
  })
})

describe("bounded recognition queue", () => {
  test("a caller that waits the full bound gives up and throws instead of holding the worker", async () => {
    const limit = createRecognitionLimiter(1, { maxWaitMs: 50, waitExceeded: (waited) => new Error(`busy ${waited}`) })
    const gate = Promise.withResolvers<void>()
    const running = limit(() => gate.promise)
    await expect(limit(() => Promise.resolve("never"))).rejects.toThrow("busy 50")
    gate.resolve()
    await running
    // The caller that gave up never held a slot: the count is unchanged and the next caller enters directly.
    await expect(limit(() => Promise.resolve("next"))).resolves.toBe("next")
  })

  test("a queued caller leaves the queue at once when its job is cancelled", async () => {
    const limit = createRecognitionLimiter(1)
    const gate = Promise.withResolvers<void>()
    const running = limit(() => gate.promise)
    const controller = new AbortController()
    const waiting = limit(() => Promise.resolve("never"), controller.signal)
    controller.abort(new Error("cancelled"))
    await expect(waiting).rejects.toThrow("cancelled")
    gate.resolve()
    await running
  })
})

describe("a cancelled job stops its running recognition command group", () => {
  test("when the job signal aborts, the host command stops at once and the parse fails, leaving the fence to record cancelled", async () => {
    const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: 'sleep 30; : "{input}"' })
    const controller = new AbortController()
    const started = Date.now()
    const parsing = runWithJobSignal(controller.signal, () =>
      parsers.parseImage({ bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), filename: "a.png", mime: "image/png" }))
    setTimeout(() => controller.abort("cancel_requested"), 100)
    await expect(parsing).rejects.toThrow(/aborted/)
    expect(Date.now() - started).toBeLessThan(5_000)
  })
})
