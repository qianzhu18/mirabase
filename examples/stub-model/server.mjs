#!/usr/bin/env node
// A stand-in for an OpenAI-compatible chat model, for running the examples against `pnpm dev:stack` without a model
// key. It is not a language model: it quotes the sentence of the evidence or context that shares the most words with
// the question, cited; classification calls a user's conversation personal; memory distillation keeps every user
// sentence as a fact; other JSON requests get `{}`. Nothing leaves the machine.
//
//   node examples/stub-model/server.mjs            # listens on 127.0.0.1:4414 (STUB_MODEL_HOST, STUB_MODEL_PORT)
//
// STUB_MODEL_DOCUMENTS=on also treats saved files as the user's own notes: classification calls them personal and
// distillation keeps each sentence of a file as a fact. The starter deployment (compose.quickstart.yml) turns it on so
// that memories extracted from a file can be shown without a model.
//
// Point the engine at it in the core checkout's `.env.dev`:
//   LLM_BASE_URL=http://127.0.0.1:4414/v1
//   LLM_MODEL=stub-answer
//   LLM_API_KEY=stub-not-a-secret
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const port = Number(process.env.STUB_MODEL_PORT ?? 4414);
const host = process.env.STUB_MODEL_HOST ?? "127.0.0.1";
const documents = process.env.STUB_MODEL_DOCUMENTS === "on";
const log = process.env.STUB_MODEL_LOG;

function text(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("");
  return "";
}

/** Lower-cased words with a crude stem (abstaining, abstain -> abstain), so a question matches its evidence. */
const stem = (word) => word.replace(/(ing|ed|es|s)$/u, "") || word;
const words = (value) => new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(stem));
const META = /^(时间|来源|归因|状态|可信度|Time|Source|Attribution)[：:]/u;
const STOP = new Set("a an the and or but of to in on at for with by is are was were be i you we it my me do does what which who when where how should can".split(" "));

/** The sentence of these `[cN]` blocks that shares the most words with `question`, cited, or undefined. */
function bestSentence(blocks, question) {
  const asked = [...words(question)].filter((word) => !STOP.has(word));
  let best = { score: 0, text: undefined };
  for (const [id, body] of blocks) {
    const passage = body
      .split("\n")
      .filter((line) => !META.test(line.trim()))
      .map((line) => line.replace(/^\[[^\]\n]*\] (user|assistant): /u, ""))
      .join("\n");
    for (const sentence of passage.split(/(?<=[.!?。！？])\s+|\n+/u)) {
      const clean = sentence.replace(/^[\s>#*-]+/u, "").trim();
      if (clean === "") continue;
      const have = words(clean);
      const score = asked.filter((word) => have.has(word)).length;
      if (score > best.score) best = { score, text: `${clean.slice(0, 240)} [${id}]` };
    }
  }
  return best.text;
}

/** `[cN] header` blocks in a text, each with the lines under it. */
function blocksOf(text) {
  return [...text.matchAll(/^\[(c\d+)\][^\n]*\n([\s\S]*?)(?=^\[c\d+\]|^\S+：\s*$|^问题：|^Question:|^<\/mirabase_context>|(?![\s\S]))/gmu)].map(
    ([, id, body]) => [id, body],
  );
}

/**
 * Memory distillation: one fact per thing a user said in the batch, quoted verbatim, so the per-user memory example
 * has memories to show. A real model decides what is worth remembering; this one keeps every user sentence.
 */
function distill(prompt) {
  const facts = [];
  for (const line of prompt.split("\n")) {
    if (!line.startsWith("{") || !line.includes('"id"')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const date = String(event.capturedAt ?? "").slice(0, 10).replaceAll("-", "");
    const said = [...String(event.text ?? "").matchAll(/\] user: ([^\n]+)/gu)];
    if (said.length === 0 && documents) {
      facts.push(...documentFacts(event, date));
      continue;
    }
    for (const match of said) {
      const sentence = match[1].trim().slice(0, 300);
      if (sentence === "") continue;
      const slug = createHash("sha1").update(`${event.id}:${sentence}`).digest("hex").slice(0, 10);
      facts.push({
        id: `fact_${date}_preference_${slug}`,
        kind: "preference",
        statement: `The user said: ${sentence}`,
        status: "active",
        reviewState: "none",
        sources: [{ rawEventId: event.id, quote: sentence }],
      });
    }
  }
  return JSON.stringify({ memoryFacts: facts, episodeRelations: [] });
}

/** STUB_MODEL_DOCUMENTS=on: one fact per sentence of a file, quoted verbatim. Headings and list markers are dropped. */
function documentFacts(event, date) {
  const facts = [];
  const sentences = String(event.text ?? "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n")
    .split(/(?<=[.!?。！？])\s+|\n+/u)
    .map((sentence) => sentence.replace(/^[\s>*-]+/u, "").trim())
    .filter((sentence) => sentence.length >= 8 && /\s/u.test(sentence));
  for (const sentence of sentences.slice(0, 20)) {
    const quote = sentence.slice(0, 300);
    const slug = createHash("sha1").update(`${event.id}:${quote}`).digest("hex").slice(0, 10);
    facts.push({
      id: `fact_${date}_note_${slug}`,
      kind: "preference",
      statement: quote,
      status: "active",
      reviewState: "none",
      sources: [{ rawEventId: event.id, quote }],
    });
  }
  return facts;
}

/**
 * Classification: a user's own conversation is personal (so memories are distilled from it), anything else is
 * external material. A real model reads the content; this one only looks at the source type.
 */
function classify(prompt) {
  const tags = [];
  for (const line of prompt.split("\n")) {
    if (!line.startsWith("{") || !line.includes('"id"')) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const conversation = String(record.sourceType ?? "").includes("conversation") || documents;
    tags.push({
      rawEventId: record.id,
      collection: "notes",
      topics: [],
      contentRole: conversation ? "authored" : "consumed",
      userRelation: conversation ? "personal" : "external",
      relationReason: conversation ? "stub: a conversation with the user" : "stub: saved material",
      confidence: 0.6,
      readingSuitability: conversation ? "not_readable" : "uncertain",
    });
  }
  return JSON.stringify({ tags });
}

/**
 * The reply the stub gives to one chat request:
 * - a Mirabase answer request (the last message lists evidence as `[cN]` blocks and asks a question): the evidence
 *   sentence that shares the most words with the question, cited;
 * - a chat request with Mirabase context (`<mirabase_context>`, from a memory integration): the same, from the
 *   context, or a plain "nothing yet" when the context does not touch the question;
 * - memory distillation (the prompt asks for `memoryFacts`): see `distill`;
 * - classification (the prompt asks for `tags` with `userRelation`): see `classify`;
 * - anything else that wants JSON (classification): `{}`.
 */
export function reply(messages, body = {}) {
  const all = messages.map((message) => text(message.content));
  const last = all.at(-1) ?? "";
  const wantsJson = body.response_format !== undefined || /\bjson\b/iu.test(all[0]?.slice(0, 2000) ?? "");
  const evidence = blocksOf(last);
  if (evidence.length > 0) {
    const question = last.match(/(?:问题：|Question:)([\s\S]*)$/u)?.[1] ?? last;
    const first = evidence[0][1].split("\n").find((line) => line.trim() !== "" && !META.test(line.trim()) && !line.startsWith("#"));
    return bestSentence(evidence, question) ?? `${(first ?? "").trim().slice(0, 240)} [${evidence[0][0]}]`;
  }
  if (all[0]?.includes('"memoryFacts"') === true) return distill(last);
  if (all[0]?.includes('"userRelation"') === true && all[0].includes('"tags"')) return classify(last);
  if (wantsJson) return "{}";
  const context = all.find((value) => value.includes("<mirabase_context>"));
  const userTurns = messages.filter((message) => message.role === "user").map((message) => text(message.content));
  const question = userTurns.at(-1) ?? last;
  if (context !== undefined) {
    const found = bestSentence(blocksOf(context), question);
    if (found !== undefined) return `From your notes: ${found}`;
  }
  return "I have nothing on that yet.";
}

createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => {
    if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
      response.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const content = reply(messages, body);
    if (log) appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), messages, content })}\n`);
    const base = { id: "chatcmpl-stub", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: body.model ?? "stub" };
    if (body.stream === true) {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const piece of content.match(/.{1,24}/gsu) ?? []) {
        response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: piece } }] })}\n\n`);
      }
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      ...base,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }));
  });
}).listen(port, host, () => console.log(`stub model on http://${host}:${port}/v1 (not a real model)`));
