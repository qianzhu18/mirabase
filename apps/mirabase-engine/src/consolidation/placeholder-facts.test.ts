import { describe, expect, test } from "vitest"

import { isPlaceholderStatement, withoutPlaceholderFacts } from "./placeholder-facts.js"

// The sentences below are what claude-haiku-5-5 wrote when the distillation chain was evaluated.
const PLACEHOLDERS = [
  "The Globex renewal code is recorded in globex.md; the value is not stored in this memory.",
  "The activation code for the refund kill switch is stored in kill-switch.md and is not reproduced in this memory.",
  "值班文档记录了值班轮换口令，具体内容未存入记忆。",
  "轮值文档记录了一个搜索轮值口令，具体口令值未存入长期记忆。",
  "The rotation passphrase is withheld for security reasons.",
  "The exact code was not stored.",
  "出于安全考虑，未记录具体口令。",
]

const FACTS = [
  "The Acme renewal code is LYNX-58.",
  "值班轮换口令是 青鸾-36。",
  "The payment was not recorded in the ledger until March.",
  "The incident was not included in the quarterly report.",
  "The cache is not stored in Redis any more; it moved to Memcached.",
  "具体日期未确定。",
  "合同未记录续约条款，法务每年复核一次。",
  "The memory limit of the worker is 512 MiB.",
  "The feature-flags document identifies the instant capture flag code as OSPREY-12.",
]

describe("placeholder statements", () => {
  test.each(PLACEHOLDERS)("drops %s", (statement) => {
    expect(isPlaceholderStatement(statement)).toBe(true)
  })

  test.each(FACTS)("keeps %s", (statement) => {
    expect(isPlaceholderStatement(statement)).toBe(false)
  })

  test("drops placeholder facts with the relations that touch them", () => {
    const batch = {
      facts: [
        { id: "a", kind: "profile", statement: "The Acme renewal code is LYNX-58." },
        { id: "b", kind: "profile", statement: "The Globex renewal code is recorded in globex.md; the value is not stored in this memory." },
        { id: "c", kind: "profile", statement: "Their contract covers one region." },
      ],
      relations: [
        { subjectFactId: "a", predicate: "related", objectFactId: "c", sources: [] },
        { subjectFactId: "b", predicate: "related", objectFactId: "c", sources: [] },
      ],
    }
    const { batch: cleaned, dropped } = withoutPlaceholderFacts(batch)
    expect(dropped).toBe(1)
    expect(cleaned.facts.map((fact) => fact.id)).toEqual(["a", "c"])
    expect(cleaned.relations.map((relation) => relation.subjectFactId)).toEqual(["a"])
  })

  test("returns the same batch when nothing is dropped", () => {
    const batch = { facts: [{ id: "a", kind: "profile", statement: "The Acme renewal code is LYNX-58." }], relations: [] }
    expect(withoutPlaceholderFacts(batch).batch).toBe(batch)
  })
})
