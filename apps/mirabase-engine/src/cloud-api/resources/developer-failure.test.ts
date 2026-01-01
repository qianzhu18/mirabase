import { expect, test } from "vitest"

import { createParserAdaptersFromEnv } from "../../adapters/parsers.js"
import { developerFailure } from "./developer-failure.js"

// Failure codes and messages at the `/v2` boundary. The two web cases build the failure reason with the real parser, so
// a mismatch between writer and reader fails here.

async function urlFailure(fetchHtml: (url: string) => Promise<string>): Promise<string> {
  try {
    await createParserAdaptersFromEnv({}, { fetchHtml }).parseUrl("https://share.example.com/private/doc?token=s3cr3t")
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error("parseUrl was expected to fail")
}

test("a page that cannot be fetched gives url_fetch_failed with an English message naming only the host", async () => {
  const stored = await urlFailure(async (url) => { throw new Error(`snapshot fetch failed for ${new URL(url).host}`) })
  const failure = developerFailure("job_failed", stored)
  expect(failure.code).toBe("url_fetch_failed")
  expect(failure.message).toBe("Could not fetch share.example.com. The page may be offline, block automated requests, or not be publicly reachable.")
})

test("a fetched page without readable text gives url_no_readable_content and tells the caller to send text", async () => {
  const stored = await urlFailure(async () => "<html><head><title>x</title></head><body><p>hi</p></body></html>")
  const failure = developerFailure("job_failed", stored)
  expect(failure.code).toBe("url_no_readable_content")
  expect(failure.message).toBe('Fetched share.example.com, but found no article text on the page. Ingest the text itself with kind "text" instead.')
})

test("an engine without a fetcher also reports a fetch failure without internal wording", async () => {
  let stored = ""
  try { await createParserAdaptersFromEnv({}).parseUrl("https://example.com") } catch (error) { stored = (error as Error).message }
  expect(developerFailure("job_failed", stored)).toEqual({
    code: "url_fetch_failed",
    message: "Could not fetch example.com. The page may be offline, block automated requests, or not be publicly reachable.",
  })
})

test("document_too_large keeps the engine's numbers, without the code prefix", () => {
  expect(developerFailure("document_too_large", "document_too_large: file exceeds the 1048576-byte parse limit")).toEqual({
    code: "document_too_large", message: "File exceeds the 1048576-byte parse limit.",
  })
  expect(developerFailure("document_too_large", "document_too_large: document has 9 characters, limit is 8; split it into smaller documents").message)
    .toBe("Document has 9 characters, limit is 8; split it into smaller documents.")
})

// The stored reasons became English when the engine's wording was translated, and the old rule passed every
// all-ASCII reason through, so `/v2` showed internal wording (with the code repeated in front, and sometimes a parser
// library's own error). Every known code now gets its fixed message; the inputs below are what the engine stores today.
test("internal wording is replaced by the fixed English message of its code", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["no_chunks", "no_chunks: the text yields no searchable chunks (chunker produced no chunks)", "No searchable text could be extracted from this content."],
    ["upload_integrity_mismatch", "upload_integrity_mismatch: the uploaded file does not match the declared checksum_sha256; upload it again",
      "The uploaded bytes do not match the declared checksum_sha256. Upload the file again."],
    ["upload_type_mismatch", "upload_type_mismatch: the uploaded file is declared as text/plain, but its content is a PDF; check the file and upload it again",
      "The uploaded bytes do not match the declared content type. Check the file and upload it again."],
    ["unsupported_input", "unsupported_input: the spreadsheet file cannot be read (Bad compressed size: expected 812 got 0)",
      "This file could not be read. It may be damaged, encrypted, or in a format that is not supported."],
    ["cancelled", "cancelled: processing was cancelled", "Processing was cancelled."],
    ["quota_exceeded", "quota_exceeded: this account's monthly model tokens on the free plan cannot cover this step, so it was not run. ",
      "This account's monthly model quota cannot cover this step, so it was not run. The file is stored; reprocess it next month or after the limit is raised."],
    ["document_too_large", "document_too_large: PDF has more pages than the page-slicing limit (Error: Invalid PDF structure at /Root)",
      "This content is larger than the processing limit. Split it and ingest the parts."],
  ]
  for (const [code, stored, message] of cases) expect(developerFailure(code, stored)).toEqual({ code, message })
  // Chinese stored reasons from before the translation still map the same way.
  expect(developerFailure("no_chunks", "no_chunks: 正文切不出任何可检索的片段（chunker produced no chunks）").message)
    .toBe("No searchable text could be extracted from this content.")
})

test("an unsupported file type message without a code prefix maps to unsupported_input", () => {
  expect(developerFailure("job_failed", "unsupported file type: legacy Office conversion is disabled")).toEqual({
    code: "unsupported_input", message: "This file could not be read. It may be damaged, encrypted, or in a format that is not supported.",
  })
  expect(developerFailure("job_failed", "unsupported file type: a.doc（只支持 .docx/.pptx/.xlsx，不支持 .doc/.ppt/.xls）").code).toBe("unsupported_input")
})

test("an unknown code never shows the stored text, and never returns an empty string", () => {
  expect(developerFailure("job_failed", "embedding provider returned 502 from http://10.0.3.7:8080")).toEqual({ code: "job_failed", message: "Processing failed." })
  expect(developerFailure("job_failed", "处理器炸了")).toEqual({ code: "job_failed", message: "Processing failed." })
  expect(developerFailure("job_failed", undefined)).toEqual({ code: "job_failed", message: "Processing failed." })
})

test("a missing processing step gives not_configured, naming the step and saying the file is stored", () => {
  expect(developerFailure("not_configured", "not_configured:ocr")).toEqual({
    code: "not_configured",
    message: "Text recognition for images is not set up on this deployment. The file is stored and readable; reprocess it after recognition is enabled to make it searchable.",
  })
  expect(developerFailure("not_configured", "not_configured:asr").message).toMatch(/^Speech recognition is not set up/u)
  // As stored in practice: the code is not_configured and the stored message is unavailable.
  expect(developerFailure("not_configured", undefined).message).toMatch(/^A processing step this content needs is not set up/u)
  expect(developerFailure("job_failed", "not_configured:ocr").code).toBe("not_configured")
})
