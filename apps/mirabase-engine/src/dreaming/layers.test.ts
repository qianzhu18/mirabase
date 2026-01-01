import { expect, test } from "vitest"

import { DECISION_KINDS, EVENT_KINDS, layerMaySleep, layerOf, layerSql, maySleepSql, RULE_KINDS } from "./layers.js"

test("each kind maps to its layer and the first matching rule wins", () => {
  const extractionKinds = [
    "task", "preference", "idea", "profile", "summary", "commitment", "decision", "experience", "workflow", "outcome", "failure", "lesson",
  ]
  const layers = Object.fromEntries(extractionKinds.map((kind) => [kind, layerOf({ kind, validFrom: null })]))
  expect(layers).toEqual({
    task: "decision", preference: "rule", idea: "knowledge", profile: "rule", summary: "knowledge", commitment: "rule",
    decision: "decision", experience: "event", workflow: "rule", outcome: "decision", failure: "event", lesson: "rule",
  })
  expect(layerOf({ kind: "progress", validFrom: null })).toBe("decision")
  expect(layerOf({ kind: "summary", validFrom: "2026-11-01" })).toBe("event")
  expect(layerOf({ kind: "idea", validFrom: "2026-11-01" })).toBe("event")
  expect(layerOf({ kind: "preference", validFrom: "2026-11-01" })).toBe("rule")
  expect(layerOf({ kind: "decision", validFrom: "2026-11-01" })).toBe("decision")
  expect(layerOf({ kind: "strategy", validFrom: null })).toBe("knowledge")
  expect(layerOf({ kind: null, validFrom: null })).toBe("knowledge")
})

test("only the rule layer never sleeps and the three kind lists are disjoint", () => {
  expect(layerMaySleep("rule")).toBe(false)
  for (const layer of ["decision", "event", "knowledge"] as const) expect(layerMaySleep(layer)).toBe(true)
  const all = [...RULE_KINDS, ...DECISION_KINDS, ...EVENT_KINDS]
  expect(new Set(all).size).toBe(all.length)
})

test("SQL fragments reference only the given alias and list the same kinds as the constants", () => {
  const layer = layerSql("x")
  for (const kind of [...RULE_KINDS, ...DECISION_KINDS, ...EVENT_KINDS]) expect(layer).toContain(`'${kind}'`)
  expect(layer).toContain("x.valid_from IS NOT NULL")
  expect(layer).not.toMatch(/\bf\./u)
  const sleep = maySleepSql("x")
  for (const kind of RULE_KINDS) expect(sleep).toContain(`'${kind}'`)
  expect(sleep).toContain("x.kind IS NULL")
})
