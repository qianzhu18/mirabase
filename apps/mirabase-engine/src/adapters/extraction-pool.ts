import { AsyncResource } from "node:async_hooks"
import { availableParallelism } from "node:os"
import { Worker } from "node:worker_threads"

import { currentTenantScope } from "@mirabase/database"
import { PermanentProcessingError } from "@mirabase/document-parsing"

import { log, type LogFields } from "../observability/logger.js"

/**
 * A small pool of worker threads that runs the parsers of uploaded and fetched bytes away from the event loop.
 *
 * Why: a parser
 * that goes superlinear on a crafted input used to run on the thread that also serves HTTP, renews job leases and runs
 * every other job. A 2.7 KB `.xlsx` held it for 81 s, an 8 KB web page for 32 s. Fixing each shape as it is found does not
 * end the class, so every parse now runs here, with three limits the input cannot talk its way past:
 *
 * - **Wall clock.** Each task gets `baseBudgetMs` plus `budgetPerMiBMs` for every MiB of input (20 s + 1 s/MiB by default,
 *   so 120 s for the 100 MiB buffered-file limit). Linear parsers finish far inside it; a superlinear blow-up does not. When
 *   it runs out the thread is terminated, the task fails with `ExtractionTimeoutError` (`extraction_timeout`, permanent)
 *   and a fresh thread takes its place.
 * - **Memory.** Each thread's V8 heap is capped (`memoryMb`). Running out terminates that thread only; the task fails as
 *   `document_too_large` (permanent). Without the cap a DOM of a crafted 64 MiB part could exhaust the whole process.
 * - **Isolation.** The main thread only posts the input and waits, so HTTP, lease heartbeats and the other jobs keep their
 *   event loop while a parse runs. Job cancellation (`signal`) terminates the thread at once.
 *
 * Termination stops JavaScript immediately. A native addon (`@firecrawl/anydoc`) that is inside a long call finishes that
 * call before its thread exits; the task has already failed by then and a new thread serves the queue meanwhile.
 *
 * Threads start lazily, stay alive between tasks (a cold start loads every parser module, which is the cost a pool saves)
 * and are `unref`'d while idle, so an idle pool never keeps a process alive.
 *
 * **Fair queue.** Waiting tasks are grouped into lanes: the tenant of the caller's database scope (none
 * on request paths without one) and whether the input is small (`SMALL_INPUT_BYTES`). A free thread takes the oldest
 * task of the lane with the fewest tasks running, so one tenant's queue of large parses delays another tenant, or a
 * small file, by at most the parses already running rather than by the whole queue (measured before: a 20-byte
 * Markdown waited 20 s behind three 1.85 MB pages). Within a lane the order stays first in, first out. The queue is
 * bounded (`maxQueued`); past it `run` fails at once with a retryable `ExtractionBusyError` instead of holding memory.
 */

export type ExtractionLimits = {
  /** Threads that parse at once. More tasks wait in a queue; waiting does not count against a task's budget. */
  readonly threads: number
  readonly baseBudgetMs: number
  readonly budgetPerMiBMs: number
  /** V8 old-generation limit of each thread. Buffers holding file bytes live outside it. */
  readonly memoryMb: number
}

export const DEFAULT_EXTRACTION_LIMITS: ExtractionLimits = {
  threads: Math.max(1, Math.min(2, availableParallelism() - 1)),
  baseBudgetMs: 20_000,
  budgetPerMiBMs: 1_000,
  memoryMb: 1_024,
}

const MIB = 1024 * 1024

/** Inputs up to this size wait in their own lane (see the fair queue above). */
export const SMALL_INPUT_BYTES = 64 * 1024
/** Waiting tasks across all lanes. On the worker at most `MIRABASE_WORKERS` jobs parse at once, so this is never near. */
export const DEFAULT_MAX_QUEUED = 512

/** The lane of a task: the caller's tenant and the input's size class. */
export function extractionLane(inputBytes: number): string {
  const scope = currentTenantScope()
  const tenant = scope?.kind === "tenant" ? scope.tenant : ""
  return `${tenant}\u0000${inputBytes <= SMALL_INPUT_BYTES ? "small" : "large"}`
}

/** The wall-clock budget for a task whose input is `inputBytes` long. */
export function extractionBudgetMs(limits: ExtractionLimits, inputBytes: number): number {
  return limits.baseBudgetMs + Math.ceil(Math.max(0, inputBytes) / MIB) * limits.budgetPerMiBMs
}

function describeSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / MIB).toFixed(1)} MiB`
}

/**
 * The parser ran out of its wall-clock budget and was stopped. Permanent: the same bytes take the same time again. The
 * message is the stable code, then English text the developer surface passes through as it is (`developer-failure.ts`).
 */
export class ExtractionTimeoutError extends PermanentProcessingError {
  constructor(readonly budgetMs: number, inputBytes: number) {
    super(
      `extraction_timeout: parsing this ${describeSize(inputBytes)} input did not finish within its ${String(Math.round(budgetMs / 1000))} s budget and was stopped. `
      + "The file is stored; convert it to PDF or plain text, or split it, and ingest it again.",
    )
  }
}

/** Too many parses are waiting in this process. Retryable: the job backs off and runs later. */
export class ExtractionBusyError extends Error {
  override readonly name = "ExtractionBusyError"
  constructor(queued: number) {
    super(`extraction_busy: ${String(queued)} parses are already waiting in this process; try again shortly`)
  }
}

/** The parser needed more heap than its thread may use. */
export class ExtractionMemoryError extends PermanentProcessingError {
  constructor(memoryMb: number) {
    super(`document_too_large: parsing this input needed more than the ${String(memoryMb)} MiB memory budget of a parser and was stopped. Split the file and ingest the parts.`)
  }
}

/** What the worker posts back. Errors cross as plain data and are rebuilt on this side (`rebuildError`). */
export type WorkerReply =
  | { readonly type: "ready" }
  | { readonly type: "log"; readonly id: number; readonly level: "error" | "warn" | "info" | "debug"; readonly event: string; readonly fields?: LogFields; readonly error?: SerializedError }
  | { readonly type: "done"; readonly id: number; readonly value: unknown }
  | { readonly type: "failed"; readonly id: number; readonly error: SerializedError }

export type WorkerRequest = { readonly id: number; readonly op: string; readonly args: readonly unknown[] }

export type SerializedError = {
  readonly name: string
  readonly message: string
  readonly permanent: boolean
  readonly code?: string
  readonly stack?: string
}

export function serializeError(error: unknown): SerializedError {
  if (!(error instanceof Error)) return { name: "Error", message: String(error), permanent: false }
  const code = (error as { readonly code?: unknown }).code
  return {
    name: error.name,
    message: error.message,
    permanent: error instanceof PermanentProcessingError,
    ...(typeof code === "string" ? { code } : {}),
    ...(error.stack === undefined ? {} : { stack: error.stack }),
  }
}

/** The error the caller sees: a `PermanentProcessingError` stays one, so the job fails the same way it did in-process. */
export function rebuildError(serialized: SerializedError): Error {
  if (serialized.permanent) return withDetails(new PermanentProcessingError(serialized.message), serialized)
  const error = new Error(serialized.message)
  error.name = serialized.name
  return withDetails(error, serialized)
}

function withDetails(error: Error, serialized: SerializedError): Error {
  if (serialized.code !== undefined) Object.assign(error, { code: serialized.code })
  if (serialized.stack !== undefined) error.stack = serialized.stack
  return error
}

type Task = {
  readonly id: number
  readonly op: string
  readonly args: readonly unknown[]
  readonly budgetMs: number
  readonly inputBytes: number
  /** `extractionLane` at the time of `run`. */
  readonly lane: string
  readonly signal: AbortSignal | undefined
  /** The caller's async context: logs relayed from the worker are written in it, so they carry the job's fields. */
  readonly scope: AsyncResource
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  onAbort?: () => void
}

type Slot = {
  readonly worker: Worker
  ready: boolean
  task?: Task | undefined
  timer?: NodeJS.Timeout | undefined
  /** Set once this slot is being torn down: its late messages and exit are ignored. */
  retired: boolean
}

export type WorkerFactory = (limits: ExtractionLimits) => Worker

export class ExtractionPool {
  readonly #limits: ExtractionLimits
  readonly #spawn: WorkerFactory
  readonly #slots = new Set<Slot>()
  /** Waiting tasks by lane, each lane first in, first out. Empty lanes are removed. */
  readonly #lanes = new Map<string, Task[]>()
  /** Tasks running per lane; lanes with none are removed. */
  readonly #running = new Map<string, number>()
  /** When each lane last got a thread (a dispatch sequence). Kept while the lane has tasks waiting or running. */
  readonly #lastServed = new Map<string, number>()
  #dispatches = 0
  readonly #maxQueued: number
  #queued = 0
  #nextId = 1
  #closed = false

  constructor(limits: ExtractionLimits, spawn: WorkerFactory, options: { readonly maxQueued?: number } = {}) {
    this.#limits = limits
    this.#spawn = spawn
    this.#maxQueued = Math.max(1, options.maxQueued ?? DEFAULT_MAX_QUEUED)
  }

  get limits(): ExtractionLimits {
    return this.#limits
  }

  /** Runs `op(...args)` in a worker. `inputBytes` sizes the budget. */
  run(op: string, args: readonly unknown[], options: { readonly inputBytes: number; readonly signal?: AbortSignal | undefined }): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("extraction pool is closed"))
    if (options.signal?.aborted === true) return Promise.reject(abortReason(options.signal))
    if (this.#queued >= this.#maxQueued) {
      log.warn("extraction.queue_full", { op, queued: this.#queued })
      return Promise.reject(new ExtractionBusyError(this.#queued))
    }
    return new Promise((resolve, reject) => {
      const task: Task = {
        id: this.#nextId++,
        op,
        args,
        budgetMs: extractionBudgetMs(this.#limits, options.inputBytes),
        inputBytes: options.inputBytes,
        lane: extractionLane(options.inputBytes),
        signal: options.signal,
        scope: new AsyncResource("mirabase.extraction"),
        resolve,
        reject,
      }
      if (task.signal !== undefined) {
        const signal = task.signal
        task.onAbort = () => this.#abort(task, abortReason(signal))
        signal.addEventListener("abort", task.onAbort, { once: true })
      }
      const lane = this.#lanes.get(task.lane)
      if (lane === undefined) this.#lanes.set(task.lane, [task])
      else lane.push(task)
      this.#queued += 1
      this.#pump()
    })
  }

  /** Starts every thread now instead of on first use, and resolves once they have loaded the parsers. */
  async warm(): Promise<void> {
    while (this.#slots.size < this.#limits.threads) this.#startSlot()
    await Promise.all([...this.#slots].map((slot) => slot.ready ? undefined : new Promise<void>((resolve) => {
      const done = (): void => { resolve() }
      slot.worker.once("message", done)
      slot.worker.once("exit", done)
    })))
  }

  /** Threads currently alive (for tests and metrics). */
  get threadCount(): number {
    return this.#slots.size
  }

  async close(): Promise<void> {
    this.#closed = true
    for (const task of this.#drainQueue()) this.#settle(task, () => { task.reject(new Error("extraction pool is closed")) })
    await Promise.all([...this.#slots].map((slot) => this.#retire(slot)))
  }

  /**
   * The next task to run: from the lane with the fewest tasks running, then the one served longest ago (a lane that has
   * not been served yet goes first), then the oldest waiting task. With one thread this alternates between lanes.
   */
  #takeNext(): Task | undefined {
    let best: Task[] | undefined
    let bestKey = ""
    let bestRank: readonly [number, number, number] | undefined
    for (const [key, lane] of this.#lanes) {
      const head = lane[0]
      if (head === undefined) continue
      const rank = [this.#running.get(key) ?? 0, this.#lastServed.get(key) ?? -1, head.id] as const
      if (bestRank === undefined || rank[0] < bestRank[0] || (rank[0] === bestRank[0]
        && (rank[1] < bestRank[1] || (rank[1] === bestRank[1] && rank[2] < bestRank[2])))) {
        best = lane
        bestKey = key
        bestRank = rank
      }
    }
    const task = best?.shift()
    if (task === undefined) return undefined
    if (best?.length === 0) this.#lanes.delete(bestKey)
    this.#queued -= 1
    return task
  }

  #drainQueue(): Task[] {
    const tasks = [...this.#lanes.values()].flat()
    this.#lanes.clear()
    for (const lane of [...this.#lastServed.keys()]) this.#forgetIdleLane(lane)
    this.#queued = 0
    return tasks
  }

  #pump(): void {
    while (this.#queued > 0) {
      const idle = [...this.#slots].find((slot) => slot.ready && slot.task === undefined && !slot.retired)
      if (idle === undefined) {
        // Start another thread only while some queued task has no thread starting up for it.
        const starting = [...this.#slots].filter((slot) => !slot.ready && !slot.retired).length
        if (this.#slots.size < this.#limits.threads && starting < this.#queued) {
          this.#startSlot()
          continue
        }
        return
      }
      const task = this.#takeNext()
      if (task === undefined) return
      this.#dispatch(idle, task)
    }
  }

  #startSlot(): Slot {
    const worker = this.#spawn(this.#limits)
    const slot: Slot = { worker, ready: false, retired: false }
    this.#slots.add(slot)
    worker.on("message", (reply: WorkerReply) => { this.#onMessage(slot, reply) })
    worker.on("error", (error: Error) => { this.#onFailure(slot, error) })
    worker.on("exit", (code) => { this.#onFailure(slot, new Error(`extraction worker exited with code ${String(code)}`)) })
    // A starting thread stays ref'd: whoever waits for it (a queued task, `warm`) must keep the process alive. It is
    // unref'd once it is ready and idle (`#onMessage`, `#release`).
    return slot
  }

  #dispatch(slot: Slot, task: Task): void {
    slot.task = task
    this.#running.set(task.lane, (this.#running.get(task.lane) ?? 0) + 1)
    this.#lastServed.set(task.lane, this.#dispatches++)
    slot.worker.ref()
    slot.timer = setTimeout(() => {
      this.#settle(task, () => { task.reject(new ExtractionTimeoutError(task.budgetMs, task.inputBytes)) })
      log.warn("extraction.timeout", { op: task.op, budget_ms: task.budgetMs, input_bytes: task.inputBytes })
      void this.#retire(slot)
      this.#pump()
    }, task.budgetMs)
    const request: WorkerRequest = { id: task.id, op: task.op, args: task.args }
    try {
      slot.worker.postMessage(request)
    } catch (error) {
      // Not structured-cloneable: a programming error in the caller, reported as it is.
      this.#settle(task, () => { task.reject(error) })
      this.#release(slot)
    }
  }

  #onMessage(slot: Slot, reply: WorkerReply): void {
    if (slot.retired) return
    if (reply.type === "ready") {
      slot.ready = true
      this.#pump()
      if (slot.task === undefined) slot.worker.unref()
      return
    }
    const task = slot.task
    if (task === undefined || reply.id !== task.id) return
    if (reply.type === "log") {
      const error = reply.error === undefined ? undefined : rebuildError(reply.error)
      task.scope.runInAsyncScope(() => {
        if (reply.level === "error" || reply.level === "warn") log[reply.level](reply.event, reply.fields, error)
        else log[reply.level](reply.event, reply.fields)
      })
      return
    }
    if (reply.type === "done") this.#settle(task, () => { task.resolve(reply.value) })
    else this.#settle(task, () => { task.reject(rebuildError(reply.error)) })
    this.#release(slot)
    this.#pump()
  }

  /** The thread died (out of memory, a crash in a native addon) or failed to start. */
  #onFailure(slot: Slot, error: Error): void {
    if (slot.retired) return
    const task = slot.task
    const outOfMemory = (error as { readonly code?: unknown }).code === "ERR_WORKER_OUT_OF_MEMORY"
    if (task !== undefined) {
      this.#settle(task, () => { task.reject(outOfMemory ? new ExtractionMemoryError(this.#limits.memoryMb) : new Error(`extraction worker failed: ${error.message}`)) })
      if (outOfMemory) log.warn("extraction.memory_exceeded", { op: task.op, memory_mb: this.#limits.memoryMb, input_bytes: task.inputBytes })
    } else if (!slot.ready) {
      // A thread that cannot even load the parsers would fail every queued task the same way: fail them now rather than
      // respawn forever. This is an environment problem, so the error stays retryable.
      log.error("extraction.worker_start_failed", {}, error)
      for (const queued of this.#drainQueue()) this.#settle(queued, () => { queued.reject(new Error(`extraction worker failed to start: ${error.message}`)) })
    }
    void this.#retire(slot)
    this.#pump()
  }

  /** The slot's task is over (any way): it no longer counts against its lane. */
  #vacate(slot: Slot): void {
    const task = slot.task
    if (task === undefined) return
    slot.task = undefined
    const running = (this.#running.get(task.lane) ?? 1) - 1
    if (running > 0) this.#running.set(task.lane, running)
    else this.#running.delete(task.lane)
    this.#forgetIdleLane(task.lane)
  }

  /** A lane with nothing waiting or running needs no history: the maps stay as small as the live lanes. */
  #forgetIdleLane(lane: string): void {
    if (!this.#lanes.has(lane) && !this.#running.has(lane)) this.#lastServed.delete(lane)
  }

  #release(slot: Slot): void {
    if (slot.timer !== undefined) clearTimeout(slot.timer)
    slot.timer = undefined
    this.#vacate(slot)
    slot.worker.unref()
  }

  async #retire(slot: Slot): Promise<void> {
    if (slot.retired) return
    slot.retired = true
    if (slot.timer !== undefined) clearTimeout(slot.timer)
    this.#vacate(slot)
    this.#slots.delete(slot)
    await slot.worker.terminate().catch(() => undefined)
  }

  #abort(task: Task, reason: unknown): void {
    const lane = this.#lanes.get(task.lane)
    const queued = lane?.indexOf(task) ?? -1
    if (lane !== undefined && queued >= 0) {
      lane.splice(queued, 1)
      if (lane.length === 0) this.#lanes.delete(task.lane)
      this.#forgetIdleLane(task.lane)
      this.#queued -= 1
      this.#settle(task, () => { task.reject(reason) })
      return
    }
    const slot = [...this.#slots].find((candidate) => candidate.task === task)
    this.#settle(task, () => { task.reject(reason) })
    if (slot !== undefined) {
      void this.#retire(slot)
      this.#pump()
    }
  }

  /** Settles a task exactly once and detaches its abort listener. */
  #settle(task: Task, settle: () => void): void {
    if (settledTasks.has(task)) return
    settledTasks.add(task)
    if (task.onAbort !== undefined) task.signal?.removeEventListener("abort", task.onAbort)
    task.scope.runInAsyncScope(settle)
    task.scope.emitDestroy()
  }
}

const settledTasks = new WeakSet<object>()

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new Error("extraction aborted")
}
