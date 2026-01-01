import { readFileSync } from "node:fs";
import { inspect } from "node:util";

import { Annotation, START, StateGraph } from "@langchain/langgraph";
import { InvalidNamespaceError } from "@langchain/langgraph-checkpoint";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { type FakeDeveloperServer, json, startFake } from "../../../testing/fake.js";
import { itemPath, MirabaseStore, PathError } from "../src/index.js";
import { FakeFiles } from "./files-fake.js";

const fixture = JSON.parse(readFileSync(new URL("../../../testing/langgraph-paths.json", import.meta.url), "utf8")) as {
  root: string;
  cases: { namespace: string[]; key: string; path: string }[];
};

let server: FakeDeveloperServer;
let files: FakeFiles;
let store: MirabaseStore;

beforeEach(async () => {
  const started = await startFake();
  server = started.server;
  files = new FakeFiles(server);
  store = new MirabaseStore({ client: started.client });
});
afterEach(async () => {
  await server.stop();
});

describe("paths", () => {
  test.each(fixture.cases)("$path", ({ namespace, key, path }) => {
    expect(itemPath(fixture.root, namespace, key)).toBe(path);
  });
});

describe("MirabaseStore", () => {
  test("put and get round-trip, keep createdAt, and leave the files out of memory distillation", async () => {
    await store.put(["users", "ada"], "diet", { text: "Ada is vegetarian.", n: 1 });
    const first = await store.get(["users", "ada"], "diet");
    expect(first?.value).toEqual({ text: "Ada is vegetarian.", n: 1 });
    await store.put(["users", "ada"], "diet", { text: "Ada is vegan.", n: 2 });
    const second = await store.get(["users", "ada"], "diet");
    expect(second?.value["n"]).toBe(2);
    expect(second?.createdAt.getTime()).toBe(first?.createdAt.getTime());
    expect(second?.namespace).toEqual(["users", "ada"]);
    const write = files.writes.at(-1);
    expect(write?.get("path")).toBe("/langgraph/users/ada/diet.json");
    expect(write?.get("memory_exclude")).toBe("true");
    expect(await store.get(["users", "ada"], "missing")).toBeNull();
  });

  test("keys that differ only in case do not collide", async () => {
    await store.put(["Users"], "Diet", { v: "upper" });
    await store.put(["users"], "diet", { v: "lower" });
    expect((await store.get(["Users"], "Diet"))?.value).toEqual({ v: "upper" });
    expect((await store.get(["users"], "diet"))?.value).toEqual({ v: "lower" });
    expect(files.files.size).toBe(2);
  });

  test("a long key is stored under its hash and still read back", async () => {
    const key = "k".repeat(400);
    await store.put(["memories"], key, { v: 1 });
    expect((await store.get(["memories"], key))?.key).toBe(key);
    expect(await store.get(["memories"], "k".repeat(399))).toBeNull();
  });

  test("delete, and delete of a missing item", async () => {
    await store.put(["a"], "k", { v: 1 });
    await store.delete(["a"], "k");
    expect(await store.get(["a"], "k")).toBeNull();
    await store.delete(["a"], "k");
  });

  test("search by meaning inside the namespace, with a filter", async () => {
    await store.put(["users", "ada", "memories"], "1", { text: "Ada is vegetarian", kind: "diet" });
    await store.put(["users", "ada", "memories"], "2", { text: "Ada likes vegetarian curry", kind: "food" });
    await store.put(["users", "bob", "memories"], "1", { text: "Bob is vegetarian too", kind: "diet" });
    const hits = await store.search(["users", "ada"], { query: "is Ada vegetarian?", filter: { kind: "diet" }, limit: 5 });
    expect(hits.map((hit) => [hit.namespace, hit.key])).toEqual([[["users", "ada", "memories"], "1"]]);
    expect(hits[0]?.score).toBeTypeOf("number");
    expect(json(server.to("POST", "/v2/retrieval/search")[0]!)).toMatchObject({ path: "/langgraph/users/ada", max_per_entry: 1, limit: 15 });
  });

  test("search without a query lists newest first, with offset and operators", async () => {
    for (const n of [0, 1, 2, 3]) await store.put(["docs"], `d${n}`, { n });
    expect((await store.search(["docs"])).map((hit) => hit.key)).toEqual(["d3", "d2", "d1", "d0"]);
    expect((await store.search(["docs"], { limit: 2, offset: 1 })).map((hit) => hit.key)).toEqual(["d2", "d1"]);
    expect((await store.search(["docs"], { filter: { n: { $gte: 2 } } })).map((hit) => hit.key)).toEqual(["d3", "d2"]);
    expect(await store.search(["nothing"])).toEqual([]);
  });

  test("listNamespaces with prefix, suffix, wildcards and depth", async () => {
    await store.put(["users", "ada", "memories"], "1", { v: 1 });
    await store.put(["users", "bob", "memories"], "1", { v: 1 });
    await store.put(["users", "bob", "prefs"], "1", { v: 1 });
    await store.put(["teams", "core"], "1", { v: 1 });
    expect(await store.listNamespaces({ prefix: ["users"] })).toEqual([
      ["users", "ada", "memories"],
      ["users", "bob", "memories"],
      ["users", "bob", "prefs"],
    ]);
    expect(await store.listNamespaces({ suffix: ["memories"] })).toEqual([
      ["users", "ada", "memories"],
      ["users", "bob", "memories"],
    ]);
    expect(await store.listNamespaces({ prefix: ["users", "*", "prefs"] })).toEqual([["users", "bob", "prefs"]]);
    expect(await store.listNamespaces({ maxDepth: 1 })).toEqual([["teams"], ["users"]]);
    expect(await store.listNamespaces({ limit: 1, offset: 1 })).toEqual([["users", "ada", "memories"]]);
  });

  test("batch runs every kind of operation in order", async () => {
    const results = await store.batch([
      { namespace: ["a"], key: "k", value: { v: 1 } },
      { namespace: ["a"], key: "k" },
      { namespacePrefix: ["a"] },
      { matchConditions: [{ matchType: "prefix", path: ["a"] }], limit: 10, offset: 0 },
      { namespace: ["a"], key: "k", value: null },
      { namespace: ["a"], key: "k" },
    ] as const);
    expect(results[1]?.value).toEqual({ v: 1 });
    expect(results[2]?.map((hit) => hit.key)).toEqual(["k"]);
    expect(results[3]).toEqual([["a"]]);
    expect(results[5]).toBeNull();
  });

  test("LangGraph's namespace rules, and labels too long for a name", async () => {
    await expect(store.put(["a.b"], "k", { v: 1 })).rejects.toBeInstanceOf(InvalidNamespaceError);
    await expect(store.put(["x".repeat(300)], "k", { v: 1 })).rejects.toBeInstanceOf(PathError);
  });

  test("a compiled graph reads and writes through the store", async () => {
    const State = Annotation.Root({ user: Annotation<string>, reply: Annotation<string> });
    const graph = new StateGraph(State)
      .addNode("remember", async (state, runtime) => {
        const namespace = ["users", state.user, "memories"];
        await runtime.store?.put(namespace, "diet", { text: "vegetarian" });
        const memories = (await runtime.store?.search(namespace, { query: "vegetarian diet" })) ?? [];
        return { reply: memories.map((memory) => String(memory.value["text"])).join(", ") };
      })
      .addEdge(START, "remember")
      .compile({ store });
    expect((await graph.invoke({ user: "ada", reply: "" })).reply).toBe("vegetarian");
  });

  test("index: false keeps an item out of query searches only", async () => {
    await store.put(["notes"], "secret", { text: "vegetarian recipe" }, false);
    await store.put(["notes"], "open", { text: "vegetarian recipe" });
    expect((await store.search(["notes"], { query: "vegetarian recipe" })).map((hit) => hit.key)).toEqual(["open"]);
    expect((await store.get(["notes"], "secret"))?.value).toEqual({ text: "vegetarian recipe" });
    expect((await store.search(["notes"])).map((hit) => hit.key).sort()).toEqual(["open", "secret"]);
    await store.put(["notes"], "secret", { text: "vegetarian recipe" });
    expect((await store.search(["notes"], { query: "vegetarian recipe" })).map((hit) => hit.key).sort()).toEqual(["open", "secret"]);
  });

  test("a query longer than the service takes is cut to its end", async () => {
    await store.put(["docs"], "d", { text: "ship" });
    await store.search(["docs"], { query: `${"Here is the whole thread. ".repeat(80)} When do we ship? 😀` });
    const query = String(json(server.to("POST", "/v2/retrieval/search")[0]!)["query"]);
    expect([...query].length).toBeLessThanOrEqual(1000);
    expect(query.endsWith("When do we ship? 😀")).toBe(true);
  });

  test("logging the store does not show the client", () => {
    expect(inspect(store)).not.toContain("mb_test_key");
    expect(JSON.stringify(store)).not.toContain("mb_test_key");
  });
});
