import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "vitest"

import { ABSTAIN_ANSWER, DEVELOPER_ABSTAIN_SENTINEL, isAbstainAnswer, isDeveloperAbstainAnswer, withoutDeveloperAbstain } from "./abstain.js"
import { CITATION_REPAIR_PROMPT, CITATION_REPAIR_PROMPT_DEVELOPER, SYSTEM_PROMPT, SYSTEM_PROMPT_DEVELOPER, SYSTEM_PROMPT_LABELED } from "../adapters/llm.js"

// The abstain sentence is a protocol between the engine and the answering model: the system prompt tells the model to
// output it, and `recall.ts` and `app.ts` match on it to clear citations and report `abstained`. If either side drifts,
// abstentions are treated as normal answers and no other test fails.

describe("abstain protocol: single source of truth", () => {
  test("the sentence is unchanged character for character", () => {
    expect(ABSTAIN_ANSWER).toBe("知识库里暂时没有这个问题的答案。")
  })

  test("the system prompts contain the sentence verbatim", () => {
    // The sentence the prompt asks for and the sentence the detector matches must be the same string constant.
    expect(SYSTEM_PROMPT).toContain(ABSTAIN_ANSWER)
    // The cloud prompt and the citation repair prompt must use the same constant.
    expect(SYSTEM_PROMPT_LABELED).toContain(ABSTAIN_ANSWER)
    // The developer API's own prompt is in English and still asks for the same sentence.
    // The developer answer prints its own token, which the server strips (`isDeveloperAbstainAnswer`).
    expect(SYSTEM_PROMPT_DEVELOPER).toContain(DEVELOPER_ABSTAIN_SENTINEL)
    expect(SYSTEM_PROMPT_DEVELOPER).not.toContain(ABSTAIN_ANSWER)
    expect(CITATION_REPAIR_PROMPT_DEVELOPER).toContain(DEVELOPER_ABSTAIN_SENTINEL)
    expect(CITATION_REPAIR_PROMPT).toContain(ABSTAIN_ANSWER)
  })

  test("isAbstainAnswer recognizes the model's abstention and the full sentence with the guidance suffix", () => {
    expect(isAbstainAnswer(ABSTAIN_ANSWER)).toBe(true)
    // `app.ts` sends the abstain sentence followed by guidance; that is still an abstention.
    expect(isAbstainAnswer(`${ABSTAIN_ANSWER}可以先收藏相关内容、换个问法，或开启联网搜索。`)).toBe(true)
    // The model sometimes adds a short phrase around the abstain sentence; it must still match.
    expect(isAbstainAnswer(`抱歉，${ABSTAIN_ANSWER}`)).toBe(true)
  })

  test("an answer abstains only when nothing but the abstain sentence, punctuation and citation markers remains", () => {
    expect(isAbstainAnswer(`${ABSTAIN_ANSWER}[1]`)).toBe(true)
    expect(isAbstainAnswer(`\n${ABSTAIN_ANSWER}\n`)).toBe(true)
  })

  test("a partial answer that abstains on only one part is not an abstention", () => {
    expect(isAbstainAnswer(`预算是两百万，已花一百二十万[1]。至于上线日期，${ABSTAIN_ANSWER}`)).toBe(false)
    expect(isAbstainAnswer(`${ABSTAIN_ANSWER}不过笔记里提到预算是两百万[1]。`)).toBe(false)
  })

  test("a normal answer is not taken for an abstention", () => {
    expect(isAbstainAnswer("")).toBe(false)
    expect(isAbstainAnswer("你上周把路由器固定到了一四九信道 [1]。")).toBe(false)
    // A bare `没有` is not an abstention: detection uses the full sentence fragment, not a keyword.
    expect(isAbstainAnswer("笔记里没有提到价格 [2]。")).toBe(false)
  })
})

// Guard: in the engine source (tests excluded), only `abstain.ts` may contain the abstain sentence literal.
describe("abstain protocol: no copied literals", () => {
  const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
  const OWNER = join(SRC_ROOT, "recall", "abstain.ts")
  const PHRASE = "没有这个问题的答案"

  function sourceFiles(dir: string): string[] {
    const found: string[] = []
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, item.name)
      if (item.isDirectory()) {
        found.push(...sourceFiles(full))
      } else if (item.name.endsWith(".ts") && !item.name.endsWith(".test.ts")) {
        found.push(full)
      }
    }
    return found
  }

  test("no source file other than abstain.ts contains the abstain sentence literal", () => {
    const offenders = sourceFiles(SRC_ROOT)
      .filter((file) => file !== OWNER)
      .filter((file) => readFileSync(file, "utf8").includes(PHRASE))
      .map((file) => relative(SRC_ROOT, file))
    expect(offenders).toEqual([])
  })

  test("the guard is effective: abstain.ts holds the sentence", () => {
    // The previous test also passes when every file is filtered out; this one closes that gap.
    expect(readFileSync(OWNER, "utf8")).toContain(PHRASE)
  })
})

describe("the developer abstain token", () => {
  test("alone, with citations or punctuation, it abstains; any other text is a partial answer", () => {
    expect(isDeveloperAbstainAnswer(DEVELOPER_ABSTAIN_SENTINEL)).toBe(true)
    expect(isDeveloperAbstainAnswer(` ${DEVELOPER_ABSTAIN_SENTINEL} [c1].`)).toBe(true)
    expect(isDeveloperAbstainAnswer("<< NO_ANSWER >>")).toBe(true)
    expect(isDeveloperAbstainAnswer(ABSTAIN_ANSWER)).toBe(true)
    expect(isDeveloperAbstainAnswer(`The release is Friday [c1]. ${DEVELOPER_ABSTAIN_SENTINEL}`)).toBe(false)
    expect(isDeveloperAbstainAnswer("The release is Friday [c1].")).toBe(false)
  })

  test("a partial answer loses the token and the App sentence, and is otherwise unchanged", () => {
    expect(withoutDeveloperAbstain(`The release is Friday [c1].\n\n${DEVELOPER_ABSTAIN_SENTINEL}`)).toBe("The release is Friday [c1].")
    expect(withoutDeveloperAbstain(`The release is Friday [c1]. ${ABSTAIN_ANSWER}`)).toBe("The release is Friday [c1].")
    expect(withoutDeveloperAbstain("The release is Friday [c1].\n")).toBe("The release is Friday [c1].\n")
  })
})
