import { AsyncLocalStorage } from "node:async_hooks"
import { randomBytes } from "node:crypto"

/**
 * Correlation context of a request or job. It is carried by `AsyncLocalStorage`, so deep log calls need no extra
 * parameters.
 *
 * Ids use the W3C Trace Context shape because they cross processes in the `traceparent` header.
 */
export type LogContext = {
  /** W3C trace-id, 32 lowercase hex characters. Shared by the whole chain. */
  readonly trace_id: string
  /** W3C span-id, 16 lowercase hex characters. New for every hop (process or job). */
  readonly span_id: string
  /**
   * The id returned to the client (`request_id` in the error envelope, `x-request-id` header). It must be searchable in
   * the logs.
   */
  readonly request_id?: string
  readonly tenant?: string
  /** Route template (`POST /v1/entries/:id`), not the real path, which contains ids and is unbounded. */
  readonly route?: string
  readonly job_id?: string
  readonly stage?: string
  /**
   * Calling client from `X-Mirabase-Client`, validated by `parseClientHeader` as `platform[/version]`.
   */
  readonly client?: string
}

const storage = new AsyncLocalStorage<LogContext>()

const TRACE_ID_BYTES = 16
const SPAN_ID_BYTES = 8
const ZERO_TRACE_ID = "0".repeat(TRACE_ID_BYTES * 2)
const ZERO_SPAN_ID = "0".repeat(SPAN_ID_BYTES * 2)

// `00-<32 hex>-<16 hex>-<2 hex>`. Only version `00` is accepted; any other version is treated as absent rather than
// guessed at.
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/

export function newTraceId(): string {
  return randomBytes(TRACE_ID_BYTES).toString("hex")
}

export function newSpanId(): string {
  return randomBytes(SPAN_ID_BYTES).toString("hex")
}

/**
 * Parses an upstream `traceparent`. All-zero ids are invalid per the spec and are treated as absent; accepting them
 * would merge every misconfigured upstream into one trace.
 */
export function parseTraceparent(header: string | undefined): { traceId: string; parentSpanId: string } | undefined {
  if (header === undefined) return undefined
  const matched = TRACEPARENT.exec(header.trim())
  if (matched === null) return undefined
  const traceId = matched[1]
  const parentSpanId = matched[2]
  if (traceId === undefined || parentSpanId === undefined) return undefined
  if (traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) return undefined
  return { traceId, parentSpanId }
}

/** Formats the outgoing `traceparent`. The sampled flag is always `01`: sampling happens at the collector. */
export function formatTraceparent(context: Pick<LogContext, "trace_id" | "span_id">): string {
  return `00-${context.trace_id}-${context.span_id}-01`
}

export function currentContext(): LogContext | undefined {
  return storage.getStore()
}

export function runWithContext<T>(context: LogContext, run: () => T): T {
  return storage.run(context, run)
}

/**
 * Runs `run` with fields layered over the current context. A job inherits the `trace_id` of the request that started it
 * but gets a new `span_id`.
 */
export function runWithFields<T>(fields: Partial<LogContext>, run: () => T): T {
  const base = currentContext() ?? { trace_id: newTraceId(), span_id: newSpanId() }
  return storage.run({ ...base, ...fields }, run)
}
