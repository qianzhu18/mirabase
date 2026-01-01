import { errorBody } from "../../contract.js"
import { EngineError } from "../../engine-error.js"
import { log } from "../../observability/logger.js"
import { developerErrorType, remediationFor } from "../developer-remediation.js"
import type { DeveloperAnswerEvidence, DeveloperAnswerResponse } from "./developer-retrieval-contract.js"

/**
 * Response body of `POST /v2/retrieval/answer` with `stream: true`: `text/event-stream`. Five events, each with an
 * increasing `id:`.
 *
 * - `start`: `{"request_id", "pack_id", "evidence_count", "partial", "evidence"?}`. Retrieval is done; no text yet.
 * - `delta`: `{"text": "…"}`. The next piece of the answer, concatenated in arrival order.
 * - `replace`: `{}`. Text streamed so far is void; the `final.answer` that follows is the text.
 * - `final`: the same JSON as the non-streaming response. Terminal and authoritative.
 * - `error`: `{"error": {…}}`. Terminal, same envelope as an HTTP error.
 *
 * Order: at most one `start`, before any `delta`; at most one `replace`, immediately followed by `final`; exactly one
 * of `final` or `error`, after which the stream ends. A retrieval failure sends `error` without `start`. After
 * `heartbeatMs` of idle time a comment line (`: ping`) is sent, without `id` and not an event, so that proxies do not
 * close an idle connection. A first comment line flushes the response headers.
 *
 * No resume: `id` only gives order and `Last-Event-ID` is ignored. The `pack_id` in `start` can still be used to report
 * which sources were used.
 *
 * Authentication, validation and slot queueing finish before the stream opens; those errors are plain HTTP responses.
 */
export type DeveloperAnswerStart = {
  readonly pack_id: string
  readonly evidence_count: number
  readonly partial: boolean
  /** Present only with `include: ["evidence"]`: the same list as `evidence` in the final frame. */
  readonly evidence?: readonly DeveloperAnswerEvidence[]
}

export type DeveloperAnswerEventWriter = {
  start(data: DeveloperAnswerStart): void
  delta(text: string): void
  final(data: DeveloperAnswerResponse): void
  error(error: unknown): void
}

/** Idle interval between heartbeats. Common proxy idle timeouts are 30 to 60 seconds. */
export const ANSWER_STREAM_HEARTBEAT_MS = 15_000

const encoder = new TextEncoder()

/**
 * Builds the error frame of the stream: field for field the envelope produced by `app.onError` and the `/v2`
 * middleware. Unknown errors carry no details.
 */
export function developerStreamError(error: unknown, requestId: string): { readonly error: Record<string, unknown> } {
  if (!(error instanceof EngineError)) {
    const body = errorBody("internal_error", 500, "internal error", requestId)
    return { error: { ...body.error, type: developerErrorType(500) } }
  }
  const body = errorBody(error.code, error.status, error.message, requestId, error.field, error.retryable, error.jobId, error.currentVersionId)
  const remediation = remediationFor(error.code, error.field)
  return { error: { ...body.error, type: developerErrorType(error.status), ...(remediation === undefined ? {} : { remediation }) } }
}

type StreamEvent = "start" | "delta" | "replace" | "final" | "error"

export function createDeveloperAnswerEventStream(options: {
  readonly requestSignal: AbortSignal
  readonly requestId: string
  readonly run: (writer: DeveloperAnswerEventWriter, signal: AbortSignal) => Promise<void>
  readonly onSettled: () => void
  /** Heartbeat interval for tests; defaults to `ANSWER_STREAM_HEARTBEAT_MS`. */
  readonly heartbeatMs?: number
}): ReadableStream<Uint8Array> {
  const operation = new AbortController()
  const heartbeatMs = options.heartbeatMs ?? ANSWER_STREAM_HEARTBEAT_MS
  let bodyOpen = true
  let terminalSent = false
  let startSent = false
  let nextId = 1
  let streamed = ""
  let lastWriteAt = Date.now()
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const stopHeartbeat = (): void => {
    if (heartbeat !== undefined) clearInterval(heartbeat)
    heartbeat = undefined
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (chunk: string): void => {
        if (!bodyOpen) return
        controller.enqueue(encoder.encode(chunk))
        lastWriteAt = Date.now()
      }
      const send = (event: StreamEvent, data: unknown): void => {
        if (!bodyOpen) return
        write(`id: ${String(nextId)}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        nextId += 1
      }
      const close = (): void => {
        stopHeartbeat()
        if (!bodyOpen) return
        bodyOpen = false
        controller.close()
      }
      const terminal = (event: "final" | "error", data: unknown): void => {
        if (terminalSent || !bodyOpen) return
        terminalSent = true
        send(event, data)
        close()
      }
      const writer: DeveloperAnswerEventWriter = {
        start(data) {
          if (startSent || terminalSent) return
          startSent = true
          send("start", { request_id: options.requestId, ...data })
        },
        delta(text) {
          if (terminalSent || text === "") return
          streamed += text
          send("delta", { text })
        },
        final(data) {
          // The streamed text differs from the final answer (citation repair replaced it, or it became an abstain):
          // void it explicitly so the client does not have to compare.
          if (!terminalSent && streamed !== "" && streamed !== data.answer) send("replace", {})
          terminal("final", data)
        },
        error(error) {
          if (!(error instanceof EngineError)) {
            // Errors after the 200 never reach `app.onError`: details stay in server logs and the client gets only the
            // request id.
            log.error("developer_answer.stream_failed_unexpectedly", { error_kind: error instanceof Error ? error.name : "NonError" }, error)
          }
          terminal("error", developerStreamError(error, options.requestId))
        },
      }
      // The first comment line flushes the headers and first byte, so the caller sees the stream open and proxies do
      // not hold it.
      write(": stream open\n\n")
      heartbeat = setInterval(() => {
        if (bodyOpen && Date.now() - lastWriteAt >= heartbeatMs) write(": ping\n\n")
      }, Math.max(1, Math.floor(heartbeatMs / 3)))
      // Does not keep the process alive.
      heartbeat.unref?.()
      const abortFromRequest = (): void => operation.abort(options.requestSignal.reason)
      if (options.requestSignal.aborted) abortFromRequest()
      else options.requestSignal.addEventListener("abort", abortFromRequest, { once: true })
      let running: Promise<void>
      try {
        running = options.run(writer, operation.signal)
      } catch (error) {
        running = Promise.reject(error)
      }
      void running
        // After the caller disconnects nothing is written. Finishing without a terminal frame is an implementation
        // error and ends as an internal error. Do not call `writer.error` after a final frame: it logs an error before
        // checking the terminal state.
        .then(() => { if (!operation.signal.aborted && !terminalSent) writer.error(new Error("answer stream ended without a final event")) },
          (error: unknown) => { if (!operation.signal.aborted) writer.error(error) })
        .finally(() => {
          options.requestSignal.removeEventListener("abort", abortFromRequest)
          try {
            options.onSettled()
          } finally {
            close()
          }
        })
        .catch((error: unknown) => {
          log.error("developer_answer.stream_finalization_failed", { error_kind: error instanceof Error ? error.name : "NonError" })
        })
    },
    cancel(reason) {
      // Caller disconnected: stop the heartbeat and cancel retrieval and the model. `onSettled` releases the slot after
      // `run` settles; do not release it here.
      bodyOpen = false
      stopHeartbeat()
      operation.abort(reason)
    },
  })
}
