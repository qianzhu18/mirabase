import { pino } from "pino"

import { currentContext } from "./context.js"
import { errorFields, redactedFields } from "./redaction.js"

// Value-level redaction lives in `redaction.ts`, which the gate mirrors byte for byte.
export { contentDigest } from "./redaction.js"

/**
 * Structured logging: one JSON object per line on stdout. Delivery is left to a collector outside the process.
 *
 * This module bypasses `console`: the timestamp prefix that `log-timestamps.ts` adds to console output would break the
 * JSON lines.
 */

/**
 * Log fields are scalars only. The type keeps an entry, chunk or response body object out of the log at compile time.
 * To record content, log its `contentDigest`.
 */
export type LogFields = Readonly<Record<string, string | number | boolean | undefined>>

const SERVICE_NAME = "mirabase-engine"

/**
 * Fallback redaction for values that bypass the scalar constraint of `LogFields`. Matching is by key name, not path,
 * because the nesting depth of a leaked upstream object is unpredictable.
 */
const REDACTED_KEYS = [
  "text",
  "answer",
  "question",
  "content",
  "body",
  "excerpt",
  "title",
  "statement",
  "narrative",
  "authorization",
  "api_key",
  "apiKey",
  "token",
  "secret",
  "password",
] as const

const REDACT_PATHS = REDACTED_KEYS.flatMap((key) => [key, `*.${key}`])

type Sink = (line: string) => void

const stdoutSink: Sink = (line) => {
  process.stdout.write(line)
}

// Replaceable sink. Always stdout in production; tests capture lines in memory.
let sink: Sink = stdoutSink

function resolveLevel(): string {
  const configured = process.env["MIRABASE_LOG_LEVEL"]?.trim()
  if (configured !== undefined && configured !== "") return configured
  // Silent by default under test (`NODE_ENV=test`) so access logs do not bury failures. `captureLogs()` raises the
  // level itself.
  return process.env["NODE_ENV"] === "test" ? "silent" : "info"
}

const rootLogger = pino(
  {
    level: resolveLevel(),
    // `hostname` is left out on purpose: on a self-hosted machine it is the user's computer name, which is personal
    // data. Collectors add the machine dimension.
    base: { service: SERVICE_NAME, pid: process.pid },
    timestamp: pino.stdTimeFunctions.isoTime,
    formatters: { level: (label) => ({ level: label }) },
    redact: { paths: REDACT_PATHS, censor: "[redacted]" },
  },
  { write: (line: string) => sink(line) },
)

function merged(fields: LogFields | undefined, error?: unknown): LogFields {
  return {
    ...redactedFields({ ...currentContext(), ...fields }),
    ...(error === undefined ? {} : errorFields(error)),
  }
}

/**
 * `event` is a stable identifier used to filter logs (`recall.branch_failed`). It must be a constant string;
 * interpolating variables makes it unbounded.
 */
export const log = {
  error(event: string, fields?: LogFields, error?: unknown): void {
    if (relay !== undefined) return relay("error", event, fields, error)
    rootLogger.error({ event, ...merged(fields, error) })
  },
  warn(event: string, fields?: LogFields, error?: unknown): void {
    if (relay !== undefined) return relay("warn", event, fields, error)
    rootLogger.warn({ event, ...merged(fields, error) })
  },
  info(event: string, fields?: LogFields): void {
    if (relay !== undefined) return relay("info", event, fields)
    rootLogger.info({ event, ...merged(fields) })
  },
  debug(event: string, fields?: LogFields): void {
    if (relay !== undefined) return relay("debug", event, fields)
    rootLogger.debug({ event, ...merged(fields) })
  },
}

export type LogLevel = "error" | "warn" | "info" | "debug"
type LogRelay = (level: LogLevel, event: string, fields: LogFields | undefined, error?: unknown) => void
let relay: LogRelay | undefined

/**
 * Parsing runs in an isolated worker thread (`adapters/extraction-pool.ts`) that has no request or job context. That
 * thread hands every log line to the main thread, which records it unchanged in the caller's context (with job, tenant
 * and trace) instead of writing stdout itself.
 */
export function relayLogs(next: LogRelay | undefined): void {
  relay = next
}

/**
 * Reduces a URL to its host. The site is needed to debug fetch failures; the page is not, and can be found through
 * `entry_id` behind the tenant boundary.
 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return "unparsable"
  }
}

/** Test helper: captures log lines in memory. The returned `restore` must be called, or later tests are affected. */
export function captureLogs(): {
  readonly lines: () => readonly Record<string, unknown>[]
  readonly text: () => string
  readonly restore: () => void
} {
  const captured: string[] = []
  const previous = sink
  const previousLevel = rootLogger.level
  rootLogger.level = "trace"
  sink = (line) => captured.push(line)
  return {
    lines: () =>
      captured.map((line) => {
        const parsed: unknown = JSON.parse(line)
        return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {}
      }),
    text: () => captured.join(""),
    restore: () => {
      sink = previous
      rootLogger.level = previousLevel
    },
  }
}
