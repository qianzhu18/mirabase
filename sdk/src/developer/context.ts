import { MirabaseConfigError } from "./errors.js";
import type { DeveloperOperations } from "./generated/operations.js";
import type { HttpClient, RequestOptions } from "./http.js";

/** What every resource needs from the client. */
export interface ClientContext {
  readonly ops: DeveloperOperations;
  readonly http: HttpClient;
  /** The explicit Space, else the client's, else the account's default. */
  spaceId(override: string | undefined): Promise<string>;
  /** The Space this client is pinned to, by `mb.space(id)` or the `space` option. Never the default Space. */
  readonly pinnedSpace: string | undefined;
}

/**
 * The Space a call addresses. REST names this field `space_id`; the SDK calls it `space` and also accepts `spaceId`.
 * Passing both with different values is an error.
 */
export interface SpaceAlias {
  /** Defaults to the client's Space, then to the default Space. */
  readonly space?: string | undefined;
  /** Another spelling of `space`, as the REST field `space_id` names it. */
  readonly spaceId?: string | undefined;
}

export interface SpaceOption extends RequestOptions, SpaceAlias {}

/** The Space named by `space` or its alias `spaceId`; throws `conflicting_space` when the two differ. */
export function spaceOf(options: SpaceAlias | undefined): string | undefined {
  const space = options?.space;
  const alias = options?.spaceId;
  if (space !== undefined && alias !== undefined && space !== alias) {
    throw new MirabaseConfigError(
      "conflicting_space",
      '"space" and "spaceId" name different Spaces. Pass one of them.',
      "fix_request",
    );
  }
  return space ?? alias;
}

/**
 * The Space filter of a list call (`entries.list`, `memories.list`, `audit.events`). On a client pinned to a Space
 * (`mb.space(id)` or the `space` option) the list reads that Space only, like `search`, `context` and `answer`.
 */
export interface SpaceFilterOption extends SpaceAlias {
  /** `"all"` lists every Space the key can read, even on a pinned client. Wins over `space`. */
  readonly spaces?: "all" | undefined;
}

/**
 * The `space_id` a list call sends: `spaces: "all"` sends none, then the Space the call names, then the pinned Space.
 * An unpinned client sends none unless the call names one, so it lists every Space the key can read.
 */
export function spaceFilter(options: SpaceFilterOption | undefined, pinnedSpace: string | undefined): string | undefined {
  const spaces: unknown = options?.spaces;
  if (spaces === "all") return undefined;
  if (spaces !== undefined) {
    throw new MirabaseConfigError(
      "invalid_spaces",
      'A list call takes one Space in "space", or spaces: "all" for every Space the key can read.',
      "fix_request",
    );
  }
  return spaceOf(options) ?? pinnedSpace;
}

/** Keeps SDK-only fields out of the options handed to the transport. */
export function requestOptions(options: SpaceOption | undefined): RequestOptions {
  if (options === undefined) return {};
  const { space: _space, spaceId: _spaceId, ...rest } = options;
  return rest;
}

/** Drops undefined values, which `exactOptionalPropertyTypes` will not accept as absent. */
export function defined<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}
