import { describe, expect, test } from "vitest"

import type { RoutedItem } from "./assemble.js"
import { CARD_NOTE, compactItemBlock, POINTER_NOTE, renderCompactContext } from "./compact-render.js"
import { cardText, CARD_SUMMARY_CHARS, focusedExcerpt, gradeDetail, markSuperseded, MAX_POINTERS, pointerSentence, pointerSlots, POINTERS_WITH_EXCERPTS, statedValues, WHOLE_TEXT, withoutRepeats, withoutWholeTextWhereMasked, type EntryCard } from "./graded-detail.js"
import { timeModeOf } from "./plan.js"

const item = (id: string, text: string, extra: Partial<RoutedItem> = {}): RoutedItem => ({
  entry_id: `ent_${id}`, version_id: `ver_${id}`, title: id, text, citation_id: `c${id}`, source: "knowledge", path: `/${id}.md`, ...extra,
})

describe("withoutRepeats", () => {
  test("the same text at two paths is kept once and the kept item names the copy", () => {
    const { items, dropped } = withoutRepeats([item("1", "Cache TTL is 300 seconds."), item("2", "cache ttl is  300 seconds.")])
    expect(dropped).toBe(1)
    expect(items.map((value) => value.entry_id)).toEqual(["ent_1"])
    expect(items[0]?.flags).toEqual([{ type: "duplicate", duplicate_of: ["ent_2"] }])
  })

  test("a memory item that restates a memory attached to a passage goes", () => {
    const passage = item("1", "Lin uses Neovim.", { memory: { id: "m1", kind: "profile", text: "Lin uses Neovim" } })
    const memory = item("2", "Lin uses Neovim", { source: "memory" })
    expect(withoutRepeats([passage, memory]).items).toEqual([passage])
  })
})

describe("markSuperseded (current-state tasks)", () => {
  const task = "What is the product cache TTL now?"
  const terms = ["product", "cache", "ttl", "now"]

  test("an older or undated item stating another value than the newest dated one is marked; one repeating it is not", () => {
    const items = [
      item("1", "Cache TTL is 300 s; Redis CPU now 40% at peak.", { stated_date: "2026-11-07" }),
      item("2", "Product cache TTL 120 s (was 300 s).", { stated_date: "2026-11-20" }),
      item("3", "Cache TTL is 120 s since 1.4.0.", { stated_date: "2026-11-21" }),
      item("4", "Cache TTL is 300 seconds (changed after load test)."),
      item("5", "We cache product documents in Redis."),
    ]
    const marked = markSuperseded(items, task, terms)
    expect(marked.map((value) => value.newer_source)).toEqual(["c3", undefined, undefined, "c3", undefined])
  })

  test("without a dated reference that states a value nothing is marked", () => {
    const items = [item("1", "Instant capture disabled.", { stated_date: "2026-11-21" }), item("2", "Instant capture stays disabled.")]
    expect(markSuperseded(items, "Is instant capture enabled right now?", ["instant", "capture", "enabled", "right", "now"])).toEqual(items)
  })

  test("dates, clock times and version strings are not values", () => {
    expect([...statedValues("On 2026-11-18 at 09:00 in 1.4.0 the TTL became 120 s")]).toEqual(["120"])
  })
})

describe("gradeDetail", () => {
  const plan = { fullItems: 2, purpose: "task" as const, time: "none" as const }

  test("the first items keep their passage, the rest are pointers, changes last, at most MAX_POINTERS", () => {
    const items = [
      item("m", "Prefers short answers.", { source: "memory" }),
      ...Array.from({ length: 10 }, (_, index) => item(String(index + 1), `Passage ${String(index + 1)}. Second sentence.`)),
      item("x", "Changed file.", { source: "changes" }),
    ]
    const graded = gradeDetail(plan, "passage", items)
    expect(graded[0]).toMatchObject({ source: "memory", detail: "full" })
    expect(graded.filter((value) => value.detail === "full").map((value) => value.entry_id)).toEqual(["ent_m", "ent_1", "ent_2"])
    expect(graded.filter((value) => value.detail === "pointer")).toHaveLength(MAX_POINTERS)
    expect(graded.at(-1)?.source).toBe("knowledge")
  })

  test("an audit keeps changes as evidence; a table row always keeps its text", () => {
    const changes = [item("1", "Changed file.", { source: "changes" })]
    expect(gradeDetail({ ...plan, purpose: "audit" }, "what changed", changes)[0]?.detail).toBe("full")
    const rows = [item("1", "a"), item("2", "b"), item("3", "| 4 | 2026-10-19 | auth |")]
    expect(gradeDetail(plan, "rows", rows, (value) => value.entry_id === "ent_3").map((value) => value.detail)).toEqual(["full", "full", "full"])
  })

  test("with cards: an item below the cutoff whose Entry has a card for its version is a card, others stay pointers", () => {
    const items = Array.from({ length: 5 }, (_, index) => item(String(index + 1), `Passage ${String(index + 1)}.`))
    const cards = new Map<string, EntryCard>([
      ["ent_3", { versionId: "ver_3", summary: "Cache design.", headings: ["Cache", "Rollout"] }],
      // A summary of another version is not this passage's card.
      ["ent_4", { versionId: "ver_other", summary: "Stale summary.", headings: [] }],
    ])
    const graded = gradeDetail(plan, "passage", items, () => false, cards)
    expect(graded.map((value) => value.detail)).toEqual(["full", "full", "card", "pointer", "pointer"])
    expect(graded[2]?.text).toBe("Cache design.\nOutline: Cache · Rollout")
    // Without the map the result is that of `graded`, byte for byte.
    expect(gradeDetail(plan, "passage", items, () => false, undefined)).toEqual(gradeDetail(plan, "passage", items))
    // A current-state item marked older stays a pointer even with a card.
    const marked = gradeDetail({ ...plan, time: "current" }, "x", [item("3", "Old.", { newer_source: "c1" }), item("1", "a"), item("2", "b")], () => false, cards)
    expect(marked.find((value) => value.entry_id === "ent_3")?.detail).toBe("pointer")
  })

  test("card text: summary cut at a boundary, at most eight headings", () => {
    const long = `${"Sentence one is here. ".repeat(40)}`
    expect(cardText({ versionId: "v", summary: long, headings: [] }).length).toBeLessThanOrEqual(CARD_SUMMARY_CHARS)
    const headings = Array.from({ length: 12 }, (_, index) => `H${String(index)}`)
    expect(cardText({ versionId: "v", summary: "S.", headings }).split(" · ")).toHaveLength(8)
  })

  test("a current-state task hands an item marked older over as a pointer", () => {
    const graded = gradeDetail({ ...plan, time: "current" }, "ttl now", [item("1", "Old value.", { newer_source: "c2" }), item("2", "New value.")])
    expect(graded.map((value) => [value.entry_id, value.detail])).toEqual([["ent_2", "full"], ["ent_1", "pointer"]])
  })
})

test("pointer sentence: the sentence matching the task, without heading marks, at most 160 characters", () => {
  expect(pointerSentence("# Runbook\n\n1. Check the status page.\n2. Clock skew over 60 seconds rejects tokens.", "clock skew")).toBe("Clock skew over 60 seconds rejects tokens.")
  expect(pointerSentence("# Title only", "x")).toBe("Title only")
  expect(pointerSentence(`${"word ".repeat(60)}`, "x").length).toBeLessThanOrEqual(161)
})

test("compact text: a pointer is one fetchable line and the pack ends with one note", () => {
  const pointer = item("1", "Clock skew over 60 seconds.", { detail: "pointer", stated_date: "2026-11-18", modified_at: "2026-11-28T10:00:00Z" })
  expect(compactItemBlock(pointer)).toBe("[c1] → /1.md · dated 2026-11-18 — Clock skew over 60 seconds.")
  expect(compactItemBlock({ ...pointer, path: undefined, is_current_version: false })).toBe("[c1] → ent_1@ver_1 · dated 2026-11-18; older version — Clock skew over 60 seconds.")
  expect(compactItemBlock({ ...pointer, detail: "full", newer_source: "c4", stated_date: undefined, modified_at: undefined })).toContain("differs from newer [c4]")
  expect(renderCompactContext({ items: [pointer] }).trimEnd().endsWith(POINTER_NOTE)).toBe(true)
  expect(renderCompactContext({ items: [{ ...pointer, detail: "full" }] })).not.toContain(POINTER_NOTE)
})

test("compact text: a card is a labelled block and the pack ends with the card note", () => {
  const card = item("1", "Cache design.\nOutline: Cache · Rollout", { detail: "card", stated_date: "2026-11-18" })
  expect(compactItemBlock(card)).toBe("[c1] ▤ /1.md · dated 2026-11-18\nCache design.\nOutline: Cache · Rollout")
  expect(renderCompactContext({ items: [card] }).trimEnd().endsWith(CARD_NOTE)).toBe(true)
  expect(renderCompactContext({ items: [{ ...card, detail: "pointer" }] })).not.toContain(CARD_NOTE)
})

test("time modes come from fixed word lists", () => {
  expect(timeModeOf("What is the product cache TTL now?", false)).toBe("current")
  expect(timeModeOf("How did the product cache TTL change over time, and why?", false)).toBe("timeline")
  expect(timeModeOf("缓存 TTL 的历史", false)).toBe("timeline")
  expect(timeModeOf("When do we ship v1?", false)).toBe("none")
  expect(timeModeOf("What is it now?", true)).toBe("as_of")
})

describe("focused excerpts (full items the budget bought beyond the tier's own count)", () => {
  const stamp = "[2024-03-14 (Thu) 10:05] "
  const conversation = [
    "Thanks again for the ride.",
    `${stamp}Priya: Morning Tomas! It has been a while.`,
    `${stamp}Tomas: Hi Priya! Still settling into the new job.`,
    `${stamp}Priya: I went to a community garden meeting yesterday.`,
    `${stamp}Tomas: That's big news. How did it go?`,
    `${stamp}Priya: Great. I also started a sailing class.`,
    `${stamp}Tomas: Love it. Talk soon!`,
  ].join("\n\n")
  const title = "Conversation between Priya and Tomas (session 1)"

  test("the message the task matches is kept with one message on each side, and … marks what was left out", () => {
    expect(focusedExcerpt(conversation, "What did Priya say about the community garden?", title)).toBe([
      "…",
      `${stamp}Tomas: Hi Priya! Still settling into the new job.`,
      `${stamp}Priya: I went to a community garden meeting yesterday.`,
      `${stamp}Tomas: That's big news. How did it go?`,
      "…",
    ].join("\n\n"))
  })

  test("the attached memory's words pick the message before the task's terms; names in the title are not terms", () => {
    expect(focusedExcerpt(conversation, "What is Priya doing these days?", title, "Priya started a sailing class.")).toBe([
      "…",
      `${stamp}Tomas: That's big news. How did it go?`,
      `${stamp}Priya: Great. I also started a sailing class.`,
      `${stamp}Tomas: Love it. Talk soon!`,
    ].join("\n\n"))
  })

  test("a memory anchor does not replace the task's terms: the messages the task asks about are kept too", () => {
    // The attached memory states one fact of the passage (the woodworking class); the task asks about something else.
    const long = [
      `${stamp}Ines: Hey Raf! Back from the trip?`,
      `${stamp}Rafael: We went camping by the lake last week.`,
      `${stamp}Ines: Sounds lovely.`,
      `${stamp}Rafael: The dogs loved it.`,
      `${stamp}Ines: I joined a woodworking class.`,
      `${stamp}Rafael: Love it.`,
      `${stamp}Ines: Anything else new?`,
      `${stamp}Rafael: Not much.`,
    ].join("\n\n")
    expect(focusedExcerpt(long, "Where did Rafael camp?", title, "Ines joined a woodworking class.")).toBe([
      `${stamp}Ines: Hey Raf! Back from the trip?`,
      `${stamp}Rafael: We went camping by the lake last week.`,
      `${stamp}Ines: Sounds lovely.`,
      `${stamp}Rafael: The dogs loved it.`,
      `${stamp}Ines: I joined a woodworking class.`,
      `${stamp}Rafael: Love it.`,
      "…",
    ].join("\n\n"))
  })

  test("a message that names a task term but scores below the best ones is kept on its own, without neighbours", () => {
    const mentions = [
      `${stamp}Omar: I painted a harbour and went hiking with my dog.`,
      `${stamp}Lena: Nice!`,
      `${stamp}Lena: How is the dog?`,
      `${stamp}Omar: Fine.`,
      `${stamp}Lena: Busy week here.`,
      `${stamp}Omar: Also went hiking again on Sunday.`,
      `${stamp}Lena: Cool.`,
      `${stamp}Omar: Bye.`,
    ].join("\n\n")
    // "painted" and "harbour" make the first message the best; the later "hiking" message is kept alone.
    expect(focusedExcerpt(mentions, "Omar painted a harbour and went hiking, what else?", "notes")).toBe([
      `${stamp}Omar: I painted a harbour and went hiking with my dog.`,
      `${stamp}Lena: Nice!`,
      "…",
      `${stamp}Omar: Also went hiking again on Sunday.`,
      "…",
    ].join("\n\n"))
  })

  test("a task word is compared without its inflection ending: camped finds camping, games finds game", () => {
    const text = ["Intro.", "Nothing.", "We went camping.", "Still nothing.", "More.", "The game was long.", "Tail.", "End."].join("\n\n")
    expect(focusedExcerpt(text, "Where did they go camped?", "notes")).toBe(["…", "Nothing.", "We went camping.", "Still nothing.", "…"].join("\n\n"))
    expect(focusedExcerpt(text, "Which games?", "notes")).toBe(["…", "More.", "The game was long.", "Tail.", "…"].join("\n\n"))
    // A root shorter than three letters keeps its ending: "used" is not compared as "us".
    expect(focusedExcerpt(["A.", "B.", "C.", "us here", "D.", "E."].join("\n\n"), "used", "notes")).toBe(["A.", "B.", "C.", "us here", "D.", "E."].join("\n\n"))
  })

  test("without any match the passage is returned as is, and so is a short passage", () => {
    expect(focusedExcerpt(conversation, "Where does Priya live?", title)).toBe(conversation)
    const short = `${stamp}Priya: Hi\n\n${stamp}Tomas: Hello\n\n${stamp}Priya: Bye`
    expect(focusedExcerpt(short, "garden", title)).toBe(short)
  })

  test("an excerpt that starts inside a message gets the nearest message time before it in front", () => {
    const text = ["Lead.", `${stamp}A: one`, "B: two", "A: three garden", "B: four", "A: five"].join("\n\n")
    expect(focusedExcerpt(text, "garden", "notes")).toBe(["…", `${stamp}B: two`, "A: three garden", "B: four", "…"].join("\n\n"))
  })

  test("a later paragraph of a long message gets that message's time, not the passage's first one", () => {
    const later = "[2024-04-02 (Tue) 09:10] "
    const text = [
      `${stamp}Tomas: How was the trip?`,
      `${later}Priya: Long story.`, "First we drove north.", "Then the car broke down.", "We ended up at a lighthouse hostel.", "It was lovely.",
      "[2024-04-03 (Wed) 08:00] Tomas: Wow.",
    ].join("\n\n")
    expect(focusedExcerpt(text, "Where was the lighthouse hostel?", title)).toBe(
      ["…", `${later}Then the car broke down.`, "We ended up at a lighthouse hostel.", "It was lovely.", "…"].join("\n\n"))
  })

  test("a paragraph of a message without a time gets no time; neither does one with no message before it", () => {
    const unknown = [
      `${stamp}Tomas: Hi.`, "[message time unknown] Priya: Long story.", "First we drove north.", "Then the car broke down.",
      "We ended up at a lighthouse hostel.", "It was lovely.", "[2024-04-03 (Wed) 08:00] Tomas: Wow.",
    ].join("\n\n")
    expect(focusedExcerpt(unknown, "Where was the lighthouse hostel?", title)).toBe(
      ["…", "Then the car broke down.", "We ended up at a lighthouse hostel.", "It was lovely.", "…"].join("\n\n"))
    const noneBefore = ["Intro.", "More intro.", "The lighthouse hostel was full.", "So we left.", `${stamp}Tomas: Later message.`, "Tail."].join("\n\n")
    expect(focusedExcerpt(noneBefore, "lighthouse hostel", "notes")).toBe(["…", "More intro.", "The lighthouse hostel was full.", "So we left.", "…"].join("\n\n"))
  })

  test("a `Key: value` line of a document keeps its key: only a message head's speaker label is set aside", () => {
    const sheet = ["# Project Atlas", "Owner: Dana", "Status: on track", "Region: EMEA", "Budget: 40k USD", "Deadline: 2027-01-15", "Sponsor: Lee"].join("\n\n")
    expect(focusedExcerpt(sheet, "What is the budget?", "atlas.md")).toBe(["…", "Region: EMEA", "Budget: 40k USD", "Deadline: 2027-01-15", "…"].join("\n\n"))
    const chinese = ["# 阿特拉斯项目", "负责人： 王丹", "状态： 正常", "地区： 华东", "预算： 四十万元", "截止： 明年一月", "赞助： 李雷"].join("\n\n")
    expect(focusedExcerpt(chinese, "预算是多少", "atlas.md")).toBe(["…", "地区： 华东", "预算： 四十万元", "截止： 明年一月", "…"].join("\n\n"))
    // Behind a message head the speaker label still does not count as content.
    const talk = [`${stamp}Budget: hello`, `${stamp}Ann: nothing here`, `${stamp}Ann: still nothing`, `${stamp}Bob: the budget is 40k`, `${stamp}Ann: ok`, `${stamp}Bob: bye`].join("\n\n")
    expect(focusedExcerpt(talk, "What is the budget?", "talk")).toBe(["…", `${stamp}Ann: still nothing`, `${stamp}Bob: the budget is 40k`, `${stamp}Ann: ok`, "…"].join("\n\n"))
  })

  test("a fenced code block is not cut: the excerpt runs to the end of the fence", () => {
    const text = ["Intro.", "Setup notes.", "Run the deploy script:", "```sh\nexport A=1", "deploy --target prod", "echo done\n```", "After that, check logs.", "Unrelated.", "Tail."].join("\n\n")
    expect(focusedExcerpt(text, "How do I run the deploy script?", "ops.md")).toBe(
      ["…", "Setup notes.", "Run the deploy script:", "```sh\nexport A=1", "deploy --target prod", "echo done\n```", "…"].join("\n\n"))
  })

  test("gradeDetail excerpts the full items past wholeItems and then keeps at most POINTERS_WITH_EXCERPTS pointers", () => {
    const passages = Array.from({ length: 12 }, (_, index) => item(String(index + 1), conversation, { title }))
    const graded = gradeDetail({ fullItems: 4, wholeItems: 2, purpose: "task", time: "none" }, "community garden", passages)
    expect(graded.map((value) => value.detail)).toEqual(["full", "full", "full", "full", ...Array.from({ length: POINTERS_WITH_EXCERPTS }, () => "pointer")])
    expect(graded.slice(0, 2).every((value) => value.text === conversation)).toBe(true)
    expect(graded.slice(2, 4).every((value) => value.text.startsWith("…") && value.text.includes("community garden"))).toBe(true)
    // Without excerpts (wholeItems equal to fullItems, or absent) nothing changes.
    const plain = gradeDetail({ fullItems: 2, wholeItems: 2, purpose: "task", time: "none" }, "community garden", passages)
    expect(plain.filter((value) => value.detail === "pointer")).toHaveLength(MAX_POINTERS)
    expect(plain.filter((value) => value.detail === "full").every((value) => value.text === conversation)).toBe(true)
  })

  test("an excerpt keeps its passage under WHOLE_TEXT, which no serialized form shows", () => {
    const passages = Array.from({ length: 4 }, (_, index) => item(String(index + 1), conversation, { title }))
    const graded = gradeDetail({ fullItems: 4, wholeItems: 2, purpose: "task", time: "none" }, "community garden", passages)
    expect(graded.map((value) => value[WHOLE_TEXT])).toEqual([undefined, undefined, conversation, conversation])
    const excerpt = graded[2]
    expect(JSON.stringify(excerpt)).not.toContain("the ride")
    expect(Object.keys(excerpt ?? {})).toEqual(Object.keys(graded[0] ?? {}))
    expect(compactItemBlock(excerpt as RoutedItem)).not.toContain("the ride")
    // A copy made by spreading still carries it.
    expect({ ...excerpt, citation_id: "c9" }[WHOLE_TEXT]).toBe(conversation)
  })

  test("a bought item in which nothing matches stays whole and does not narrow the pointers", () => {
    const passages = Array.from({ length: 12 }, (_, index) => item(String(index + 1), conversation, { title }))
    const graded = gradeDetail({ fullItems: 4, wholeItems: 2, purpose: "task", time: "none" }, "Where does Priya live?", passages)
    const full = graded.filter((value) => value.detail === "full")
    expect(full).toHaveLength(4)
    expect(full.every((value) => value.text === conversation && value[WHOLE_TEXT] === undefined)).toBe(true)
    expect(graded.filter((value) => value.detail === "pointer")).toHaveLength(MAX_POINTERS)
    // A bought passage short enough to stay whole is unchanged too, and the pack still has the fewer pointers.
    const short = `${stamp}Priya: Hi\n\n${stamp}Tomas: Hello\n\n${stamp}Priya: Bye`
    const brief = gradeDetail({ fullItems: 4, wholeItems: 2, purpose: "task", time: "none" }, "Where does Priya live?", passages.map((value) => ({ ...value, text: short })))
    expect(brief.filter((value) => value.detail === "full").every((value) => value.text === short)).toBe(true)
    expect(brief.filter((value) => value.detail === "pointer")).toHaveLength(POINTERS_WITH_EXCERPTS)
  })

  test("detail card keeps MAX_POINTERS slots for cards next to excerpts", () => {
    const passages = Array.from({ length: 12 }, (_, index) => item(String(index + 1), conversation, { title }))
    const cards = new Map<string, EntryCard>(passages.map((value) => [value.entry_id, { versionId: value.version_id, summary: "A talk between two friends.", headings: [] }]))
    const graded = gradeDetail({ fullItems: 4, wholeItems: 2, purpose: "task", time: "none", detail: "card" }, "community garden", passages, undefined, cards)
    expect(graded.filter((value) => value[WHOLE_TEXT] !== undefined)).toHaveLength(2)
    expect(graded.filter((value) => value.detail === "card")).toHaveLength(MAX_POINTERS)
    expect(pointerSlots({ detail: "card" }, graded)).toBe(MAX_POINTERS)
    expect(pointerSlots({ detail: "graded" }, graded)).toBe(POINTERS_WITH_EXCERPTS)
    expect(pointerSlots({ detail: "graded" }, graded.filter((value) => value[WHOLE_TEXT] === undefined))).toBe(MAX_POINTERS)
  })

  test("masking an excerpt drops the passage it was cut from, so it is matched on the masked text", () => {
    type Item = { readonly text: string; readonly [WHOLE_TEXT]?: string }
    const excerpt: Item = { text: "… the plan moved to May.", [WHOLE_TEXT]: "We met.\n\nThe plan moved to May." }
    const masked: Item = { ...excerpt, text: "… [removed at the user's request]" }
    const whole: Item = { text: "Kept as is." }
    const [first, second, third] = withoutWholeTextWhereMasked([excerpt, excerpt, whole], [masked, excerpt, whole])
    expect(first?.[WHOLE_TEXT]).toBeUndefined()
    expect(first?.text).toBe(masked.text)
    expect(second?.[WHOLE_TEXT]).toBe(excerpt[WHOLE_TEXT])
    expect(third).toBe(whole)
  })
})
