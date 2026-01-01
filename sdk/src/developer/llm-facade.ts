// The three things the wrapper does with vendor SDK objects: a shell that replaces a few properties, a tap on streams,
// and the awaitable returned by `create()`. No vendor package is imported; everything is recognized by shape.
import { type Fields, isObject } from "./llm-providers.js";

/**
 * A proxy `get` must not return a different value for a non-writable, non-configurable own property, or the engine
 * throws TypeError.
 */
function fixed(target: object, key: PropertyKey): boolean {
  const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
  return descriptor !== undefined && descriptor.configurable === false && descriptor.writable === false;
}

/**
 * A shell around the original object: keys in `replaced` are substituted, everything else passes through. Methods are
 * bound back to the original object: both vendors' clients use `#private` fields, which throw TypeError when `this` is
 * the proxy.
 */
export function facade<T extends object>(target: T, replaced: ReadonlyMap<PropertyKey, unknown>): T {
  const bound = new Map<PropertyKey, { from: unknown; to: unknown }>();
  return new Proxy(target, {
    get(inner, key) {
      if (replaced.has(key) && !fixed(inner, key)) return replaced.get(key);
      const value: unknown = Reflect.get(inner, key, inner);
      // `constructor` is not bound: a bound class loses its static members and its name becomes "bound X".
      if (typeof value !== "function" || key === "constructor" || fixed(inner, key)) return value;
      // The same method always yields the same binding, so `client.x === client.x` still holds.
      const kept = bound.get(key);
      if (kept !== undefined && kept.from === value) return kept.to;
      const to: unknown = value.bind(inner);
      bound.set(key, { from: value, to });
      return to;
    },
    has(inner, key) {
      return replaced.has(key) || Reflect.has(inner, key);
    },
  });
}

/**
 * Both vendors' streams carry the `controller` used for the request; it is aborted after the caller aborts
 * (`controller.abort()` or its own `signal`).
 */
function aborted(stream: Fields): boolean {
  const controller = stream.controller;
  const signal = isObject(controller) ? controller.signal : undefined;
  return isObject(signal) && signal.aborted === true;
}

/**
 * Taps a vendor SDK stream: passes every event through unchanged, accumulates the text and hands it to `done` when the
 * stream completes normally.
 *
 * Nothing is handed over on an early stop: `break` (the iterator's `return`), an error midway, or a caller abort. Abort
 * is detected separately because both vendors' streams end quietly after it, just like a normal completion.
 */
export function observeStream(
  stream: AsyncIterable<unknown> & Fields,
  deltas: () => (event: unknown) => string,
  done: (text: string) => void,
  failed: (error: unknown) => void,
): unknown {
  const observed = (inner: AsyncIterator<unknown>): AsyncIterableIterator<unknown> => {
    const read = deltas();
    let text = "";
    // After an early stop, an unreadable event, or one delivery, nothing more is stored.
    let open = true;
    const outer: AsyncIterableIterator<unknown> = {
      async next(...args: [] | [undefined]) {
        const result = await inner.next(...args);
        if (!open) return result;
        if (result.done === true) {
          open = false;
          if (!aborted(stream)) done(text);
          return result;
        }
        try {
          text += read(result.value);
        } catch (error) {
          open = false;
          failed(error);
        }
        return result;
      },
      [Symbol.asyncIterator]() {
        return outer;
      },
    };
    const stop = inner.return;
    if (stop !== undefined) {
      outer.return = (value?: unknown) => {
        open = false;
        return stop.call(inner, value);
      };
    }
    const raise = inner.throw;
    if (raise !== undefined) {
      outer.throw = (error?: unknown) => {
        open = false;
        return raise.call(inner, error);
      };
    }
    return outer;
  };

  // Both vendors' `Stream` keep the event source in the own property `iterator`; `for await`, `tee()` and
  // `toReadableStream()` all read from it. Replacing it in place taps all three paths and returns the original object,
  // so `instanceof Stream`, private fields and `controller` are unchanged. A proxy cannot do this: `tee()` and
  // `toReadableStream()` are bound to the original object and read the event source directly, bypassing the proxy.
  const source = Reflect.getOwnPropertyDescriptor(stream, "iterator");
  if (source !== undefined && typeof source.value === "function" && source.writable === true) {
    const original: unknown = source.value;
    stream.iterator = () => {
      const inner: unknown = Reflect.apply(original as (...args: unknown[]) => unknown, stream, []);
      return isIterator(inner) ? observed(inner) : inner;
    };
    return stream;
  }
  // Other async iterables (custom clients with a compatible interface): only the iteration entry point can be replaced.
  return facade(stream, new Map<PropertyKey, unknown>([[Symbol.asyncIterator, () => observed(stream[Symbol.asyncIterator]())]]));
}

function isIterator(value: unknown): value is AsyncIterator<unknown> {
  return isObject(value) && typeof value.next === "function";
}

export function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> & Fields {
  return isObject(value) && typeof value[Symbol.asyncIterator] === "function";
}

function callHelper(call: unknown, name: "withResponse" | "asResponse"): unknown {
  const helper: unknown = isObject(call) ? call[name] : undefined;
  if (typeof helper !== "function") throw new TypeError(`The wrapped client's create() result has no ${name}().`);
  return Reflect.apply(helper, call, []);
}

/**
 * What the wrapped `create` returns. The vendor SDKs do not return a plain Promise: theirs has `withResponse()` and
 * `asResponse()` and reads the response body only when someone calls `then`. This class does the same: the request is
 * sent after the context is fetched and reading the response is deferred until awaited; otherwise `asResponse()` would
 * get a response that was already consumed.
 */
export class MemoryCall implements Promise<unknown> {
  readonly [Symbol.toStringTag] = "Promise";
  private outcome: Promise<unknown> | undefined;

  constructor(
    // The vendor's object is boxed: placed directly in a Promise it would be flattened to its result and the two
    // methods would be lost.
    private readonly started: Promise<{ readonly call: unknown }>,
    private readonly finish: (response: unknown) => unknown,
  ) {}

  private settled(): Promise<unknown> {
    this.outcome ??= this.started.then(({ call }) => call).then(this.finish);
    return this.outcome;
  }

  then<A = unknown, B = never>(
    onfulfilled?: ((value: unknown) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.settled().then(onfulfilled, onrejected);
  }

  catch<B = never>(onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<unknown> {
    return this.settled().catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<unknown> {
    return this.settled().finally(onfinally);
  }

  /** The provider's `{ data, response, ... }`, with `data` handled exactly as when the call is awaited. */
  withResponse(): Promise<unknown> {
    return this.started
      .then(({ call }) => callHelper(call, "withResponse"))
      .then((result) => (isObject(result) && "data" in result ? { ...result, data: this.finish(result.data) } : result));
  }

  /** The provider's raw response, unread. Nothing is stored from it. */
  asResponse(): Promise<unknown> {
    return this.started.then(({ call }) => callHelper(call, "asResponse"));
  }
}
