import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import { Mirabase, MirabaseError } from "./index.js";

let server: FakeDeveloperServer;
let sleeps: number[];

function client(): Mirabase {
  return new Mirabase({
    apiKey: "mb_live_test",
    baseUrl: server.url,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
}

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
  sleeps = [];
});

afterEach(async () => {
  await server.stop();
});

const entry = (stage: string, done: number) => ({
  entry_id: "ent_1",
  version_id: "ver_1",
  status: stage === "enriching" || stage === "ready" ? "published" : "processing",
  knowledge_state: stage === "enriching" || stage === "ready" ? "indexed" : "readable",
  stage,
  progress: { done, total: 3 },
  ...(stage === "queued" ? { queue: { position: 4, waited_seconds: 2, waiting_for: "capacity" } } : {}),
});

const space = (queued: number, processing: number, searchable: number, ready: number) => ({
  space_id: "spc_1",
  counts: { queued, processing, searchable, ready, failed: 0 },
  stages: { queued, extracting: processing, indexing: 0, enriching: searchable },
  waiting_for_capacity: queued > 0,
  memory: { pending: searchable, files: "index_only" },
  as_of: "2026-11-17T08:00:00Z",
});

describe("waiting for processing", () => {
  test("entries.waitUntil stops once search finds the Entry and reports every status", async () => {
    server
      .queue("GET", "/v2/entries/ent_1/processing", { json: entry("queued", 0) })
      .queue("GET", "/v2/entries/ent_1/processing", { json: entry("indexing", 1) })
      .route("GET", "/v2/entries/ent_1/processing", { json: entry("enriching", 3) });
    const seen: string[] = [];
    const status = await client().entries.waitUntil("ent_1", { onProgress: (s) => seen.push(s.stage) });
    expect(status.stage).toBe("enriching");
    expect(seen).toEqual(["queued", "indexing", "enriching"]);
    expect(sleeps).toEqual([1000, 1500]);
  });

  test("entries.waitUntil with until ready waits past enrichment and returns a failure instead of throwing", async () => {
    server
      .queue("GET", "/v2/entries/ent_1/processing", { json: entry("enriching", 3) })
      .route("GET", "/v2/entries/ent_1/processing", { json: entry("ready", 3) });
    expect((await client().entries.waitUntil("ent_1", { until: "ready" })).stage).toBe("ready");
    server.route("GET", "/v2/entries/ent_2/processing", { json: { ...entry("failed", 0), entry_id: "ent_2", status: "failed" } });
    expect((await client().entries.waitUntil("ent_2", { until: "ready" })).stage).toBe("failed");
  });

  test("entries.waitUntil gives up with wait_timeout", async () => {
    server.route("GET", "/v2/entries/ent_1/processing", { json: entry("queued", 0) });
    const error = await client().entries.waitUntil("ent_1", { waitTimeoutMs: 0 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MirabaseError);
    expect(error).toMatchObject({ code: "wait_timeout", retryable: true, operation: "Entries_processing" });
  });

  test("spaces.processing reads the named Space and waitUntil follows the counts", async () => {
    server
      .queue("GET", "/v2/spaces/spc_1/processing", { json: space(10, 4, 2, 0) })
      .queue("GET", "/v2/spaces/spc_1/processing", { json: space(0, 0, 14, 2) })
      .route("GET", "/v2/spaces/spc_1/processing", { json: space(0, 0, 0, 16) });
    const mirabase = client();
    expect((await mirabase.spaces.processing({ space: "spc_1" })).counts.queued).toBe(10);
    const searchable = await mirabase.spaces.waitUntil({ space: "spc_1" });
    expect(searchable.counts).toMatchObject({ queued: 0, processing: 0, searchable: 14 });
    const ready = await mirabase.spaces.waitUntil({ space: "spc_1", until: "ready" });
    expect(ready.counts).toMatchObject({ searchable: 0, ready: 16 });
    expect(server.to("GET", "/v2/spaces/spc_1/processing")).toHaveLength(3);
  });
});
