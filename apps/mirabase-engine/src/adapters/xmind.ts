import { extname } from "node:path"
import { PermanentProcessingError, normalizeDocumentText, type FilePayload, type ParsedDocument } from "@mirabase/document-parsing"
import { CONTENT_MAX_CHARS } from "../contract.js"
import { readArchiveParts } from "./office.js"
import { childNamed, childrenNamed, elementsNamed, parseIntakeXml, type IntakeXmlElement } from "./intake-xml.js"

type Topic = { id: string; title: string; notes: string; labels: string[]; href: string; attached: Topic[]; detached: Topic[] }
type Canvas = { title: string; root: Topic; relationships: { from: string; to: string; title: string }[] }
const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
const string = (value: unknown): string => typeof value === "string" ? value : ""
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : []

export function isXmind(file: Pick<FilePayload, "filename" | "mime">): boolean {
  return extname(file.filename).toLowerCase() === ".xmind" || ["application/vnd.xmind.workbook", "application/x-xmind"].includes(file.mime.split(";", 1)[0]?.trim().toLowerCase() ?? "")
}

function jsonTopic(value: unknown): Topic {
  const topic = record(value)
  const children = record(topic["children"])
  return { id: string(topic["id"]), title: string(topic["title"]), href: string(topic["href"]),
    notes: string(record(record(topic["notes"])["plain"])["content"]), labels: array(topic["labels"]).map(string),
    attached: array(children["attached"]).map(jsonTopic), detached: array(children["detached"]).map(jsonTopic) }
}

function jsonCanvases(text: string): Canvas[] {
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("missing canvases")
  return parsed.map((value) => {
    const canvas = record(value)
    if (typeof canvas["rootTopic"] !== "object" || canvas["rootTopic"] === null) throw new Error("missing rootTopic")
    return { title: string(canvas["title"]), root: jsonTopic(canvas["rootTopic"]),
      relationships: array(canvas["relationships"]).map((value) => {
        const relationship = record(value)
        return { from: string(relationship["end1Id"]), to: string(relationship["end2Id"]), title: string(relationship["title"]) }
      }) }
  })
}

const childText = (node: IntakeXmlElement, name: string): string => childNamed(node, name)?.textContent ?? ""
function xmlTopic(node: IntakeXmlElement): Topic {
  const children = childNamed(node, "children")
  const groups = children === undefined ? [] : childrenNamed(children, "topics")
  const topics = (kind: string): Topic[] => groups.filter((group) => group.getAttribute("type") === kind).flatMap((group) => childrenNamed(group, "topic").map(xmlTopic))
  const notes = childNamed(node, "notes")
  const labels = childNamed(node, "labels")
  return { id: node.getAttribute("id") ?? "", title: childText(node, "title"), href: node.getAttribute("xlink:href") ?? "",
    notes: notes === undefined ? "" : childText(notes, "plain"), labels: labels === undefined ? [] : childrenNamed(labels, "label").map((label) => label.textContent ?? ""),
    attached: topics("attached"), detached: topics("detached") }
}

function xmlCanvases(text: string): Canvas[] {
  const document = parseIntakeXml(text)
  if (elementsNamed(document, "xmap-content").length !== 1) throw new Error("missing xmap-content")
  return elementsNamed(document, "sheet").map((sheet) => {
    const root = childNamed(sheet, "topic")
    if (root === undefined) throw new Error("missing topic")
    return { title: childText(sheet, "title"), root: xmlTopic(root), relationships: elementsNamed(sheet, "relationship").map((relationship) => ({
      from: relationship.getAttribute("end1") ?? "", to: relationship.getAttribute("end2") ?? "", title: childText(relationship, "title"),
    })) }
  })
}

function inline(text: string): string {
  return text.replace(/\s+/gu, " ").trim().replace(/[\\`*_[\]<>#]/gu, "\\$&")
}
function title(topic: Topic): string {
  let text = inline(topic.title)
  if (/^(?:https?:|mailto:)/iu.test(topic.href)) text = `[${text}](${topic.href.replaceAll(" ", "%20").replaceAll("(", "%28").replaceAll(")", "%29")})`
  if (topic.labels.length > 0) text += `（标签：${topic.labels.map(inline).join("、")}）`
  return text
}

function render(canvas: Canvas): string {
  const sections = [`# ${inline(canvas.title)}`]
  const detached: Topic[] = []
  const names = new Map<string, string>()
  const emit = (topic: Topic, depth: number, floating = false): void => {
    names.set(topic.id, inline(topic.title))
    const indent = "  ".repeat(Math.max(0, floating ? depth : depth - 1))
    sections.push(!floating && depth <= 1 ? `${"#".repeat(depth + 2)} ${title(topic)}` : `${indent}- ${title(topic)}`)
    if (topic.notes.trim() !== "") sections.push(topic.notes.trim().split(/\r\n?|\n/u).map((line) => `${indent}  ${line}`).join("\n"))
    detached.push(...topic.detached)
    for (const child of topic.attached) emit(child, depth + 1, floating)
  }
  emit(canvas.root, 0)
  if (detached.length > 0) {
    sections.push("### 游离主题")
    for (let index = 0; index < detached.length; index++) {
      const topic = detached[index]
      if (topic !== undefined) emit(topic, 0, true)
    }
  }
  if (canvas.relationships.length > 0) {
    sections.push("### 联系")
    for (const relationship of canvas.relationships) {
      const from = names.get(relationship.from), to = names.get(relationship.to)
      if (from !== undefined && to !== undefined) sections.push(`- ${from} → ${to}：${inline(relationship.title)}`)
    }
  }
  return sections.join("\n\n")
}

export function parseXmind(file: FilePayload): ParsedDocument {
  try {
    const parts = readArchiveParts(file.bytes, (name) => name === "content.json" || name === "content.xml")
    const json = parts.get("content.json"), xml = parts.get("content.xml")
    const canvases = json !== undefined ? jsonCanvases(new TextDecoder().decode(json)) : xml !== undefined ? xmlCanvases(new TextDecoder().decode(xml)) : []
    if (canvases.length === 0) throw new Error("missing content.json/content.xml")
    const content = normalizeDocumentText(canvases.map(render).join("\n\n"))
    if (content.length > CONTENT_MAX_CHARS) throw new Error("text exceeds the limit")
    return { content, format: "markdown", meta: { filename: file.filename, modality: "xmind" } }
  } catch (error) {
    throw new PermanentProcessingError(`unsupported_input: the mind map file cannot be read (${error instanceof Error ? error.message : "corrupt file"})`)
  }
}
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/u

/**
 * Computes the result of `^(#{1,3})\s+(.+)$` character by character: in the regex both `\s+` and `.+` consume
 * whitespace, so a long run of whitespace backtracks quadratically. When nothing follows the whitespace, `\s+` gives
 * one character back to `.+`, so the title is the last whitespace character (unless it is a line terminator).
 */
function xmindHeadingTitle(line: string): { readonly level: number; readonly text: string } | undefined {
  const opening = /^(#{1,3})(\s+)/u.exec(line)
  if (opening === null) return undefined
  const level = opening[1]!.length
  const rest = line.slice(opening[0].length)
  if (rest !== "") return LINE_TERMINATOR.test(rest) ? undefined : { level, text: rest }
  const space = opening[2]!
  const last = space.at(-1) ?? ""
  return space.length >= 2 && !LINE_TERMINATOR.test(last) ? { level, text: last } : undefined
}

/** Exact span offsets, not text search, retain ancestors when a long branch spans chunks. */
export function xmindHeadingPaths(content: string, spans: readonly { start: number; end: number }[]): string[][] {
  const headings: { offset: number; path: string[] }[] = []
  const stack: { level: number; title: string }[] = []
  let offset = 0
  for (const line of content.split("\n")) {
    const title = xmindHeadingTitle(line)
    if (title !== undefined) {
      const level = title.level
      while ((stack.at(-1)?.level ?? 0) >= level) stack.pop()
      stack.push({ level, title: title.text })
      headings.push({ offset, path: stack.map((frame) => frame.title) })
    }
    offset += line.length + 1
  }
  return spans.map((span) => {
    let anchor = span.start
    for (const line of content.slice(span.start, span.end).split("\n")) {
      if (line.trim() !== "" && !/^#{1,3}\s/u.test(line)) break
      anchor += line.length + 1
    }
    anchor = Math.min(anchor, span.end - 1)
    let lo = 0, hi = headings.length
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (headings[mid]!.offset <= anchor) lo = mid + 1; else hi = mid }
    return headings[lo - 1]?.path ?? []
  })
}
