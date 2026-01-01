import { createHash } from "node:crypto"

/**
 * Value-level redaction for logs and stderr. The engine and the gate each hold a byte-identical copy, because the gate
 * may not depend on any workspace package. `scripts/architecture/log-redaction-mirror.test.mjs` compares the copies and
 * runs both against `log-redaction-vectors.json`. Change both copies and the vectors together.
 *
 * This file imports only `node:crypto`, so that it can be mirrored.
 */
type ScalarFields = Readonly<Record<string, string | number | boolean | undefined>>

/**
 * Stand-in for user content: the first 8 hex characters of its sha256.
 *
 * Enough to tell whether two calls used the same text; a 4-byte prefix cannot be reversed. The original is in
 * `recall_traces` / `documents`, behind access control.
 */
export function contentDigest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8)
}

const ERROR_MESSAGE_MAX_CHARS = 200

/**
 * Reduces an error message to its kind.
 *
 * User input and provider text follow the first colon of a message, and the stable code or description precedes it. The
 * log keeps only the part before the first colon, plus a digest of the whole message (`err_digest`); the full text is
 * in `jobs.error`, behind the tenant boundary. A message without a colon is kept but truncated.
 *
 * Secrets are masked before truncation; otherwise a secret cut at the limit would match no rule. `maskOpaque` is for
 * free-text fields only: error messages often contain environment variable names of 32 characters or more, which
 * operators need to see.
 */
function safeHead(message: string, maskOpaque: boolean): string {
  const head = redactSecrets(message.split(/[:：\n]/u, 1)[0] ?? "")
  const masked = maskOpaque ? head.replace(OPAQUE_TOKEN, "[redacted-key]") : head
  return masked.length > ERROR_MESSAGE_MAX_CHARS ? `${masked.slice(0, ERROR_MESSAGE_MAX_CHARS)}…` : masked
}

/**
 * Keeps only the call frames (`    at …`) of a stack: the first line is `name: message` and must not leak the message.
 */
function safeErrorStack(name: string, message: string, stack: string): string {
  const frames = stack.split("\n").filter((line) => /^\s+at /u.test(line))
  return [`${name}: ${message}`, ...frames].join("\n")
}

/**
 * Value-level secret shapes, applied to every string field: secrets are often embedded in other strings, such as a URL
 * with `?api_key=` or `Authorization: Bearer …` in a provider response. The JWT rule comes first so that a later rule
 * cannot consume part of a token and leave the rest.
 */
const SECRET_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/gu, "[redacted-jwt]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/giu, "$1 [redacted]"],
  [/\b(?:sk|pk|rk)[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{12,}/giu, "[redacted-key]"],
  [/\b(?:jina|whsec|ntn|mb_live)_[A-Za-z0-9_-]{12,}/giu, "[redacted-key]"],
  [
    /\b(api[_-]?key|apikey|access[_-]?token|token|secret|password|authorization)(["']?\s*[:=]\s*["']?)(?!\[redacted)[^\s"'&,;]+/giu,
    "$1$2[redacted]",
  ],
]

/**
 * Email addresses. The local part is at most 64 characters (the RFC 5321 limit), so matching is linear without
 * lookbehind, and an address directly after another (`alice@x.com+bob@y.org`) is masked too.
 *
 * With a longer local part the pattern matches only its last 64 characters, and such a string may be a token. So the
 * mask is extended back to the start of the `[\w.+-]` run, without crossing the end of the previous mask; each
 * character is revisited at most once.
 */
const EMAIL = /[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)+/gu
const EMAIL_LOCAL_CHAR = /[\w.+-]/u

function redactEmails(value: string): string {
  let out = ""
  let emitted = 0
  for (const match of value.matchAll(EMAIL)) {
    let start = match.index
    while (start > emitted && EMAIL_LOCAL_CHAR.test(value[start - 1] ?? "")) start -= 1
    out += `${value.slice(emitted, start)}[redacted-email]`
    emitted = match.index + match[0].length
  }
  return emitted === 0 ? value : out + value.slice(emitted)
}

/**
 * Unknown long strings (32 or more alphanumerics) in free text are probably keys and are masked. Free-text fields only:
 * hash and id fields must stay intact.
 */
const OPAQUE_TOKEN = /\b[A-Za-z0-9_-]{32,}\b/gu

function redactSecrets(value: string): string {
  return redactEmails(SECRET_RULES.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), value))
}

/**
 * Fields that hold free text: exception text, provider responses, upstream stderr. They follow the error message rule:
 * only the part before the first colon is kept, plus `<key>_digest`. Stable error codes (`llm status 401`,
 * `not_authored`) have no colon and are kept as is.
 */
const FREE_TEXT_KEY = /(?:^|_)(?:reason|error|detail|message|cause|stderr)$|[a-z](?:Reason|Error|Detail|Message|Cause)$/u

export function redactedFields(fields: ScalarFields): ScalarFields {
  const out: Record<string, string | number | boolean | undefined> = {}
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== "string") {
      out[key] = value
      continue
    }
    if (!FREE_TEXT_KEY.test(key)) {
      out[key] = redactSecrets(value)
      continue
    }
    const safe = safeHead(value, true)
    out[key] = safe
    if (safe !== value) out[`${key}_digest`] = contentDigest(value)
  }
  return out
}

export function errorFields(error: unknown): ScalarFields {
  if (error instanceof Error) {
    const message = safeHead(error.message, false)
    return {
      err_name: error.name,
      err_message: message,
      err_digest: contentDigest(error.message),
      ...(error.stack === undefined ? {} : { err_stack: safeErrorStack(error.name, message, error.stack) }),
    }
  }
  const text = String(error)
  return { err_name: "NonError", err_message: safeHead(text, false), err_digest: contentDigest(text) }
}

/**
 * Stable codes carried by the error itself: `code` of a migration error, `reason` of a permission reconciliation,
 * `conflict` of a data conflict, the pg SQLSTATE and Node codes such as `ECONNREFUSED`. They often follow the colon or
 * are missing from the message (a refused pg connection to localhost is an `AggregateError` with an empty message).
 * Only code-shaped values are echoed.
 */
const CODE_FIELDS = ["code", "reason", "conflict"] as const
const CODE_SHAPE = /^[A-Za-z0-9_.-]{1,64}$/u

function errorCodes(error: Error, head: string): string {
  const codes = CODE_FIELDS.flatMap((field) => {
    const value: unknown = Object.hasOwn(error, field) ? Reflect.get(error, field) : undefined
    const readable = typeof value === "string" && CODE_SHAPE.test(value) && redactSecrets(value) === value
    return readable && !head.includes(value) ? [`${field}=${value}`] : []
  })
  return codes.length === 0 ? "" : ` [${codes.join(" ")}]`
}

function describeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  const head = safeHead(text, false)
  const label = head === "" && error instanceof Error ? error.name : head
  const codes = error instanceof Error ? errorCodes(error, head) : ""
  return `${label}${codes}${head === text ? "" : ` (digest ${contentDigest(text)})`}`
}

/**
 * Formats an error that is written as plain text instead of a structured log line: operator command stderr and the
 * gate's `skippedSources[].reason`. Applies the `err_message` rule plus the error's own stable code, and appends a
 * digest matching `err_digest` when anything was cut. One level of `cause` is included under the same rule.
 */
export function safeErrorText(error: unknown): string {
  const cause = error instanceof Error && error.cause !== undefined ? `; cause: ${describeError(error.cause)}` : ""
  return `${describeError(error)}${cause}`
}
