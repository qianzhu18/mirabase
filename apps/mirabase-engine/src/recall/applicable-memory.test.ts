import { describe, expect, test } from "vitest"

import {
  denseScores, lexicalScores, looksOutward, MAX_TASK_MEMORIES, referenceCenter, REFERENCE_REQUESTS, selectTaskMemories, taskTerms,
  TASK_MEMORY_FLOORS, termIdf, textHasTerm, type TaskMemoryCandidate,
} from "./applicable-memory.js"

const memory = (key: string, text: string, overrides: Partial<TaskMemoryCandidate> = {}): TaskMemoryCandidate => ({
  key, text, sensitive: false, pickable: true, vectors: [], ...overrides,
})

/** A unit vector at `degrees` in the plane of the first two axes. */
const at = (degrees: number): readonly number[] => [Math.cos(degrees * Math.PI / 180), Math.sin(degrees * Math.PI / 180), 0]

describe("taskTerms", () => {
  test("drops trailing sentence punctuation from Latin words and one-character terms", () => {
    expect(taskTerms("Book the Thai place for Friday.")).toEqual(expect.arrayContaining(["book", "thai", "place", "friday"]))
    expect(taskTerms("Book the Thai place for Friday.")).not.toContain("friday.")
  })

  test("cuts Chinese into bigrams", () => {
    expect(taskTerms("订周五的泰国菜")).toEqual(expect.arrayContaining(["周五", "泰国"]))
  })
})

describe("looksOutward", () => {
  test.each([
    ["Reply to Anna's email about the offsite", true],
    ["帮我写一封邮件给房东", true],
    ["把这周的周报发给老板", true],
    // Written for someone else without naming a channel.
    ["write a cover letter", true],
    ["draft a thank-you note", true],
    ["write my LinkedIn bio", true],
    ["draft a tweet", true],
    ["write a leave request to my boss", true],
    ["prepare my self-introduction", true],
    ["写简历", true],
    ["写请假说明", true],
    ["发朋友圈", true],
    ["写汇报", true],
    ["写通知", true],
    ["帮我跟老板请个假", true],
    ["朋友想把猫放我这儿养，帮我回她一下", true],
    ["Write a haiku about autumn leaves", true],
    // Sending or asking without one of the channel words, and plans written for someone.
    ["text my boss that I'm late", true],
    ["Text Sarah about dinner", true],
    ["forward this to HR", true],
    ["DM her about Friday", true],
    ["whatsapp Tom the address", true],
    ["ping Tom on Teams", true],
    ["let my team know I'm out", true],
    ["notify the landlord", true],
    ["remind my wife to call the plumber", true],
    ["respond to the recruiter", true],
    ["cc the manager on the thread", true],
    ["ask Tom if he can come", true],
    ["invite everyone to dinner", true],
    ["tailor my résumé for this job", true],
    ["update my resumé", true],
    ["write a plan for the team", true],
    ["Draft a budget for the client", true],
    ["write a reminder for the team", true],
    ["通知张三明天开会", true],
    ["把这个转给老师", true],
    ["提醒大家明天开会", true],
    ["帮我想想怎么跟老板说", true],
    ["写一份给客户的项目计划书", true],
    // Lowercase and common-noun recipients, other verbs of addressing someone, plans for a named person, and Chinese
    // forms without 的.
    ["text mom that I'm late", true],
    ["text the landlord", true],
    ["please text tom the address", true],
    ["ask tom if he can come", true],
    ["ask the landlord about the lease", true],
    ["ping tom", true],
    ["forward to HR", true],
    ["forward invoice to hr", true],
    ["compose an apology to my sister", true],
    ["apologize to my neighbor", true],
    ["congratulate Anna", true],
    ["thank my neighbor", true],
    ["reach out to my landlord", true],
    ["contact my landlord", true],
    ["call my landlord", true],
    ["Call Sarah about the keys", true],
    ["summarize this for my boss", true],
    ["translate this for my mom", true],
    ["leave a review for the restaurant", true],
    ["prepare a talk", true],
    ["give a talk to the class", true],
    ["create a poem", true],
    ["write a plan for my sister", true],
    ["write a budget for my girlfriend", true],
    ["write a plan for Sarah", true],
    ["给客户写个计划", true],
    ["给老板写份预算", true],
    ["问一下老板能不能调休", true],
    ["问问房东", true],
    ["发一条给她", true],
    ["发送给老板", true],
    ["联系房东", true],
    ["帮我给房东打个电话", true],
    // For the person themselves.
    ["pack my son's lunch", false],
    ["给孩子准备便当", false],
    ["给孩子准备一份便当", false],
    ["write a meal plan for my kids", false],
    ["write a packing list for Bali", false],
    ["write a plan for my son's birthday", false],
    ["write a weekly plan", false],
    ["book a table for my wife", false],
    ["summarize my blood test results", false],
    ["summarize the text the doctor gave me", false],
    ["tell me what I can eat tonight", false],
    ["send me a reminder at 8", false],
    ["remind me to call my mom", false],
    ["ask about my test results", false],
    ["ping localhost", false],
    ["call this function twice", false],
    ["run Postgres locally with docker compose", false],
    ["compose two functions in TypeScript", false],
    ["thank you, now plan my week", false],
    ["order contact lenses", false],
    ["prepare a talk with my son about screens", false],
    ["孩子发烧给他吃什么药", false],
    ["请问这个药能和酒一起吃吗", false],
    ["我的紧急联系人是谁", false],
    ["remind me to call the dentist", false],
    ["let me know if it rains tomorrow", false],
    ["write a plan for my week", false],
    ["写一份明天的计划", false],
    ["convert this text file to CSV", false],
    ["debug the forward pass", false],
    ["I look forward to the trip, plan it", false],
    ["有个 workshop 邀请我去讲一小时，要不要答应？", false],
    ["Book a table for Friday", false],
    ["帮我订周五的餐厅", false],
    ["prepare dinner for the family", false],
    ["make a packing list for Bali", false],
    ["write down my blood pressure readings", false],
    ["写一份购物清单", false],
    ["帮我看看体检报告", false],
    ["plan my week", false],
  ])("%s → %s", (task, outward) => {
    expect(looksOutward(task)).toBe(outward)
  })

  test("every task the first rule (channels only) took as outward still is", () => {
    const channelsOnly = /邮件|发给|回复|回信|消息|微信|群里|幻灯片|\bppt\b|周报|公告|帖子|发布|文案|\be-?mail\b|\breply\b|\bmessage\b|\bslack\b|\bpost\b|\bslides?\b|\bdeck\b|\bannouncement\b|\babstract\b|\bwrite to\b|\bsend\b/iu
    const tasks = [
      "Send Priya the migration plan", "post this in #general", "把幻灯片发到群里", "Write the commit message for these changes",
      "帮我改一下这段 abstract 的英文", "make slides for Monday", "回复一下客户的消息", "write to the landlord about the heating",
    ]
    for (const task of tasks) expect(channelsOnly.test(task) && looksOutward(task), task).toBe(true)
  })
})

describe("textHasTerm", () => {
  test("a Latin term is a word or the start of one with a plain ending", () => {
    expect(textHasTerm("allergic to peanuts", "peanut")).toBe(true)
    expect(textHasTerm("booked the flight", "book")).toBe(true)
    expect(textHasTerm("going to the party", "art")).toBe(false)
    expect(textHasTerm("i work at google", "go")).toBe(false)
    expect(textHasTerm("art class on tuesdays, a party later", "art")).toBe(true)
  })

  test("a Chinese term is found anywhere", () => {
    expect(textHasTerm("我对花生严重过敏", "花生")).toBe(true)
  })
})

describe("termIdf", () => {
  test("one shared word does not clear the lexical floor however many memories there are", () => {
    for (const n of [10, 43, 500, 5_000]) expect(termIdf(n, 1), String(n)).toBeLessThan(TASK_MEMORY_FLOORS.lexical)
    expect(termIdf(500, 1)).toBe(termIdf(43, 1))
    expect(termIdf(500, 100)).toBeLessThan(termIdf(500, 1))
  })

  test("below 43 memories it is the plain IDF", () => {
    expect(termIdf(20, 3)).toBeCloseTo(Math.log(1 + (20 - 3 + 0.5) / (3 + 0.5)), 10)
  })
})

describe("lexicalScores", () => {
  test("a term in many memories counts less than a term in one", () => {
    const candidates = [
      memory("a", "I run every morning before work"),
      memory("b", "My standup is every morning at 9:30"),
      memory("c", "My dentist is Dr. Weber"),
    ]
    const scores = lexicalScores("move my dentist appointment to the morning", candidates)
    expect(scores.get("c") ?? 0).toBeGreaterThan(scores.get("a") ?? 0)
    expect(scores.get("a")).toBe(scores.get("b"))
  })

  test("matching is case-insensitive", () => {
    expect(lexicalScores("PEANUTS", [memory("a", "allergic to peanuts")]).get("a") ?? 0).toBeGreaterThan(0)
  })
})

describe("referenceCenter and denseScores", () => {
  test("the center is the mean of unit vectors, whatever their lengths", () => {
    expect(referenceCenter([[2, 0], [0, 5]])).toEqual([0.5, 0.5])
    expect(referenceCenter([])).toBeUndefined()
    expect(referenceCenter([[1, 0], [1, 0, 0]])).toBeUndefined()
  })

  test("a dense score is the best of text and cues minus the task's cosine to the center", () => {
    const center = at(90)
    const candidate = memory("a", "", { vectors: [at(80), at(10)] })
    const score = denseScores(at(0), center, [candidate]).get("a") ?? Number.NaN
    expect(score).toBeCloseTo(Math.cos(10 * Math.PI / 180) - 0, 6)
    const shifted = denseScores(at(45), center, [candidate]).get("a") ?? Number.NaN
    expect(shifted).toBeCloseTo(Math.cos(35 * Math.PI / 180) - Math.cos(45 * Math.PI / 180), 6)
  })

  test("vectors of another dimension are ignored, and a candidate with none has no dense score", () => {
    const scores = denseScores(at(0), at(90), [memory("a", "", { vectors: [[1, 0]] }), memory("b", "", { vectors: [] })])
    expect(scores.has("a")).toBe(false)
    expect(scores.has("b")).toBe(false)
  })

  test("a center of another dimension gives no dense scores rather than uncentered ones", () => {
    expect(denseScores(at(0), [0, 1], [memory("a", "", { vectors: [at(10)] })]).size).toBe(0)
    expect(selectTaskMemories({ task: "plan dinner", taskVector: at(0), center: [0, 1], candidates: [memory("a", "", { vectors: [at(10)] })] })).toEqual([])
  })
})

describe("selectTaskMemories", () => {
  const center = at(90)
  // A cue straight on the task's direction: cos 1 minus the offset 0 (task at 0°, center at 90°).
  const strong = [at(0)]
  // cos(80°) ≈ 0.17: below the dense floor.
  const weak = [at(80)]

  test("picks on the dense channel above the floor and not below", () => {
    const picks = selectTaskMemories({
      task: "book a restaurant", taskVector: at(0), center,
      candidates: [memory("allergy", "severely allergic to peanuts", { vectors: strong }), memory("plant", "I water the ferns on Sundays", { vectors: weak })],
    })
    expect(picks.map((pick) => pick.key)).toEqual(["allergy"])
    expect(picks[0]?.channel).toBe("dense")
  })

  test("without a task vector only the lexical channel runs", () => {
    const candidates = [
      memory("allergy", "severely allergic to peanuts", { vectors: strong }),
      memory("satay", "my favourite peanut satay place is Warung Bali", { vectors: weak }),
      ...Array.from({ length: 8 }, (_unused, index) => memory(`filler${String(index)}`, `unrelated note ${String(index)}`)),
    ]
    // Three rare terms (about 2 each among ten memories) clear the lexical floor of 4; two would not.
    const picks = selectTaskMemories({ task: "book Warung Bali satay for Friday", candidates })
    expect(picks.map((pick) => pick.key)).toEqual(["satay"])
    expect(picks[0]?.channel).toBe("lexical")
  })

  test("a memory that is not pickable never comes back, but still counts towards the IDF", () => {
    const candidates = [memory("old", "my dentist is Dr. Weber", { pickable: false, vectors: strong }), memory("new", "my dentist is Dr. Weber now in Zurich")]
    const picks = selectTaskMemories({ task: "dentist", taskVector: at(0), center, candidates })
    expect(picks.map((pick) => pick.key)).not.toContain("old")
    expect(lexicalScores("dentist", candidates).get("new")).toBeLessThan(lexicalScores("dentist", [candidates[1] as TaskMemoryCandidate]).get("new") ?? 0)
  })

  test("a sensitive memory needs a stronger match", () => {
    // Centered score just over the plain floor, under floor + margin.
    const justOver = TASK_MEMORY_FLOORS.dense + TASK_MEMORY_FLOORS.sensitiveMargin / 2
    const angle = Math.acos(justOver) * 180 / Math.PI
    const plain = memory("plain", "", { vectors: [at(angle)] })
    const sensitive = memory("sensitive", "", { vectors: [at(angle)], sensitive: true })
    const picks = selectTaskMemories({ task: "plan dinner", taskVector: at(0), center, candidates: [plain, sensitive] })
    expect(picks.map((pick) => pick.key)).toEqual(["plain"])
  })

  test("a sensitive memory never goes into a task whose result is sent to someone else", () => {
    const sensitive = memory("diagnosis", "I was diagnosed with type 1 diabetes", { vectors: strong, sensitive: true })
    expect(selectTaskMemories({ task: "plan my meals this week", taskVector: at(0), center, candidates: [sensitive] })).toHaveLength(1)
    expect(selectTaskMemories({ task: "reply to the team email about lunch", taskVector: at(0), center, candidates: [sensitive] })).toHaveLength(0)
  })

  test("returns at most five, strongest first, ties by key", () => {
    const candidates = Array.from({ length: 8 }, (_unused, index) => memory(`m${String(index)}`, "", { vectors: [at(index === 7 ? 1 : 2)] }))
    const picks = selectTaskMemories({ task: "anything", taskVector: at(0), center, candidates })
    expect(picks).toHaveLength(MAX_TASK_MEMORIES)
    expect(picks[0]?.key).toBe("m7")
    expect(picks.slice(1).map((pick) => pick.key)).toEqual(["m0", "m1", "m2", "m3"])
  })

  test("nothing applies when the task matches nothing", () => {
    expect(selectTaskMemories({ task: "summarise this article", taskVector: at(0), center, candidates: [memory("a", "I live in Basel", { vectors: weak })] })).toEqual([])
  })
})

test("the reference requests are fixed: changing them changes every dense score", () => {
  expect(REFERENCE_REQUESTS).toHaveLength(40)
  expect(new Set(REFERENCE_REQUESTS).size).toBe(40)
})
