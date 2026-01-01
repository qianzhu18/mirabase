import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { apiError, FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import {
  type IngestReceipt,
  type MemoryBackend,
  type MemoryOptions,
  type MemoryStage,
  Mirabase,
  MirabaseConfigError,
  MirabaseError,
  withMirabase,
  wrapAnthropic,
  wrapOpenAI,
} from "./index.js";
import { lastCodePoints, withoutCitationMarks } from "./llm-providers.js";

// The real `openai` and `@anthropic-ai/sdk` are not dependencies of this repository: `SdkStream` imitates the `Stream`
// of both SDKs (event source in the own property `iterator`, private fields in the class, quiet end after abort).

const CONTEXT = "/v2/retrieval/context";
const INGEST = "/v2/spaces/spc_default/ingest";
const RENDERED = "Context retrieved from Mirabase. Cite a source by its id in brackets, such as [c1].\n\n## Sources\n\n[c1] /plan.md (knowledge)\nWe ship on Friday.\n";
const receipt: IngestReceipt = { entry_id: "ent_1", version_id: "ver_1", job_id: "job_1", knowledge: { state: "searchable" } };
const pack = {
  pack_id: "pack_1",
  items: [{ citation_id: "c1", entry_id: "ent_9", text: "We ship on Friday.", source: "knowledge", title: "plan" }],
  route: { purpose: "general", tier: "standard", rules_fired: [] },
  tokens_used: 20,
  budget_tokens: 4000,
  tokenizer: "cl100k_base",
  omitted: {},
  scope_used: {},
  partial: false,
  rendered: { text: RENDERED, tokens: 12 },
};

type Params = Record<string, unknown>;
type Stored = { session_id: string; messages: { role: string; content: string }[] };

let server: FakeDeveloperServer;
let errors: { error: unknown; stage: MemoryStage }[];

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
  server.withDefaultSpace().route("POST", CONTEXT, { json: pack }).route("POST", INGEST, { status: 202, json: receipt });
  errors = [];
});

afterEach(async () => {
  await server.stop();
  vi.restoreAllMocks();
});

const mirabase = (space?: string) =>
  new Mirabase({ apiKey: "mb_live_test", baseUrl: server.url, sleep: async () => {}, ...(space === undefined ? {} : { space }) });

function memory(options: Partial<MemoryOptions> = {}): MemoryOptions {
  return { mirabase: mirabase(), sessionId: "sess-1", onError: (error, stage) => errors.push({ error, stage }), ...options };
}

const sent = (path: string) => server.to("POST", path).map((request) => JSON.parse(request.body.toString()) as Params);
const stored = (path = INGEST) => sent(path) as unknown as Stored[];
const lines = (batch: Stored | undefined) => (batch?.messages ?? []).map(({ role, content }) => `${role}: ${content}`);
const codes = () => errors.map(({ error, stage }) => `${stage}:${(error as MirabaseError).code}`);
const ask = (text = "When do we ship?") => ({ role: "user", content: text });
const chatReply = (content: string | null) => ({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] });
const chunk = (content: string) => ({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });

class SdkStream implements AsyncIterable<unknown> {
  #consumed = false;
  iterator: () => AsyncIterator<unknown>;
  readonly controller = new AbortController();

  constructor(events: readonly unknown[]) {
    const controller = this.controller;
    this.iterator = async function* () {
      for (const event of events) {
        if (controller.signal.aborted) return;
        yield event;
      }
    };
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return this.iterator();
  }

  /** Reads the way `toReadableStream()` and `tee()` do: from `this.iterator()`, touching a private field. */
  async drain(): Promise<unknown[]> {
    if (this.#consumed) throw new Error("consumed");
    this.#consumed = true;
    const seen: unknown[] = [];
    const source = this.iterator();
    for (let step = await source.next(); step.done !== true; step = await source.next()) seen.push(step.value);
    return seen;
  }
}

function fakeOpenAI(respond: (params: Params) => unknown = () => chatReply("Friday [c1].")) {
  const calls: Params[] = [];
  const build = (label: string): Record<string, unknown> & { chat: { completions: { create: (params: Params) => Promise<unknown>; parse: (params: Params) => Promise<unknown> } } } => {
    const completions = {
      async create(params: Params): Promise<unknown> {
        calls.push(params);
        return respond(params);
      },
      // A real client's helper methods call create on the original client, bypassing the wrapper.
      parse: (params: Params): Promise<unknown> => completions.create(params),
    };
    return {
      label,
      chat: { completions },
      responses: { create: async (_params: Params) => ({ output_text: "Friday." }) },
      withOptions: (options: { label: string }) => build(options.label),
    };
  };
  return { client: build("base"), calls };
}

describe("streams from the real SDKs", () => {
  const events = [chunk("Fri"), chunk("day [c1]."), { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }];

  test("the caller gets the provider's own stream object, and reading it through its own methods is observed", async () => {
    const source = new SdkStream(events);
    const openai = wrapOpenAI(fakeOpenAI(() => source).client, memory());
    const stream = await openai.chat.completions.create({ model: "m", stream: true, messages: [ask()] });
    expect(stream).toBe(source);
    expect(await source.drain()).toEqual(events);
    await openai.mirabase.flush();
    expect(lines(stored()[0])).toEqual(["user: When do we ship?", "assistant: Friday."]);
  });

  test("an aborted stream ends quietly and stores nothing, like a break", async () => {
    const source = new SdkStream(events);
    const openai = wrapOpenAI(fakeOpenAI(() => source).client, memory());
    const stream = (await openai.chat.completions.create({ model: "m", stream: true, messages: [ask()] })) as SdkStream;
    let seen = 0;
    for await (const _event of stream) {
      seen += 1;
      stream.controller.abort();
    }
    await openai.mirabase.flush();
    expect(seen).toBe(1);
    expect(stored()).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe("where context is read from", () => {
  test("a client pinned to a Space reads and stores there, never across the key's other Spaces", async () => {
    server.route("POST", "/v2/spaces/spc_alice/ingest", { status: 202, json: receipt });
    const openai = wrapOpenAI(fakeOpenAI().client, memory({ mirabase: mirabase("spc_alice") }));
    await openai.chat.completions.create({ model: "m", messages: [ask()] });
    await openai.mirabase.flush();
    expect(sent(CONTEXT)[0]?.space_ids).toEqual(["spc_alice"]);
    expect(stored("/v2/spaces/spc_alice/ingest")).toHaveLength(1);
  });

  test("recallSpaces widens reading without moving where turns are stored", async () => {
    const openai = wrapOpenAI(fakeOpenAI().client, memory({ recallSpaces: ["spc_default", "spc_shared"] }));
    const params = { model: "m", messages: [ask()] };
    await openai.chat.completions.create(params);
    await openai.chat.completions.create(withMirabase(params, { recallSpaces: "all" }));
    await openai.mirabase.flush();
    expect(sent(CONTEXT)[0]?.space_ids).toEqual(["spc_default", "spc_shared"]);
    expect("space_ids" in (sent(CONTEXT)[1] ?? {})).toBe(false);
    expect(stored()).toHaveLength(2);
  });

  test("recallSpaces \"all\" on a pinned client still reads every Space", async () => {
    server.route("POST", "/v2/spaces/spc_alice/ingest", { status: 202, json: receipt });
    const openai = wrapOpenAI(fakeOpenAI().client, memory({ mirabase: mirabase("spc_alice"), recallSpaces: "all" }));
    await openai.chat.completions.create({ model: "m", messages: [ask()] });
    await openai.mirabase.flush();
    expect("space_ids" in (sent(CONTEXT)[0] ?? {})).toBe(false);
    expect(stored("/v2/spaces/spc_alice/ingest")).toHaveLength(1);
  });

  test("a key that sees more than 200 Spaces is not asked to search them all", async () => {
    // The server answers 422 to a request without space_ids; the wrapper always names Spaces by default, so that path
    // is never reached.
    server.route("POST", CONTEXT, (request) =>
      "space_ids" in (JSON.parse(request.body.toString()) as Params) ? { json: pack } : apiError(422, "validation_error", { retryable: false }),
    );
    const { client, calls } = fakeOpenAI();
    await wrapOpenAI(client, memory({ retain: false })).chat.completions.create({ model: "m", messages: [ask()] });
    expect(errors).toEqual([]);
    expect((calls[0]?.messages as unknown[]).length).toBe(2);
  });
});

describe("per-call overrides survive a spread", () => {
  test("{ ...withMirabase(params, call), stream } still carries the session, and the provider never sees it", async () => {
    const { client, calls } = fakeOpenAI();
    const openai = wrapOpenAI(client, memory({ recall: false }));
    const carried = withMirabase({ model: "m", messages: [ask()] }, { sessionId: "sess-other" });
    await openai.chat.completions.create({ ...carried, temperature: 0 });
    await openai.mirabase.flush();
    expect(stored()[0]?.session_id).toBe("sess-other");
    expect(Reflect.ownKeys(calls[0] ?? {})).toEqual(["model", "messages", "temperature"]);
    expect(JSON.stringify(carried)).toBe(JSON.stringify({ model: "m", messages: [ask()] }));
  });
});

describe("a tool loop keeps one prompt prefix", () => {
  const loop = [ask(), { role: "assistant", content: null, tool_calls: [] }, { role: "tool", tool_call_id: "call_1", content: "ok" }];

  test("a failed context read is not retried by the turn's later calls", async () => {
    server.queue("POST", CONTEXT, apiError(422, "validation_error", { retryable: false }));
    const { client, calls } = fakeOpenAI();
    const openai = wrapOpenAI(client, memory({ retain: false }));
    await openai.chat.completions.create({ model: "m", messages: [ask()] });
    await openai.chat.completions.create({ model: "m", messages: loop });
    // The first call had no context, so the second has none either: adding it midway would break the vendor's cached
    // prompt prefix.
    expect(sent(CONTEXT)).toHaveLength(1);
    expect(calls.map((params) => (params.messages as unknown[]).length)).toEqual([1, 3]);
    expect(codes()).toEqual(["recall:validation_error"]);
    await openai.chat.completions.create({ model: "m", messages: [...loop, { role: "assistant", content: "Friday." }, ask("And then?")] });
    expect(sent(CONTEXT)).toHaveLength(2);
  });

  test("after three failed reads in a row, reading is paused instead of delaying every call", async () => {
    let reads = 0;
    const backend: MemoryBackend = {
      spaceId: async () => "spc_default",
      context: async () => {
        reads += 1;
        throw new MirabaseError({ status: 503, code: "unavailable", message: "down", retryable: true });
      },
      entries: { ingest: async () => receipt },
    };
    const openai = wrapOpenAI(fakeOpenAI().client, memory({ mirabase: backend, retain: false }));
    for (const text of ["one", "two", "three", "four", "five"]) await openai.chat.completions.create({ model: "m", messages: [ask(text)] });
    expect(reads).toBe(3);
    expect(codes()).toEqual(["recall:unavailable", "recall:unavailable", "recall:unavailable", "recall:recall_paused"]);
  });

  test("two turns in a row with the same words are two turns: the second one's user message is stored", async () => {
    const replies = [chatReply("Sure."), chatReply(null), chatReply("Done.")];
    const openai = wrapOpenAI(fakeOpenAI(() => replies.shift()).client, memory({ recall: false }));
    const first = [ask("ok")];
    await openai.chat.completions.create({ model: "m", messages: first });
    const second = [...first, { role: "assistant", content: "Sure." }, ask("ok")];
    await openai.chat.completions.create({ model: "m", messages: second });
    await openai.chat.completions.create({ model: "m", messages: [...second, { role: "assistant", content: null }, { role: "tool", content: "x" }] });
    await openai.mirabase.flush();
    expect(stored().map(lines)).toEqual([["user: ok", "assistant: Sure."], ["user: ok", "assistant: Done."]]);
  });
});

describe("citation marks", () => {
  test("the caller's reply keeps them; the stored copy drops the pack's own", async () => {
    const openai = wrapOpenAI(fakeOpenAI(() => chatReply("Friday [c1], see row[c1] and [c7].")).client, memory());
    const reply = await openai.chat.completions.create({ model: "m", messages: [ask()] });
    await openai.mirabase.flush();
    expect(reply).toEqual(chatReply("Friday [c1], see row[c1] and [c7]."));
    // `[c7]` is not in this pack and `row[c1]` is code: neither is a citation mark of the pack.
    expect(lines(stored()[0])[1]).toBe("assistant: Friday, see row[c1] and [c7].");
  });

  test("without a pack nothing is removed", () => {
    expect(withoutCitationMarks("Friday [c1].", [])).toBe("Friday [c1].");
    expect(withoutCitationMarks("A [c1][c2], B [c1, c2] and C [c3].", ["c1", "c2"])).toBe("A, B and C [c3].");
  });

  test("a long run of spaces with no mark after it is read once (it took 0.65 s at 40,000 spaces)", () => {
    expect(withoutCitationMarks(`a${" ".repeat(10)}[c1] b`, ["c1"])).toBe("a b");
    const started = performance.now();
    withoutCitationMarks(`${" \t".repeat(200_000)}x`, ["c1"]);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe("calls that run without memory say so", () => {
  test("a helper and the Responses API report once each, and still run", async () => {
    const { client } = fakeOpenAI();
    const openai = wrapOpenAI(client, memory());
    const params = { model: "m", messages: [ask()] };
    expect(await openai.chat.completions.parse(params)).toEqual(chatReply("Friday [c1]."));
    await openai.chat.completions.parse(params);
    const responses = openai.responses as { create: (params: Params) => Promise<unknown> };
    expect(await responses.create({ model: "m", input: "hi" })).toEqual({ output_text: "Friday." });
    await openai.mirabase.flush();
    expect(codes()).toEqual(["unsupported:memory_not_applied", "unsupported:memory_not_applied"]);
    expect((errors[0]?.error as Error).message).toMatch(/chat\.completions\.parse\(\) ran without memory/);
    expect((errors[1]?.error as Error).message).toMatch(/responses\.create\(\) ran without memory/);
    expect(sent(CONTEXT)).toEqual([]);
    expect(stored()).toEqual([]);
  });

  test("withOptions() gives a client that still has memory, on the same handle", async () => {
    const openai = wrapOpenAI(fakeOpenAI().client, memory());
    const derived = (openai.withOptions as (options: { label: string }) => typeof openai)({ label: "derived" });
    expect(derived.label).toBe("derived");
    expect(derived.mirabase).toBe(openai.mirabase);
    await derived.chat.completions.create({ model: "m", messages: [ask()] });
    await openai.mirabase.flush();
    expect(sent(CONTEXT)).toHaveLength(1);
    expect(stored()).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("without onError, the first failure of each kind is written to the console once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let failure = 0; failure < 2; failure += 1) server.queue("POST", INGEST, apiError(403, "forbidden", { retryable: false }));
    const openai = wrapOpenAI(fakeOpenAI().client, { mirabase: mirabase(), recall: false });
    for (const text of ["one", "two"]) await openai.chat.completions.create({ model: "m", messages: [ask(text)] });
    await openai.mirabase.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/^\[mirabase\] storing a turn failed: .*forbidden/);
  });
});

describe("storing", () => {
  function slowBackend() {
    const waiting: { resolve: (value: IngestReceipt) => void; reject: (error: unknown) => void; body: Stored }[] = [];
    const backend: MemoryBackend = {
      spaceId: async () => "spc_default",
      context: async () => {
        throw new Error("unused");
      },
      entries: {
        ingest: (body) => new Promise<IngestReceipt>((resolve, reject) => waiting.push({ resolve, reject, body: body as unknown as Stored })),
      },
    };
    return { backend, waiting };
  }

  test("saves in flight are capped: past the cap a turn is dropped and reported, not queued without end", async () => {
    const { backend, waiting } = slowBackend();
    const openai = wrapOpenAI(fakeOpenAI().client, memory({ mirabase: backend, recall: false }));
    // Saves of one session are sequential, so each turn uses its own session: 256 saves are in flight at once.
    for (let turn = 0; turn < 258; turn += 1) {
      await openai.chat.completions.create(withMirabase({ model: "m", messages: [ask()] }, { sessionId: `sess-${String(turn)}` }));
    }
    expect(waiting).toHaveLength(256);
    expect(codes()).toEqual(["retain:retain_backlog", "retain:retain_backlog"]);
    expect(await openai.mirabase.flush(20)).toBe(false);
    for (const save of waiting) save.resolve(receipt);
    expect(await openai.mirabase.flush(1000)).toBe(true);
  });

  test("the turns of one conversation reach Mirabase in the order they were said", async () => {
    const { backend, waiting } = slowBackend();
    const openai = wrapOpenAI(fakeOpenAI().client, memory({ mirabase: backend, recall: false }));
    await openai.chat.completions.create({ model: "m", messages: [ask("first")] });
    await openai.chat.completions.create({ model: "m", messages: [ask("second")] });
    await openai.chat.completions.create(withMirabase({ model: "m", messages: [ask("elsewhere")] }, { sessionId: "sess-2" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The second turn waits for the first to settle; other sessions do not wait.
    expect(waiting.map((save) => lines(save.body)[0])).toEqual(["user: first", "user: elsewhere"]);
    waiting[0]?.resolve(receipt);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lines(waiting[2]?.body)[0]).toBe("user: second");
    for (const save of waiting) save.resolve(receipt);
    expect(await openai.mirabase.flush(1000)).toBe(true);
  });

  test("a user message whose save failed goes in again with the turn's next reply", async () => {
    const { backend, waiting } = slowBackend();
    const replies = [chatReply("Let me check."), chatReply("Friday.")];
    const openai = wrapOpenAI(fakeOpenAI(() => replies.shift()).client, memory({ mirabase: backend, recall: false }));
    await openai.chat.completions.create({ model: "m", messages: [ask()] });
    waiting[0]?.reject(new MirabaseError({ status: 503, code: "unavailable", message: "down", retryable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await openai.chat.completions.create({ model: "m", messages: [ask(), { role: "assistant", content: "Let me check." }, { role: "tool", content: "x" }] });
    waiting[1]?.resolve(receipt);
    await openai.mirabase.flush();
    expect(lines(waiting[1]?.body)).toEqual(["user: When do we ship?", "assistant: Friday."]);
    expect(codes()).toEqual(["retain:unavailable"]);
  });
});

describe("small things", () => {
  test("the task is cut on a code point, never inside a surrogate pair", () => {
    const cut = lastCodePoints(`a${"😀".repeat(1500)}`, 1000);
    expect(Array.from(cut)).toHaveLength(1000);
    expect(cut).toBe("😀".repeat(1000));
    // A cut at an odd code unit leaves no half character either.
    expect(lastCodePoints(`${"😀".repeat(600)}b${"😀".repeat(999)}`, 1000)).toBe(`b${"😀".repeat(999)}`);
    expect(lastCodePoints("short", 1000)).toBe("short");
  });

  test("the wrapped client's constructor is the original class, not a bound copy", () => {
    class Client {
      static readonly tag = "client-class";
      readonly messages = { create: async () => ({ content: [] }) };
    }
    const wrapped = wrapAnthropic(new Client(), memory());
    expect(wrapped.constructor).toBe(Client);
    expect(wrapped instanceof Client).toBe(true);
  });

  test("says what is wrong when the client or the options are not what it wraps", () => {
    const wrong = { chat: {} } as unknown as Parameters<typeof wrapOpenAI>[0];
    expect(() => wrapOpenAI(wrong, memory())).toThrow(MirabaseConfigError);
    expect(() => wrapOpenAI(wrong, memory())).toThrow(/chat\.completions\.create/);
    expect(() => wrapAnthropic({} as unknown as Parameters<typeof wrapAnthropic>[0], memory())).toThrow(/messages\.create/);
    expect(() => wrapOpenAI(fakeOpenAI().client, {} as unknown as MemoryOptions)).toThrow(/mirabase/);
    // A backend without spaceId is rejected: without it the default read Space cannot be matched to the one stored to.
    const partial = { context: async () => pack, entries: { ingest: async () => receipt } } as unknown as MemoryBackend;
    expect(() => wrapOpenAI(fakeOpenAI().client, memory({ mirabase: partial }))).toThrow(/mirabase/);
  });
});
