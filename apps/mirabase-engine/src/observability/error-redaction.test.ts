import { PermanentProcessingError } from "@mirabase/document-parsing"
import { expect, test } from "vitest"

import { captureLogs, contentDigest, log } from "./logger.js"
import { safeErrorText } from "./redaction.js"

function logged(error: Error): { readonly text: string; readonly line: Record<string, unknown> } {
  const captured = captureLogs()
  try {
    log.error("job.failed", { entry_id: "ent_1" }, error)
    return { text: captured.text(), line: captured.lines()[0] ?? {} }
  } finally {
    captured.restore()
  }
}

test("keeps the error code and digest but not the file name of an oversized text file", () => {
  const message = "document_too_large: text 张三的体检报告.txt 解码后有 3000000 个字符，上限 2000000——请拆分后再入库"
  const { text, line } = logged(new PermanentProcessingError(message))
  expect(text).not.toContain("张三的体检报告")
  expect(line).toMatchObject({
    err_name: "PermanentProcessingError",
    err_message: "document_too_large",
    err_digest: contentDigest(message),
    entry_id: "ent_1",
  })
  expect(String(line["err_stack"])).toMatch(/^PermanentProcessingError: document_too_large\n\s+at /u)
})

test("keeps upstream text (stderr, response body) out of the log", () => {
  const { text, line } = logged(new Error("image provider rate limited: 请求正文：我的银行卡号 6222…\nsecond line"))
  expect(text).not.toContain("银行卡")
  expect(text).not.toContain("second line")
  expect(line["err_message"]).toBe("image provider rate limited")
})

test("keeps a message without a separator, up to a length limit", () => {
  expect(logged(new Error("db exploded")).line["err_message"]).toBe("db exploded")
  expect(String(logged(new Error("x".repeat(500))).line["err_message"]).length).toBeLessThanOrEqual(201)
})

function loggedFields(fields: Readonly<Record<string, string | number | boolean | undefined>>): {
  readonly text: string
  readonly line: Record<string, unknown>
} {
  const captured = captureLogs()
  try {
    log.error("llm.answer_endpoint_failed", fields)
    return { text: captured.text(), line: captured.lines()[0] ?? {} }
  } finally {
    captured.restore()
  }
}

test("applies the error message rule to free-text fields such as reason: text after the colon is dropped, prefix and digest kept", () => {
  const reason = "upstream rejected: 用户的问题：我的体检报告怎么样 key=sk-abcdef1234567890abcdef"
  const { text, line } = loggedFields({ provider_host: "llm.example.com", reason })
  expect(text).not.toContain("体检报告")
  expect(text).not.toContain("sk-abcdef1234567890abcdef")
  expect(line).toMatchObject({ reason: "upstream rejected", reason_digest: contentDigest(reason) })
})

test("covers error / detail / message / cause / stderr and the *_reason and *_error suffixes", () => {
  const { text, line } = loggedFields({
    error: "pg failed: 张三的笔记",
    detail: "bad frame: 李四的问题",
    message: "provider said: 王五的正文",
    cause: "socket: 赵六",
    stderr: "ffmpeg: /Users/someone/录音.m4a",
    last_error: "timeout: 钱七",
    skip_reason: "not_authored",
  })
  for (const leaked of ["张三", "李四", "王五", "赵六", "录音", "钱七"]) expect(text).not.toContain(leaked)
  expect(line).toMatchObject({
    error: "pg failed",
    detail: "bad frame",
    message: "provider said",
    cause: "socket",
    stderr: "ffmpeg",
    last_error: "timeout",
    skip_reason: "not_authored",
  })
})

test("keeps a stable error code unchanged, without a digest", () => {
  const { line } = loggedFields({ reason: "llm status 401" })
  expect(line["reason"]).toBe("llm status 401")
  expect(line["reason_digest"]).toBeUndefined()
  expect(loggedFields({ reason: "upstream finish_reason=length" }).line["reason"]).toBe("upstream finish_reason=length")
})

test("masks secret shapes in free text without a colon", () => {
  const { text, line } = loggedFields({ reason: "invalid api key sk-proj-abcdefghijklmnop1234 provided" })
  expect(text).not.toContain("sk-proj-abcdefghijklmnop1234")
  expect(line["reason"]).toBe("invalid api key [redacted-key] provided")
})

test("masks Bearer tokens, JWTs, key=value pairs and emails in any string field without truncating URLs, times or host:port", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ"
  const { text, line } = loggedFields({
    discovery_url: "https://idp.example.com/.well-known/openid-configuration?api_key=abcd1234efgh5678",
    issuer: `Bearer ${jwt}`,
    route: "owner someone@example.com",
    provider_host: "api.example.com:443",
    date: "2026-10-04T08:00:00Z",
  })
  expect(text).not.toContain("abcd1234efgh5678")
  expect(text).not.toContain(jwt)
  expect(text).not.toContain("someone@example.com")
  expect(line["discovery_url"]).toBe("https://idp.example.com/.well-known/openid-configuration?api_key=[redacted]")
  expect(line["provider_host"]).toBe("api.example.com:443")
  expect(line["date"]).toBe("2026-10-04T08:00:00Z")
})

test("masks secret shapes in the prefix of an error message", () => {
  const { text } = logged(new Error("invalid key sk-live-abcdefghijklmnop0123"))
  expect(text).not.toContain("sk-live-abcdefghijklmnop0123")
})

// The local part is capped at 64 characters; the unbounded reference pattern gives the same result up to that length.
test("email masking matches the unbounded pattern for local parts up to 64 characters and runs in linear time", () => {
  const before = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu
  const pieces = ["a", "b.", "+", "-", "_", "@", "x", ".com", ".", " ", "中", "@y.org", "alice@x.com"]
  let state = 5
  const next = (): number => ((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648)
  let changed = 0
  for (let index = 0; index < 20_000; index += 1) {
    let text = ""
    for (let piece = 0; piece < 16; piece += 1) text += pieces[Math.floor(next() * pieces.length)] ?? ""
    const expected = `boom ${text.replace(before, "[redacted-email]")}`
    if (expected !== `boom ${text}`) changed += 1
    // `safeErrorText` appends a digest when it changes the text; the part before it is compared.
    expect(safeErrorText(new Error(`boom ${text}`)).replace(/ \(digest [0-9a-f]{8}\)$/u, ""), JSON.stringify(text)).toBe(expected)
  }
  expect(changed).toBeGreaterThan(2_000)
  expect(safeErrorText(new Error("owner alice@x.com+bob@y.org"))).toMatch(/^owner \[redacted-email\]\[redacted-email\] \(digest [0-9a-f]{8}\)$/u)
  // A quadratic pattern takes many seconds on 200,000 characters; linear masking takes milliseconds locally and up
  // to a few hundred on a busy shared CI runner, so the bound only has to separate those two.
  const started = performance.now()
  safeErrorText(new Error(`x ${"a".repeat(200_000)}@b`))
  expect(performance.now() - started).toBeLessThan(1_000)
})
