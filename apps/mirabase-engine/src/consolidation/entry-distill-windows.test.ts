import { describe, expect, test } from "vitest"

import { renderConversation as renderAmlConversation } from "../conversations/transcript.js"
import { eventText } from "./content-attribution.js"
import type { DurableExtractionBatch } from "./consolidation-extraction.js"
import {
  DISTILL_WINDOW_MAX_CHARS,
  DISTILL_WINDOW_TIMEZONE,
  distillWindowRuns,
  mergeWindowBatches,
  planDistillWindows,
} from "./entry-distill-windows.js"
import type { EntryDistillationInput } from "./entry-distillation.js"

const START = Date.parse("2023-06-01T10:00:00.000Z")
const MINUTE_MS = 60_000

function conversation(lengths: readonly number[], at: (index: number) => number | undefined = (index) => START + index * MINUTE_MS) {
  return renderAmlConversation({
    messages: lengths.map((length, index) => {
      const timestamp = at(index)
      return {
        role: index % 2 === 0 ? "user" : "assistant",
        content: `needle-${index}. ${"word ".repeat(Math.ceil(length / 5))}`.slice(0, length),
        ...(timestamp === undefined ? {} : { timestamp }),
      }
    }),
  }).content
}

const input = (capturedAt = new Date(START).toISOString()): EntryDistillationInput => ({
  event: { id: "ent_window", capturedAt, content: { kind: "text", text: "" } },
  attribution: undefined,
  memoryConfirmed: true,
  timezone: DISTILL_WINDOW_TIMEZONE,
})

describe("planDistillWindows", () => {
  test("20 messages all land in windows: each within the limit, each a verbatim substring, adjacent windows overlap by one message", () => {
    const content = conversation(Array.from({ length: 20 }, () => 540))
    expect(content.length).toBeGreaterThan(10_000)
    const windows = planDistillWindows(content, new Date(START).toISOString())
    expect(windows.length).toBeGreaterThan(1)
    for (const window of windows) {
      expect(window.text.length).toBeLessThanOrEqual(DISTILL_WINDOW_MAX_CHARS)
      expect(content).toContain(window.text)
    }
    for (let index = 0; index < 20; index += 1) {
      expect(windows.some((window) => window.text.includes(`needle-${index}.`))).toBe(true)
    }
    for (const [index, window] of windows.slice(1).entries()) {
      const previous = windows[index]!.text
      const tail = previous.slice(previous.lastIndexOf("\n\n") + 2)
      expect(window.text.startsWith(tail)).toBe(true)
    }
  })

  test("content that fits yields one window timed by the first message", () => {
    const content = conversation([100, 100, 100])
    expect(planDistillWindows(content, "2020-01-01T00:00:00.000Z")).toEqual([
      { text: content, capturedAt: "2023-06-01T10:00:00.000Z", end: content.length },
    ])
  })

  test("two messages that do not fit one window do not overlap; the limit wins", () => {
    const content = conversation([4_000, 4_000, 4_000])
    const windows = planDistillWindows(content, new Date(START).toISOString())
    expect(windows).toHaveLength(3)
    expect(windows.map((window) => window.capturedAt)).toEqual([
      "2023-06-01T10:00:00.000Z", "2023-06-01T10:01:00.000Z", "2023-06-01T10:02:00.000Z",
    ])
  })

  test("an oversized message is cut into several windows without losing text or splitting a surrogate pair", () => {
    const body = "🌊".repeat(DISTILL_WINDOW_MAX_CHARS)
    const content = `[2023-06-01 (Thu) 10:00] user: ${body}`
    const windows = planDistillWindows(content, new Date(START).toISOString())
    expect(windows.map((window) => window.text).join("")).toBe(content)
    for (const window of windows) {
      expect(window.text.length).toBeLessThanOrEqual(DISTILL_WINDOW_MAX_CHARS)
      expect(window.text).toBe(Buffer.from(window.text, "utf8").toString("utf8"))
      expect(window.capturedAt).toBe("2023-06-01T10:00:00.000Z")
    }
  })

  test("an oversized message breaks at whitespace when possible", () => {
    const content = `[2023-06-01 (Thu) 10:00] user: ${"lorem ipsum ".repeat(1_200)}`
    const [first] = planDistillWindows(content, new Date(START).toISOString())
    expect(first?.text.endsWith(" ")).toBe(true)
  })

  test("content without message headers is cut by length and uses the fallback time", () => {
    const content = "x ".repeat(4_000)
    const windows = planDistillWindows(content, "2020-01-01T00:00:00.000Z")
    expect(windows.map((window) => window.text).join("")).toBe(content)
    expect(new Set(windows.map((window) => window.capturedAt))).toEqual(new Set(["2020-01-01T00:00:00.000Z"]))
  })

  test("a message with unknown time takes the previous message's time, or the fallback at the start", () => {
    const content = conversation([4_000, 4_000, 4_000, 4_000], (index) => (index === 1 ? START : index === 2 ? undefined : index === 0 ? undefined : START + 3 * MINUTE_MS))
    expect(planDistillWindows(content, "2020-01-01T00:00:00.000Z").map((window) => window.capturedAt)).toEqual([
      "2020-01-01T00:00:00.000Z", "2023-06-01T10:00:00.000Z", "2023-06-01T10:00:00.000Z", "2023-06-01T10:03:00.000Z",
    ])
  })

  test("a message header counts as a boundary only at the start of a message, not brackets inside the text", () => {
    const content = "[2023-06-01 (Thu) 10:00] user: see [note] here: done\n[2023-06-02 (Fri) 10:00] nothing"
    expect(planDistillWindows(content, new Date(START).toISOString())).toHaveLength(1)
  })
})

describe("distillWindowRuns", () => {
  test("a batch spanning days computes capturedAt and the date of each window from its first message", () => {
    const content = conversation([4_000, 4_000, 4_000], (index) => Date.parse("2023-06-01T23:58:00.000Z") + index * 2 * 60 * MINUTE_MS)
    const runs = distillWindowRuns(input("2023-06-01T23:58:00.000Z"), content)
    expect(runs.map((run) => run.prompt.split("\n")[0])).toEqual(["Date: 2023-06-01", "Date: 2023-06-02", "Date: 2023-06-02"])
    expect(runs.map((run) => run.input.event.capturedAt)).toEqual([
      "2023-06-01T23:58:00.000Z", "2023-06-02T01:58:00.000Z", "2023-06-02T03:58:00.000Z",
    ])
    expect(runs[0]?.prompt).toContain("Timezone: UTC")
  })

  test("UTC day boundary: an instant that is already the next day in Shanghai keeps its UTC date", () => {
    const content = "[2023-06-01 (Thu) 23:30] user: late night planning note."
    const [run] = distillWindowRuns(input("2023-06-01T23:30:00.000Z"), content)
    expect(run?.prompt.split("\n")[0]).toBe("Date: 2023-06-01")
  })

  test("the text in the prompt is not truncated at the 2000-character limit", () => {
    const content = conversation([1_500, 1_500, 1_500])
    const [run] = distillWindowRuns(input(), content)
    expect(run?.prompt).toContain("needle-2.")
    expect(run?.prompt).not.toContain('..."')
    expect(eventText({ id: "e", capturedAt: new Date(START).toISOString(), content: { text: content } })).toHaveLength(2000)
  })
})

describe("mergeWindowBatches", () => {
  const fact = (id: string, statement: string, quote: string, validFrom?: string) => ({
    id, kind: "profile", statement, sources: [{ rawEventId: "ent", quote }],
    ...(validFrom === undefined ? {} : { validFrom }),
  })

  test("statements equal after normalization keep the earliest window, merge sources, and move relation endpoints", () => {
    const first: DurableExtractionBatch = { facts: [fact("w0:a", "Nora moved to Lisbon.", "q1"), fact("w0:b", "Nora likes tea", "q2")], relations: [] }
    const second: DurableExtractionBatch = {
      facts: [fact("w1:a", "nora moved to lisbon", "q3"), fact("w1:c", "Nora opened a cafe", "q4")],
      relations: [{ subjectFactId: "w1:a", predicate: "引出", objectFactId: "w1:c", sources: [{ rawEventId: "ent", quote: "q3" }] }],
    }
    const merged = mergeWindowBatches([first, second])
    expect(merged.facts.map((row) => row.id)).toEqual(["w0:a", "w0:b", "w1:c"])
    expect(merged.facts[0]?.sources?.map((source) => source.quote)).toEqual(["q1", "q3"])
    expect(merged.relations).toEqual([
      { subjectFactId: "w0:a", predicate: "引出", objectFactId: "w1:c", sources: [{ rawEventId: "ent", quote: "q3" }] },
    ])
  })

  test("the same sentence on different dates yields two facts", () => {
    const merged = mergeWindowBatches([
      { facts: [fact("w0:a", "User went running", "q1", "2023-06-01")], relations: [] },
      { facts: [fact("w1:a", "User went running", "q2", "2023-06-05")], relations: [] },
    ])
    expect(merged.facts.map((row) => row.id)).toEqual(["w0:a", "w1:a"])
  })

  test("a relation whose endpoints merge into one fact is dropped and duplicate relations merge sources", () => {
    const relation = (subject: string, object: string, quote: string) => ({
      subjectFactId: subject, predicate: "引出", objectFactId: object, sources: [{ rawEventId: "ent", quote }],
    })
    const merged = mergeWindowBatches([
      { facts: [fact("w0:a", "A", "q1"), fact("w0:b", "B", "q2")], relations: [relation("w0:a", "w0:b", "q1")] },
      { facts: [fact("w1:a", "A", "q3"), fact("w1:b", "B", "q4"), fact("w1:c", "a", "q5")], relations: [relation("w1:a", "w1:b", "q3"), relation("w1:a", "w1:c", "q3")] },
    ])
    expect(merged.relations).toEqual([{ ...relation("w0:a", "w0:b", "q1"), sources: [{ rawEventId: "ent", quote: "q1" }, { rawEventId: "ent", quote: "q3" }] }])
  })

  test("a fact the model marks deleted is left out and does not swallow a valid fact with the same sentence", () => {
    const merged = mergeWindowBatches([
      { facts: [{ ...fact("w0:a", "A", "q1"), status: "deleted" as const }], relations: [] },
      { facts: [fact("w1:a", "A", "q2")], relations: [] },
    ])
    expect(merged.facts.map((row) => row.id)).toEqual(["w1:a"])
  })
})
