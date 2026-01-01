import { EngineError } from "../engine-error.js"

/**
 * Images and files inside conversation messages (`POST /v2/spaces/{s}/ingest`, `kind: "conversation"`).
 *
 * Chat APIs carry attachments as content segments: `{type: "image_url", image_url: {url}}` and
 * `{type: "file", file: {filename, file_data}}`. A segment whose data is a base64 `data:` URL is taken out of the
 * message, stored as its own file Entry (`entry-ingest.ts`), and replaced in the message text by a placeholder that
 * names it, so the distiller can refer to it. Segments that only reference bytes held elsewhere (a remote URL, a
 * provider `file_id`) are not fetched: the transcript is still accepted and the receipt reports them as skipped.
 */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
export const ATTACHMENTS_MAX_TOTAL_BYTES = 20 * 1024 * 1024
export const ATTACHMENTS_MAX_COUNT = 16
const FILENAME_MAX_CHARS = 255

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
}

const FILE_EXTENSIONS: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "text/html": "html",
  "application/json": "json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
}

export const ATTACHMENT_IMAGE_MEDIA_TYPES: readonly string[] = Object.keys(IMAGE_EXTENSIONS)
export const ATTACHMENT_FILE_MEDIA_TYPES: readonly string[] = [...Object.keys(IMAGE_EXTENSIONS), ...Object.keys(FILE_EXTENSIONS)]

export type ConversationAttachment = {
  readonly kind: "image" | "file"
  readonly messageIndex: number
  readonly partIndex: number
  readonly filename: string
  readonly mediaType: string
  readonly bytes: Buffer
}

export const SKIPPED_ATTACHMENT_REASONS = ["remote_url", "file_id"] as const
export type SkippedAttachment = {
  readonly messageIndex: number
  readonly partIndex: number
  readonly reason: (typeof SKIPPED_ATTACHMENT_REASONS)[number]
}

type ContentPart = { readonly type?: string | undefined; readonly text?: string | undefined; readonly [key: string]: unknown }
type Message = { readonly content?: string | readonly ContentPart[] | null | undefined }

export type ExtractedAttachments<M> = {
  /** The messages with each stored attachment replaced by a text placeholder. The input itself when nothing was found. */
  readonly messages: readonly M[]
  readonly attachments: readonly ConversationAttachment[]
  readonly skipped: readonly SkippedAttachment[]
}

function invalid(message: string, field: string): EngineError {
  return new EngineError("validation_error", 422, message, field)
}

function tooLarge(message: string, field: string): EngineError {
  return new EngineError("payload_too_large", 413, message, field)
}

const DATA_URL = /^data:([^;,]+)((?:;[^;,]*)*),/u
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u

/** Decodes a base64 `data:` URL. The size is checked on the encoded length first, so an oversized value is never decoded. */
function decodeDataUrl(url: string, field: string): { readonly mediaType: string; readonly bytes: Buffer } {
  const header = DATA_URL.exec(url.slice(0, 256))
  if (header === null || !(header[2] ?? "").toLowerCase().split(";").includes("base64")) {
    throw invalid("must be a base64 data: URL such as data:image/png;base64,…", field)
  }
  const encoded = url.slice(header[0].length)
  if (encoded.length > Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4) {
    throw tooLarge(`an attachment is limited to ${String(ATTACHMENT_MAX_BYTES)} bytes; write larger files with PUT files or uploads`, field)
  }
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !BASE64.test(encoded)) throw invalid("is not valid base64", field)
  return { mediaType: (header[1] ?? "").trim().toLowerCase(), bytes: Buffer.from(encoded, "base64") }
}

function startsWith(bytes: Buffer, signature: readonly number[], offset = 0): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte)
}

/** The declared type decides how the file is parsed, so bytes that are plainly something else are refused here. */
function matchesMediaType(mediaType: string, bytes: Buffer): boolean {
  switch (mediaType) {
    case "image/png": return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    case "image/jpeg": return startsWith(bytes, [0xff, 0xd8, 0xff])
    case "image/gif": return startsWith(bytes, [0x47, 0x49, 0x46, 0x38])
    case "image/webp": return startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
    case "application/pdf": return startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])
    default: return mediaType.startsWith("application/vnd.openxmlformats-") ? startsWith(bytes, [0x50, 0x4b]) : !bytes.includes(0)
  }
}

/** A caller's filename as an Entry title: the last path segment, without control characters. */
function cleanFilename(raw: string): string {
  const base = raw.split(/[\\/]/u).at(-1) ?? ""
  return [...base.replace(/\p{Cc}/gu, "").trim()].slice(0, FILENAME_MAX_CHARS).join("")
}

function isRemoteUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value)
}

function stringOf(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const found = (value as Readonly<Record<string, unknown>>)[key]
  return typeof found === "string" ? found : undefined
}

type Found = { readonly attachment: Omit<ConversationAttachment, "filename"> & { readonly filename: string | undefined } }
  | { readonly skipped: SkippedAttachment["reason"] }

function attachmentOf(part: ContentPart, messageIndex: number, partIndex: number): Found | undefined {
  const at = `messages[${String(messageIndex)}].content[${String(partIndex)}]`
  if (part.type === "image_url") {
    const field = `${at}.image_url.url`
    const url = stringOf(part["image_url"], "url")
    if (url === undefined) throw invalid("image_url.url is required on an image_url segment", field)
    if (isRemoteUrl(url)) return { skipped: "remote_url" }
    const { mediaType, bytes } = decodeDataUrl(url, field)
    if (IMAGE_EXTENSIONS[mediaType] === undefined) {
      throw invalid(`image type ${mediaType} is not supported; send one of ${ATTACHMENT_IMAGE_MEDIA_TYPES.join(", ")}`, field)
    }
    if (!matchesMediaType(mediaType, bytes)) throw invalid(`the bytes are not ${mediaType}`, field)
    return { attachment: { kind: "image", messageIndex, partIndex, filename: undefined, mediaType, bytes } }
  }
  if (part.type !== "file") return undefined
  const field = `${at}.file.file_data`
  const data = stringOf(part["file"], "file_data")
  if (data === undefined) {
    if (stringOf(part["file"], "file_id") !== undefined) return { skipped: "file_id" }
    throw invalid("file.file_data is required on a file segment", field)
  }
  if (isRemoteUrl(data)) return { skipped: "remote_url" }
  const { mediaType, bytes } = decodeDataUrl(data, field)
  if (!ATTACHMENT_FILE_MEDIA_TYPES.includes(mediaType)) {
    throw invalid(`file type ${mediaType} is not supported; send one of ${ATTACHMENT_FILE_MEDIA_TYPES.join(", ")}`, field)
  }
  if (!matchesMediaType(mediaType, bytes)) throw invalid(`the bytes are not ${mediaType}`, field)
  const named = stringOf(part["file"], "filename")
  const filename = named === undefined ? undefined : cleanFilename(named)
  return {
    attachment: {
      kind: IMAGE_EXTENSIONS[mediaType] === undefined ? "file" : "image", messageIndex, partIndex,
      filename: filename === "" ? undefined : filename, mediaType, bytes,
    },
  }
}

/** What the distiller reads in place of the attachment. The name is the attachment Entry's title. */
export function attachmentPlaceholder(attachment: Pick<ConversationAttachment, "kind" | "filename">): string {
  return `[${attachment.kind}: ${attachment.filename}]`
}

export function extractConversationAttachments<M extends Message>(messages: readonly M[]): ExtractedAttachments<M> {
  const attachments: ConversationAttachment[] = []
  const skipped: SkippedAttachment[] = []
  let totalBytes = 0
  const rewritten = messages.map((message, messageIndex) => {
    const { content } = message
    if (typeof content === "string" || content === null || content === undefined) return message
    let changed = false
    const parts = content.map((part, partIndex): ContentPart => {
      const found = attachmentOf(part, messageIndex, partIndex)
      if (found === undefined) return part
      if ("skipped" in found) {
        skipped.push({ messageIndex, partIndex, reason: found.skipped })
        return part
      }
      if (attachments.length >= ATTACHMENTS_MAX_COUNT) {
        throw invalid(`a conversation batch carries at most ${String(ATTACHMENTS_MAX_COUNT)} attachments`, "messages")
      }
      totalBytes += found.attachment.bytes.byteLength
      if (totalBytes > ATTACHMENTS_MAX_TOTAL_BYTES) {
        throw tooLarge(`the attachments of one batch are limited to ${String(ATTACHMENTS_MAX_TOTAL_BYTES)} bytes in total; send fewer per batch`, "messages")
      }
      const extension = IMAGE_EXTENSIONS[found.attachment.mediaType] ?? FILE_EXTENSIONS[found.attachment.mediaType] ?? "bin"
      const attachment: ConversationAttachment = {
        ...found.attachment,
        filename: found.attachment.filename ?? `${found.attachment.kind}-${String(attachments.length + 1)}.${extension}`,
      }
      attachments.push(attachment)
      changed = true
      // Any text the segment also carried stays in front of the placeholder.
      const text = part.text === undefined || part.text === "" ? attachmentPlaceholder(attachment) : `${part.text}\n${attachmentPlaceholder(attachment)}`
      return { type: "text", text }
    })
    return changed ? { ...message, content: parts } : message
  })
  return { messages: attachments.length === 0 ? messages : rewritten, attachments, skipped }
}
