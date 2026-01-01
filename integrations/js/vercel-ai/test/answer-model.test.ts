import { generateText, streamText } from "ai";
import { afterEach, beforeEach, expect, test } from "vitest";

import { answer, type FakeDeveloperServer, hit, json, startFake } from "../../../testing/fake.js";
import { mirabaseAnswerModel } from "../src/index.js";

let server: FakeDeveloperServer;
let client: Awaited<ReturnType<typeof startFake>>["client"];

beforeEach(async () => {
  ({ server, client } = await startFake());
});
afterEach(async () => {
  await server.stop();
});

const final = answer("We ship on Friday [c1].", [hit(1, "We ship on Friday.", "/notes/plan.md")]);
const sse = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

test("generateText answers the last user message, with history, and returns the citations as sources", async () => {
  server.route("POST", "/v2/retrieval/answer", { json: final });
  const result = await generateText({
    model: mirabaseAnswerModel({ client, outputLanguage: "en" }),
    messages: [
      { role: "user", content: "Who owns the launch?" },
      { role: "assistant", content: "Tina." },
      { role: "user", content: "When do we ship?" },
    ],
  });
  expect(result.text).toBe("We ship on Friday [c1].");
  expect(result.sources[0]).toMatchObject({
    sourceType: "document",
    id: "c1",
    title: "/notes/plan.md",
    mediaType: "text/markdown",
    providerMetadata: { mirabase: { version_id: "ver_1", entry_id: "ent_1", path: "/notes/plan.md" } },
  });
  expect(result.providerMetadata).toMatchObject({ mirabase: { status: "answered" } });
  expect(json(server.to("POST", "/v2/retrieval/answer")[0]!)).toEqual({
    question: "When do we ship?",
    history: [
      { role: "user", content: "Who owns the launch?" },
      { role: "assistant", content: "Tina." },
    ],
    output_language: "en",
  });
});

const streamed = (...events: string[]) => ({ headers: { "content-type": "text/event-stream" }, chunks: events });
const START = sse("start", { request_id: "req_1", pack_id: "trc_pack", evidence_count: 1 });

test("streamText gives the final answer as the text and ends with the sources", async () => {
  server.route("POST", "/v2/retrieval/answer", streamed(START, sse("delta", { text: "We ship " }), sse("delta", { text: "on Friday [c1]." }), sse("final", final)));
  const result = streamText({ model: mirabaseAnswerModel({ client }), prompt: "When do we ship?" });
  const deltas: string[] = [];
  for await (const delta of result.textStream) deltas.push(delta);
  expect(deltas.join("")).toBe("We ship on Friday [c1].");
  expect(await result.reasoningText).toBeUndefined();
  expect((await result.sources).map((source) => source.id)).toEqual(["c1"]);
  expect(json(server.to("POST", "/v2/retrieval/answer")[0]!)).toMatchObject({ question: "When do we ship?", stream: true });
});

// The service withdraws a draft with `replace`; the AI SDK cannot take back streamed text.
test("a draft the service withdraws never reaches the text", async () => {
  const withdrawn = answer("I could not find that in your files.", []);
  const events = [START, sse("delta", { text: "The launch is on Mars. " }), sse("replace", {}), sse("final", withdrawn)];
  for (const draft of [undefined, "hold", "reasoning"] as const) {
    server.route("POST", "/v2/retrieval/answer", streamed(...events));
    const result = streamText({ model: mirabaseAnswerModel({ client, ...(draft === undefined ? {} : { draft }) }), prompt: "Where is the launch?" });
    let text = "";
    for await (const delta of result.textStream) text += delta;
    expect(text, String(draft)).toBe("I could not find that in your files.");
    expect(await result.text, String(draft)).toBe("I could not find that in your files.");
    if (draft === "reasoning") expect(await result.reasoningText).toBe("The launch is on Mars. ");
    else expect(await result.reasoningText).toBeUndefined();
  }
});

test('draft: "reasoning" streams the draft as reasoning while it is written, then the answer as text', async () => {
  server.route("POST", "/v2/retrieval/answer", streamed(START, sse("delta", { text: "We ship " }), sse("delta", { text: "on Friday [c1]." }), sse("final", final)));
  const result = streamText({ model: mirabaseAnswerModel({ client, draft: "reasoning" }), prompt: "When do we ship?" });
  const parts: string[] = [];
  for await (const part of result.fullStream) parts.push(part.type);
  expect(parts.filter((type) => type === "reasoning-delta")).toHaveLength(2);
  expect(parts.indexOf("reasoning-end")).toBeLessThan(parts.indexOf("text-start"));
  expect(await result.text).toBe("We ship on Friday [c1].");
});

test("an abstained answer says so in the provider metadata", async () => {
  server.route("POST", "/v2/retrieval/answer", { json: answer("I could not find that in your files.", []) });
  const result = await generateText({ model: mirabaseAnswerModel({ client }), prompt: "Capital of Mars?" });
  expect(result.sources).toEqual([]);
  expect(result.providerMetadata).toMatchObject({ mirabase: { status: "abstained", reason: "insufficient_evidence" } });
});
