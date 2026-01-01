import { type ClientContext, type SpaceOption, spaceOf } from "./context.js";
import { defined, requestOptions } from "./context.js";
import { MirabaseError } from "./errors.js";
import type { BranchChange, BranchChangeFeed, Change, ChangeFeed, SpaceActivity } from "./generated/operations.js";
import { backoffMs } from "./http.js";

const LONG_POLL_SECONDS = 30;
/** The service holds the request for the whole wait, so the client's clock must run longer. */
const LONG_POLL_MARGIN_MS = 15_000;
const MAX_RECONNECT_ATTEMPT = 6;

export interface ChangesWatchOptions extends SpaceOption {
  /** Resume from here. Omit to start from now; start from `mb.tree.snapshot` for a full sync. */
  readonly cursor?: string;
  /** Long-poll seconds, at most 30. */
  readonly waitSeconds?: number;
  /** A branch's view of changes. Takes that branch's cursors, from `mb.tree.snapshot` with the same `branch`. */
  readonly branch?: string;
}

/** An unbroken stream of changes; `cursor` is where to resume in another process. */
export interface ChangeStream<T = Change> extends AsyncIterableIterator<T> {
  /**
   * The last position fully delivered. It moves when a page ends, so a resume may repeat events from
   * the unfinished page: apply them by `entry_id`, or skip a `seq` already seen. On a branch `seq` is per
   * `source`, and `source: "branch"` events are compacted, so treat them as paths to re-read.
   */
  readonly cursor: string | undefined;
}

/** A dropped connection, a 5xx or a 429 only delays the stream. What a retry cannot fix ends it. */
function shouldReconnect(error: unknown): boolean {
  if (!(error instanceof MirabaseError)) return false;
  if (error.retryable === false) return false;
  return error.status === 0 || error.status === 429 || error.status >= 500;
}

export class ChangesResource {
  constructor(private readonly context: ClientContext) {}

  /** One page of the feed. An expired cursor is 410 `cursor_expired`: resync from `mb.tree`. */
  async list(
    options: ChangesWatchOptions & { readonly limit?: number; readonly branch: string },
  ): Promise<BranchChangeFeed>;
  async list(options?: ChangesWatchOptions & { readonly limit?: number }): Promise<ChangeFeed>;
  async list(
    options?: ChangesWatchOptions & { readonly limit?: number },
  ): Promise<ChangeFeed | BranchChangeFeed> {
    const space_id = await this.context.spaceId(spaceOf(options));
    const { cursor, waitSeconds, limit, branch, ...rest } = options ?? {};
    return this.context.ops.changesList(
      { pathParams: { space_id }, query: defined({ cursor, wait: waitSeconds, limit, branch }) },
      requestOptions(rest),
    );
  }

  /**
   * Who changed what lately: the feed of the last `days` (7 by default, at most 30), summed up per
   * principal and per Entry. Read it before planning work in a Space others also write to.
   */
  async activity(options?: SpaceOption & { readonly days?: number }): Promise<SpaceActivity> {
    const space_id = await this.context.spaceId(spaceOf(options));
    const { days, ...rest } = options ?? {};
    return this.context.ops.changesActivity({ pathParams: { space_id }, query: defined({ days }) }, requestOptions(rest));
  }

  /**
   * Follows the feed until `signal` aborts or the loop breaks, reconnecting from the last cursor after
   * any failure a retry can fix. Throws on an expired cursor (410) or lost access (401, 403).
   *
   * @example
   * for await (const change of mb.changes.watch()) console.log(change.op, change.path);
   */
  watch(options: ChangesWatchOptions & { readonly branch: string }): ChangeStream<BranchChange>;
  watch(options?: ChangesWatchOptions): ChangeStream;
  watch(options?: ChangesWatchOptions): ChangeStream<Change | BranchChange> {
    let cursor = options?.cursor;
    const iterator = this.follow(options, () => cursor, (next) => {
      cursor = next;
    });
    return Object.defineProperty(iterator, "cursor", { get: () => cursor }) as unknown as ChangeStream<
      Change | BranchChange
    >;
  }

  private async *follow(
    options: ChangesWatchOptions | undefined,
    position: () => string | undefined,
    advance: (cursor: string) => void,
  ): AsyncGenerator<Change | BranchChange, void, undefined> {
    const space = await this.context.spaceId(spaceOf(options));
    const wait = options?.waitSeconds ?? LONG_POLL_SECONDS;
    let failures = 0;
    // Branch event seq numbers run per source; one shared watermark would drop events of the other source.
    const lastSeq = new Map<string, number>();
    const stopped = () => options?.signal?.aborted === true;
    while (!stopped()) {
      const { cursor: _start, waitSeconds: _wait, ...rest } = options ?? {};
      const start = position();
      let page: ChangeFeed | BranchChangeFeed;
      try {
        page = await this.list({
          ...(rest as Omit<ChangesWatchOptions, "branch"> & { readonly branch: string }),
          ...defined({ cursor: start }),
          space,
          waitSeconds: wait,
          maxRetries: 0,
          timeoutMs: wait * 1000 + LONG_POLL_MARGIN_MS,
        });
        failures = 0;
      } catch (error) {
        if (stopped()) return;
        if (!shouldReconnect(error)) throw error;
        const retryAfter = error instanceof MirabaseError ? error.retryAfterSeconds : undefined;
        const delay = retryAfter === undefined ? backoffMs(Math.min(failures, MAX_RECONNECT_ATTEMPT)) : retryAfter * 1000;
        failures += 1;
        await this.context.http.wait(delay, options?.signal).catch(() => undefined);
        continue;
      }
      for (const change of page.data) {
        const source = "source" in change ? change.source : "main";
        if (change.seq <= (lastSeq.get(source) ?? -1)) continue;
        lastSeq.set(source, change.seq);
        yield change;
      }
      advance(page.cursor);
    }
  }
}
