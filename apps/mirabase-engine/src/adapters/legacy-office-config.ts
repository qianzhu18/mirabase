import { extname } from "node:path"

import type { OfficeFormat } from "./office.js"

export type LegacyOfficeType = {
  readonly mime: string
  readonly extension: string
  readonly format: OfficeFormat
}

/** Stable upload mirror order: binary Office, RTF aliases, ODF, Apple types, iWork aliases. */
export const LEGACY_OFFICE_TYPES: readonly LegacyOfficeType[] = [
  { mime: "application/msword", extension: ".doc", format: "docx" },
  { mime: "application/vnd.ms-excel", extension: ".xls", format: "xlsx" },
  { mime: "application/vnd.ms-powerpoint", extension: ".ppt", format: "pptx" },
  { mime: "application/rtf", extension: ".rtf", format: "docx" },
  { mime: "text/rtf", extension: ".rtf", format: "docx" },
  { mime: "application/vnd.oasis.opendocument.text", extension: ".odt", format: "docx" },
  { mime: "application/vnd.oasis.opendocument.spreadsheet", extension: ".ods", format: "xlsx" },
  { mime: "application/vnd.oasis.opendocument.presentation", extension: ".odp", format: "pptx" },
  { mime: "application/vnd.apple.pages", extension: ".pages", format: "docx" },
  { mime: "application/vnd.apple.numbers", extension: ".numbers", format: "xlsx" },
  { mime: "application/vnd.apple.keynote", extension: ".key", format: "pptx" },
  { mime: "application/x-iwork-pages-sffpages", extension: ".pages", format: "docx" },
  { mime: "application/x-iwork-numbers-sffnumbers", extension: ".numbers", format: "xlsx" },
  { mime: "application/x-iwork-keynote-sffkey", extension: ".key", format: "pptx" },
]

export function classifyLegacyOffice(filename: string, mime: string): LegacyOfficeType | undefined {
  const type = (mime.split(";")[0] ?? "").trim().toLowerCase()
  return LEGACY_OFFICE_TYPES.find((candidate) => candidate.mime === type)
    ?? LEGACY_OFFICE_TYPES.find((candidate) => candidate.extension === extname(filename).toLowerCase())
}

/** Only a deliberate literal 1 enables uploads and conversion; unset/typos stay closed. */
export function legacyOfficeEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env["MIRABASE_LEGACY_OFFICE_ENABLED"] === "1"
}
