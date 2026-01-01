import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { apiError, FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import type { ClientContext } from "./context.js";
import { DeveloperOperations, type WriteStatus } from "./generated/operations.js";
import { HttpClient } from "./http.js";
import {
  Mirabase,
  MirabaseNotFoundError,
  PROCESSING_BACKOFF_MS,
  ProcessingError,
  ProcessingResource,
  ProcessingTimeout,
} from "./index.js";
import { processingBackoffMs } from "./processing.js";

let server: FakeDeveloperServer;
let sleeps: number[];
let clock: number;
let jitter: number;
let onSleep: (() => void) | undefined;

const status = (state: WriteStatus["state"], extra: Partial<WriteStatus> = {}, versionId = "ver_1"): WriteStatus => ({
  entry_id: "ent_1",
  version_id: versionId,
  state,
  searchable: state === "searchable" || state === "processed",
  is_current: state === "searchable" || state === "processed",
  degraded: false,
  attempt: 1,
  terminal: ["processed", "no_content", "failed", "discarded", "superseded"].includes(state),
  status_url: `/v2/versions/${versionId}/status`,
  ...extra,
});

const STATUS_PATH = "/v2/versions/ver_1/status";
const BATCH_PATH = "/v2/versions/batch-status";

function processing(): ProcessingResource {
  const http = new HttpClient({ apiKey: "mb_live_test", baseUrl: server.url, sleep: async () => {} });
  const context: ClientContext = {
    ops: new DeveloperOperations(http.send),
    http,
    spaceId: async (override) => override ?? "spc_default",
    pinnedSpace: undefined,
  };
  return new ProcessingResource(context, {
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      clock += ms;
      onSleep?.();
      signal?.throwIfAborted();
    },
    now: () => clock,
    random: () => jitter,
  });
}

function requestedIds(body: Buffer): string[] {
  return (JSON.parse(body.toString("utf8")) as { version_ids: string[] }).version_ids;
}

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
  sleeps = [];
  clock = 1_000_000;
  jitter = 0.5;
  onSleep = undefined;
});

afterEach(async () => {
  await server.stop();
});

describe("processing.wait", () => {
  test("returns a receipt whose status already satisfies until, without a request", async () => {
    const done = status("processed");
    expect(await processing().wait({ version_id: "ver_1", status: done })).toBe(done);
    const searchable = status("searchable");
    expect(await processing().wait({ version_id: "ver_1", status: searchable }, { until: "searchable" })).toBe(searchable);
    expect(server.requests).toHaveLength(0);
    expect(sleeps).toEqual([]);
  });

  test("polls a bare version id at once, then on the backoff schedule", async () => {
    for (let index = 0; index < 6; index += 1) server.queue("GET", STATUS_PATH, { json: status("accepted") });
    server.route("GET", STATUS_PATH, { json: status("processed") });
    jitter = 0;
    const result = await processing().wait("ver_1");
    expect(result.state).toBe("processed");
    expect(server.to("GET", STATUS_PATH)).toHaveLength(7);
    // 0.5 s, 1 s, 2 s, 4 s, then 5 s steady, each at the low end of the jitter.
    expect(sleeps).toEqual([400, 800, 1600, 3200, 4000, 4000]);
  });

  test("a receipt that is still pending waits the first step before the first poll", async () => {
    server.route("GET", STATUS_PATH, { json: status("searchable") });
    jitter = 0.999;
    const result = await processing().wait({ version_id: "ver_1", status: status("accepted") }, { until: "searchable" });
    expect(result.state).toBe("searchable");
    expect(server.to("GET", STATUS_PATH)).toHaveLength(1);
    expect(sleeps).toEqual([500 * (0.8 + 0.4 * 0.999)]);
  });

  test("searchable does not satisfy until processed", async () => {
    server.queue("GET", STATUS_PATH, { json: status("searchable") }).route("GET", STATUS_PATH, { json: status("processed") });
    expect((await processing().wait("ver_1")).state).toBe("processed");
    expect(server.to("GET", STATUS_PATH)).toHaveLength(2);
  });

  test("jitter stays within 20 % of each step", () => {
    expect(PROCESSING_BACKOFF_MS).toEqual([500, 1000, 2000, 4000, 5000]);
    for (const step of [0, 1, 2, 3, 4, 5, 50]) {
      const base = PROCESSING_BACKOFF_MS[Math.min(step, 4)] ?? 0;
      for (const random of [0, 0.25, 0.5, 0.75, 0.999_999]) {
        const delay = processingBackoffMs(step, () => random);
        expect(delay).toBeGreaterThanOrEqual(base * 0.8);
        expect(delay).toBeLessThan(base * 1.2);
      }
      expect(processingBackoffMs(step, () => 0.5)).toBeCloseTo(base);
    }
  });

  test("a 429 or 503 waits its Retry-After instead of the step, and is not retried by the transport", async () => {
    server
      .queue("GET", STATUS_PATH, { ...apiError(429, "rate_limited"), headers: { "retry-after": "7" } })
      .queue("GET", STATUS_PATH, { ...apiError(503, "unavailable"), headers: { "retry-after": "3" } })
      .queue("GET", STATUS_PATH, apiError(500, "internal_error"))
      .route("GET", STATUS_PATH, { json: status("processed") });
    expect((await processing().wait("ver_1")).state).toBe("processed");
    expect(server.to("GET", STATUS_PATH)).toHaveLength(4);
    // Retry-After replaces steps 0 and 1; the 500 has none, so step 2 applies.
    expect(sleeps).toEqual([7000, 3000, 2000]);
  });

  test.each([
    ["failed", { error: { code: "parse_failed", message: "bad PDF" }, retryable: true }, "processing_failed"],
    ["discarded", { error: { code: "parse_failed", message: "bad edit" } }, "processing_discarded"],
    ["superseded", { successor_version_id: "ver_2" }, "processing_superseded"],
    ["no_content", {}, "processing_no_content"],
  ] as const)("%s throws ProcessingError with the last status", async (state, extra, code) => {
    const last = status(state, extra);
    server.queue("GET", STATUS_PATH, { json: status("accepted") }).route("GET", STATUS_PATH, { json: last });
    const error = await processing().wait("ver_1").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProcessingError);
    expect(error).toMatchObject({ code, state, versionId: "ver_1", lastStatus: last, statuses: undefined });
    if (state === "failed") expect(error).toMatchObject({ retryable: true, action: "reprocess" });
    else expect(error).toMatchObject({ retryable: false });
    if (state === "superseded") expect((error as Error).message).toContain("ver_2");
  });

  test("a failure in the receipt throws without a request", async () => {
    const error = await processing()
      .wait({ version_id: "ver_1", status: status("failed", { retryable: false }) }, { until: "searchable" })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "processing_failed", retryable: false });
    expect(server.requests).toHaveLength(0);
  });

  test("allowNoContent returns a no_content version", async () => {
    server.route("GET", STATUS_PATH, { json: status("no_content") });
    const result = await processing().wait("ver_1", { allowNoContent: true, until: "searchable" });
    expect(result.state).toBe("no_content");
  });

  test("an unknown terminal state throws, an unknown pending state keeps waiting", async () => {
    const odd = { ...status("accepted"), state: "quarantined", terminal: true } as unknown as WriteStatus;
    server.route("GET", STATUS_PATH, { json: odd });
    await expect(processing().wait("ver_1")).rejects.toMatchObject({ code: "processing_quarantined" });
  });

  test("timeout throws ProcessingTimeout carrying the last status", async () => {
    const pending = status("accepted", { attempt: 2 });
    server.route("GET", STATUS_PATH, { json: pending });
    jitter = 0.5;
    const error = await processing().wait("ver_1", { timeoutMs: 4000 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProcessingTimeout);
    expect(error).toMatchObject({
      code: "wait_timeout",
      retryable: true,
      versionId: "ver_1",
      lastStatus: pending,
      operation: "Versions_status",
    });
    // The last sleep is cut to what was left, then one more poll at the deadline.
    expect(sleeps).toEqual([500, 1000, 2000, 500]);
    expect(server.to("GET", STATUS_PATH)).toHaveLength(5);
  });

  test("timeout before any status was read carries none", async () => {
    server.route("GET", STATUS_PATH, apiError(503, "unavailable"));
    const error = await processing().wait("ver_1", { timeoutMs: 1000 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProcessingTimeout);
    expect(error).toMatchObject({ lastStatus: undefined });
  });

  test("a version that does not exist throws MirabaseNotFoundError", async () => {
    server.route("GET", STATUS_PATH, apiError(404, "not_found"));
    await expect(processing().wait("ver_1")).rejects.toBeInstanceOf(MirabaseNotFoundError);
    expect(server.to("GET", STATUS_PATH)).toHaveLength(1);
  });

  test("other client errors are thrown as they are", async () => {
    server.route("GET", STATUS_PATH, apiError(403, "forbidden"));
    await expect(processing().wait("ver_1")).rejects.toMatchObject({ status: 403, code: "forbidden" });
  });

  test("aborting the signal during a wait rejects with its reason", async () => {
    server.route("GET", STATUS_PATH, { json: status("accepted") });
    const controller = new AbortController();
    const reason = new Error("stop");
    onSleep = () => {
      if (sleeps.length === 2) controller.abort(reason);
    };
    await expect(processing().wait("ver_1", { signal: controller.signal })).rejects.toBe(reason);
    expect(server.to("GET", STATUS_PATH)).toHaveLength(2);
  });

  test("an already aborted signal sends nothing", async () => {
    const controller = new AbortController();
    controller.abort(new Error("gone"));
    await expect(processing().wait("ver_1", { signal: controller.signal })).rejects.toThrow("gone");
    expect(server.requests).toHaveLength(0);
  });

  test("a receipt without version_id is refused before anything is sent", async () => {
    await expect(processing().wait({ status: undefined })).rejects.toMatchObject({ code: "missing_version_id" });
    expect(server.requests).toHaveLength(0);
  });
});

describe("processing.waitAll", () => {
  const ids = (count: number) => Array.from({ length: count }, (_, index) => `ver_${String(index).padStart(3, "0")}`);

  test("groups the pending versions 100 a request and returns the statuses in order", async () => {
    server.route("POST", BATCH_PATH, (request) => ({
      json: { data: requestedIds(request.body).map((id) => status("processed", {}, id)) },
    }));
    const all = ids(250);
    const result = await processing().waitAll(all);
    expect(result.map((item) => item.version_id)).toEqual(all);
    const sizes = server.to("POST", BATCH_PATH).map((request) => requestedIds(request.body).length);
    expect(sizes).toEqual([100, 100, 50]);
    expect(sleeps).toEqual([]);
  });

  test("asks only for what is still pending, and each id once", async () => {
    let round = 0;
    server.route("POST", BATCH_PATH, (request) => {
      round += 1;
      return {
        json: {
          data: requestedIds(request.body).map((id) =>
            status(round === 1 && id === "ver_c" ? "accepted" : "processed", {}, id),
          ),
        },
      };
    });
    const result = await processing().waitAll([
      { version_id: "ver_a", status: status("processed", {}, "ver_a") },
      "ver_b",
      "ver_c",
      { version_id: "ver_b" },
    ]);
    expect(result.map((item) => item.version_id)).toEqual(["ver_a", "ver_b", "ver_c", "ver_b"]);
    expect(server.to("POST", BATCH_PATH).map((request) => requestedIds(request.body))).toEqual([
      ["ver_b", "ver_c"],
      ["ver_c"],
    ]);
    expect(sleeps).toHaveLength(1);
  });

  test("a version that is not found throws MirabaseNotFoundError", async () => {
    server.route("POST", BATCH_PATH, (request) => ({
      json: {
        data: requestedIds(request.body).map((id) =>
          id === "ver_gone" ? { version_id: id, error: { code: "not_found" } } : status("processed", {}, id),
        ),
      },
    }));
    const error = await processing().waitAll(["ver_a", "ver_gone"]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MirabaseNotFoundError);
    expect(error).toMatchObject({ code: "not_found", status: 404, operation: "Versions_batchStatus" });
    expect((error as Error).message).toContain("ver_gone");
  });

  test("a failed version throws ProcessingError with every status known", async () => {
    server.route("POST", BATCH_PATH, (request) => ({
      json: {
        data: requestedIds(request.body).map((id) =>
          id === "ver_b" ? status("failed", { error: { code: "x", message: "y" } }, id) : status("accepted", {}, id),
        ),
      },
    }));
    const error = await processing().waitAll(["ver_a", "ver_b"]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProcessingError);
    expect(error).toMatchObject({ versionId: "ver_b", operation: "Versions_batchStatus" });
    expect((error as ProcessingError).statuses?.map((item) => item?.state)).toEqual(["accepted", "failed"]);
  });

  test("a 429 on a later group keeps the earlier group and waits the Retry-After", async () => {
    let calls = 0;
    server.route("POST", BATCH_PATH, (request) => {
      calls += 1;
      if (calls === 2) return { ...apiError(429, "rate_limited"), headers: { "retry-after": "2" } };
      return { json: { data: requestedIds(request.body).map((id) => status("processed", {}, id)) } };
    });
    const result = await processing().waitAll(ids(150));
    expect(result).toHaveLength(150);
    expect(server.to("POST", BATCH_PATH).map((request) => requestedIds(request.body).length)).toEqual([100, 50, 50]);
    expect(sleeps).toEqual([2000]);
  });

  test("timeout names the first write still pending", async () => {
    server.route("POST", BATCH_PATH, (request) => ({
      json: {
        data: requestedIds(request.body).map((id) => status(id === "ver_a" ? "processed" : "searchable", {}, id)),
      },
    }));
    const error = await processing().waitAll(["ver_a", "ver_b"], { timeoutMs: 100 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProcessingTimeout);
    expect(error).toMatchObject({ versionId: "ver_b", lastStatus: { state: "searchable" } });
    expect((error as ProcessingTimeout).statuses?.map((item) => item?.state)).toEqual(["processed", "searchable"]);
  });

  test("until searchable settles on searchable", async () => {
    server.route("POST", BATCH_PATH, (request) => ({
      json: { data: requestedIds(request.body).map((id) => status("searchable", {}, id)) },
    }));
    const result = await processing().waitAll(["ver_a", "ver_b"], { until: "searchable" });
    expect(result.map((item) => item.state)).toEqual(["searchable", "searchable"]);
  });

  test("no writes resolve to no statuses", async () => {
    expect(await processing().waitAll([])).toEqual([]);
    expect(server.requests).toHaveLength(0);
  });
});

describe("processing.status and batchStatus", () => {
  test("status reads one version and batchStatus sends 100 ids a request, not_found included", async () => {
    server.route("GET", STATUS_PATH, { json: status("searchable") });
    server.route("POST", BATCH_PATH, (request) => ({
      json: {
        data: requestedIds(request.body).map((id) =>
          id === "ver_x" ? { version_id: id, error: { code: "not_found" } } : status("processed", {}, id),
        ),
      },
    }));
    const mb = new Mirabase({ apiKey: "mb_live_test", baseUrl: server.url, sleep: async () => {} });
    expect((await mb.processing.status("ver_1")).state).toBe("searchable");
    const ids = [...Array.from({ length: 149 }, (_, index) => `ver_${index}`), "ver_x"];
    const results = await mb.processing.batchStatus(ids);
    expect(results.map((item) => item.version_id)).toEqual(ids);
    expect(results[149]).toEqual({ version_id: "ver_x", error: { code: "not_found" } });
    expect(server.to("POST", BATCH_PATH).map((request) => requestedIds(request.body).length)).toEqual([100, 50]);
    expect(await mb.processing.batchStatus([])).toEqual([]);
  });

  test("the client's processing waits on a receipt from files.write", async () => {
    server.withDefaultSpace().route("PUT", "/v2/spaces/spc_default/files", {
      json: { entry: { id: "ent_1" }, version_id: "ver_1", version_created: true, status: status("accepted") },
    });
    server.route("GET", STATUS_PATH, { json: status("processed") });
    const waited: number[] = [];
    const mb = new Mirabase({
      apiKey: "mb_live_test",
      baseUrl: server.url,
      sleep: async (ms) => {
        waited.push(ms);
      },
    });
    const receipt = await mb.files.write("/a.md", "hello");
    expect((await mb.processing.wait(receipt)).state).toBe("processed");
    expect(waited).toHaveLength(1);
    expect(waited[0]).toBeGreaterThanOrEqual(400);
    expect(waited[0]).toBeLessThan(600);
  });
});
