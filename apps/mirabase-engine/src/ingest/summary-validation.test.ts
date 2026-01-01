import { describe, expect, test } from "vitest"

import { finalAnswerAfterSelfTalk, hasSelfTalk } from "./summary-validation.js"

// The summary claude-haiku-5-5 wrote for `/运维/故障手册.md` when the distillation chain was evaluated.
const STORED = [
  "这是一份接入延迟故障的处理手册，用于在延迟超过五分钟时按步骤处置。",
  "",
  "Ingest lag runbook content is Chinese, so the lead line must be Chinese, not an English summary. Wait, the rules say output dominant language: Chinese. Also the lead line must not start with \"这是\". Let me redo.",
  "",
  "接入延迟超过五分钟时，按本手册发现、处置并升级。",
  "",
  "## 处置步骤",
  "",
  "- 切换前暂停写入方的批量任务",
  "- 切换到备用集群 atlas-dr-2 后观察十五分钟",
].join("\n")

describe("summary self-talk", () => {
  test("the stored self-talk is recognized and cut to the final answer", () => {
    expect(hasSelfTalk(STORED)).toBe(true)
    const cut = finalAnswerAfterSelfTalk(STORED)
    expect(cut?.startsWith("接入延迟超过五分钟时")).toBe(true)
    expect(cut).not.toContain("Let me redo")
    expect(cut).not.toContain("这是一份")
  })

  test.each([
    "Wait, I should check the rules again.",
    "Hmm, the first line should not describe the document.",
    "Let me rewrite this in English.",
    "The instructions say the summary must be Chinese.",
    "等等，规则说首行必须是中文。",
    "规则写着输出要用中文。",
    "让我重新写一遍。",
    "Final answer:",
  ])("matches %s", (line) => {
    expect(hasSelfTalk(`Lead sentence.\n\n${line}\n\n- point`)).toBe(true)
  })

  test.each([
    "The rules say refunds over 100 USD need a second review.",
    "Wait times at the support desk dropped to four minutes",
    "- Operators must wait 15 minutes before switching back",
    "The lead engineer must approve every rollback.",
    "处理期间每十分钟在事故频道同步一次进展",
    "表格第一行必须是表头",
    "The first line must contain the column names",
    "规则要求必须在两天内提交复盘",
    "规则规定退款超过一百美元要复核",
    "Actually used capacity is 60% of the reserved amount",
  ])("leaves a summary alone: %s", (line) => {
    expect(hasSelfTalk(`Lead sentence.\n\n${line}`)).toBe(false)
  })

  test("nothing clean after the last self-talk line: no answer", () => {
    expect(finalAnswerAfterSelfTalk("Draft one.\n\nWait, let me redo.")).toBeUndefined()
    expect(finalAnswerAfterSelfTalk("Clean summary.")).toBe("Clean summary.")
  })
})
