import { Agent } from "@mastra/core/agent";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { answer, contextPack, eventually, type FakeDeveloperServer, hit, json, receipt, startFake } from "../../../testing/fake.js";
import { retrievalLimits } from "../../../testing/spec.js";
import { MirabaseMemoryProcessor, mirabaseMemory, mirabaseTools } from "../src/index.js";

let server: FakeDeveloperServer;
let client: Awaited<ReturnType<typeof startFake>>["client"];

beforeEach(async () => {
  ({ server, client } = await startFake());
});
afterEach(async () => {
  await server.stop();
});

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

// Mastra pins its own copy of the provider types, so the AI SDK's mock is cast to its model type.
function replying(text: string): never {
  return new MockLanguageModelV3({
    doGenerate: async () => ({ content: [{ type: "text", text }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t" });
          controller.enqueue({ type: "text-delta", id: "t", delta: text });
          controller.enqueue({ type: "text-end", id: "t" });
          controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
          controller.close();
        },
      }),
    }),
  }) as never;
}

describe("mirabaseTools", () => {
  test("each tool validates its input and calls the API", async () => {
    server.route("POST", "/v2/retrieval/answer", { json: answer("Friday [c1]", [hit(1, "We ship on Friday.")]) });
    const tools = mirabaseTools({ client });
    expect(Object.keys(tools)).toEqual(["mirabase_search", "mirabase_answer", "mirabase_read_file", "mirabase_write_file", "mirabase_list_files"]);
    const result = await tools.mirabase_answer!.execute!({ question: "When?" }, {} as never);
    expect(result).toMatchObject({ status: "answered", citations: [{ citation_id: "c1", path: "/notes/1.md" }] });
  });
});

describe("MirabaseMemoryProcessor", () => {
  beforeEach(() => {
    server
      .route("POST", "/v2/retrieval/context", { json: contextPack([hit(1, "Ada is vegetarian.")]) })
      .route("POST", "/v2/spaces/spc_default/ingest", { json: receipt });
  });

  test("an agent gets the context as a system message, and the turn is stored", async () => {
    const model = replying("Lentil soup [c1].") as MockLanguageModelV3;
    const memory = mirabaseMemory({ client, sessionId: "chat-1" });
    const agent = new Agent({
      id: "cook",
      name: "Cook",
      instructions: "You are a cook.",
      model: model as never,
      inputProcessors: [memory],
      outputProcessors: [memory],
    });
    const result = await agent.generate("What should Ada eat?");
    expect(result.text).toBe("Lentil soup [c1].");
    const prompt = JSON.stringify(model.doGenerateCalls[0]?.prompt ?? model.doStreamCalls[0]?.prompt);
    expect(prompt).toContain("<mirabase_context>");
    expect(prompt).toContain("Ada is vegetarian.");
    await eventually(() => server.to("POST", "/v2/spaces/spc_default/ingest").length === 1);
    expect(await memory.flush()).toBe(true);
    const stored = json(server.to("POST", "/v2/spaces/spc_default/ingest")[0]!);
    expect((stored.messages as { content: string }[]).map((message) => message.content)).toEqual([
      "What should Ada eat?",
      "Lentil soup.",
    ]);
  });

  // The same mismatch: the whole user message is the task of the context read, and the service
  // takes 1,000 characters. A longer message made the read a 422 (no context), and three of those paused reading.
  test("a user message longer than the service's task limit still gets context: the task is its end", async () => {
    const model = replying("ok") as MockLanguageModelV3;
    const errors: string[] = [];
    const memory = mirabaseMemory({ client, sessionId: "chat-1", retain: false, onError: (_error, stage) => errors.push(stage) });
    const agent = new Agent({ id: "cook", name: "Cook", instructions: "You are a cook.", model: model as never, inputProcessors: [memory], outputProcessors: [memory] });
    const limit = retrievalLimits().contextTaskChars;
    const long = `${"Here is the log. ".repeat(100)}What should Ada eat?`;
    await agent.generate(long);
    const task = json(server.to("POST", "/v2/retrieval/context")[0]!)["task"] as string;
    expect([...long].length).toBeGreaterThan(limit);
    expect([[...task].length <= limit, task.endsWith("What should Ada eat?")]).toEqual([true, true]);
    expect(JSON.stringify(model.doGenerateCalls[0]?.prompt ?? model.doStreamCalls[0]?.prompt)).toContain("<mirabase_context>");
    expect(errors).toEqual([]);
  });

  test("a failing Mirabase never fails the agent", async () => {
    server
      .queue("POST", "/v2/retrieval/context", { status: 503, json: { error: { code: "unavailable", status: 503, message: "x", retryable: false } } });
    const errors: string[] = [];
    const memory = new MirabaseMemoryProcessor({ client, retain: false, onError: (_error, stage) => errors.push(stage) });
    const agent = new Agent({ id: "a", name: "A", instructions: "Hi", model: replying("ok"), inputProcessors: [memory], outputProcessors: [memory] });
    expect((await agent.generate("hello")).text).toBe("ok");
    expect(errors).toEqual(["recall"]);
  });
});
