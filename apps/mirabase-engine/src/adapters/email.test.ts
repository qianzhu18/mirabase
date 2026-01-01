import { describe, expect, test } from "vitest"

import { parseEmailFile } from "./email.js"
import { classifyFile } from "./parsers.js"
import type { FilePayload } from "@mirabase/document-parsing"

// Whole messages arrive as `message/rfc822`. Without a dedicated parser the MIME headers, boundaries and base64
// attachment blocks would be indexed as text; they are pure ASCII without NUL, so the binary check does not stop them.

function eml(lines: readonly string[], filename = "周报.eml"): FilePayload {
  return {
    bytes: new TextEncoder().encode(lines.join("\r\n")),
    filename,
    mime: "message/rfc822",
  }
}

const ATTACHMENT_BASE64 = Buffer.from("%PDF-1.4 这是附件字节，绝不能进正文").toString("base64")

const MULTIPART_MAIL = [
  "From: =?UTF-8?B?5byg5LiJ?= <zhang@example.com>",
  "To: me@example.com",
  "Subject: =?UTF-8?B?5ZGo5oql77ya6L+b5bqm5ZCM5q2l?=",
  "Date: Mon, 27 Jul 2026 09:15:00 +0800",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="MIXED"',
  "",
  "--MIXED",
  'Content-Type: multipart/alternative; boundary="ALT"',
  "",
  "--ALT",
  'Content-Type: text/plain; charset="gb2312"',
  "Content-Transfer-Encoding: base64",
  "",
  // A GBK/GB2312 string wrapped in base64: both the transfer encoding and the charset must be decoded correctly.
  Buffer.from(Uint8Array.from([0xce, 0xa2, 0xd0, 0xc5, 0xc1, 0xc4, 0xcc, 0xec, 0xbc, 0xc7, 0xc2, 0xbc])).toString(
    "base64",
  ),
  "--ALT",
  'Content-Type: text/html; charset="utf-8"',
  "Content-Transfer-Encoding: quoted-printable",
  "",
  "<html><body><p>=E4=BD=A0=E5=A5=BD</p></body></html>",
  "--ALT--",
  "--MIXED",
  'Content-Type: application/pdf; name="invoice.pdf"',
  'Content-Disposition: attachment; filename="invoice.pdf"',
  "Content-Transfer-Encoding: base64",
  "",
  ATTACHMENT_BASE64,
  "--MIXED--",
  "",
]

describe("rfc822 email parsing", () => {
  test("`message/rfc822` is classified as email, not as text", () => {
    expect(classifyFile("周报", "message/rfc822")).toBe("email")
    expect(classifyFile("周报.eml", "application/octet-stream")).toBe("email")
    // The uploaded filename may be the mail subject without any extension, so the MIME branch is required.
    expect(classifyFile("Re: 进度同步", "MESSAGE/RFC822")).toBe("email")
  })

  test("the subject becomes the title, sender and recipients go into the text header, and the text/plain body is decoded from base64 and gb2312", async () => {
    const parsed = await parseEmailFile(eml(MULTIPART_MAIL))

    expect(parsed.title).toBe("周报：进度同步")
    expect(parsed.content).toContain("微信聊天记录")
    expect(parsed.content).toContain("发件人: 张三 <zhang@example.com>")
    expect(parsed.content).toContain("收件人: me@example.com")
    expect(parsed.meta?.["extractor"]).toBe("mime-text-plain")
  })

  test("MIME headers, boundaries and base64 attachment blocks never enter the text", async () => {
    const parsed = await parseEmailFile(eml(MULTIPART_MAIL))

    expect(parsed.content).not.toContain("Content-Transfer-Encoding")
    expect(parsed.content).not.toContain("boundary")
    expect(parsed.content).not.toContain("--MIXED")
    expect(parsed.content).not.toContain(ATTACHMENT_BASE64)
    expect(parsed.content).not.toContain("这是附件字节")
  })

  test("attachments are recorded as metadata only: name, type and size in meta, bytes not indexed", async () => {
    const parsed = await parseEmailFile(eml(MULTIPART_MAIL))
    const attachments = parsed.meta?.["attachments"] as readonly Record<string, unknown>[] | undefined

    expect(attachments).toHaveLength(1)
    expect(attachments?.[0]?.["filename"]).toBe("invoice.pdf")
    expect(attachments?.[0]?.["mime"]).toBe("application/pdf")
    expect(attachments?.[0]?.["bytes"]).toBeGreaterThan(0)
    // Attachment names are in the text on purpose, so a query naming the attachment can find the mail; attachment bytes
    // are not.
    expect(parsed.content).toContain("invoice.pdf")
  })

  test("an HTML-only mail goes through local article extraction", async () => {
    const body = "这是一封纯 HTML 邮件的正文段落，长度要足够过正文抽取的质量闸门。".repeat(10)
    const parsed = await parseEmailFile(
      eml([
        "Subject: HTML 周报",
        "MIME-Version: 1.0",
        'Content-Type: text/html; charset="utf-8"',
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(`<html><body><article><h1>标题</h1><p>${body}</p></article></body></html>`).toString("base64"),
        "",
      ]),
    )

    expect(parsed.format).toBe("markdown")
    expect(parsed.content).toContain("这是一封纯 HTML 邮件的正文段落")
    expect(parsed.content).not.toContain("<p>")
    expect(parsed.meta?.["extractor"]).toBe("mime-text-html")
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("；")).toContain("email has no text/plain part")
  })

  test("a short HTML mail that fails article extraction falls back to tag stripping instead of losing content", async () => {
    const parsed = await parseEmailFile(
      eml([
        "Subject: 会议改期",
        "MIME-Version: 1.0",
        'Content-Type: text/html; charset="utf-8"',
        "",
        "<html><body><p>明天的会改到周四下午三点。</p></body></html>",
        "",
      ]),
    )

    expect(parsed.content).toContain("明天的会改到周四下午三点")
    expect(parsed.meta?.["extractor"]).toBe("mime-html-stripped")
    expect(parsed.noRecallableContent).toBeUndefined()
  })

  test("an attachment-only mail is still retrievable by its subject, without attachment bytes", async () => {
    const parsed = await parseEmailFile(
      eml([
        "Subject: 发票",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="B"',
        "",
        "--B",
        'Content-Type: application/pdf; name="invoice.pdf"',
        'Content-Disposition: attachment; filename="invoice.pdf"',
        "Content-Transfer-Encoding: base64",
        "",
        ATTACHMENT_BASE64,
        "--B--",
        "",
      ]),
    )

    expect(parsed.title).toBe("发票")
    expect(parsed.content).toContain("发票")
    expect(parsed.content).not.toContain(ATTACHMENT_BASE64)
    expect(parsed.meta?.["extractor"]).toBe("mime-headers-only")
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("；")).toContain("email has attachments but no body")
  })

  test("an empty mail file ends as `no_recallable_content`, not as a retryable failure", async () => {
    const parsed = await parseEmailFile({ bytes: new Uint8Array(), filename: "空.eml", mime: "message/rfc822" })

    expect(parsed.content).toBe("")
    expect(parsed.noRecallableContent).toContain("email file is 0 bytes")
    expect(parsed.meta?.["outcome"]).toBe("no_recallable_content")
  })

  test("a mail with neither body nor subject ends as `no_recallable_content` with the reason stated", async () => {
    const parsed = await parseEmailFile(eml(["X-Mailer: test", "", ""]))

    expect(parsed.noRecallableContent).toContain("email has neither a text/plain nor a text/html body")
    expect(parsed.meta?.["outcome"]).toBe("no_recallable_content")
  })
})
