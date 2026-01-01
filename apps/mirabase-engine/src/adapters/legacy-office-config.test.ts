import { expect, test } from "vitest"

import { classifyLegacyOffice, legacyOfficeEnabled } from "./legacy-office-config.js"

test("legacy Office conversion is off unless explicitly enabled with 1", () => {
  for (const value of [undefined, "", "0", "false", "true", "yes", " 1"]) {
    expect(legacyOfficeEnabled({ MIRABASE_LEGACY_OFFICE_ENABLED: value })).toBe(false)
  }
  expect(legacyOfficeEnabled({ MIRABASE_LEGACY_OFFICE_ENABLED: "1" })).toBe(true)
})

test.each([
  ["doc", "application/msword", "docx"],
  ["xls", "application/vnd.ms-excel", "xlsx"],
  ["ppt", "application/vnd.ms-powerpoint", "pptx"],
  ["rtf", "application/rtf", "docx"],
  ["rtf", "text/rtf", "docx"],
  ["odt", "application/vnd.oasis.opendocument.text", "docx"],
  ["ods", "application/vnd.oasis.opendocument.spreadsheet", "xlsx"],
  ["odp", "application/vnd.oasis.opendocument.presentation", "pptx"],
  ["pages", "application/vnd.apple.pages", "docx"],
  ["numbers", "application/vnd.apple.numbers", "xlsx"],
  ["key", "application/vnd.apple.keynote", "pptx"],
  ["pages", "application/x-iwork-pages-sffpages", "docx"],
  ["numbers", "application/x-iwork-numbers-sffnumbers", "xlsx"],
  ["key", "application/x-iwork-keynote-sffkey", "pptx"],
])("maps .%s and %s to %s", (extension, mime, format) => {
  expect(classifyLegacyOffice("capture", ` ${mime.toUpperCase()}; charset=binary`)).toEqual({ mime, extension: `.${extension}`, format })
  expect(classifyLegacyOffice(`capture.${extension.toUpperCase()}`, "application/octet-stream")).toMatchObject({ extension: `.${extension}`, format })
})

test("modern Office and unrelated types are not legacy Office", () => {
  expect(classifyLegacyOffice("report.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBeUndefined()
  expect(classifyLegacyOffice("photo.jpg", "image/jpeg")).toBeUndefined()
})
