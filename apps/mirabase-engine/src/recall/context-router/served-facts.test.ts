import { describe, expect, test } from "vitest"

import type { ChunkHit } from "../chunk-hit.js"
import type { ExplainRecorder } from "../retrieval-explain.js"
import type { RoutedItem } from "./assemble.js"
import { gradeDetail, WHOLE_TEXT } from "./graded-detail.js"
import { explainRoutedItems, servedFactsOf } from "./route-context.js"

// The context router matches served text back to hits, the same way `servedSearchFacts` does for search.

function factHit(chunkId: string, factId: string, text: string): ChunkHit {
  return {
    chunk_id: chunkId, entry_id: "ent_1", version_id: "ver_1", seq: 0, text, title: null, source_type: "api", source_id: null,
    space_id: null, tier: "memory", content_role: null, user_relation: null, relation_reason: null, score: 0.5,
    projection: { kind: "fact", fact_id: factId, statement: "陈述" },
  }
}

const delivered = (text: string, freshness?: string): { entry_id: string; version_id: string; text: string; freshness?: string } => ({
  entry_id: "ent_1", version_id: "ver_1", text, ...(freshness === undefined ? {} : { freshness }),
})

describe("servedFactsOf", () => {
  const hits = [factHit("c1", "distill:ent_1:f1", "第一段的第一句。第一段的第二句。"), factHit("c2", "distill:ent_1:f2", "第二段的第一句。")]

  test("records only the facts behind the served passage, not another passage of the same version", () => {
    expect(servedFactsOf(hits)([delivered("第二段的第一句。")])).toEqual(["distill:ent_1:f2"])
  })

  test("a passage trimmed by sentence still counts when its first sentence remains", () => {
    expect(servedFactsOf(hits)([delivered("第一段的第一句。")])).toEqual(["distill:ent_1:f1"])
  })

  test("adjacent chunks merged into one item count both hits", () => {
    expect(servedFactsOf(hits)([delivered("第一段的第一句。第一段的第二句。第二段的第一句。")]).toSorted()).toEqual(["distill:ent_1:f1", "distill:ent_1:f2"])
  })

  test("ignores other entries, fresh-buffer entries and hits that were not served", () => {
    expect(servedFactsOf(hits)([{ ...delivered("第一段的第一句。"), entry_id: "ent_2" }])).toEqual([])
    expect(servedFactsOf(hits)([delivered("第一段的第一句。", "pending_index")])).toEqual([])
    expect(servedFactsOf(hits)([])).toEqual([])
  })
})

describe("a focused excerpt that starts after its passage's first paragraph", () => {
  const stamp = "[2023-05-08 (Mon) 13:56] "
  const passage = [
    `${stamp}Priya: Hey Tom! Good to see you!`, `${stamp}Tomas: Hi Priya! Work keeps me busy.`, `${stamp}Priya: Work is fine.`,
    `${stamp}Tomas: Any news?`, `${stamp}Priya: I started a sailing class.`, `${stamp}Tomas: Love it. Talk soon!`,
  ].join("\n\n")
  const plainHit = (chunkId: string, text: string): ChunkHit => {
    const { projection: _projection, ...rest } = factHit(chunkId, "unused", text)
    return { ...rest, tier: "knowledge" }
  }
  const hit = plainHit("c9", passage)
  const other = plainHit("c8", "Another passage of the same file. It was not packed.")
  const whole: RoutedItem = {
    entry_id: "ent_1", version_id: "ver_1", title: "Conversation between Priya and Tomas", text: passage, citation_id: "c1", source: "knowledge",
    memory: { id: "distill:ent_1:f9", kind: "event", text: "Priya started a sailing class." },
  }
  const graded = gradeDetail({ fullItems: 1, wholeItems: 0, purpose: "task", time: "none" }, "What is Priya doing?", [whole])
  // What a handler sees: a renumbered copy.
  const excerpt: RoutedItem = { ...(graded[0] as RoutedItem), citation_id: "c2" }

  test("the excerpt does not contain the passage's first sentence, and nothing serialized shows the passage", () => {
    expect(excerpt.text.startsWith("…")).toBe(true)
    expect(excerpt.text).not.toContain("Good to see you")
    expect(excerpt[WHOLE_TEXT]).toBe(passage)
    expect(JSON.parse(JSON.stringify(excerpt))).toEqual({ ...whole, text: excerpt.text, citation_id: "c2", detail: "full" })
    expect(JSON.stringify(excerpt)).not.toContain("Good to see you")
  })

  test("the memory attached to it is recorded as served", () => {
    const served = servedFactsOf([hit, other], new Map([["c9", "distill:ent_1:f9"], ["c8", "distill:ent_1:f8"]]))
    expect(served([excerpt])).toEqual(["distill:ent_1:f9"])
    // Without the reference (the same text on a plain object) it would not be: this is what the reference is for.
    expect(served([{ entry_id: excerpt.entry_id, version_id: excerpt.version_id, text: excerpt.text }])).toEqual([])
  })

  test("explain names its own chunk instead of falling back to every chunk of the version", () => {
    const recorder = { hit: (chunkId: string) => ({ found_by: [{ branch: chunkId === "c9" ? "dense" : "lexical", rank: 1 }] }) } as unknown as ExplainRecorder
    expect(explainRoutedItems(recorder, [hit, other], [])([excerpt])).toEqual([{ found_by: [{ branch: "dense", rank: 1 }] }])
  })
})
