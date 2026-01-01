import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import { Mirabase } from "./index.js";

// The knowledge layer and the source dossier: what each call sends, against the fake server.

let server: FakeDeveloperServer;

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
});

afterEach(async () => {
  await server.stop();
});

function client(): Mirabase {
  return new Mirabase({ apiKey: "mb_live_test", baseUrl: server.url, space: "spc_1", sleep: async () => {} });
}

function queryOf(method: string, path: string, index = 0): Record<string, string> {
  return Object.fromEntries(server.to(method, path)[index]?.query ?? []);
}

test("knowledge.map reads the pinned Space with its view and budget", async () => {
  const map = { space_id: "spc_1", map_id: "km1.x", truncated: false, tokens: 10 };
  server.route("GET", "/v2/spaces/spc_1/knowledge", { json: map });
  server.route("GET", "/v2/spaces/spc_2/knowledge", { json: map });
  expect(await client().knowledge.map({ view: "full", budgetTokens: 2000 })).toEqual(map);
  expect(queryOf("GET", "/v2/spaces/spc_1/knowledge")).toEqual({ view: "full", budget_tokens: "2000" });
  await client().knowledge.map({ space: "spc_2" });
  expect(queryOf("GET", "/v2/spaces/spc_2/knowledge")).toEqual({});
});

test("knowledge.items sends the literal filters; knowledge.search sends query", async () => {
  const page = { data: [], truncated: false, tokens: 0 };
  server.route("GET", "/v2/spaces/spc_1/knowledge/items", { json: page });
  const mb = client();
  await mb.knowledge.items({ type: "attention:duplicate", q: "ttl", figures: true, kind: "fact", topic: "kt_1", sort: "recent", cursor: "kc1.5.abc", limit: 10, budgetTokens: 500 });
  expect(queryOf("GET", "/v2/spaces/spc_1/knowledge/items")).toEqual({
    type: "attention:duplicate", q: "ttl", figures: "true", kind: "fact", topic: "kt_1", sort: "recent", cursor: "kc1.5.abc", limit: "10", budget_tokens: "500",
  });
  await mb.knowledge.search("cache ttl", { type: "table", limit: 3 });
  expect(queryOf("GET", "/v2/spaces/spc_1/knowledge/items", 1)).toEqual({ query: "cache ttl", type: "table", limit: "3" });
});

test("knowledge.get encodes the item id and sends the evidence view", async () => {
  const id = "fact:distill:ent_a1:ttl";
  const path = `/v2/knowledge/items/${encodeURIComponent(id)}`;
  server.route("GET", path, { json: { id, type: "fact", truncated: false, tokens: 5 } });
  expect(await client().knowledge.get(id, { view: "evidence", window: 50, budgetTokens: 1000 })).toMatchObject({ id, type: "fact" });
  expect(queryOf("GET", path)).toEqual({ view: "evidence", window: "50", budget_tokens: "1000" });
});

test("knowledge.aggregate posts the request to the table of the Space", async () => {
  const route = "/v2/spaces/spc_1/knowledge/tables/ent_t1/aggregate";
  server.route("POST", route, { json: { computed: true, op: "sum", value: "17", rows_matched: 2, rows_total: 3 } });
  const body = { op: "sum" as const, column: "units", filter: [{ column: "region", equals: ["north"] }], date: { column: "date", year: 2026 } };
  expect(await client().knowledge.aggregate("ent_t1", body)).toMatchObject({ value: "17" });
  expect(JSON.parse(server.to("POST", route)[0]?.body.toString() ?? "")).toEqual(body);
});

test("a refused aggregate surfaces table_not_computable", async () => {
  const route = "/v2/spaces/spc_1/knowledge/tables/ent_t1/aggregate";
  server.route("POST", route, {
    status: 422,
    json: { error: { code: "table_not_computable", message: "The table cannot be aggregated: not_numeric", status: 422, request_id: "req_1", retryable: false, field: "column" } },
  });
  await expect(client().knowledge.aggregate("ent_t1", { op: "sum", column: "region" })).rejects.toMatchObject({ code: "table_not_computable", status: 422 });
});

test("entries.dossier and files.dossier read the dossier by id and by path", async () => {
  const dossier = { entry_id: "ent_a1", space_id: "spc_1", version_id: "ver_1" };
  server.route("GET", "/v2/entries/ent_a1/dossier", { json: dossier });
  server.route("GET", "/v2/spaces/spc_1/files/dossier", { json: dossier });
  const mb = client();
  expect(await mb.entries.dossier("ent_a1", { days: 7 })).toEqual(dossier);
  expect(queryOf("GET", "/v2/entries/ent_a1/dossier")).toEqual({ days: "7" });
  expect(await mb.files.dossier("/design/cache.md")).toEqual(dossier);
  expect(queryOf("GET", "/v2/spaces/spc_1/files/dossier")).toEqual({ path: "/design/cache.md" });
});
