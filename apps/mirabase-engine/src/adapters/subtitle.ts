import { extname } from "node:path"
import { parseHtml } from "./dom.js"
import { decodeTextBytes, normalizeDocumentText, PermanentProcessingError, type AudioSegment, type FilePayload, type ParsedDocument } from "@mirabase/document-parsing"
import { replaceClosed, throughLast } from "../security/closed-spans.js"

type SubtitleCue = { id: string; start_ms: number; end_ms: number; text: string; speaker?: string }

export function subtitleFormat(file: Pick<FilePayload, "filename" | "mime">): "srt" | "vtt" | undefined {
  const mime = file.mime.split(";", 1)[0]?.trim().toLowerCase()
  const ext = extname(file.filename).toLowerCase()
  if (mime === "text/vtt" || ext === ".vtt") return "vtt"
  if (mime === "application/x-subrip" || mime === "text/srt" || ext === ".srt") return "srt"
  return undefined
}

function time(value: string): number | undefined {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$/u.exec(value)
  if (match === null) return undefined
  const [, hours, minutes, seconds, millis] = match
  if (Number(minutes) > 59 || Number(seconds) > 59) return undefined
  const result = (Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000 + Number((millis ?? "").padEnd(3, "0"))
  return Number.isSafeInteger(result) ? result : undefined
}

function formatStartTime(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  const tail = String(seconds % 60).padStart(2, "0")
  return minutes < 60 ? `${minutes}:${tail}` : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${tail}`
}

function clean(value: string): string {
  // Strip tags first, then decode entities: &lt;text&gt; is subtitle content and must not be parsed as a tag again.
  // Search only before the last closing character (see closed-spans.ts): a long run of unclosed `<` or `{\` would
  // otherwise be quadratic.
  const plain = replaceClosed(replaceClosed(value, "}", /\{\\[^}]*\}/gu, ""), ">", /<[^>]*>/gu, "")
  const { document } = parseHtml(`<html><body>${plain.replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</body></html>`)
  return normalizeDocumentText(document.body.textContent ?? "").replace(/\s+/gu, " ").trim()
}

export function parseSubtitle(file: FilePayload, format: "srt" | "vtt"): ParsedDocument {
  const decoded = decodeTextBytes(file)
  const blocks = decoded.text.replace(/^\ufeff/u, "").replace(/\r\n?/gu, "\n").split(/\n[ \t]*\n+/u)
  const cues: SubtitleCue[] = []
  const byTime = new Map<string, SubtitleCue>()
  for (const block of blocks) {
    if (/^(?:WEBVTT|NOTE|STYLE|REGION)(?:\s|$)/u.test(block.trim())) continue
    const lines = block.trim().split("\n")
    const timing = lines.findIndex((line) => line.includes("-->"))
    if (timing < 0) continue
    const match = /^\s*(\S+)\s+-->\s+(\S+)/u.exec(lines[timing] ?? "")
    const start = time(match?.[1] ?? "")
    const end = time(match?.[2] ?? "")
    if (start === undefined || end === undefined || end <= start) continue
    const body = lines.slice(timing + 1).join(" ")
    const voice = /<v(?:\.[^\s>]+)?\s+([^\s>][^>]*)>/u.exec(throughLast(body, ">"))?.[1]
    const speaker = voice === undefined ? undefined : clean(voice) || undefined
    const text = clean(body)
    if (text === "") continue
    const key = `${start}:${end}:${speaker ?? ""}`
    const previous = byTime.get(key)
    if (previous !== undefined) {
      const prefix = speaker === undefined ? "" : `${speaker}：`
      const earlier = previous.text.slice(prefix.length)
      if (text.includes(earlier)) previous.text = `${prefix}${text}`
      else if (!earlier.includes(text)) previous.text += ` ${text}`
      continue
    }
    const cue = { id: String(cues.length + 1), start_ms: start, end_ms: end,
      text: speaker === undefined ? text : `${speaker}：${text}`, ...(speaker === undefined ? {} : { speaker }) }
    cues.push(cue)
    byTime.set(key, cue)
  }
  if (cues.length === 0 && decoded.text.trim() !== "") {
    throw new PermanentProcessingError("unsupported_input: the subtitle file has no readable timeline")
  }
  // Sort after rolling-cue deduplication; equal starts retain their source order.
  // The App reads these prefixes; metadata retains the exact, unfloored milliseconds.
  // Recording assembly coalesces long timelines. Subtitles must keep segment i tied
  // to line i, so retain every cue and include its timestamp prefix in the byte span.
  const segments: AudioSegment[] = []
  let bytes = 0
  const lines = cues.sort((left, right) => left.start_ms - right.start_ms).map(cue => {
    const line = `[${formatStartTime(cue.start_ms)}] ${cue.text}`
    const end = bytes + Buffer.byteLength(line, "utf8")
    segments.push({ id: cue.id, start: bytes, end, start_ms: cue.start_ms, end_ms: cue.end_ms,
      ...(cue.speaker === undefined ? {} : { speaker: cue.speaker }) })
    bytes = end + 1 // The separator belongs to neither adjacent segment.
    return line
  })
  return {
    content: lines.join("\n"), format: "text",
    meta: { filename: file.filename, modality: "subtitle", encoding: decoded.encoding, encoding_source: decoded.source,
      ...(decoded.notes.length === 0 ? {} : { downgrades: decoded.notes }),
      audio_segments: { segments },
      subtitle: { format, cue_count: cues.length, duration_ms: cues.reduce((end, cue) => Math.max(end, cue.end_ms), 0) } },
    ...(cues.length === 0 ? { noRecallableContent: "subtitle file is empty" } : {}),
  }
}
