import { MirabaseError } from "./errors.js";

export interface Page<T> {
  readonly data: readonly T[];
  readonly next_cursor?: string | undefined;
}

/** Iterating walks every page on demand; `for await` is the usual way to read a list. */
export class Paginator<T> implements AsyncIterable<T> {
  constructor(private readonly fetchPage: (cursor: string | undefined) => Promise<Page<T>>) {}

  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.fetchPage(cursor);
      yield page;
      cursor = page.next_cursor;
      // A cursor the list already gave would read the same pages again, forever.
      if (cursor !== undefined && seen.has(cursor)) throw repeatedCursor();
      if (cursor !== undefined) seen.add(cursor);
    } while (cursor !== undefined);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    for await (const page of this.pages()) yield* page.data;
  }

  /**
   * The first `count` items, fetching no more pages than that takes. A list method's own `limit` is the page
   * size, not a total: this is how to ask for a total.
   */
  take(count: number): Promise<T[]> {
    return this.toArray(Math.max(0, count));
  }

  /** Everything, or the first `limit` items. */
  async toArray(limit?: number): Promise<T[]> {
    const items: T[] = [];
    if (limit === 0) return items;
    for await (const item of this) {
      items.push(item);
      if (items.length === limit) break;
    }
    return items;
  }
}

function repeatedCursor(): MirabaseError {
  return new MirabaseError({
    status: 0,
    code: "pagination_cursor_repeated",
    message: "The list returned a next_cursor it had already returned; stopped instead of reading the same pages again.",
    retryable: false,
  });
}
