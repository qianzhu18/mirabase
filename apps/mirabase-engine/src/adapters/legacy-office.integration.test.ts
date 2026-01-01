import { spawnSync } from "node:child_process"
import { readFile } from "node:fs/promises"

import { expect, test } from "vitest"

import { parseOfficeFile } from "./parsers.js"

const probe = spawnSync("soffice", ["--version"], { timeout: 15_000, encoding: "utf8" })
const unavailable = probe.error !== undefined && "code" in probe.error && probe.error.code === "ENOENT"
if (unavailable) {
  console.warn("SKIP real legacy Office conversion: soffice is unavailable on PATH; install LibreOffice Writer/Calc/Impress to run these seven fixtures.")
} else if (probe.error !== undefined || probe.status !== 0) {
  throw new Error("soffice exists but its version probe failed; repair the local LibreOffice installation", { cause: probe.error })
}

const fixtures = [
  ["writer.doc", "application/msword", "Mirabase legacy writer fixture", "docx"],
  ["calc.xls", "application/vnd.ms-excel", "Mirabase legacy calc fixture", "xlsx"],
  ["impress.ppt", "application/vnd.ms-powerpoint", "Mirabase legacy impress fixture", "pptx"],
  ["writer.rtf", "application/rtf", "Mirabase legacy writer fixture", "docx"],
  ["writer.odt", "application/vnd.oasis.opendocument.text", "Mirabase legacy writer fixture", "docx"],
  ["calc.ods", "application/vnd.oasis.opendocument.spreadsheet", "Mirabase legacy calc fixture", "xlsx"],
  ["impress.odp", "application/vnd.oasis.opendocument.presentation", "Mirabase legacy impress fixture", "pptx"],
] as const

test.skipIf(unavailable).each(fixtures)("real %s converts through the existing Office parser", async (filename, mime, expected, format) => {
  const bytes = await readFile(new URL(`./fixtures/legacy-office/${filename}`, import.meta.url))
  const original = Buffer.from(bytes)
  const document = await parseOfficeFile({ filename, mime, bytes }, { MIRABASE_LEGACY_OFFICE_ENABLED: "1" })
  expect(document.content).toContain(expected)
  expect(document.meta).toMatchObject({ filename, modality: format === "xlsx" ? "table" : "office", office_format: format, converted_from: mime })
  if (format === "xlsx") expect(document.tableGrids?.length).toBeGreaterThan(0)
  expect(bytes).toEqual(original)
}, 120_000)
