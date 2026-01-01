import { expect, test } from "vitest"

import { CONTENT_MAX_CHARS } from "../contract.js"
import { MEDIA_TYPE_ALLOWLIST } from "./parsers.js"

// First-party clients kept in another repository mirror this upload allowlist and the text character limit, so they
// send `.xml` / `.yaml` as `text/*` and reject oversized text at import. Their CI cannot read this repository, so each
// side pins a copy. Do not change the expected values alone: update the mirrored copies first, then this test.
test("upload allowlist and text cap match the copy mirrored by the clients", () => {
  expect(MEDIA_TYPE_ALLOWLIST.map((rule) => rule.pattern)).toEqual([
    "text/*",
    "application/json",
    "application/vnd.mirabase.note+json",
    "image/svg+xml",
    "application/pdf",
    "application/epub+zip",
    "application/x-mobipocket-ebook",
    "application/vnd.amazon.ebook",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    // Stable order: legacy Microsoft, RTF aliases, OpenDocument, Apple, iWork aliases.
    "application/msword",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
    "application/rtf",
    "text/rtf",
    "application/vnd.oasis.opendocument.text",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/vnd.oasis.opendocument.presentation",
    "application/vnd.apple.pages",
    "application/vnd.apple.numbers",
    "application/vnd.apple.keynote",
    "application/x-iwork-pages-sffpages",
    "application/x-iwork-numbers-sffnumbers",
    "application/x-iwork-keynote-sffkey",
    "application/x-xmind",
    "application/x-subrip",
    "application/vnd.xmind.workbook",
    "message/rfc822",
    "image/*",
    "audio/*",
    "video/*",
  ])
  expect(CONTENT_MAX_CHARS).toBe(2_000_000)
})
