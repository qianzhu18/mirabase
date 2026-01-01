// Compiled by `src/developer/exact-optional-options.test.ts` with `exactOptionalPropertyTypes: true`, the setting
// strict application code often turns on. Values read from the environment or from optional fields are
// `string | undefined`; the client and per-call options must take them as they are, without a spread to drop the key.
import type { SpaceOption } from "../../src/developer/context.js";
import {
  type ConversationAddOptions,
  Mirabase,
  type MirabaseOptions,
  type RequestOptions,
  type WriteWaitOptions,
} from "../../src/developer/index.js";

declare const maybeString: string | undefined;
declare const maybeNumber: number | undefined;
declare const maybeBoolean: boolean | undefined;
declare const maybeSignal: AbortSignal | undefined;

export const clientOptions: MirabaseOptions = {
  apiKey: maybeString,
  baseUrl: maybeString,
  space: maybeString,
  timeoutMs: maybeNumber,
  maxRetries: maybeNumber,
  maxRetryAfterMs: maybeNumber,
  fetch: undefined,
  sleep: undefined,
};

export const client = new Mirabase({ apiKey: process.env["MIRABASE_API_KEY"], space: process.env["MIRABASE_SPACE"] });

export const callOptions: SpaceOption = {
  space: maybeString,
  signal: maybeSignal,
  timeoutMs: maybeNumber,
  maxRetries: maybeNumber,
  headers: undefined,
  idempotencyKey: maybeString,
  repeatable: maybeBoolean,
};

export const requestOptions: RequestOptions = { signal: maybeSignal, idempotencyKey: maybeString };

// Review: the conversation batch and the `spaceFor` / `ensure` options take optional values as they are too.
export const conversationOptions: ConversationAddOptions = {
  sessionId: "chat-1",
  space: maybeString,
  title: maybeString,
  metadata: undefined,
  redactSecrets: maybeBoolean,
  memoryInstructions: maybeString,
  memoryExclude: maybeBoolean,
  waitSeconds: maybeNumber,
};
export const forUser = client.spaceFor("user-42", { name: maybeString, description: maybeString });
export const ensured = client.spaces.ensure("user-42", { name: maybeString, description: maybeString });

// `processing.wait` and `waitAll` take optional values as they are, and a receipt whose `version_id` is optional.
export const writeWaitOptions: WriteWaitOptions = {
  until: undefined,
  timeoutMs: maybeNumber,
  signal: maybeSignal,
  allowNoContent: maybeBoolean,
};
export const waited = client.processing.wait({ version_id: maybeString, status: undefined }, writeWaitOptions);
export const waitedAll = client.processing.waitAll(["ver_1", { version_id: "ver_2" }], writeWaitOptions);

// The options still type-check their values: a number is not a key.
// @ts-expect-error apiKey takes a string
export const wrongType: MirabaseOptions = { apiKey: 42 };
