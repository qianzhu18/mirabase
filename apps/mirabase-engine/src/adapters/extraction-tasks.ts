import { createPdfTextExtractor, type FilePayload } from "@mirabase/document-parsing"

import { extractReadableArticle } from "../processing/url-snapshot.js"
import { parseEbook } from "./ebook.js"
import { parseEmailFile } from "./email.js"
import { extractArticle, extractCoverUrl, extractPageText } from "./extract-article.js"
import { isHtmlFile, parseHtmlFile, parseOoxmlFile, parseTextFile } from "./parsers.js"
import { sanitizeStyledSnapshot } from "./styled-snapshot.js"

const pdfText = createPdfTextExtractor()

/**
 * Every parser of uploaded or fetched bytes, by name. These run inside the extraction worker (`extraction-worker.ts`);
 * the pipeline reaches them only through `extraction.ts`, and `extraction-isolation.test.ts` fails when runtime code
 * outside the parsers calls one of them directly. Arguments and results cross a thread boundary, so both must be
 * structured-cloneable: plain data, no functions or class instances.
 *
 * The call sites (found mechanically by that test, listed in the commit that introduced this file):
 * - `ooxmlFile`: `.docx`/`.pptx`/`.xlsx` after any legacy conversion (`stage-parse.ts` office, `write-deduplication.ts`).
 * - `textFile`: text-modality files: plain text, CSV/TSV, XMind, subtitles, SVG, MHTML, HTML (`stage-parse.ts` text,
 *   `write-deduplication.ts`).
 * - `ebook`, `email`: `stage-parse.ts`, `write-deduplication.ts`.
 * - `article`: web pages, the clipped DOM and the self-fetched page (`parsers.ts` `parseUrl`).
 * - `pageText`: the visible text of a page whose article could not be extracted (`parsers.ts` `parseUrl`).
 * - `coverUrl`: the cover image of a clipped page whose stored payload predates covers (`app/event-content.ts`).
 * - `pdfText`: PDF text extraction before OCR (`parsers.ts` `createParserAdaptersFromEnv`).
 * - `styledSnapshot`: the styled reading copy of a clipped page (`stage-snapshot.ts`).
 * - `readableArticle`: the snapshot of a fetched page (`processing/url-snapshot.ts`).
 */
export const EXTRACTION_TASKS = {
  ooxmlFile: (file: FilePayload) => parseOoxmlFile(file),
  textFile: (file: FilePayload) => (isHtmlFile(file) ? parseHtmlFile(file) : parseTextFile(file)),
  ebook: (file: FilePayload) => parseEbook(file),
  email: (file: FilePayload) => parseEmailFile(file),
  article: (html: string, url: string) => extractArticle(html, url),
  pageText: (html: string, url: string) => extractPageText(html, url),
  coverUrl: (html: string, url: string) => extractCoverUrl(html, url),
  pdfText: (file: FilePayload) => pdfText.extract(file),
  styledSnapshot: (input: unknown) => sanitizeStyledSnapshot(input),
  readableArticle: (html: string) => extractReadableArticle(html),
} as const

export type ExtractionTasks = typeof EXTRACTION_TASKS
export type ExtractionOp = keyof ExtractionTasks
