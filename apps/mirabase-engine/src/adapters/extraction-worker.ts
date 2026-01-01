import { parentPort } from "node:worker_threads"

import { relayLogs } from "../observability/logger.js"
import { serializeError, type WorkerReply, type WorkerRequest } from "./extraction-pool.js"
import { EXTRACTION_TASKS, type ExtractionOp } from "./extraction-tasks.js"

/**
 * The extraction worker thread (`extraction-pool.ts`): loads every parser once, says `ready`, then runs one task at a
 * time. A task's logs go back to the main thread, which writes them in the caller's context.
 */
const port = parentPort
if (port === null) throw new Error("extraction-worker.ts runs only as a worker thread")

let current: number | undefined
const post = (reply: WorkerReply): void => { port.postMessage(reply) }

relayLogs((level, event, fields, error) => {
  if (current === undefined) return
  post({ type: "log", id: current, level, event, ...(fields === undefined ? {} : { fields }), ...(error === undefined ? {} : { error: serializeError(error) }) })
})

/** File bytes arrive as plain `Uint8Array`s; the parsers were written against `Buffer`s (a view, no copy). */
function asBuffers(value: unknown): unknown {
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  const bytes = record["bytes"]
  return bytes instanceof Uint8Array && !Buffer.isBuffer(bytes) ? { ...record, bytes: asBuffers(bytes) } : value
}

port.on("message", (request: WorkerRequest) => {
  current = request.id
  void (async () => {
    try {
      const task = EXTRACTION_TASKS[request.op as ExtractionOp] as ((...args: unknown[]) => unknown) | undefined
      if (task === undefined) throw new Error(`unknown extraction op ${request.op}`)
      const value = await task(...request.args.map(asBuffers))
      post({ type: "done", id: request.id, value })
    } catch (error) {
      post({ type: "failed", id: request.id, error: serializeError(error) })
    } finally {
      current = undefined
    }
  })()
})

post({ type: "ready" })
