import { afterEach, beforeEach, expect, test } from "vitest";
import { apiError, FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import {
  Mirabase,
  MirabaseConfigError,
  MirabaseConflictError,
  MirabaseError,
  MirabaseGoneError,
  MirabaseNotFoundError,
  MirabasePaymentRequiredError,
  MirabasePreconditionFailedError,
  MirabaseRateLimitError,
  PAYMENT_REQUIRED_CODES,
  type ResponseMeta,
  responseMeta,
} from "./index.js";
import { usableBaseUrl } from "./http.js";
import { fullInstant, INSTANT_FIELDS } from "./instants.js";

let server: FakeDeveloperServer;

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
});

afterEach(async () => {
  await server.stop();
});

function client(extra: ConstructorParameters<typeof Mirabase>[0] = {}): Mirabase {
  return new Mirabase({ apiKey: "mb_live_test", baseUrl: server.url, sleep: async () => undefined, ...extra });
}

const usageHeaders = {
  "x-request-id": "req_usage",
  "ratelimit-limit": "120",
  "ratelimit-remaining": "119",
  "ratelimit-reset": "1",
  "mirabase-tokens-charged": "812",
  "mirabase-tokens-reserved": "0",
  "mirabase-tokens-remaining": "999188",
};

test.each(PAYMENT_REQUIRED_CODES)("402 %s is a MirabasePaymentRequiredError and is never retried", async (code) => {
  server.route("POST", "/v2/retrieval/context", apiError(402, code, { action: "top_up_balance", retryable: true }));
  const error = await client()
    .context("what changed?", { space: "spc_1" })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(MirabasePaymentRequiredError);
  expect(error).toBeInstanceOf(MirabaseError);
  expect((error as MirabaseError).code).toBe(code);
  expect((error as MirabaseError).action).toBe("top_up_balance");
  // The context call is repeatable, and the body even says retryable: 402 still goes out once.
  expect(server.to("POST", "/v2/retrieval/context")).toHaveLength(1);
});

test("429 quota_exceeded carries the quota and is not retried", async () => {
  server.route("POST", "/v2/retrieval/context", apiError(429, "quota_exceeded", { retryable: false, quota: "model_tokens" }));
  const error = await client()
    .context("x", { space: "spc_1" })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(MirabaseRateLimitError);
  expect((error as MirabaseError).quota).toBe("model_tokens");
  expect(server.to("POST", "/v2/retrieval/context")).toHaveLength(1);
});

test("responseMeta and onResponse report the request id, rate limit and token usage", async () => {
  server.queue("POST", "/v2/retrieval/answer", { ...apiError(503, "answer_unavailable"), headers: { "x-request-id": "req_1" } });
  server.route("POST", "/v2/retrieval/answer", {
    headers: usageHeaders,
    json: { answer: "Friday.", citations: [], answered: true },
  });
  const seen: ResponseMeta[] = [];
  const perCall: ResponseMeta[] = [];
  const mb = client({ onResponse: (meta) => seen.push(meta) });
  // The 503 is retried (with the same Idempotency-Key); the hooks see both responses.
  const answer = await mb.answer("when?", { space: "spc_1", onResponse: (meta: ResponseMeta) => perCall.push(meta) });
  const meta = responseMeta(answer);
  expect(meta).toEqual({
    operation: "Retrieval_answer",
    method: "POST",
    status: 200,
    requestId: "req_usage",
    rateLimit: { limit: 120, remaining: 119, resetSeconds: 1 },
    tokens: { charged: 812, reserved: 0, remaining: 999188 },
  });
  expect(seen.map((item) => [item.status, item.requestId])).toEqual([
    [503, "req_1"],
    [200, "req_usage"],
  ]);
  expect(perCall.map((item) => item.status)).toEqual([503, 200]);
  expect(perCall[1]).toEqual(meta);
  // Metadata stays out of the result itself: nothing new to serialise.
  expect(JSON.stringify(answer)).toBe(JSON.stringify({ answer: "Friday.", citations: [], answered: true }));
  expect(responseMeta("text")).toBeUndefined();
  expect(responseMeta(undefined)).toBeUndefined();
});

test("a response without usage headers has no tokens or rate limit, and a throwing hook does not fail the call", async () => {
  server.route("GET", "/v2/spaces/spc_1", { json: { id: "spc_1" } });
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]) => void warnings.push(args);
  try {
    const mb = client({
      onResponse: () => {
        throw new Error("hook bug");
      },
    });
    const space = await mb.spaces.get("spc_1");
    await mb.spaces.get("spc_1");
    expect(space).toEqual({ id: "spc_1" });
    expect(responseMeta(space)?.tokens).toBeUndefined();
    expect(responseMeta(space)?.rateLimit).toBeUndefined();
    expect(warnings).toHaveLength(1);
  } finally {
    console.warn = warn;
  }
});

test.each([
  ["https://api.mirabase.io", "https://api.mirabase.io"],
  ["https://api.mirabase.io/", "https://api.mirabase.io"],
  ["https://gateway.example.com/mirabase/", "https://gateway.example.com/mirabase"],
  ["http://127.0.0.1:4379", "http://127.0.0.1:4379"],
  ["http://localhost:4379", "http://localhost:4379"],
  ["http://[::1]:4379", "http://[::1]:4379"],
  ["http://10.0.3.7", "http://10.0.3.7"],
  ["http://192.168.1.2:8080", "http://192.168.1.2:8080"],
  ["http://mirabase:4379", "http://mirabase:4379"],
  ["http://mirabase.default.svc.cluster.local", "http://mirabase.default.svc.cluster.local"],
  ["http://host.docker.internal:4379", "http://host.docker.internal:4379"],
])("base URL %s is accepted as %s", (given, expected) => {
  expect(usableBaseUrl(given)).toBe(expected);
});

test.each([
  ["", "empty"],
  ["api.mirabase.io", "absolute"],
  ["ftp://api.mirabase.io", "https://"],
  ["file:///etc/passwd", "https://"],
  [`https://${"user"}:${"secret-token"}@api.mirabase.io`, "user name or password"],
  ["https://api.mirabase.io?key=1", "query"],
  ["https://api.mirabase.io#x", "fragment"],
  ["http://api.mirabase.io", "unencrypted"],
  ["http://8.8.8.8", "unencrypted"],
  ["http://169.254.169.254/latest", "link-local"],
  ["https://169.254.169.254", "link-local"],
  ["http://[fe80::1]", "link-local"],
  ["http://0.0.0.0:4379", "unspecified"],
])("base URL %s is refused (%s), without repeating it", (given, reason) => {
  let error: unknown;
  try {
    usableBaseUrl(given);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(MirabaseConfigError);
  expect((error as MirabaseConfigError).code).toBe("invalid_base_url");
  expect((error as Error).message).toContain(reason);
  expect((error as Error).message).not.toContain("secret-token");
});

test("allowInsecureHttp lets a public host use http, and the client refuses a bad base URL before sending", () => {
  expect(usableBaseUrl("http://api.example.com", true)).toBe("http://api.example.com");
  expect(() => new Mirabase({ apiKey: "k", baseUrl: "http://api.example.com" })).toThrow(MirabaseConfigError);
  expect(() => new Mirabase({ apiKey: "k", baseUrl: "http://api.example.com", allowInsecureHttp: true })).not.toThrow();
});

test("a redirect to another origin does not carry the API key", async () => {
  const other = await new FakeDeveloperServer().start();
  try {
    other.route("GET", "/v2/spaces/spc_1", { json: { id: "spc_1" } });
    server.route("GET", "/v2/spaces/spc_1", { status: 307, headers: { location: `${other.url}/v2/spaces/spc_1` } });
    expect(await client().spaces.get("spc_1")).toEqual({ id: "spc_1" });
    expect(server.to("GET", "/v2/spaces/spc_1")[0]?.headers.authorization).toBe("Bearer mb_live_test");
    expect(other.to("GET", "/v2/spaces/spc_1")[0]?.headers.authorization).toBeUndefined();
  } finally {
    await other.stop();
  }
});

test("a client in a web page is refused unless dangerouslyAllowBrowser is set", () => {
  const runtime = globalThis as { window?: unknown };
  runtime.window = { document: {} };
  try {
    expect(() => new Mirabase({ apiKey: "k", baseUrl: server.url })).toThrow(/web page/);
    expect(() => new Mirabase({ apiKey: "k", baseUrl: server.url, dangerouslyAllowBrowser: true })).not.toThrow();
  } finally {
    delete runtime.window;
  }
  expect(() => new Mirabase({ apiKey: "k", baseUrl: server.url })).not.toThrow();
});

test("412 and 410 have their own classes, still caught as conflict and not found", async () => {
  server.queue("GET", "/v2/whoami", apiError(412, "precondition_failed", { retryable: false }));
  server.queue("GET", "/v2/whoami", apiError(410, "cursor_expired", { retryable: false }));
  server.queue("GET", "/v2/whoami", apiError(409, "job_in_flight", { retryable: false }));
  const mb = client({ maxRetries: 0 });
  const precondition = await mb.whoami().catch((caught: unknown) => caught);
  const gone = await mb.whoami().catch((caught: unknown) => caught);
  const conflict = await mb.whoami().catch((caught: unknown) => caught);
  expect(precondition).toBeInstanceOf(MirabasePreconditionFailedError);
  expect(precondition).toBeInstanceOf(MirabaseConflictError);
  expect(gone).toBeInstanceOf(MirabaseGoneError);
  expect(gone).toBeInstanceOf(MirabaseNotFoundError);
  expect(conflict).toBeInstanceOf(MirabaseConflictError);
  expect(conflict).not.toBeInstanceOf(MirabasePreconditionFailedError);
});

test("search, context and answer send one Idempotency-Key per call, the same on every retry", async () => {
  for (const path of ["/v2/retrieval/search", "/v2/retrieval/context", "/v2/retrieval/answer"]) {
    server.queue("POST", path, apiError(503, "unavailable"));
    server.queue("POST", path, { status: 0, drop: true });
  }
  server.route("POST", "/v2/retrieval/search", { json: { data: [] } });
  server.route("POST", "/v2/retrieval/context", { json: { pack_id: "p", items: [] } });
  server.route("POST", "/v2/retrieval/answer", { json: { answer: "a", citations: [], status: "answered" } });
  const mb = client();
  await mb.search("q", { space: "spc_1" });
  await mb.context("q", { space: "spc_1" });
  await mb.answer("q", { space: "spc_1" });
  for (const path of ["/v2/retrieval/search", "/v2/retrieval/context", "/v2/retrieval/answer"]) {
    const keys = server.to("POST", path).map((request) => request.headers["idempotency-key"]);
    expect(keys, path).toHaveLength(3);
    expect(new Set(keys).size, path).toBe(1);
    expect(keys[0], path).toMatch(/^[0-9a-f-]{36}$/);
  }
  // A new call is a new key; the caller's own key wins.
  await mb.search("q", { space: "spc_1" });
  await mb.answer("q", { space: "spc_1", idempotencyKey: "job-7:answer" });
  const searches = server.to("POST", "/v2/retrieval/search").map((request) => request.headers["idempotency-key"]);
  expect(searches[3]).not.toBe(searches[0]);
  const answers = server.to("POST", "/v2/retrieval/answer");
  expect(answers[answers.length - 1]?.headers["idempotency-key"]).toBe("job-7:answer");
});

test("a streamed answer opens with one key on every retry", async () => {
  server.queue("POST", "/v2/retrieval/answer", apiError(503, "unavailable"));
  server.route("POST", "/v2/retrieval/answer", {
    headers: { "content-type": "text/event-stream" },
    chunks: [`event: final\ndata: ${JSON.stringify({ answer: "a", citations: [], status: "answered" })}\n\n`],
  });
  const stream = client().answer.stream("q", { space: "spc_1" });
  for await (const _event of stream) {
    // drain
  }
  const keys = server.to("POST", "/v2/retrieval/answer").map((request) => request.headers["idempotency-key"]);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
});

test("date-times go out with seconds; metadata and other strings are left alone", async () => {
  server.route("POST", "/v2/retrieval/search", { json: { data: [] } });
  await client().search("q", {
    space: "spc_1",
    reference_time: "2026-11-22T10:00Z",
    filter: { occurred_from: "2026-11-01T00:00+0800", occurred_to: "2026-11-22T10:00:30Z", metadata: { since: "2026-11-22T10:00Z" } },
  } as Parameters<Mirabase["search"]>[1]);
  const body = JSON.parse(server.to("POST", "/v2/retrieval/search")[0]?.body.toString() ?? "{}");
  expect(body.reference_time).toBe("2026-11-22T10:00:00Z");
  expect(body.filter.occurred_from).toBe("2026-11-01T00:00:00+08:00");
  expect(body.filter.occurred_to).toBe("2026-11-22T10:00:30Z");
  expect(body.filter.metadata.since).toBe("2026-11-22T10:00Z");
  expect(body.query).toBe("q");
});

test("INSTANT_FIELDS is every date-time field a request can carry, as the specification declares them", async () => {
  const { createRequire } = await import("node:module");
  const { readFileSync } = await import("node:fs");
  const require = createRequire(import.meta.url);
  const generator = require.resolve("openapi-typescript/package.json");
  const { parseYaml } = (await import(createRequire(generator).resolve("@redocly/openapi-core"))) as {
    parseYaml: (text: string) => unknown;
  };
  type Schema = { $ref?: string; format?: string; properties?: Record<string, Schema>; items?: Schema; allOf?: Schema[]; anyOf?: Schema[]; oneOf?: Schema[]; additionalProperties?: Schema | boolean; in?: string; name?: string; schema?: Schema; content?: Record<string, { schema: Schema }> };
  const spec = parseYaml(readFileSync(new URL("../../../schema/tsp-output/developer/openapi.public.yaml", import.meta.url), "utf8")) as {
    paths: Record<string, Record<string, { operationId?: string; parameters?: Schema[]; requestBody?: Schema }>>;
  };
  const resolve = (schema: Schema | undefined): Schema | undefined => {
    let current = schema;
    while (current?.$ref !== undefined) {
      current = current.$ref.split("/").slice(1).reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], spec) as Schema;
    }
    return current;
  };
  const found = new Set<string>();
  const walk = (schema: Schema | undefined, name: string | undefined, stack: Set<Schema>) => {
    const node = resolve(schema);
    if (node === undefined || stack.has(node)) return;
    if (node.format === "date-time" && name !== undefined) found.add(name);
    const next = new Set(stack).add(node);
    for (const part of [...(node.allOf ?? []), ...(node.anyOf ?? []), ...(node.oneOf ?? [])]) walk(part, name, next);
    if (node.items !== undefined) walk(node.items, name, next);
    for (const [key, value] of Object.entries(node.properties ?? {})) if (key !== "metadata") walk(value, key, next);
  };
  for (const item of Object.values(spec.paths)) {
    for (const operation of Object.values(item)) {
      if (typeof operation !== "object" || operation.operationId === undefined) continue;
      for (const parameter of operation.parameters ?? []) {
        const resolved = resolve(parameter);
        if (resolved?.in === "query" && resolve(resolved.schema)?.format === "date-time" && resolved.name !== undefined) found.add(resolved.name);
      }
      for (const media of Object.values(resolve(operation.requestBody)?.content ?? {})) walk(media.schema, undefined, new Set());
    }
  }
  expect([...INSTANT_FIELDS].sort()).toEqual([...found].sort());
});

test("fullInstant adds seconds and nothing else", () => {
  expect(fullInstant("2026-11-22T10:00Z")).toBe("2026-11-22T10:00:00Z");
  expect(fullInstant("2026-11-22t10:00z")).toBe("2026-11-22T10:00:00Z");
  expect(fullInstant("2026-11-22T10:00-05:00")).toBe("2026-11-22T10:00:00-05:00");
  expect(fullInstant("2026-11-22T10:00:07.5Z")).toBe("2026-11-22T10:00:07.5Z");
  expect(fullInstant("2026-11-22")).toBe("2026-11-22");
  expect(fullInstant("next tuesday")).toBe("next tuesday");
});
