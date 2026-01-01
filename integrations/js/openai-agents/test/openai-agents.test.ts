import { Agent, type AgentInputItem, type Model, type ModelRequest, type ModelResponse, run, setTracingDisabled, Usage } from "@openai/agents";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { type IngestedConversation, serviceStores } from "../../../testing/conversation.js";
import { answer, entry, type FakeDeveloperServer, hit, json, receipt, startFake } from "../../../testing/fake.js";
import { MirabaseSession, mirabaseTools } from "../src/index.js";
import { ConversationStore } from "../src/shared/conversation.js";

// Tracing would export to OpenAI; these tests make no call beyond 127.0.0.1.
setTracingDisabled(true);

let server: FakeDeveloperServer;
let client: Awaited<ReturnType<typeof startFake>>["client"];

beforeEach(async () => {
  ({ server, client } = await startFake());
});
afterEach(async () => {
  await server.stop();
});

/** A model that answers from a script, and remembers what it was sent. No network, no paid call. */
class ScriptedModel implements Model {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly replies: ModelResponse["output"][]) {}
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    return { usage: new Usage(), output: this.replies.shift() ?? [] };
  }
  async *getStreamedResponse(): AsyncIterable<never> {
    throw new Error("not used");
  }
}

const say = (text: string): ModelResponse["output"] => [
  { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text }] },
];

describe("mirabaseTools", () => {
  test("an agent calls mirabase_answer and gets the cited answer back", async () => {
    server.route("POST", "/v2/retrieval/answer", { json: answer("Friday [c1]", [hit(1, "We ship on Friday.")]) });
    const model = new ScriptedModel([
      [{ type: "function_call", callId: "call_1", name: "mirabase_answer", status: "completed", arguments: '{"question":"When do we ship?"}' }],
      say("We ship on Friday."),
    ]);
    const agent = new Agent({ name: "Assistant", model, tools: mirabaseTools({ client, readOnly: true }) });
    const result = await run(agent, "When do we ship?");
    expect(result.finalOutput).toBe("We ship on Friday.");
    const output = model.requests[1]!.input as AgentInputItem[];
    const toolOutput = output.find((item) => item.type === "function_call_result") as { output: { text?: string } | string };
    const text = typeof toolOutput.output === "string" ? toolOutput.output : (toolOutput.output.text ?? "");
    expect(JSON.parse(text)).toMatchObject({ status: "answered", citations: [{ citation_id: "c1", path: "/notes/1.md" }] });
    expect(json(server.to("POST", "/v2/retrieval/answer")[0]!)).toEqual({ question: "When do we ship?" });
  });

  test("the tools are strict and named the same as in every other framework", () => {
    const tools = mirabaseTools({ client });
    expect(tools.map((tool) => tool.name)).toEqual([
      "mirabase_search",
      "mirabase_answer",
      "mirabase_read_file",
      "mirabase_write_file",
      "mirabase_list_files",
    ]);
    expect(tools.every((tool) => tool.strict)).toBe(true);
  });
});

/** Stores these messages as the store would, and serves the batch back as entry `id` the way the service stores it. */
async function storedBatch(id: string, sessionId: string, messages: { role: "user" | "assistant"; content: string }[]) {
  server.queue("POST", "/v2/spaces/spc_default/ingest", { json: receipt });
  await new ConversationStore({ client, sessionId }).add(messages);
  const stored = serviceStores(json(server.to("POST", "/v2/spaces/spc_default/ingest").at(-1)!) as unknown as IngestedConversation);
  server.route("GET", `/v2/entries/${id}/content`, { json: { entry_id: id, version_id: "v", view: "text", text: stored.text } });
  server.route("GET", "/v2/entries", { json: { data: [{ ...entry(id, "2026-11-17T10:00:01Z", sessionId), metadata: stored.metadata }] } });
  server.requests.length = 0;
}

describe("MirabaseSession", () => {
  test("a run reads the history from Mirabase and stores the new turn as one conversation batch", async () => {
    await storedBatch("ent_a", "chat-1", [
      { role: "user", content: "I am vegetarian." },
      { role: "assistant", content: "Noted." },
    ]);
    server.route("POST", "/v2/spaces/spc_default/ingest", { json: receipt });
    const model = new ScriptedModel([say("Try the lentil soup.")]);
    const session = new MirabaseSession({ client, sessionId: "chat-1" });
    const result = await run(new Agent({ name: "Cook", model }), "What should I eat?", { session });
    expect(result.finalOutput).toBe("Try the lentil soup.");
    const sent = (model.requests[0]!.input as AgentInputItem[]).map((item) => ("role" in item ? item.role : item.type));
    expect(sent).toEqual(["user", "assistant", "user"]);
    const stored = json(server.to("POST", "/v2/spaces/spc_default/ingest")[0]!);
    expect(stored).toMatchObject({ kind: "conversation", session_id: "chat-1" });
    expect((stored.messages as { role: string; content: string }[]).map((m) => [m.role, m.content])).toEqual([
      ["user", "What should I eat?"],
      ["assistant", "Try the lentil soup."],
    ]);
    expect(await session.getItems(2)).toHaveLength(2);
  });

  test("popItem re-stores the rest of the last batch; clearSession moves the batches to the trash", async () => {
    await storedBatch("ent_a", "chat-2", [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello" },
    ]);
    server
      .route("DELETE", "/v2/entries/ent_a", { json: { entry_id: "ent_a" } })
      .route("POST", "/v2/spaces/spc_default/ingest", { json: { ...receipt, entry_id: "ent_b" } })
      .route("DELETE", "/v2/entries/ent_b", { json: { entry_id: "ent_b" } });
    const session = new MirabaseSession({ client, sessionId: "chat-2" });
    expect(await session.popItem()).toMatchObject({ role: "assistant", content: [{ text: "Hello" }] });
    expect(server.to("DELETE", "/v2/entries/ent_a")).toHaveLength(1);
    expect((json(server.to("POST", "/v2/spaces/spc_default/ingest")[0]!).messages as unknown[]).length).toBe(1);
    expect(await session.getItems()).toEqual([{ type: "message", role: "user", content: "Hi" }]);
    await session.clearSession();
    expect(await session.getItems()).toEqual([]);
    expect(await session.getSessionId()).toBe("chat-2");
  });
});
