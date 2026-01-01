import { createHash } from "node:crypto"
import { posix } from "node:path"

import type { ErrorImportItem, ImportTier } from "./types.js"
import { replaceClosed } from "../../security/closed-spans.js"

type ErrorItemInput = {
  readonly sourceKind: string
  readonly sourcePath: string
  readonly tier: ImportTier
  readonly code: string
  readonly message: string
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}

export function stableExternalId(sourceKind: string, identity: string): string {
  return `${sourceKind}:${sha256(`${sourceKind}\0${identity}`).slice(0, 32)}`
}

export function errorItem(input: ErrorItemInput): ErrorImportItem {
  return {
    kind: "error",
    external_id: stableExternalId(`${input.sourceKind}-error`, input.sourcePath),
    content_hash: sha256(JSON.stringify({
      source_kind: input.sourceKind,
      source_path: input.sourcePath,
      error_code: input.code,
      error_message: input.message,
    })),
    tier: input.tier,
    error_code: input.code,
    error_message: input.message,
    metadata: { source_path: input.sourcePath },
  }
}

export function safeRelativePath(value: string): string | undefined {
  const unix = value.replaceAll("\\", "/")
  if (unix.includes("\0") || unix.startsWith("/") || /^[A-Za-z]:\//.test(unix)) return undefined
  const normalized = posix.normalize(unix)
  if (normalized === ".." || normalized.startsWith("../") || normalized === ".") return undefined
  return normalized
}

export function parseOccurredAt(value: string | number | undefined): string | undefined {
  if (value === undefined || value === "") return undefined
  const numeric = typeof value === "number" ? value : /^\d+$/.test(value) ? Number(value) : undefined
  const milliseconds = numeric === undefined ? undefined : numeric < 10_000_000_000 ? numeric * 1000 : numeric
  const date = new Date(milliseconds ?? value)
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString()
}

export function decodeHtml(value: string): string {
  return replaceClosed(value.replaceAll(/<br\s*\/?>/gi, "\n"), ">", /<[^>]*>/g, "")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .trim()
}

export function htmlAttributes(tag: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const match of tag.matchAll(/(?<![:\w-])([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    const name = match[1]
    const value = match[2] ?? match[3] ?? match[4]
    if (name !== undefined && value !== undefined) result[name.toLowerCase()] = decodeHtml(value)
  }
  return result
}
