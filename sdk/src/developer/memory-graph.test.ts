import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import { Mirabase } from "./index.js";

// Relations between memories and the profile: what each call sends, against the fake server.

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

const ID = "distill:ent_a1:f3";
const RELATED = `/v2/memories/${encodeURIComponent(ID)}/related`;

test("memories.related sends the filters as one query", async () => {
  server.route("GET", RELATED, { json: { memory_id: ID, data: [], has_more: false } });
  const page = await client().memories.related(ID, { relations: ["updates", "supports"], depth: 2, limit: 10, evidence: true });
  expect(page).toEqual({ memory_id: ID, data: [], has_more: false });
  const [sent] = server.to("GET", RELATED);
  expect(Object.fromEntries(sent?.query ?? [])).toEqual({
    relation: "updates,supports", depth: "2", limit: "10", include: "evidence",
  });
  await client().memories.related(ID);
  expect([...(server.to("GET", RELATED)[1]?.query ?? [])]).toEqual([]);
});

test("memory.graph walks from ids, from an entity, and from a search", async () => {
  const graph = { nodes: [], edges: [], truncated: false };
  server.route("POST", "/v2/spaces/spc_1/memory/graph", { json: graph });
  server.route("POST", "/v2/retrieval/search", { json: { data: [], memories: [{ id: "m1" }, { id: "m1" }, { id: "m2" }] } });
  const mb = client();
  await mb.memory.graph({ start: { memoryIds: [ID] }, depth: 2, maxNodes: 20, relations: ["updates"], scope: "project", evidence: true });
  await mb.memory.graph({ start: { entity: "Acme" } });
  await mb.memory.graph({ start: { query: "the move" } });
  const bodies = server.to("POST", "/v2/spaces/spc_1/memory/graph").map((request) => JSON.parse(request.body.toString()) as unknown);
  expect(bodies).toEqual([
    { start: { memory_ids: [ID] }, relations: ["updates"], depth: 2, max_nodes: 20, scope: "project", include: ["evidence"] },
    { start: { entity: "Acme" } },
    { start: { memory_ids: ["m1", "m2"] } },
  ]);
  expect(JSON.parse(server.to("POST", "/v2/retrieval/search")[0]?.body.toString() ?? "")).toEqual({
    query: "the move", output: "memories", space_ids: ["spc_1"], limit: 5,
  });
});

test("memory.graph from a search that finds nothing asks for no walk", async () => {
  server.route("POST", "/v2/retrieval/search", { json: { data: [], memories: [] } });
  expect(await client().memory.graph({ start: { query: "nothing" } })).toEqual({ nodes: [], edges: [], truncated: false });
  expect(server.to("POST", "/v2/spaces/spc_1/memory/graph")).toEqual([]);
});

test("profile.get names the Space and sends its options", async () => {
  const profile = { space_id: "spc_1", scope: "project", etag: '"pf1.x"', tokens: 3, sections: [], truncated: false };
  server.route("GET", "/v2/spaces/spc_1/profile", { json: profile });
  server.route("GET", "/v2/spaces/spc_2/profile", { json: { ...profile, space_id: "spc_2" } });
  const mb = client();
  expect(await mb.profile.get()).toEqual(profile);
  await mb.profile.get({ sections: ["preferences", "goals"], maxTokens: 300, scope: "agent", candidates: true });
  expect((await mb.profile.get({ space: "spc_2" })).space_id).toBe("spc_2");
  const sent = server.to("GET", "/v2/spaces/spc_1/profile");
  expect([...(sent[0]?.query ?? [])]).toEqual([]);
  expect(Object.fromEntries(sent[1]?.query ?? [])).toEqual({
    scope: "agent", sections: "preferences,goals", max_tokens: "300", include: "candidates",
  });
});
