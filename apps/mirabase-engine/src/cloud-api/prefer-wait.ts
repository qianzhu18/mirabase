import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { WAITER_RECHECK_MS } from "../change-feed/waiters.js"
import type { ChangeWaiter } from "../change-feed/waiters.js"
import { isPendingVersionStatus } from "../fresh-text/buffer.js"
import { AuthBoundaryError } from "../access/auth/errors.js"
import type { AuthContext } from "../access/auth/index.js"
import { readDeveloperEntry, type DeveloperEntry } from "./resources/developer-entry.js"
import { recheckApiKey } from "../access/tenant-scope.js"
import { readSettlements } from "./write-status.js"
import { distillAvailability, readMemoryProcessing, type MemoryProcessing } from "./memory-processing.js"

/**
 * The write is already committed and only indexing is awaited, so the cap is lower than the 30 seconds of `changes`.
 */
export const MAX_PREFER_WAIT_SECONDS = 10

/**
 * The longest `Prefer: wait=N; for=memories` holds an ingest open. Distilling a batch is one or more model calls, so it
 * gets more than the 10 seconds indexing does; it stays under the common 60-second idle timeout of proxies.
 */
export const MAX_PREFER_WAIT_MEMORIES_SECONDS = 30

function invalidPreference(): EngineError {
  return new EngineError(
    "validation_error", 422,
    `Prefer: wait must be an integer from 0 to ${String(MAX_PREFER_WAIT_SECONDS)} (to ${String(MAX_PREFER_WAIT_MEMORIES_SECONDS)} with for=memories)`,
    "Prefer",
  )
}

/** What to wait for: searchable by default; `for=processed` also waits for follow-up jobs. */
export type WaitTarget = "searchable" | "processed"

/** What `parsePreferences` reads from `for=`. `memories` only means something on a conversation ingest. */
export type RequestedWaitTarget = WaitTarget | "memories"

/** The three preferences recognized in `Prefer` (RFC 7240). Unknown preferences are ignored. */
export type DeveloperPreferences = {
  /** `wait=N`: after a write, wait up to N seconds for the version to finish processing. */
  readonly wait: number | undefined
  /**
   * The `for=processed` parameter of `wait` (`Prefer: wait=10; for=processed`). Effective only when processing events
   * are enabled (checked by the caller); otherwise the wait is for searchable and `Preference-Applied` omits it.
   * `for=memories` (up to `MAX_PREFER_WAIT_MEMORIES_SECONDS`) waits for a conversation batch's distillation instead.
   */
  readonly waitFor: RequestedWaitTarget
  /**
   * `handling=proposal`: a write that would be 403 `proposal_required` becomes a proposal. `strict` and `lenient` are
   * ignored.
   */
  readonly proposal: boolean
  /** `respond-async`: a subtree operation too large to run synchronously becomes a background job. */
  readonly respondAsync: boolean
}

function splitToken(token: string): { readonly name: string; readonly value: string | undefined } {
  // Split at the first `=` only: `wait=5=6` is malformed, and splitting on every `=` would drop the tail and accept it
  // as 5.
  const separator = token.indexOf("=")
  const name = (separator < 0 ? token : token.slice(0, separator)).trim().toLowerCase()
  const value = separator < 0 ? undefined : token.slice(separator + 1).trim().replace(/^"(.*)"$/u, "$1")
  return { name, value }
}

function preferenceTokens(raw: string): readonly { readonly name: string; readonly value: string | undefined; readonly params: readonly { readonly name: string; readonly value: string | undefined }[] }[] {
  return raw.split(",").map((preference) => {
    const [token = "", ...params] = preference.split(";")
    return { ...splitToken(token), params: params.map(splitToken) }
  })
}

/** Only `for=processed` counts; other values and parameters are ignored per RFC 7240. */
function waitTargetOf(params: readonly { readonly name: string; readonly value: string | undefined }[]): WaitTarget {
  return params.some(({ name, value }) => name === "for" && value?.toLowerCase() === "processed") ? "processed" : "searchable"
}

function wantsMemories(params: readonly { readonly name: string; readonly value: string | undefined }[]): boolean {
  return params.some(({ name, value }) => name === "for" && value?.toLowerCase() === "memories")
}

/**
 * Parses `Prefer`. A malformed `wait` is 422, as with `If-Match` and `changes?wait=`. Other `handling` values and
 * unknown preferences are ignored per RFC 7240: they are requests, not commands.
 */
export function parsePreferences(raw: string | undefined): DeveloperPreferences {
  let wait: number | undefined
  let waitFor: RequestedWaitTarget = "searchable"
  let proposal = false
  let respondAsync = false
  for (const { name, value, params } of raw === undefined ? [] : preferenceTokens(raw)) {
    if (name === "wait" && wait === undefined) {
      const digits = value ?? ""
      const memories = wantsMemories(params)
      const longest = memories ? MAX_PREFER_WAIT_MEMORIES_SECONDS : MAX_PREFER_WAIT_SECONDS
      if (!/^\d{1,4}$/u.test(digits) || Number(digits) > longest) throw invalidPreference()
      wait = Number(digits)
      waitFor = memories ? "memories" : waitTargetOf(params)
    } else if (name === "handling" && value?.toLowerCase() === "proposal") proposal = true
    else if (name === "respond-async" && value === undefined) respondAsync = true
  }
  return { wait, waitFor, proposal, respondAsync }
}

/**
 * For endpoints that originally ignored `wait` (upload completion, batch write, rollback, reprocess) and honor it when
 * processing events are enabled. They never rejected a malformed `Prefer`, so this does not throw: a malformed or
 * over-limit `wait` is treated as absent.
 */
export function parseLenientWait(raw: string | undefined): { readonly seconds: number; readonly waitFor: WaitTarget } | undefined {
  for (const { name, value, params } of raw === undefined ? [] : preferenceTokens(raw)) {
    if (name !== "wait") continue
    const digits = value ?? ""
    if (!/^\d{1,4}$/u.test(digits) || Number(digits) > MAX_PREFER_WAIT_SECONDS) return undefined
    return { seconds: Number(digits), waitFor: waitTargetOf(params) }
  }
  return undefined
}

/** The two preferences other than `wait`. */
export type HandlingPreferences = Pick<DeveloperPreferences, "proposal" | "respondAsync">

/**
 * For endpoints that originally ignored `Prefer` (`tree/operations`, `files/batch`, `uploads/{id}/complete`, branch
 * merge): recognizes only `handling=proposal` and `respond-async` and never throws. A malformed or over-limit `wait`
 * stays ignored there, so requests that returned 200 do not become 422. `wait` is validated with 422 only on `PUT` and
 * `PATCH`.
 */
export function parseHandlingPreferences(raw: string | undefined): HandlingPreferences {
  const tokens = raw === undefined ? [] : preferenceTokens(raw)
  return {
    proposal: tokens.some(({ name, value }) => name === "handling" && value?.toLowerCase() === "proposal"),
    respondAsync: tokens.some(({ name, value }) => name === "respond-async" && value === undefined),
  }
}

/** For callers that only look at `respond-async`; see `parseHandlingPreferences`. */
export function prefersRespondAsync(raw: string | undefined): boolean {
  return parseHandlingPreferences(raw).respondAsync
}

/** For callers that only look at `Prefer: wait=N`. */
export function parsePreferWait(raw: string | undefined): number | undefined {
  return parsePreferences(raw).wait
}

/**
 * Owner of the per-key waiter slots shared by `changes` and `Prefer: wait`. Identities without a key are counted by
 * principal, so there is no bypass.
 */
export function waiterOwner(auth: AuthContext): string {
  return auth.api_key === undefined ? `principal:${auth.principal_id}` : `key:${auth.api_key.key_id}`
}

/**
 * Waiter caps when processing events are enabled: 4 per key (`ChangeWaiterHub`), 64 per tenant, 256 per process. Over
 * the cap the request does not wait and the response has no `Preference-Applied`. When disabled these two limits are
 * not applied.
 */
export const MAX_PREFER_WAITERS_PER_TENANT = 64
export const MAX_PREFER_WAITERS_PER_PROCESS = 256
const waitingByTenant = new Map<string, number>()
let waitingInProcess = 0

function takeWaiterRoom(tenant: string): (() => void) | undefined {
  const held = waitingByTenant.get(tenant) ?? 0
  if (held >= MAX_PREFER_WAITERS_PER_TENANT || waitingInProcess >= MAX_PREFER_WAITERS_PER_PROCESS) return undefined
  waitingByTenant.set(tenant, held + 1)
  waitingInProcess += 1
  let released = false
  return () => {
    if (released) return
    released = true
    waitingInProcess -= 1
    const left = (waitingByTenant.get(tenant) ?? 1) - 1
    if (left <= 0) waitingByTenant.delete(tenant)
    else waitingByTenant.set(tenant, left)
  }
}

/** For tests: the number of waiters currently held for the tenant and the process. */
export function preferWaitersHeld(tenant: string): { readonly tenant: number; readonly process: number } {
  return { tenant: waitingByTenant.get(tenant) ?? 0, process: waitingInProcess }
}

async function isSettled(engine: Engine, tenant: string, versionId: string): Promise<boolean> {
  const rows = await engine.db.query<{ readonly status: string }>(
    `SELECT v.status FROM versions AS v JOIN entries AS e ON e.id = v.entry_id
      WHERE v.id = $1 AND e.tenant = $2`,
    [versionId, tenant],
  )
  return !isPendingVersionStatus(rows.rows[0]?.status ?? null)
}

function enterWaiter(engine: Engine, auth: AuthContext, spaceId: string): ChangeWaiter | undefined {
  try {
    return engine.changeFeed.waiters.enter({ owner: waiterOwner(auth), topic: engine.changeFeed.topic(auth.tenant_id, spaceId) })
  } catch (error) {
    if (error instanceof EngineError && error.code === "too_many_waiters") return undefined
    throw error
  }
}

/**
 * Waits for the version to finish processing: published, nothing retrievable, or failed. The write is already
 * committed; this affects only `knowledge.state` in the receipt.
 *
 * Running out of slots is not a 429: that would tell the caller the write failed, and a retry would write another
 * version. The request simply does not wait and the response has no `Preference-Applied`. A timeout is the same; the
 * receipt reports the state at that moment. No transaction or connection is held while waiting, and the write slot was
 * released before the call.
 *
 * Returns whether it waited; `false` means no slot was available.
 */
export async function waitForVersionSettled(input: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly spaceId: string
  readonly versionId: string
  readonly seconds: number
  readonly signal?: AbortSignal
  /** `processed` only when processing events are enabled. */
  readonly target?: WaitTarget
}): Promise<boolean> {
  const { engine, auth, spaceId, versionId, seconds, signal } = input
  const processing = engine.changeFeed.processingEvents
  // With processing events disabled (waiting for searchable only) the original check is used; when enabled, the shared
  // check.
  const settled = (): Promise<boolean> => processing
    ? settledShared(engine, auth.tenant_id, [versionId], input.target ?? "searchable")
    : isSettled(engine, auth.tenant_id, versionId)
  if (seconds === 0 || await settled()) return true
  const deadline = performance.now() + seconds * 1_000
  const room = processing ? takeWaiterRoom(auth.tenant_id) : () => undefined
  if (room === undefined) return false
  const waiter = enterWaiter(engine, auth, spaceId)
  if (waiter === undefined) {
    room()
    return false
  }
  try {
    // Check again after registering: a notification that arrives between the read and the registration would be missed.
    let lastCheck = performance.now()
    while (!await settled()) {
      const remaining = deadline - performance.now()
      if (remaining <= 0 || signal?.aborted === true) return true
      await waiter.next(Math.min(remaining, WAITER_RECHECK_MS), signal)
      if (processing) await paceRecheck(lastCheck, deadline, signal)
      lastCheck = performance.now()
    }
    return true
  } finally {
    waiter.leave()
    room()
  }
}

/**
 * Recheck pacing. Every change notification of a Space wakes all requests waiting on it, so rechecks are bounded:
 * - a check for the same versions and target is read at most once per 250 ms and shared between requests
 *   (`settledShared`);
 * - each request waits at least 250 ms between checks (`paceRecheck`).
 * The check only decides whether to keep waiting and ignores caller visibility (`readSettlements`); the receipt handed
 * back is still read as the caller.
 */
export const MIN_RECHECK_MS = 250
const sharedChecks = new Map<string, { readonly at: number; readonly result: Promise<boolean> }>()

function settledShared(engine: Engine, tenant: string, versionIds: readonly string[], target: WaitTarget): Promise<boolean> {
  const key = JSON.stringify([tenant, target, [...new Set(versionIds)].sort()])
  const now = performance.now()
  const hit = sharedChecks.get(key)
  if (hit !== undefined && now - hit.at < MIN_RECHECK_MS) return hit.result
  const result = readSettlements(engine.db, tenant, versionIds).then((settled) => versionIds.every((id) => {
    // A version that cannot be read (deleted or no longer visible) counts as settled: waiting will not change it.
    const state = settled.get(id)
    return state === undefined || (target === "processed" ? state.terminal : state.searchable)
  }))
  sharedChecks.set(key, { at: now, result })
  const forget = (): void => {
    const timer = setTimeout(() => {
      if (sharedChecks.get(key)?.result === result) sharedChecks.delete(key)
    }, MIN_RECHECK_MS)
    timer.unref?.()
  }
  result.then(forget, forget)
  return result
}

/** Waits until `MIN_RECHECK_MS` has passed since the last check, bounded by the deadline and ended by an abort. */
async function paceRecheck(lastCheck: number, deadline: number, signal: AbortSignal | undefined): Promise<void> {
  const wait = Math.min(MIN_RECHECK_MS - (performance.now() - lastCheck), deadline - performance.now())
  if (wait <= 0 || signal?.aborted === true) return
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, wait)
    signal?.addEventListener("abort", done, { once: true })
  })
}

/**
 * Wait for a batch write, available only when processing events are enabled: one deadline and one waiter slot for the
 * whole batch (same Space). At the deadline the write-time receipt is returned with the `status` of each item at that
 * moment; it never fails. Returns whether it waited (`false` when no slot was available).
 */
export async function waitForVersionsSettled(input: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly spaceId: string
  readonly versionIds: readonly string[]
  readonly seconds: number
  readonly target: WaitTarget
  readonly signal?: AbortSignal
}): Promise<boolean> {
  const { engine, auth, spaceId, versionIds, seconds, signal } = input
  if (versionIds.length === 0) return true
  const settled = (): Promise<boolean> => settledShared(engine, auth.tenant_id, versionIds, input.target)
  if (seconds === 0 || await settled()) return true
  const room = takeWaiterRoom(auth.tenant_id)
  if (room === undefined) return false
  const waiter = enterWaiter(engine, auth, spaceId)
  if (waiter === undefined) {
    room()
    return false
  }
  const deadline = performance.now() + seconds * 1_000
  try {
    let lastCheck = performance.now()
    while (!await settled()) {
      const remaining = deadline - performance.now()
      if (remaining <= 0 || signal?.aborted === true) return true
      await waiter.next(Math.min(remaining, WAITER_RECHECK_MS), signal)
      await paceRecheck(lastCheck, deadline, signal)
      lastCheck = performance.now()
    }
    return true
  } finally {
    waiter.leave()
    room()
  }
}

/**
 * Value of `Preference-Applied`: `wait=N` when waiting for searchable, with `for=processed` appended when waiting for
 * processing to finish.
 */
export function preferenceApplied(seconds: number, target: WaitTarget): string {
  return target === "processed" ? `wait=${String(seconds)}; for=processed` : `wait=${String(seconds)}`
}

/**
 * Check the key again before handing over what was waited for. The write is already committed, so a revoked key gets
 * the pre-wait receipt, not an error.
 */
async function keyStillLive(engine: Engine, auth: AuthContext): Promise<boolean> {
  try {
    await recheckApiKey(engine.db, auth)
    return true
  } catch (error) {
    if (error instanceof AuthBoundaryError) return false
    throw error
  }
}

export type PreferWaitOutcome = {
  /**
   * The entry after waiting. `undefined` means use the pre-wait receipt: either no wait happened or the entry is no
   * longer visible.
   */
  readonly entry: DeveloperEntry | undefined
  readonly headers: Readonly<Record<string, string>>
}

const NOT_WAITED: PreferWaitOutcome = { entry: undefined, headers: {} }

/** The last step before writing the response; runs outside `withSpaceWriteSlot`. */
export async function applyPreferWait(input: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly spaceId: string
  readonly entryId: string
  readonly versionId: string
  readonly seconds: number | undefined
  readonly signal?: AbortSignal
  /** `for=` from `Prefer`. Treated as searchable when processing events are disabled. */
  readonly waitFor?: RequestedWaitTarget
}): Promise<PreferWaitOutcome> {
  const { engine, auth, entryId } = input
  // `for=memories` on a write that distils nothing by itself waits for the default target, within the default limit.
  const waitFor: WaitTarget = input.waitFor === undefined || input.waitFor === "memories" ? "searchable" : input.waitFor
  const seconds = input.seconds === undefined ? undefined : Math.min(input.seconds, MAX_PREFER_WAIT_SECONDS)
  const target: WaitTarget = engine.changeFeed.processingEvents ? waitFor : "searchable"
  if (seconds === undefined || !await waitForVersionSettled({ ...input, seconds, target })) return NOT_WAITED
  return {
    entry: await keyStillLive(engine, auth) ? await readDeveloperEntry(engine.db, auth, entryId) : undefined,
    headers: { "preference-applied": preferenceApplied(seconds, target) },
  }
}

export type PreferWaitMemories = {
  /** The memory state when the wait ended. Absent when the request did not wait. */
  readonly memory: MemoryProcessing | undefined
  readonly headers: Readonly<Record<string, string>>
}

/**
 * `Prefer: wait=N; for=memories` on a conversation ingest: holds the response until distillation of that version has
 * finished (`memory.state` left `pending`) or `N` seconds passed. The wait is a waiter on the Space's topic plus a
 * read per wake-up: no transaction, connection, or lock is held while waiting. `runDistill` wakes it when it commits.
 * When the waiter limits are used up the request does not wait and gets no `Preference-Applied`: the write is committed.
 */
export async function applyPreferWaitMemories(input: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly spaceId: string
  readonly entryId: string
  readonly versionId: string
  readonly seconds: number
  readonly signal?: AbortSignal
}): Promise<PreferWaitMemories> {
  const { engine, auth, spaceId, seconds, signal } = input
  const read = (): Promise<MemoryProcessing | undefined> => readMemoryProcessing(engine.db, distillAvailability(engine), {
    tenant: auth.tenant_id, entryId: input.entryId, versionId: input.versionId,
  })
  // A paused account stays `pending` until the pause ends: nothing to wait for within one request.
  const finished = (memory: MemoryProcessing | undefined): boolean => memory === undefined || memory.state !== "pending" || memory.reason !== undefined
  const applied = { "preference-applied": `wait=${String(seconds)}; for=memories` }
  let memory = await read()
  if (seconds === 0 || finished(memory)) return { memory, headers: applied }
  const room = takeWaiterRoom(auth.tenant_id)
  if (room === undefined) return { memory: undefined, headers: {} }
  const waiter = enterWaiter(engine, auth, spaceId)
  if (waiter === undefined) {
    room()
    return { memory: undefined, headers: {} }
  }
  const deadline = performance.now() + seconds * 1_000
  try {
    let lastCheck = performance.now()
    while (!finished(memory)) {
      const remaining = deadline - performance.now()
      if (remaining <= 0 || signal?.aborted === true) break
      await waiter.next(Math.min(remaining, WAITER_RECHECK_MS), signal)
      await paceRecheck(lastCheck, deadline, signal)
      lastCheck = performance.now()
      memory = await read()
    }
  } finally {
    waiter.leave()
    room()
  }
  return await keyStillLive(engine, auth) ? { memory, headers: applied } : { memory: undefined, headers: {} }
}

/** Waits without re-reading the entry, for endpoints whose receipt carries only `status`. */
export async function applyPreferWaitStatus(input: {
  readonly engine: Engine
  readonly auth: AuthContext
  readonly spaceId: string
  readonly versionIds: readonly string[]
  readonly wait: { readonly seconds: number; readonly waitFor: WaitTarget } | undefined
  readonly signal?: AbortSignal
}): Promise<Readonly<Record<string, string>>> {
  const { engine, auth, wait } = input
  if (wait === undefined || !engine.changeFeed.processingEvents) return {}
  const waited = await waitForVersionsSettled({
    engine, auth, spaceId: input.spaceId, versionIds: input.versionIds, seconds: wait.seconds, target: wait.waitFor,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  if (!waited || !await keyStillLive(engine, auth)) return {}
  return { "preference-applied": preferenceApplied(wait.seconds, wait.waitFor) }
}

