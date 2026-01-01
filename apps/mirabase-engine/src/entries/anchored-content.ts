import { z } from "zod"
import { createChunkLocatorResolver, type EvidenceLocator } from "@mirabase/evidence"
import { EngineError } from "../engine-error.js"
import { READ_DEFAULT_MAX_CHARS, windowContent, outlineOf } from "../contracts/read-window.js"
import type { ReadAnchor, ReadContentOptions } from "../contracts/read-anchor-contract.js"

const PagesSchema = z.object({ modality: z.literal("pdf"), page_ranges: z.array(z.object({
  page: z.number().int().positive(), start: z.number().int().nonnegative(), end: z.number().int().positive(),
})) })
const AudioSchema = z.object({ modality: z.enum(["audio", "video", "subtitle"]), audio_segments: z.object({ segments: z.array(z.object({
  start: z.number().int().nonnegative(), end: z.number().int().positive(),
  start_ms: z.number().nonnegative(), end_ms: z.number().positive(),
})).min(1) }) })

const DomSchema = z.object({ dom_anchor: z.object({ snapshot_hash: z.string(), blocks: z.array(z.object({
  selector: z.string(), start: z.number().int().nonnegative(), end: z.number().int().positive(),
  text_bytes: z.number().int().positive(),
})) }) })
const ImageSchema = z.object({ modality: z.literal("image"), ocr_regions: z.object({ lines: z.array(z.object({
  start: z.number().int().nonnegative(), end: z.number().int().positive(), rotation_degrees: z.number(),
  asset_id: z.string().optional(), box: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
})) }) })

function unsupported(): never {
  throw new EngineError("anchor_unsupported", 422, "This version has no matching anchor structure; use an offset anchor", "anchor")
}
function missing(): never { throw new EngineError("anchor_not_found", 422, "Anchor not found in this version", "anchor") }

function byteOffset(content: string, value: number): number {
  const bytes = Buffer.from(content)
  if (value > bytes.length || ((bytes[value] ?? 0) & 0xc0) === 0x80) return unsupported()
  return [...bytes.subarray(0, value).toString("utf8")].length
}

/** Resolve only parser-backed positions in this exact version; offsets remain Unicode code points. */
export function anchoredContent(content: string, meta: unknown, options: ReadContentOptions, blockStart?: number) {
  let offset = options.offset ?? 0
  if (options.anchor !== undefined) {
    const anchor = options.anchor
    if ("offset" in anchor) offset = anchor.offset
    else if ("type" in anchor && anchor.type === "text_offset") offset = anchor.start
    else if ("type" in anchor && anchor.type === "text-offset") offset = byteOffset(content, anchor.start)
    else if ("type" in anchor && anchor.type === "dom-range") {
      const parsed = DomSchema.safeParse(meta)
      if (!parsed.success) return unsupported()
      if (parsed.data.dom_anchor.snapshot_hash !== anchor.snapshot_hash) return missing()
      const block = parsed.data.dom_anchor.blocks.find(value => value.selector === anchor.selector)
      if (block === undefined || anchor.end > block.text_bytes) return missing()
      if (block.end <= block.start || block.end > Buffer.byteLength(content)) return unsupported()
      // DOM text and parsed Markdown have different coordinates. Context emits whole
      // elements; only their recorded start has a proven mapping into this document.
      if (anchor.start !== 0) return unsupported()
      offset = byteOffset(content, block.start)
    }
    else if ("type" in anchor && anchor.type === "image-region") {
      const parsed = ImageSchema.safeParse(meta)
      if (!parsed.success) return unsupported()
      const line = parsed.data.ocr_regions.lines.find(value => value.rotation_degrees === anchor.orientation_degrees &&
        value.asset_id === anchor.asset_id && value.box.x === anchor.region.x && value.box.y === anchor.region.y &&
        value.box.width === anchor.region.width && value.box.height === anchor.region.height)
      if (line === undefined) return missing()
      byteOffset(content, line.end)
      offset = byteOffset(content, line.start)
    }
    else if ("heading" in anchor || ("type" in anchor && anchor.type === "heading")) {
      if ("block_id" in anchor && anchor.block_id !== undefined) {
        if (blockStart === undefined) return missing()
        offset = byteOffset(content, blockStart + (anchor.text_range?.start ?? 0))
      } else {
        const path = "heading" in anchor ? [anchor.heading] : anchor.heading_path
        if (path.length === 0) offset = 0
        else {
          const parents: string[] = []
          const target = outlineOf(content, false).find(item => {
            parents.length = item.level - 1; parents.push(item.title)
            return path.length === 1 ? item.title === path[0] : parents.filter(Boolean).join("\n") === path.join("\n")
          })
          if (target === undefined) return missing()
          offset = target.offset
        }
      }
    }
    else if ("time_ms" in anchor || ("type" in anchor && (anchor.type === "audio_range" || anchor.type === "audio-range"))) {
      const parsed = AudioSchema.safeParse(meta)
      if (!parsed.success) return unsupported()
      let previousEnd = 0, previousMs = 0
      for (const segment of parsed.data.audio_segments.segments) {
        if (segment.end <= segment.start || segment.start < previousEnd || segment.end_ms <= segment.start_ms
          || (parsed.data.modality !== "subtitle" && segment.start_ms < previousMs)) return unsupported()
        byteOffset(content, segment.start); byteOffset(content, segment.end)
        previousEnd = segment.end; previousMs = segment.end_ms
      }
      const time = "time_ms" in anchor ? anchor.time_ms : anchor.start_ms
      const segment = parsed.data.audio_segments.segments.find(s => s.end_ms > time)
      if (segment === undefined) return missing()
      offset = byteOffset(content, segment.start)
    }
    else if ("page" in anchor) {
      const parsed = PagesSchema.safeParse(meta)
      if (!parsed.success || parsed.data.page_ranges.some(p => p.end <= p.start || p.end > content.length)) {
        return unsupported()
      }
      const page = parsed.data.page_ranges.find(p => p.page === anchor.page)
      if (page === undefined) return missing()
      offset = [...content.slice(0, page.start)].length
    }
    else return unsupported()
  }
  const result = windowContent(content, offset, options.max_chars ?? READ_DEFAULT_MAX_CHARS)
  const start = [...content].slice(0, result.window.offset).join("").length
  const end = start + result.text.length
  const locators: EvidenceLocator[] = createChunkLocatorResolver(content, meta)([{ start, end }])[0]!.locations
    .flatMap((locator): EvidenceLocator[] => locator.type === "text-offset" ? []
      : locator.type === "pdf-region" ? [{ ...locator, type: "pdf_page" }]
        : locator.type === "audio-range" ? [{ ...locator, type: "audio_range" }] : [locator])
  if (result.window.returned_chars > 0) locators.push({ type: "text_offset", start: result.window.offset, end: result.window.offset + result.window.returned_chars })
  const next_anchor: ReadAnchor | undefined = result.window.next_offset === undefined ? undefined : { offset: result.window.next_offset }
  return { content: result.text, locators, ...(next_anchor === undefined ? {} : { next_anchor }),
    content_window: { ...result.window, locators, ...(next_anchor === undefined ? {} : { next_anchor }) } }
}
