import PostalMime from "postal-mime"
import type { Address, Attachment, Email } from "postal-mime"

import { extractArticle } from "./extract-article.js"
import { htmlToPlainText } from "./parsers.js"
import { decodeTextBytes, PermanentProcessingError } from "@mirabase/document-parsing"
import type { FilePayload, ParsedDocument } from "@mirabase/document-parsing"

// rfc822 (.eml / `message/rfc822`) parsing.
//
// A whole message must not fall through to the plain-text path: MIME headers, multipart boundaries and base64
// attachment blocks would be chunked and embedded as text. They are pure ASCII without NUL, so the binary check does
// not stop them.
//
// Transfer encodings (base64, quoted-printable), charsets and RFC 2047 encoded words are handled by postal-mime.
//
// Attachments are recorded as metadata only (name, type, size); their bytes never enter the text.

const MAX_EMAIL_BYTES = 32 * 1024 * 1024

// Mail has no base URL to resolve relative links against. The reserved `.invalid` TLD makes a resolved link an obvious
// placeholder.
const EMAIL_BASE_URL = "https://mail.invalid/"

function formatMailbox(mailbox: { readonly name: string; readonly address?: string | undefined }): string {
  const name = mailbox.name.trim()
  const address = mailbox.address?.trim() ?? ""
  if (name === "") return address
  if (address === "") return name
  return `${name} <${address}>`
}

function formatAddress(address: Address): string {
  return address.group === undefined ? formatMailbox(address) : address.group.map(formatMailbox).join(", ")
}

function attachmentBytes(content: Attachment["content"]): number {
  return typeof content === "string" ? content.length : content.byteLength
}

/**
 * Fallback for the body: `extractArticle` has a 200-character quality threshold that short mails fail, but short mails
 * must still be retrievable. Uses the same tag-stripping function as HTML files, which breaks lines between block
 * elements so adjacent blocks do not run together.
 */
function strippedHtml(html: string): string {
  try {
    return htmlToPlainText(html)
  } catch {
    return ""
  }
}

const REPLACEMENT_CHARACTER = "\uFFFD"
// The Content-Type header of a text body part (possibly folded). Used to add a charset only to text/* parts that
// declare none.
const TEXT_CONTENT_TYPE_HEADER = /^content-type:[ \t]*text\/[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/gimu

/**
 * Handles 8-bit bodies without a declared charset, which postal-mime decodes leniently as UTF-8, turning GBK text into
 * U+FFFD. When the message bytes are not valid UTF-8, the body encoding is guessed and declared on the text parts that
 * have no charset, and the message is parsed again. Parts that declare a charset are untouched. The guessed encoding is
 * recorded in the downgrade list.
 */
function withGuessedBodyCharset(bytes: Uint8Array, filename: string): { readonly bytes: Uint8Array; readonly charset: string } | undefined {
  let guessed: string
  try {
    const decoded = decodeTextBytes({ bytes, filename, mime: "message/rfc822" })
    if (decoded.source !== "sniffed") return undefined
    guessed = decoded.encoding
  } catch {
    return undefined
  }
  const raw = Buffer.from(bytes).toString("latin1")
  let patched = raw.replace(TEXT_CONTENT_TYPE_HEADER, (header) =>
    /charset\s*=/iu.test(header) ? header : `${header}; charset=${guessed}`)
  // The message has no Content-Type at all (RFC default text/plain): add one at the top.
  const headEnd = /\r?\n\r?\n/u.exec(patched)?.index ?? patched.length
  if (!/^content-type:/imu.test(patched.slice(0, headEnd))) {
    patched = `Content-Type: text/plain; charset=${guessed}\r\n${patched}`
  }
  if (patched === raw) return undefined
  return { bytes: Uint8Array.from(Buffer.from(patched, "latin1")), charset: guessed }
}

function hasReplacementCharacters(email: Email): boolean {
  return (email.text ?? "").includes(REPLACEMENT_CHARACTER) || (email.html ?? "").includes(REPLACEMENT_CHARACTER)
}

type EmailBody = {
  readonly content: string
  readonly format: "text" | "markdown"
  readonly extractor: string
}

/**
 * Prefers text/plain; an HTML-only mail goes through the local article extraction, then falls back to tag stripping.
 */
function selectBody(email: Email, downgrades: string[]): EmailBody | undefined {
  const plain = email.text?.trim() ?? ""
  if (plain !== "") return { content: plain, format: "text", extractor: "mime-text-plain" }
  const html = email.html?.trim() ?? ""
  if (html === "") return undefined
  downgrades.push("email has no text/plain part; body taken from text/html")
  const article = extractArticle(html, EMAIL_BASE_URL)
  if (article !== undefined) return { content: article.markdown, format: "markdown", extractor: "mime-text-html" }
  downgrades.push("text/html did not pass the article-extraction quality gate (usually a short email); fell back to tag-stripped plain text")
  const stripped = strippedHtml(html)
  if (stripped === "") return undefined
  return { content: stripped, format: "text", extractor: "mime-html-stripped" }
}

function headerPreamble(email: Email, attachments: readonly string[]): string {
  const lines: string[] = []
  if (email.from !== undefined) lines.push(`发件人: ${formatAddress(email.from)}`)
  const to = (email.to ?? []).map(formatAddress).filter((value) => value !== "")
  if (to.length > 0) lines.push(`收件人: ${to.join(", ")}`)
  const cc = (email.cc ?? []).map(formatAddress).filter((value) => value !== "")
  if (cc.length > 0) lines.push(`抄送: ${cc.join(", ")}`)
  if (email.date !== undefined) lines.push(`时间: ${email.date}`)
  if (attachments.length > 0) lines.push(`附件: ${attachments.join("、")}`)
  return lines.join("\n")
}

function attachmentMeta(attachment: Attachment): Record<string, unknown> {
  return {
    filename: attachment.filename ?? "(未命名)",
    mime: attachment.mimeType,
    bytes: attachmentBytes(attachment.content),
    ...(attachment.disposition === null ? {} : { disposition: attachment.disposition }),
  }
}

function noRecallable(file: FilePayload, downgrades: readonly string[]): ParsedDocument {
  return {
    content: "",
    format: "text",
    meta: {
      filename: file.filename,
      modality: "email",
      outcome: "no_recallable_content",
      downgrades,
    },
    noRecallableContent: downgrades.join("; "),
  }
}

/**
 * Parses one mail into one retrievable document. The title is the Subject; the text starts with a header of sender,
 * recipients, time and attachment names so queries that mention them match.
 *
 * Terminal states:
 * - No text at all (attachments only, or an empty shell) -> `no_recallable_content`. Reprocessing the same mail gives
 *   the same result, so it is not retryable.
 * - postal-mime throws -> not a failure: fall back to plain-text decoding and record the downgrade, so a parser bug
 *   does not fail the whole entry.
 */
export async function parseEmailFile(file: FilePayload): Promise<ParsedDocument> {
  if (file.bytes.byteLength > MAX_EMAIL_BYTES) {
    // The size limit is a property of the input; a retry cannot change it.
    const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)}MB`
    throw new PermanentProcessingError(
      `document_too_large: email ${file.filename} is ${mb(file.bytes.byteLength)}, limit is ${mb(MAX_EMAIL_BYTES)}`,
    )
  }
  const downgrades: string[] = []
  if (file.bytes.byteLength === 0) {
    return noRecallable(file, ["email file is 0 bytes; nothing to parse"])
  }

  let email: Email
  try {
    email = await PostalMime.parse(file.bytes)
    if (hasReplacementCharacters(email)) {
      const guessed = withGuessedBodyCharset(file.bytes, file.filename)
      if (guessed !== undefined) {
        email = await PostalMime.parse(guessed.bytes)
        downgrades.push(`body declares no charset; decoded as ${guessed.charset} (sniffed, not declared)`)
      }
    }
  } catch (error) {
    // Fall back to plain text rather than failing the entry, and record the downgrade.
    downgrades.push(`rfc822 parsing failed: ${error instanceof Error ? error.message : String(error)}; fell back to plain-text decoding`)
    const decoded = decodeTextBytes(file)
    const content = decoded.text.trim()
    if (content === "") return noRecallable(file, downgrades)
    return {
      content,
      format: "text",
      meta: { filename: file.filename, modality: "email", extractor: "raw-text-fallback", downgrades },
    }
  }

  const attachments = email.attachments.map(attachmentMeta)
  const attachmentLabels = attachments.map((item) => `${String(item["filename"])} (${String(item["mime"])})`)
  const body = selectBody(email, downgrades)
  const subject = email.subject?.trim() ?? ""

  if (body === undefined) {
    downgrades.push(
      attachments.length > 0
        ? `email has attachments but no body; attachment content is not parsed (${attachmentLabels.join(", ")})`
        : "email has neither a text/plain nor a text/html body",
    )
    // The subject is retrievable content: for an attachment-only mail it is often the only way to find it.
    if (subject !== "") {
      const preamble = headerPreamble(email, attachmentLabels)
      return {
        title: subject,
        content: preamble === "" ? subject : `${subject}\n\n${preamble}`,
        format: "text",
        meta: {
          filename: file.filename,
          modality: "email",
          extractor: "mime-headers-only",
          downgrades,
          ...(attachments.length === 0 ? {} : { attachments }),
        },
      }
    }
    return noRecallable(file, downgrades)
  }

  const preamble = headerPreamble(email, attachmentLabels)
  const heading = subject === "" ? "" : `${subject}\n\n`
  const content = `${heading}${preamble === "" ? "" : `${preamble}\n\n`}${body.content}`.trim()
  return {
    ...(subject === "" ? {} : { title: subject }),
    content,
    format: body.format,
    meta: {
      filename: file.filename,
      modality: "email",
      extractor: body.extractor,
      ...(email.from === undefined ? {} : { from: formatAddress(email.from) }),
      ...(email.to === undefined ? {} : { to: email.to.map(formatAddress) }),
      ...(email.date === undefined ? {} : { date: email.date }),
      ...(email.messageId === undefined ? {} : { messageId: email.messageId }),
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(downgrades.length === 0 ? {} : { downgrades }),
    },
  }
}
