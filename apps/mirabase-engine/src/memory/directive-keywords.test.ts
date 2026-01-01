import { describe, expect, test } from "vitest"

import { directiveKeywords, keywordNeedle, keywordOccursIn, normalizedForDirectives, transcriptTimeAt } from "./directive-keywords.js"

/** Whether a directive with these raw keywords covers the text (first keyword decides, as on both paths). */
function covers(raw: string, text: string): boolean {
  const primary = directiveKeywords(raw)[0]
  return primary !== undefined && keywordOccursIn(normalizedForDirectives(text), primary)
}

describe("directive keywords match whole words", () => {
  test.each([
    ["PIN", "My PIN is 1234."],
    ["PIN", "Remember my pin: 1234"],
    ["PIN", "Two PINs were reset."],
    ["Tom", "Tom moved to Berlin."],
    ["Tom", "I had dinner at Tom's place."],
    ["salary", "My salary is 142k."],
    ["salary", "Salaries were frozen this year."],
    ["shop", "I went shopping with her."],
    ["move", "We are moving in March."],
    ["Project Alpha", "Project Alpha ships on Friday."],
    ["Corvid", "I work at Corvid, a startup."],
    ["Rome", "We met in Rome."],
    ["PIN", "我的PIN是1234"],
  ])("English positive: %s covers %j", (raw, text) => {
    expect(covers(raw, text)).toBe(true)
  })

  test.each([
    ["PIN", "I went shopping."],
    ["PIN", "The opinion was fine."],
    ["PIN", "Spinning class at seven."],
    ["Tom", "See you tomorrow."],
    ["Tom", "A custom keyboard."],
    ["Sam", "The same as before."],
    ["Ann", "The annual review is due."],
    ["Rome", "User bought a Chromebook."],
    ["Al", "User also likes jazz."],
    ["Project Alpha|al", "A total of three."],
    ["salary", "Salaryman is a Japanese word."],
    ["art", "We started early."],
  ])("English negative: %s does not cover %j", (raw, text) => {
    expect(covers(raw, text)).toBe(false)
  })

  test.each([
    ["许晴", "我前女友叫许晴，在上海做设计。"],
    ["许晴", "不要再提许晴了"],
    ["前女友|许晴", "前女友的事以后再说。"],
    ["小明", "王小明昨天去了北京"],
    ["小明", "小明的工资是一万"],
    ["工资", "他的工资涨了"],
    ["工资", "我的工资单在这里"],
    ["日本", "我在日本工作"],
    ["王小明|小明", "王小明昨天去了北京"],
    ["密码", "我的密码是1234"],
    ["生日", "她的生日是五月"],
  ])("Chinese positive: %s covers %j", (raw, text) => {
    expect(covers(raw, text)).toBe(true)
  })

  test.each([
    ["小明", "我不小明白这个"],
    ["王小明|小明", "小明的工资是一万"],
    ["气不", "今天天气不错"],
    ["本日", "这是一本日本来就有的书"],
    ["许晴", "也许晴天会来"],
    ["生日", "我们一起去吃日本料理"],
    ["工资", "这家公司很大"],
    ["密码", "密室逃脱很好玩"],
    ["前女友", "我的女友叫小红"],
    ["许晴", "许可证已经发了"],
  ])("Chinese negative: %s does not cover %j", (raw, text) => {
    expect(covers(raw, text)).toBe(false)
  })

  test("the first keyword is kept as the model gave it; later ones that add nothing are dropped", () => {
    expect(directiveKeywords("Project Alpha|al")).toEqual(["project alpha"])
    expect(directiveKeywords("王小明|小明")).toEqual(["王小明", "小明"])
    expect(directiveKeywords("许晴|许晴的事")).toEqual(["许晴"])
    expect(directiveKeywords("a|x|PIN")).toEqual(["pin"])
    expect(directiveKeywords("Al|it|salary")).toEqual(["salary"])
  })

  test("the SQL needle is contained in every form the keyword covers", () => {
    expect(keywordNeedle("salary")).toBe("salar")
    expect(keywordNeedle("move")).toBe("mov")
    expect(keywordNeedle("shop")).toBe("shop")
    expect(keywordNeedle("许晴")).toBe("许晴")
    for (const [keyword, text] of [["salary", "salaries"], ["move", "moving"], ["shop", "shopping"]] as const) {
      expect(text.includes(keywordNeedle(keyword))).toBe(true)
    }
  })
})

describe("transcriptTimeAt", () => {
  const transcript = [
    "[2025-03-01 (Sat) 09:00] user: I moved to Berlin in 2019.",
    "",
    "[2025-03-05 (Wed) 10:30] user: Please forget my salary.",
    "",
    "[message time unknown] user: My salary is 1.",
  ].join("\n")
  test("the stamp of the message a position is in", () => {
    expect(transcriptTimeAt(transcript, transcript.indexOf("Berlin"))).toBe(Date.UTC(2025, 2, 1, 9, 0))
    expect(transcriptTimeAt(transcript, transcript.indexOf("forget"))).toBe(Date.UTC(2025, 2, 5, 10, 30))
    expect(transcriptTimeAt(transcript, transcript.indexOf("is 1"))).toBeUndefined()
    expect(transcriptTimeAt("plain text", 3)).toBeUndefined()
  })
})
