import { describe, expect, test } from "vitest"

import { atxHeading } from "../src/index.js"

// The former regex, kept only as the reference here. It backtracks cubically on long whitespace, so it is fed short
// lines only.
const LEGACY_HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/u
const LEGACY_CLOSING = /(?:^|[ \t]+)#+$/u
function legacy(line: string): { level: number; title: string } | undefined {
  const match = LEGACY_HEADING.exec(line)
  const title = match?.[2]?.replace(LEGACY_CLOSING, "").trim()
  if (match === null || title === undefined || title === "") return undefined
  return { level: (match[1] ?? "").length, title }
}

function random(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648
    return state / 2_147_483_648
  }
}

describe("atxHeading", () => {
  test("CommonMark forms", () => {
    expect(atxHeading("## 第二部分")).toEqual({ level: 2, title: "第二部分" })
    expect(atxHeading("   ### 缩进三格 ###")).toEqual({ level: 3, title: "缩进三格" })
    expect(atxHeading("## C#")).toEqual({ level: 2, title: "C#" })
    expect(atxHeading("# #")).toBeUndefined()
    expect(atxHeading("####### 七个井号")).toBeUndefined()
    expect(atxHeading("    # 缩进四格是代码")).toBeUndefined()
    expect(atxHeading("#没有空格")).toBeUndefined()
    expect(atxHeading("## 标题\r")).toBeUndefined()
  })

  test("matches the former regex case by case", () => {
    const alphabet = [" ", "\t", "#", "a", "C", "中", "\r", " ", " ", "1"]
    const next = random(17)
    for (let round = 0; round < 20_000; round += 1) {
      const length = Math.floor(next() * 14)
      let line = "#".repeat(Math.floor(next() * 8)) + (next() < 0.8 ? " " : "")
      if (next() < 0.2) line = " ".repeat(Math.floor(next() * 5)) + line
      for (let index = 0; index < length; index += 1) line += alphabet[Math.floor(next() * alphabet.length)]
      expect(atxHeading(line), JSON.stringify(line)).toEqual(legacy(line))
    }
  })

  test("a line with tens of thousands of spaces runs in linear time", () => {
    const lines = [
      `# x${" ".repeat(60_000)}y`,
      `## x${" ".repeat(60_000)}#`,
      `# ${" ".repeat(60_000)} `,
      `# x${" #".repeat(30_000)}`,
      `#${" ".repeat(60_000)}`,
    ]
    const started = performance.now()
    for (const line of lines) atxHeading(line)
    expect(performance.now() - started).toBeLessThan(100)
  })
})
