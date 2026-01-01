import type { ClientContext } from "./context.js";
import {
  MirabaseConfigError,
  MirabaseConnectionError,
  MirabaseError,
  MirabaseNotFoundError,
  ProcessingError,
  ProcessingTimeout,
} from "./errors.js";
import type { WriteStatus, WriteStatusNotFound, WriteStatusResult } from "./generated/operations.js";
import type { RequestOptions } from "./http.js";

/**
 * What `wait` and `waitAll` accept: a version id, or any write receipt that carries `version_id` and, when the
 * service included it, `status` (`files.write`, `files.batch` items' `write`, `entries.ingest`, `conversations.add`,
 * `entries.reprocess`, `uploads/{id}/complete`).
 */
export type ProcessingTarget =
  | string
  | { readonly version_id?: string | undefined; readonly status?: WriteStatus | undefined };

export interface WriteWaitOptions {
  /**
   * `processed` (the default): every step after indexing has ended. `searchable`: search finds the version.
   */
  readonly until?: "searchable" | "processed" | undefined;
  /** Give up after this long and throw `ProcessingTimeout`. Default two minutes. */
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Return a `no_content` version (nothing to index, such as an empty file) instead of throwing. */
  readonly allowNoContent?: boolean | undefined;
}

/** Replaceable so tests neither wait nor depend on chance. Milliseconds throughout. */
export interface ProcessingTiming {
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly now: () => number;
  /** A number in [0, 1), as `Math.random` returns. */
  readonly random: () => number;
}

/** Delay before each poll, in order; the last repeats. Each is jittered by up to 20 % either way. */
export const PROCESSING_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 4000, 5000];
const JITTER = 0.2;
const BATCH_LIMIT = 100;
const DEFAULT_TIMEOUT_MS = 120_000;

/** The delay before poll number `step` (0 first): the schedule's step, times a factor in [0.8, 1.2). */
export function processingBackoffMs(step: number, random: () => number): number {
  const base = PROCESSING_BACKOFF_MS[Math.min(step, PROCESSING_BACKOFF_MS.length - 1)] ?? 5000;
  return base * (1 - JITTER + 2 * JITTER * random());
}

type Verdict = "done" | "pending" | "error";

function judge(status: WriteStatus, until: "searchable" | "processed", allowNoContent: boolean): Verdict {
  // A string, so a state this SDK does not know yet still reaches the last line.
  const state: string = status.state;
  if (state === "processed") return "done";
  if (state === "no_content") return allowNoContent ? "done" : "error";
  if (state === "failed" || state === "discarded" || state === "superseded") return "error";
  if (until === "searchable" && (state === "searchable" || status.searchable)) return "done";
  if (state === "accepted" || state === "searchable") return "pending";
  // Unknown state: the service's `terminal` says whether waiting can still help.
  return status.terminal ? "error" : "pending";
}

function isTransient(error: unknown): error is MirabaseError {
  if (error instanceof MirabaseConnectionError) return true;
  return error instanceof MirabaseError && (error.status === 429 || error.status >= 500);
}

/** A status always has `state`; the batch's stand-in for an invisible version never does. */
function isNotFound(result: WriteStatusResult): result is WriteStatusNotFound {
  return !("state" in result);
}

function notFound(versionId: string): MirabaseNotFoundError {
  return new MirabaseNotFoundError({
    status: 404,
    code: "not_found",
    message: `Version ${versionId} does not exist or you cannot see it`,
    retryable: false,
    type: "not_found",
    operation: "Versions_batchStatus",
  });
}

function versionIdOf(target: ProcessingTarget): string {
  const id = typeof target === "string" ? target : target.version_id;
  if (typeof id !== "string" || id === "") {
    throw new MirabaseConfigError(
      "missing_version_id",
      "Pass a version id or a write receipt that has version_id.",
      "fix_request",
    );
  }
  return id;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
  return out;
}

/**
 * The processing status of what a write produced: `mb.processing.status`, `batchStatus`, and `wait` / `waitAll`,
 * which poll until a version is searchable or processed.
 */
export class ProcessingResource {
  private readonly timing: ProcessingTiming;

  /** @param timing Internal: tests replace the clock, the sleep and the source of jitter. */
  constructor(
    private readonly context: ClientContext,
    timing: Partial<ProcessingTiming> = {},
  ) {
    this.timing = {
      sleep: timing.sleep ?? ((ms, signal) => context.http.wait(ms, signal)),
      now: timing.now ?? Date.now,
      random: timing.random ?? Math.random,
    };
  }

  /** The processing status of one version. A version that does not exist or that you cannot see throws `MirabaseNotFoundError`. */
  status(versionId: string, options?: RequestOptions): Promise<WriteStatus> {
    return this.context.ops.versionsStatus({ pathParams: { version_id: versionId } }, options);
  }

  /**
   * The processing status of many versions, one result per id in the order given. Sent 100 ids a request. A version
   * that does not exist or that you cannot see is `{ version_id, error: { code: "not_found" } }`, not an error.
   */
  async batchStatus(versionIds: readonly string[], options?: RequestOptions): Promise<WriteStatusResult[]> {
    const results: WriteStatusResult[] = [];
    for (const group of chunks(versionIds, BATCH_LIMIT)) {
      const response = await this.context.ops.versionsBatchStatus(
        { body: { version_ids: group } },
        { ...options, repeatable: true },
      );
      results.push(...response.data);
    }
    return results;
  }

  /**
   * Waits until the write's version is processed (or searchable, with `until: "searchable"`) and returns its status.
   * A receipt whose `status` already says so returns at once, without a request. Otherwise this polls
   * `GET /v2/versions/{version_id}/status` after 0.5, 1, 2 and 4 seconds, then every 5 seconds, each jittered by
   * 20 %; a 429 or 503 waits its `Retry-After` instead, and other 5xx or network failures wait the next step.
   *
   * Throws `ProcessingError` when the version ends `failed`, `discarded` or `superseded`, or `no_content` unless
   * `allowNoContent` is set; `MirabaseNotFoundError` when the version does not exist or you cannot see it;
   * `ProcessingTimeout`, with the last status read, when `timeoutMs` runs out (processing continues). Aborting
   * `signal` rejects with its reason.
   */
  async wait(write: ProcessingTarget, options: WriteWaitOptions = {}): Promise<WriteStatus> {
    const [status] = await this.settle([write], options, "Versions_status", async (ids, record) => {
      const [versionId = ""] = ids;
      record(await this.status(versionId, { maxRetries: 0, ...withSignal(options.signal) }));
    });
    if (status === undefined) throw new Error("unreachable: settle returns one status per write");
    return status;
  }

  /**
   * `wait` for many writes at once, returning their statuses in the order given. Polls
   * `POST /v2/versions/batch-status` with the versions still pending, 100 a request, on the same schedule as `wait`.
   * Throws as soon as any version fails (`ProcessingError`, with `statuses` holding what is known of every write) or
   * is not found (`MirabaseNotFoundError`); `ProcessingTimeout` names the first write still pending.
   */
  waitAll(writes: readonly ProcessingTarget[], options: WriteWaitOptions = {}): Promise<WriteStatus[]> {
    return this.settle(writes, options, "Versions_batchStatus", async (ids, record) => {
      for (const group of chunks(ids, BATCH_LIMIT)) {
        const response = await this.context.ops.versionsBatchStatus(
          { body: { version_ids: group } },
          { maxRetries: 0, repeatable: true, ...withSignal(options.signal) },
        );
        for (const result of response.data) {
          if (isNotFound(result)) throw notFound(result.version_id);
          record(result);
        }
      }
    });
  }

  private async settle(
    writes: readonly ProcessingTarget[],
    options: WriteWaitOptions,
    operation: string,
    read: (versionIds: string[], record: (status: WriteStatus) => void) => Promise<void>,
  ): Promise<WriteStatus[]> {
    const { sleep, now, random } = this.timing;
    const until = options.until ?? "processed";
    const allowNoContent = options.allowNoContent === true;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signal = options.signal;
    const ids = writes.map(versionIdOf);
    const many = operation === "Versions_batchStatus";
    const latest = new Map<string, WriteStatus>();
    writes.forEach((write, index) => {
      const status = typeof write === "string" ? undefined : write.status;
      const id = ids[index] ?? "";
      if (status !== undefined && status.version_id === id) latest.set(id, status);
    });
    const known = () => ids.map((id) => latest.get(id));
    const record = (status: WriteStatus) => {
      latest.set(status.version_id, status);
    };

    signal?.throwIfAborted();
    const deadline = now() + timeoutMs;
    let step = 0;
    let retryAfterMs: number | undefined;
    let polled = false;
    for (;;) {
      const pending: string[] = [];
      for (const id of new Set(ids)) {
        const status = latest.get(id);
        if (status === undefined) {
          pending.push(id);
          continue;
        }
        const verdict = judge(status, until, allowNoContent);
        if (verdict === "error") throw new ProcessingError(status, many ? known() : undefined, operation);
        if (verdict === "pending") pending.push(id);
      }
      if (pending.length === 0) return settled(ids, latest);

      // Poll at once only when there is a version nothing is known of yet; a receipt's status was read just now.
      if (polled || pending.every((id) => latest.has(id))) {
        const remaining = deadline - now();
        if (remaining <= 0) {
          const first = pending[0] ?? "";
          const last = latest.get(first);
          throw new ProcessingTimeout({
            message:
              pending.length === 1
                ? `Version ${first} is still ${last?.state ?? "pending"} after ${String(timeoutMs)} ms`
                : `${String(pending.length)} versions are still processing after ${String(timeoutMs)} ms`,
            versionId: first,
            lastStatus: last,
            statuses: many ? known() : undefined,
            operation,
          });
        }
        const delay = retryAfterMs ?? processingBackoffMs(step, random);
        step += 1;
        retryAfterMs = undefined;
        await sleep(Math.min(delay, remaining), signal);
      }
      polled = true;
      try {
        await read(pending, record);
      } catch (error) {
        if (signal?.aborted || !isTransient(error)) throw error;
        const seconds = error.status === 429 || error.status === 503 ? error.retryAfterSeconds : undefined;
        retryAfterMs = seconds === undefined ? undefined : seconds * 1000;
      }
    }
  }
}

function settled(ids: readonly string[], latest: ReadonlyMap<string, WriteStatus>): WriteStatus[] {
  return ids.map((id) => {
    const status = latest.get(id);
    if (status === undefined) throw new Error(`unreachable: no status for settled version ${id}`);
    return status;
  });
}

function withSignal(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  return signal === undefined ? {} : { signal };
}
