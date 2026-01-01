import { expect, test } from "vitest"

import { EDGE_CHARS, markedByDocument, namesOnlyAPlace, numeralOf, positionalReference, resolvePosition, type PositionalReference } from "./positional.js"

const reference = (task: string): PositionalReference => {
  const found = positionalReference(task)
  if (found === undefined) throw new Error(`no positional reference in: ${task}`)
  return found
}

test("reads Chinese ordinal units and keeps what is asked about the place", () => {
  expect(positionalReference("小说第二段，主人公的职业是什么？")).toEqual({
    kind: "unit", unit: "paragraph", ordinal: 2, word: "段", residual: "小说,主人公的职业是什么?",
  })
  expect(positionalReference("第十二章讲了什么")).toMatchObject({ unit: "chapter", ordinal: 12, word: "章", residual: "讲了什么" })
  expect(positionalReference("第2节的内容")).toMatchObject({ unit: "section", ordinal: 2, word: "节" })
  expect(positionalReference("第一部分的预算是多少")).toMatchObject({ unit: "part", ordinal: 1, word: "部分" })
  expect(positionalReference("第三回里谁出场了")).toMatchObject({ unit: "chapter", ordinal: 3, word: "回" })
  expect(positionalReference("报告最后一段说了什么")).toMatchObject({ unit: "paragraph", ordinal: "last" })
  expect(positionalReference("最后一章主角去了哪里")).toMatchObject({ unit: "chapter", ordinal: "last", residual: "主角去了哪里" })
})

test("reads English units by number, ordinal word and Roman numeral", () => {
  expect(positionalReference("In chapter 4 of the ferry story, what does the passenger give the ferryman?")).toEqual({
    kind: "unit", unit: "chapter", ordinal: 4, residual: "the ferry story, what does the passenger give the ferryman?",
  })
  expect(positionalReference("In the second paragraph of the report, what colour is the boat?")).toMatchObject({ unit: "paragraph", ordinal: 2 })
  expect(positionalReference("What does section three say about storage?")).toMatchObject({ unit: "section", ordinal: 3 })
  expect(positionalReference("What is the 3rd chapter about?")).toMatchObject({ unit: "chapter", ordinal: 3 })
  expect(positionalReference("Part IV of the report covers what?")).toMatchObject({ unit: "part", ordinal: 4 })
  expect(positionalReference("What is the last paragraph of the letter about?")).toMatchObject({ unit: "paragraph", ordinal: "last" })
})

test("reads the beginning and the end only next to a word for a document", () => {
  expect(positionalReference("小说结尾，被辞退的那个人原来是做什么的？")).toEqual({ kind: "edge", edge: "end", residual: "被辞退的那个人原来是做什么的?" })
  expect(positionalReference("小说开头，主人公讲的是哪部书？")).toMatchObject({ kind: "edge", edge: "start" })
  expect(positionalReference("文章末尾的结论是什么")).toMatchObject({ kind: "edge", edge: "end" })
  expect(positionalReference("At the start of the meeting notes, who is listed?")).toEqual({ kind: "edge", edge: "start", residual: "who is listed?" })
  expect(positionalReference("Near the end of the depot handbook, which phone number is given?")).toMatchObject({ kind: "edge", edge: "end" })
  expect(positionalReference("How does the story end?")).toMatchObject({ kind: "edge", edge: "end" })
})

test.each([
  "他第二次去北京是什么时候",
  "第二段婚姻持续了多久",
  "第三节课讲了什么",
  "第一回合谁赢了",
  "第一章程是哪年通过的",
  "他最后一段话说了什么",
  "最后一段时间他住在哪里",
  "项目的开头遇到了什么困难",
  "结尾怎么写比较好",
  "怎么写文章的开头",
  "I need a second opinion on this",
  "At the end of the day, what matters most?",
  "at the beginning of the year, what was revenue",
  "in the end, who won?",
  "What part of the plan is risky?",
  "Which section covers refunds?",
  "the first section chief was who",
  "the second half of the report",
  "part i wrote yesterday",
  "chapter and verse",
  "step 2 of the process",
  "What is the cart cache TTL?",
  "青禾站的巡检周期是多少",
])("is not a positional reference: %s", (task) => {
  expect(positionalReference(task)).toBeUndefined()
})

test("the first of two references wins", () => {
  expect(positionalReference("Compare chapter 1 and chapter 2")).toMatchObject({ unit: "chapter", ordinal: 1 })
})

test("a clause that only names a place is recognised", () => {
  expect(namesOnlyAPlace("小说第二段")).toBe(true)
  expect(namesOnlyAPlace("In chapter 4 of the story")).toBe(true)
  expect(namesOnlyAPlace("第二段讲了主人公的职业")).toBe(false)
  expect(namesOnlyAPlace("主人公的职业是什么")).toBe(false)
})

test("numerals: digits, Chinese, English words, canonical Roman", () => {
  expect([numeralOf("7"), numeralOf("十二"), numeralOf("二十"), numeralOf("一百零三"), numeralOf("twelfth"), numeralOf("iv"), numeralOf("３")]).toEqual([7, 12, 20, 103, 12, 4, 3])
  expect([numeralOf("iiii"), numeralOf("vx"), numeralOf("many")]).toEqual([undefined, undefined, undefined])
})

const ZH_STORY = [
  "我的一生",
  "",
  "第一段",
  "",
  "我幼年读过书，虽然不多。",
  "",
  "我记得好几段故事。",
  "",
  "第二段",
  "",
  "十五岁那年我去学徒。",
  "",
  "幸而我学了一门手艺。",
  "",
  "第三段",
  "",
  "后来我改了行。",
].join("\n")

test("a heading that names the unit gives the section it opens", () => {
  const range = resolvePosition(ZH_STORY, reference("小说第二段，主人公的职业是什么？"))
  expect(range?.how).toBe("heading")
  expect(ZH_STORY.slice(range?.start, range?.end)).toBe("第二段\n\n十五岁那年我去学徒。\n\n幸而我学了一门手艺。\n\n")
  const last = resolvePosition(ZH_STORY, reference("小说最后一段写了什么"))
  expect(ZH_STORY.slice(last?.start, last?.end)).toBe("第三段\n\n后来我改了行。")
  expect(resolvePosition(ZH_STORY, reference("小说第九段写了什么"))).toBeUndefined()
})

const EN_STORY = [
  "The Crossing",
  "",
  "Chapter 1",
  "",
  "The river was low that year. Nobody crossed before noon.",
  "",
  "The boat was painted green.",
  "",
  "Chapter 2: The Passenger",
  "",
  "She came at dusk and paid in salt.",
  "",
  "CHAPTER III",
  "",
  "He never saw her again.",
].join("\n")

test("English chapter headings match by digit, word or Roman numeral, whatever the task wrote", () => {
  const second = resolvePosition(EN_STORY, reference("What happens in chapter two of the story?"))
  expect(second?.how).toBe("heading")
  expect(EN_STORY.slice(second?.start, second?.end)).toBe("Chapter 2: The Passenger\n\nShe came at dusk and paid in salt.\n\n")
  const third = resolvePosition(EN_STORY, reference("In the third chapter, who is missing?"))
  expect(EN_STORY.slice(third?.start, third?.end)).toBe("CHAPTER III\n\nHe never saw her again.")
})

test("a table of contents does not win over the section with the body", () => {
  const text = ["Chapter 1", "Chapter 2", "", "Chapter 1", "", "First body.", "", "Chapter 2", "", "Second body, the real one."].join("\n")
  const range = resolvePosition(text, reference("What is in chapter 2?"))
  expect(text.slice(range?.start, range?.end)).toBe("Chapter 2\n\nSecond body, the real one.")
})

const HANDBOOK = [
  "# Depot Handbook",
  "",
  "## 1. Opening hours",
  "",
  "The depot opens at six.",
  "",
  "## 2. Keys",
  "",
  "Keys are signed out at the desk.",
  "",
  "### 2.1 Spare keys",
  "",
  "Spare keys stay in the safe.",
  "",
  "## 3. Meeting rooms",
  "",
  "The maximum is three people per room.",
  "",
  "## 4. Parking",
  "",
  "Park behind the gate.",
].join("\n")

test("sections and chapters fall back to numbered headings; a deeper heading stays inside its section", () => {
  const third = resolvePosition(HANDBOOK, reference("In section 3 of the handbook, what is the maximum?"))
  expect(third?.how).toBe("numbered")
  expect(HANDBOOK.slice(third?.start, third?.end)).toBe("## 3. Meeting rooms\n\nThe maximum is three people per room.\n\n")
  const second = resolvePosition(HANDBOOK, reference("What does section 2 say?"))
  expect(HANDBOOK.slice(second?.start, second?.end)).toContain("Spare keys stay in the safe.")
  expect(resolvePosition(HANDBOOK, reference("What does section 9 say?"))).toBeUndefined()
})

test("a numbered list is not a set of sections", () => {
  const text = ["Steps:", "1. Open the valve.", "2. Wait a minute.", "3. Close the valve.", "", "Done."].join("\n")
  expect(resolvePosition(text, reference("What does section 2 say?"))).toBeUndefined()
})

test("paragraphs are counted in the body, headings left out", () => {
  const second = resolvePosition(EN_STORY, reference("In the second paragraph of the story, what colour is the boat?"))
  expect(second?.how).toBe("ordinal")
  expect(EN_STORY.slice(second?.start, second?.end)).toBe("The boat was painted green.")
  const last = resolvePosition(EN_STORY, reference("What is the last paragraph of the story about?"))
  expect(EN_STORY.slice(last?.start, last?.end)).toBe("He never saw her again.")
  expect(resolvePosition(EN_STORY, reference("What is in paragraph 40?"))).toBeUndefined()
  // No blank lines: every line is a paragraph.
  const lines = "Title\nFirst line of the body.\nSecond line of the body.\nThird line."
  const range = resolvePosition(lines, reference("What does the second paragraph say?"))
  expect(lines.slice(range?.start, range?.end)).toBe("Second line of the body.")
})

test("prose stored one paragraph per line: blank lines separate chapters, lines are the paragraphs", () => {
  const long = (opening: string): string => `${opening}${"这一句话只是为了把这一行写得足够长。".repeat(12)}`
  const text = [`第一章\n${long("头一段。")}\n${long("次一段，船是红的。")}`, `第二章\n${long("又一段。")}`].join("\n\n")
  const range = resolvePosition(text, reference("小说第二自然段写了什么"))
  expect(range?.how).toBe("ordinal")
  expect(text.slice(range?.start, range?.end).startsWith("次一段，船是红的。")).toBe(true)
  expect(text.slice(range?.start, range?.end)).not.toContain("又一段")
})

test("only a heading says that the document itself has the place", () => {
  expect(markedByDocument({ start: 0, end: 1, how: "heading" })).toBe(true)
  expect(markedByDocument({ start: 0, end: 1, how: "numbered" })).toBe(true)
  expect(markedByDocument({ start: 0, end: 1, how: "ordinal" })).toBe(false)
  expect(markedByDocument({ start: 0, end: 1, how: "edge" })).toBe(false)
})

test("a chapter the document has no heading for resolves to nothing", () => {
  expect(resolvePosition("Just prose.\n\nMore prose, no headings at all.", reference("What happens in chapter 2?"))).toBeUndefined()
  expect(resolvePosition("   \n", reference("What happens in chapter 2?"))).toBeUndefined()
})

test("the beginning and the end are the first and last stretch of the text", () => {
  const text = `${"开".repeat(3_000)}${"尾".repeat(3_000)}`
  expect(resolvePosition(text, reference("小说开头写了什么"))).toEqual({ start: 0, end: EDGE_CHARS, how: "edge" })
  expect(resolvePosition(text, reference("小说结尾写了什么"))).toEqual({ start: text.length - EDGE_CHARS, end: text.length, how: "edge" })
  expect(resolvePosition("short", reference("How does the story end?"))).toEqual({ start: 0, end: 5, how: "edge" })
})
