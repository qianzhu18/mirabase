import { expect, test } from "vitest"

import { splitFoldedQuery, standaloneRetrievalQuery } from "./answer-history.js"

// The folded form is exactly what the App produces.
test("splits the App's folded query back into history and the current question", () => {
  expect(splitFoldedQuery("这篇文章的要点是什么 上一轮回答：有三点：一是慢读，二是做笔记，三是定期回顾。 第二点展开说说")).toEqual({
    question: "第二点展开说说",
    history: [
      { role: "user", content: "这篇文章的要点是什么" },
      { role: "assistant", content: "有三点：一是慢读，二是做笔记，三是定期回顾。" },
    ],
  })
})

test("answers flattened from several paragraphs keep their inner sentence breaks", () => {
  const folded = "Q3 同步改了什么？ 上一轮回答：改成了推送。 延迟降到 0.6 秒。 长连接多了三成。 那移动端有什么风险？"
  expect(splitFoldedQuery(folded)).toEqual({
    question: "那移动端有什么风险？",
    history: [
      { role: "user", content: "Q3 同步改了什么？" },
      { role: "assistant", content: "改成了推送。 延迟降到 0.6 秒。 长连接多了三成。" },
    ],
  })
})

test("an answer cut at the 1200-character cap without a sentence end splits at the cut", () => {
  const answer = "长".repeat(1_200)
  expect(splitFoldedQuery(`上一轮回答：${answer} 然后呢`)).toEqual({
    question: "然后呢",
    history: [{ role: "assistant", content: answer }],
  })
})

test("queries without the fold label, or with nothing after the answer, are left alone", () => {
  expect(splitFoldedQuery("测试服务器的登录口令是什么？")).toBeUndefined()
  expect(splitFoldedQuery("上一轮回答：只有回答没有问题。")).toBeUndefined()
})

const HISTORY = [
  { role: "user", content: "京都旅行的预算是多少？" },
  { role: "assistant", content: "京都旅行的预算是 12,000 元。" },
] as const

test("a self-contained question is retrieved on its own, never with the previous answer", () => {
  expect(standaloneRetrievalQuery("NAS 远程访问推荐用什么？", HISTORY, 4_000)).toBe("NAS 远程访问推荐用什么？")
  expect(standaloneRetrievalQuery("换个话题，我体检的 LDL 是多少？", HISTORY, 4_000)).toBe("换个话题，我体检的 LDL 是多少？")
})

test.each(["那签证要准备什么？", "住哪里呢？", "第二点展开说说", "确定是这个吗？", "之前的草稿里是多少？", "为什么"])(
  "%s borrows the previous user question (not the answer) for retrieval",
  (question) => {
    const query = standaloneRetrievalQuery(question, HISTORY, 4_000)
    expect(query).toBe(`京都旅行的预算是多少？ ${question}`)
    expect(query).not.toContain("12,000")
  },
)

test("without history the question is the query", () => {
  expect(standaloneRetrievalQuery("那签证要准备什么？", undefined, 4_000)).toBe("那签证要准备什么？")
})

// An English or multi-sentence current question must not be split in the middle.
test.each([
  ["英文问题里的 \". \" \"? \"", "上一轮回答：同步改成了推送。 What does e.g. mean? And why?", "What does e.g. mean? And why?"],
  ["中文追问里的 \"？ \"", "上一轮回答：同步改成了推送。 那移动端呢？ 风险大吗？", "那移动端呢？ 风险大吗？"],
  ["多行问题", "上一轮回答：改成了推送。 第一行问题\n第二行。 第三行？", "第一行问题\n第二行。 第三行？"],
])("the current question is kept whole: %s", (_label, folded, question) => {
  expect(splitFoldedQuery(folded)?.question).toBe(question)
})

test("an English answer and an English question cannot be told apart: the query is not split rather than split wrongly", () => {
  expect(splitFoldedQuery("上一轮回答：It moved to push. Latency dropped. What about mobile? Any risk?")).toBeUndefined()
  // A single English sentence end is unambiguous.
  expect(splitFoldedQuery("上一轮回答：It moved to push. What about mobile")?.question).toBe("What about mobile")
})

test("the standalone retrieval query never exceeds the query cap: the previous question keeps only its end", () => {
  const long = [{ role: "user", content: `${"旧".repeat(5_000)}京都的预算` }, { role: "assistant", content: "12,000 元。" }] as const
  const query = standaloneRetrievalQuery("那签证呢？", long, 4_000)
  expect(query.length).toBeLessThanOrEqual(4_000)
  expect(query.endsWith("京都的预算 那签证呢？")).toBe(true)
  // The current question already fills the limit: no earlier turn is added.
  expect(standaloneRetrievalQuery(`那${"签".repeat(3_998)}？`, long, 4_000)).toBe(`那${"签".repeat(3_998)}？`)
  // Never cuts inside a surrogate pair: when the earlier question is all emoji, whole characters remain.
  const emoji = standaloneRetrievalQuery("那呢？", [{ role: "user", content: "😀".repeat(10) }], 8)
  expect(emoji).toBe("😀😀 那呢？")
})

// English follow-ups also get the previous user question; otherwise retrieval runs on a follow-up with no topic.
const EN_HISTORY = [
  { role: "user", content: "What is in the Acme disaster-recovery plan?" },
  { role: "assistant", content: "It restores the primary database within four hours." },
] as const

test.each([
  "Can you elaborate on that?",
  "What are its risks?",
  "And the budget?",
  "What about the backup site?",
  "Why?",
  "Are you sure?",
  "Expand on the second point",
  "How long does it take?",
  "Any risks?",
])("English follow-up %s borrows the previous user question for retrieval", (question) => {
  const query = standaloneRetrievalQuery(question, EN_HISTORY, 4_000)
  expect(query).toBe(`What is in the Acme disaster-recovery plan? ${question}`)
  expect(query).not.toContain("four hours")
})

test.each([
  "What does the NAS guide recommend for remote access?",
  "What was my LDL in the last checkup?",
  "Which Rust articles did I save last week?",
  "Changing the subject, what is my LDL?",
  "On a different topic: how much did the Kyoto trip cost?",
  "By the way, what is my passport number?",
])("standalone English question %s is retrieved on its own", (question) => {
  expect(standaloneRetrievalQuery(question, EN_HISTORY, 4_000)).toBe(question)
})

// With two consecutive follow-ups the topic is in an earlier turn: walk back through the follow-ups to the latest
// self-contained question.
test("a second consecutive follow-up still carries the original topic", () => {
  const history = [
    ...EN_HISTORY,
    { role: "user", content: "Can you elaborate on that?" },
    { role: "assistant", content: "It also covers the backup site." },
  ] as const
  const query = standaloneRetrievalQuery("What are its risks?", history, 4_000)
  expect(query).toBe("What is in the Acme disaster-recovery plan? Can you elaborate on that? What are its risks?")
  expect(query).not.toContain("backup site")

  const zh = [...HISTORY, { role: "user", content: "那签证呢？" }, { role: "assistant", content: "需要提前一个月。" }] as const
  expect(standaloneRetrievalQuery("住哪里呢？", zh, 4_000)).toBe("京都旅行的预算是多少？ 那签证呢？ 住哪里呢？")
})

test("the chain stops at the latest self-contained question or an explicit topic switch", () => {
  const nas = [
    ...EN_HISTORY,
    { role: "user", content: "What does the NAS guide recommend for remote access?" },
    { role: "assistant", content: "A VPN." },
  ] as const
  expect(standaloneRetrievalQuery("Any risks?", nas, 4_000)).toBe("What does the NAS guide recommend for remote access? Any risks?")
  const switched = [
    ...EN_HISTORY,
    { role: "user", content: "On a different topic: how much did the Kyoto trip cost?" },
    { role: "assistant", content: "About 12,000 yuan." },
  ] as const
  expect(standaloneRetrievalQuery("Why?", switched, 4_000)).toBe("On a different topic: how much did the Kyoto trip cost? Why?")
})

test("with a tight cap the original topic wins over the follow-ups in between", () => {
  const history = [
    { role: "user", content: "What is in the Acme disaster-recovery plan?" },
    { role: "assistant", content: "Four hours." },
    { role: "user", content: `Can you elaborate on that? ${"more ".repeat(20)}` },
    { role: "assistant", content: "Sure." },
  ] as const
  const query = standaloneRetrievalQuery("What are its risks?", history, 70)
  expect(query.length).toBeLessThanOrEqual(70)
  expect(query).toBe("What is in the Acme disaster-recovery plan? What are its risks?")
})

// A "Why" question that names its own subject is not a follow-up and must not get an unrelated earlier topic.
test.each([
  "Why does PostgreSQL need VACUUM?",
  "How come Kafka keeps offsets per partition?",
])("self-contained %s is retrieved on its own", (question) => {
  expect(standaloneRetrievalQuery(question, EN_HISTORY, 4_000)).toBe(question)
})

test.each(["Why not?", "Why is that?", "Why so?", "How come?"])("bare %s is still a follow-up", (question) => {
  expect(standaloneRetrievalQuery(question, EN_HISTORY, 4_000)).toBe(`What is in the Acme disaster-recovery plan? ${question}`)
})

// A question of three words or fewer that names its own subject ("What is PostgreSQL?") switches topic and is not a
// follow-up. A later "What are its risks?" walks back to it and stops at PostgreSQL, without Acme.
test.each(["What is PostgreSQL?", "Why use PostgreSQL?", "讲讲 Go"])("short but self-contained %s is retrieved on its own", (question) => {
  expect(standaloneRetrievalQuery(question, EN_HISTORY, 4_000)).toBe(question)
})

test("a follow-up after a short self-contained question takes that question as its topic", () => {
  const history = [
    ...EN_HISTORY,
    { role: "user", content: "What is PostgreSQL?" },
    { role: "assistant", content: "A relational database." },
  ] as const
  expect(standaloneRetrievalQuery("What are its risks?", history, 4_000)).toBe("What is PostgreSQL? What are its risks?")
})

// Short self-contained forms ("What is X?", "Explain X", `什么是 X`) are recognized without capitalization, so a lowercase
// name still gets no earlier context.
test.each(["What is postgresql?", "What is inflation?", "Explain photosynthesis", "Why use postgres?", "Define latency", "什么是通胀？"])(
  "short standalone form %s is retrieved on its own even without a capitalised name",
  (question) => {
    expect(standaloneRetrievalQuery(question, EN_HISTORY, 4_000)).toBe(question)
  },
)

test.each(["Any risks?", "Pricing?", "Why?", "And Redis?", "Explain more", "What is it?", "Explain that", "What is this?", "Describe this", "Explain these"])("short %s without a named subject of its own is still a follow-up", (question) => {
  expect(standaloneRetrievalQuery(question, EN_HISTORY, 4_000)).toBe(`What is in the Acme disaster-recovery plan? ${question}`)
})
