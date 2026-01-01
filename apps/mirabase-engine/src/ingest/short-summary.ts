import { countContextTokens } from "../adapters/context-tokenizer.js"

/**
 * The summary of a document too short for a model summary (`MIN_SUMMARY_CHARS`): its own text without Markdown markup,
 * on one line. A text shorter than a summary would be is its own best summary; no model is called and nothing is
 * invented. A Markdown table (how parsed CSV and spreadsheet content reads) becomes its column names and row count.
 *
 * Developer API only (`stage-summarize.ts`): File Cards, `view=meta` and the knowledge map read `entries.summary`, and
 * a short document without one looked unprocessed. With the developer API off, short
 * notes keep no summary, as before.
 */
export const SHORT_SUMMARY_MAX_CHARS = 300

/**
 * How much of a document these functions read. Their caller passes only documents under `MIN_SUMMARY_CHARS` (300), so
 * this changes nothing today; it keeps the per-line patterns below on short input whoever calls them later (two of them
 * are quadratic on a long line of unclosed brackets, `scripts/quality/regex-redos-allowlist.json`).
 */
export const SHORT_SUMMARY_INPUT_MAX_CHARS = 2_000

/**
 * The length threshold of a model summary, in tokens rather than characters (developer API documents only). The
 * shared threshold `MIN_SUMMARY_CHARS` counts UTF-16 units, so a complete Chinese runbook of 250 characters (about as
 * much information as 700 English characters) never got a summary (chain eval 2026-11-30, 46 short Chinese files).
 * Tokens follow information density across scripts: 300 English characters are about 70 tokens.
 */
export const SUMMARY_MIN_TOKENS = 70

const FRONT_MATTER = /^﻿?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u
const TABLE_DIVIDER = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/u

function linesOf(content: string): readonly string[] {
  return content.slice(0, SHORT_SUMMARY_INPUT_MAX_CHARS).replace(FRONT_MATTER, "").split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "")
}

/**
 * Whether a document under `MIN_SUMMARY_CHARS` still carries enough text for a model summary. A table never does: its
 * cells and markup cost tokens without being prose (three rows of dates are over the threshold), and its column names
 * and row count say what it holds exactly, with no model call.
 */
export function denseEnoughForSummary(content: string): boolean {
  return tableSummary(linesOf(content)) === undefined && countContextTokens(content.trim()) >= SUMMARY_MIN_TOKENS
}

function tableSummary(lines: readonly string[]): string | undefined {
  const header = lines[0]
  if (header === undefined || !header.startsWith("|") || lines[1] === undefined || !TABLE_DIVIDER.test(lines[1].trim())) return undefined
  const cells = header.split("|").map((cell) => cell.trim()).filter((cell) => cell !== "")
  // The row-number column the table renderer adds (`markdownHeader` in `tables/model.ts`).
  const columns = cells[0] === "行" ? cells.slice(1) : cells
  const rows = lines.slice(2).filter((line) => line.trim().startsWith("|")).length
  if (columns.length === 0) return undefined
  return `${columns.join(" · ")} (${String(rows)} ${rows === 1 ? "row" : "rows"})`
}

/** Returns undefined for text with no words left after markup is removed. */
export function shortDocumentSummary(content: string): string | undefined {
  const lines = linesOf(content)
  const table = tableSummary(lines)
  if (table !== undefined) return clip(table)
  const text = lines
    .filter((line) => !/^(?:```|~~~)/u.test(line))
    .map((line) => line
      .replace(/^#{1,6}\s+/u, "")
      .replace(/^(?:[-*+]|\d+[.)])\s+/u, "")
      .replace(/^>\s?/u, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
      .replace(/(\*\*|__|`)/gu, ""))
    .map((line) => /[.!?。！？:：;；]$/u.test(line) ? line : `${line}${/[\p{Script=Han}]$/u.test(line) ? "。" : "."}`)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim()
  return /[\p{L}\p{N}]/u.test(text) ? clip(text) : undefined
}

function clip(text: string): string {
  const chars = [...text]
  return chars.length <= SHORT_SUMMARY_MAX_CHARS ? text : `${chars.slice(0, SHORT_SUMMARY_MAX_CHARS - 1).join("").trimEnd()}…`
}
