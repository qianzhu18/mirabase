/**
 * `mirabaseAnswerModel` sent the whole conversation as `history`, up to twenty turns of any length,
 * to an endpoint that takes ten turns of 4,000 characters and refuses anything over that. A chat UI sends the whole
 * conversation with every question, so the seventh question of every chat failed with a 422, and so did every
 * question after one long answer.
 *
 * The fake service here answers as the real one would: 422 `validation_error` when the body is over the limits of the
 * public specification (`testing/spec.ts` reads them from `schema/developer/retrieval.tsp`).
 */
import { convertToModelMessages, generateText, type ModelMessage, streamText, type UIMessage } from "ai";
import { afterEach, beforeEach, expect, test } from "vitest";

import { answer, type FakeDeveloperServer, hit, json, startFake } from "../../../testing/fake.js";
import { answerRequestProblem, retrievalLimits } from "../../../testing/spec.js";
import { mirabaseAnswerModel } from "../src/index.js";

let server: FakeDeveloperServer;
let client: Awaited<ReturnType<typeof startFake>>["client"];
const sse = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const final = answer("Friday [c1].", [hit(1, "We ship on Friday.")]);

beforeEach(async () => {
  ({ server, client } = await startFake());
  server.route("POST", "/v2/retrieval/answer", (request) => {
    const body = json(request);
    const problem = answerRequestProblem(body);
    if (problem !== undefined) {
      return { status: 422, json: { error: { code: "validation_error", status: 422, message: problem, field: problem.split(":")[0], retryable: false } } };
    }
    if (body["stream"] !== true) return { json: final };
    return {
      headers: { "content-type": "text/event-stream" },
      chunks: [sse("start", { request_id: "req_1", pack_id: "trc_pack", evidence_count: 1 }), sse("delta", { text: "Friday " }), sse("final", final)],
    };
  });
});
afterEach(async () => {
  await server.stop();
});

type Sent = { question: string; history?: { role: string; content: string }[] };
const sent = (): Sent[] => server.to("POST", "/v2/retrieval/answer").map((request) => json(request) as unknown as Sent);
const points = (text: string) => [...text].length;

/** A chat of `questions` questions; every earlier one has its answer. */
function chat(questions: number, answerText = (index: number) => `Answer ${index}.`): ModelMessage[] {
  const messages: ModelMessage[] = [];
  for (let index = 1; index <= questions; index += 1) {
    messages.push({ role: "user", content: `Question ${index}?` });
    if (index < questions) messages.push({ role: "assistant", content: answerText(index) });
  }
  return messages;
}

test("the limits this test holds the model to are the specification's", () => {
  expect(retrievalLimits()).toMatchObject({ answerQuestionChars: 4000, answerHistoryTurns: 10, answerHistoryTurnChars: 4000 });
  expect(answerRequestProblem({ question: "q", history: chat(7).slice(0, -1) })).toBe("history: more than 10 items");
  expect(answerRequestProblem({ question: "q", history: [{ role: "assistant", content: "x".repeat(4001) }] })).toBe("history.0.content: more than 4000 code points");
  expect(answerRequestProblem({ question: "q", history: chat(6).slice(0, -1) })).toBeUndefined();
});

test("every question of a thirty-question chat is one the service takes, with the most recent turns as history", async () => {
  for (let questions = 1; questions <= 30; questions += 1) {
    const result = await generateText({ model: mirabaseAnswerModel({ client }), messages: chat(questions) });
    expect(result.text, `question ${questions}`).toBe("Friday [c1].");
    const body = sent().at(-1)!;
    expect(body.question).toBe(`Question ${questions}?`);
    const earlier = chat(questions).slice(0, -1);
    expect(body.history ?? []).toEqual(earlier.slice(-10));
    expect((body.history ?? []).length).toBe(Math.min(10, earlier.length));
  }
  // The seventh question is the first with more than ten earlier turns: the first question and its answer go.
  expect(sent()[6]?.history?.[0]).toEqual({ role: "user", content: "Question 2?" });
  expect(sent()[6]?.history?.at(-1)).toEqual({ role: "assistant", content: "Answer 6." });
});

test("a question after a long answer is one the service takes: the long turn is cut to its beginning and marked", async () => {
  const long = "The plan has many steps. ".repeat(200); // 5,000 characters, an ordinary long answer
  const result = await generateText({ model: mirabaseAnswerModel({ client }), messages: chat(3, (index) => (index === 1 ? long : "Short.")) });
  expect(result.text).toBe("Friday [c1].");
  expect(result.warnings ?? []).toEqual([]);
  const [first, cut, ...rest] = sent()[0]?.history ?? [];
  expect(first).toEqual({ role: "user", content: "Question 1?" });
  expect(points(cut?.content ?? "")).toBe(4000);
  expect(cut?.content.endsWith("…")).toBe(true);
  expect(long.trim().startsWith(cut?.content.slice(0, -1) ?? "?")).toBe(true);
  expect(rest).toEqual([{ role: "user", content: "Question 2?" }, { role: "assistant", content: "Short." }]);
});

test("a long turn of characters outside the basic plane is cut by code points, never through a character", async () => {
  const emoji = "😀".repeat(4500); // 9,000 UTF-16 units, 4,500 code points
  await generateText({ model: mirabaseAnswerModel({ client }), messages: [{ role: "user", content: emoji }, { role: "assistant", content: `a${emoji}` }, { role: "user", content: "And?" }] });
  expect(sent()[0]?.history?.map((turn) => points(turn.content))).toEqual([4000, 4000]);
  expect(sent()[0]?.history?.[0]?.content).toBe(`${"😀".repeat(3999)}…`);
  expect(sent()[0]?.history?.[1]?.content).toBe(`a${"😀".repeat(3998)}…`);
});

test("a question longer than the service takes is cut to its end, and the call says so in a warning", async () => {
  const asked = `${"Background that goes on. ".repeat(250)}So when do we ship?`; // 6,269 characters
  const result = await generateText({ model: mirabaseAnswerModel({ client }), messages: [{ role: "user", content: asked }] });
  expect(result.text).toBe("Friday [c1].");
  const question = sent()[0]?.question ?? "";
  expect(points(question)).toBeLessThanOrEqual(4000);
  expect(points(question)).toBeGreaterThan(3990);
  expect(question.endsWith("So when do we ship?")).toBe(true);
  expect(result.warnings).toEqual([{ type: "other", message: "The question is longer than the 4000 characters Mirabase answers; its last 4000 were sent." }]);
  // The next question has the long one in its history, cut like any other turn.
  await generateText({ model: mirabaseAnswerModel({ client }), messages: [{ role: "user", content: asked }, { role: "assistant", content: "Friday." }, { role: "user", content: "Why?" }] });
  expect(points(sent()[1]?.history?.[0]?.content ?? "")).toBe(4000);
});

// What `examples/chat-with-your-files/app/api/chat/route.ts` does with the page's `useChat` messages.
test("a streamed chat as the example app sends it keeps answering past the seventh question and after a long answer", async () => {
  const ui: UIMessage[] = [];
  const ask = async (text: string) => {
    ui.push({ id: `u${ui.length}`, role: "user", parts: [{ type: "text", text }] });
    const errors: unknown[] = [];
    const result = streamText({
      model: mirabaseAnswerModel({ client, draft: "reasoning" }),
      messages: await convertToModelMessages(ui),
      onError: ({ error }) => void errors.push(error),
    });
    const answerText = await result.text;
    expect(errors, text).toEqual([]);
    ui.push({ id: `a${ui.length}`, role: "assistant", parts: [{ type: "text", text: answerText }] });
    return answerText;
  };
  for (let question = 1; question <= 9; question += 1) expect(await ask(`Question ${question}?`)).toBe("Friday [c1].");
  // The page holds one long assistant message, as after a long answer or a pasted document.
  ui.push({ id: "u-long", role: "user", parts: [{ type: "text", text: "Summarise the handbook." }] });
  ui.push({ id: "a-long", role: "assistant", parts: [{ type: "text", text: "A long summary. ".repeat(400) }] });
  expect(await ask("And the short version?")).toBe("Friday [c1].");
  expect(sent()).toHaveLength(10);
  expect(sent().every((body) => (body.history ?? []).length <= 10)).toBe(true);
});
