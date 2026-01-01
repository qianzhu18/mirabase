import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { MESSAGES_PER_BATCH, type Plan, planExport, planLetta, planMem0, planZep, summarize } from "../src/index.js";

// The fixtures are made up for these tests: they follow the field names of each product's responses, with invented data.
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const skippedOf = (plan: Plan) => Object.fromEntries(plan.skipped.map(({ reason, count }) => [reason, count]));
const now = new Date("2026-11-26T00:00:00Z");

describe("Mem0", () => {
  test("a paged list: one memory per row, filed under its user or agent; stale rows left out", () => {
    const plan = planMem0(fixture("mem0-list.json"), { now });
    expect(plan.items.map((item) => [item.type, item.owner, item.type === "memory" ? item.text : "", item.type === "memory" ? item.memoryKind : ""])).toEqual([
      ["memory", "nora", "Prefers window seats on long flights", "preference"],
      ["memory", "nora", "Is allergic to shellfish", "decision"],
      ["memory", "omar", "Works at a bakery in Lyon", "decision"],
      ["memory", "agent:helpdesk", "Answers support tickets in French", "decision"],
    ]);
    expect(skippedOf(plan)).toEqual({ expired: 1, replaced: 1, empty: 1 });
    expect(summarize(plan).owners).toEqual({ nora: 2, omar: 1, "agent:helpdesk": 1 });
  });

  test("a bare array; a repeated statement is planned once and a long one becomes a text with its date", () => {
    const plan = planMem0(fixture("mem0-array.json"), { now });
    expect(plan.items.map((item) => item.type)).toEqual(["memory", "text"]);
    expect(skippedOf(plan)).toEqual({ duplicate: 1 });
    const long = plan.items[1];
    expect(long).toMatchObject({ type: "text", owner: "nora", occurredAt: "2026-02-03T10:00:00.000Z" });
    expect(long?.type === "text" && long.title.startsWith("Mem0 memory: Field notes.")).toBe(true);
  });

  test("an expiry date that has not passed is kept; a page with more to come says so", () => {
    const plan = planMem0({ results: [{ id: "x", memory: "Renew passport", user_id: "nora", expiration_date: "2027-01-01" }], next: "https://example.invalid/?page=2", relations: [] }, { now });
    expect(plan.items).toHaveLength(1);
    expect(plan.notes).toHaveLength(2);
  });

  test("keys are stable across runs and change with the content", () => {
    const first = planMem0(fixture("mem0-list.json"), { now }).items.map((item) => item.key);
    expect(planMem0(fixture("mem0-list.json"), { now }).items.map((item) => item.key)).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
    const edited = planMem0([{ id: "a1", memory: "Likes green tea", user_id: "nora" }]).items[0]?.key;
    expect(edited).not.toBe(planMem0([{ id: "a1", memory: "Likes oolong tea", user_id: "nora" }]).items[0]?.key);
    expect(first[0]).toMatch(/^migrate-mem0-[0-9a-f]{40}$/u);
  });

  test("something else is refused", () => {
    expect(() => planMem0({ hello: 1 })).toThrow(/Mem0 memory list/u);
  });
});

describe("Zep", () => {
  test("a thread's messages: speaker kind from role_type, tool and system lines dropped, id from the file name", () => {
    const plan = planZep(fixture("zep-thread-v3.json"), { name: "friday-call" });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]).toMatchObject({
      type: "conversation",
      owner: "nora",
      sessionId: "zep-friday-call",
      messages: [
        { role: "user", content: "Can you move my Friday call to Monday?", timestamp: "2026-05-02T10:00:00.000Z" },
        { role: "assistant", content: "Done. It is now Monday at 10.", timestamp: "2026-05-02T10:00:04.000Z" },
      ],
    });
    expect(skippedOf(plan)).toEqual({ message_role_tool: 1, message_role_system: 1 });
  });

  test("a bundle: threads, facts that still hold, text episodes; invalidated facts, message episodes and nodes left out", () => {
    const plan = planZep(fixture("zep-bundle.json"));
    expect(plan.items.map((item) => [item.type, item.owner])).toEqual([
      ["conversation", "nora"],
      ["memory", "nora"],
      ["text", "nora"],
    ]);
    expect(plan.items[0]).toMatchObject({ sessionId: "zep-trip-planning", title: "Zep thread trip-planning" });
    expect(plan.items[1]).toMatchObject({ text: "Nora plans to visit Kyoto in late November" });
    expect(plan.items[2]).toMatchObject({ title: "Zep episode: packing note", occurredAt: "2026-06-02T00:00:00.000Z" });
    expect(skippedOf(plan)).toEqual({ fact_no_longer_valid: 1, episode_of_a_thread_message: 1, graph_node: 1 });
  });

  test("a v4 page of edges: owner from user_uuid, and a note that more pages exist", () => {
    const plan = planZep(fixture("zep-edges-v4.json"));
    expect(plan.items).toMatchObject([{ type: "memory", owner: "u-omar", text: "Omar bakes sourdough on Sundays" }]);
    expect(plan.notes[0]).toContain("next_cursor");
  });

  test("the older session response with facts as strings, and a thread without an id is refused", () => {
    const plan = planZep({ messages: [{ role: "human", content: "hi" }], facts: ["Nora likes tea"], session_id: "s1" });
    expect(plan.items.map((item) => item.type)).toEqual(["conversation", "memory"]);
    expect(plan.items[0]).toMatchObject({ sessionId: "zep-s1", messages: [{ role: "user", content: "hi" }] });
    expect(() => planZep({ messages: [{ role: "user", content: "hi" }] })).toThrow(/no id/u);
    expect(() => planZep({ nothing: true })).toThrow(/Not a Zep response/u);
  });

  test("a long thread is cut into batches under one session id", () => {
    const messages = Array.from({ length: MESSAGES_PER_BATCH * 2 + 1 }, (_, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content: `line ${String(index)}` }));
    const plan = planZep({ thread_id: "long", messages });
    expect(plan.items.map((item) => (item.type === "conversation" ? [item.sessionId, item.messages.length] : []))).toEqual([
      ["zep-long", MESSAGES_PER_BATCH],
      ["zep-long", MESSAGES_PER_BATCH],
      ["zep-long", 1],
    ]);
    expect(new Set(plan.items.map((item) => item.key)).size).toBe(3);
  });
});

describe("Letta", () => {
  test("an agent file: blocks as files, the conversation without runtime events, tools left out", () => {
    const plan = planLetta(fixture("letta-agent-file.json"));
    expect(plan.items.map((item) => (item.type === "file" ? item.path : item.type))).toEqual([
      "/imports/letta/Travel-Buddy/human.md",
      "/imports/letta/Travel-Buddy/persona.md",
      "conversation",
      "/imports/letta/shared/team-notes-2026.md",
    ]);
    expect(plan.items[0]).toMatchObject({ text: "Name: Nora. Vegetarian. Prefers early dinners.\n" });
    expect(plan.items[2]).toMatchObject({
      sessionId: "letta-agent-0",
      title: "Letta agent Travel Buddy",
      messages: [
        { role: "user", content: "Book me a table for two on Saturday.", timestamp: "2026-07-01T09:01:00.000Z" },
        { role: "assistant", content: "Booked: Saturday, 19:30, table for two." },
        { role: "user", content: "Thanks!" },
        { role: "assistant", content: "Any time." },
      ],
    });
    expect(skippedOf(plan)).toEqual({ message_system: 1, event_login: 1, message_tool: 1, agent_file_tools: 1 });
  });

  test("archival passages become memories; deleted ones are left out", () => {
    const plan = planLetta(fixture("letta-passages.json"));
    expect(plan.items).toMatchObject([{ type: "memory", text: "Nora's favourite restaurant is Casa Verde." }]);
    expect(skippedOf(plan)).toEqual({ deleted_passage: 1 });
  });

  test("a message list from the API: user and assistant messages by message_type", () => {
    const plan = planLetta(fixture("letta-messages-api.json"));
    expect(plan.items[0]).toMatchObject({
      sessionId: "letta-agent-xyz",
      messages: [
        { role: "user", content: "What did I book?", timestamp: "2026-07-03T08:00:00.000Z" },
        { role: "assistant", content: "A table for two on Saturday." },
      ],
    });
    expect(skippedOf(plan)).toEqual({ message_reasoning_message: 1 });
  });

  test("an older single-agent file is read with a note", () => {
    const plan = planLetta({ core_memory: [{ label: "human", value: "Nora" }], messages: [{ role: "user", content: "hello" }] }, { name: "old-agent" });
    expect(plan.items.map((item) => item.type)).toEqual(["file", "conversation"]);
    expect(plan.items[1]).toMatchObject({ sessionId: "letta-old-agent" });
    expect(plan.notes[0]).toContain("older single-agent file");
    expect(() => planLetta({ nope: 1 })).toThrow(/Not a Letta agent file/u);
  });
});

test("an unknown source is refused", () => {
  expect(() => planExport("other" as "mem0", [])).toThrow(/Unknown source/u);
});
