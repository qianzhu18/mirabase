import { describe, expect, test } from "vitest"

import { parseTopicNaming, buildTopicNamingPrompt } from "../../adapters/topic-naming-prompt.js"
import { DEFAULT_CLUSTER_SETTINGS, REPRESENTATIVES, knnEdges, matchCommunities, planLane, representativesOf, type TopicUnit } from "./cluster.js"
import { graphFromEdges, louvain, modularity } from "./louvain.js"
import { keepsLabel, labelKeyOf, neutralLabel, neutralTerm } from "./naming.js"
import { normalize } from "./vectors.js"

// Deterministic pseudo-random numbers, so the synthetic vectors are the same on every run.
function rng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0
    return state / 2 ** 32
  }
}

const DIM = 64

function basis(groups: number, random: () => number): Float32Array[] {
  return Array.from({ length: groups }, () => normalize(Array.from({ length: DIM }, () => random() - 0.5)) as Float32Array)
}

function unitNear(key: string, base: Float32Array, noise: number, random: () => number): TopicUnit {
  const vector = normalize(Array.from(base, (value) => value + noise * (random() - 0.5))) as Float32Array
  return { key, vector, members: [{ factId: `distill:ent_${key}:f1`, entryId: `ent_${key}`, textKey: `t_${key}` }] }
}

function corpus(groups: number, perGroup: number, seed: number, noise = 0.25): TopicUnit[] {
  const random = rng(seed)
  const bases = basis(groups, random)
  return bases.flatMap((base, group) =>
    Array.from({ length: perGroup }, (_, index) => unitNear(`g${String(group)}-${String(index).padStart(3, "0")}`, base, noise, random)))
}

const groupOf = (key: string): string => key.split("-")[0] as string

describe("Louvain", () => {
  test("two dense cliques joined by one weak edge split in two; the result is deterministic", () => {
    const edges: [number, number, number][] = []
    for (let i = 0; i < 5; i += 1) for (let j = i + 1; j < 5; j += 1) edges.push([i, j, 1], [i + 5, j + 5, 1])
    edges.push([4, 5, 0.1])
    const graph = graphFromEdges(10, edges)
    const first = louvain(graph)
    expect(new Set(first.slice(0, 5)).size).toBe(1)
    expect(new Set(first.slice(5)).size).toBe(1)
    expect(first[0]).not.toBe(first[5])
    expect([...louvain(graph)]).toEqual([...first])
    expect(modularity(graph, first)).toBeGreaterThan(0.4)
  })

  test("isolated nodes stay alone; a higher resolution never gives fewer communities", () => {
    const graph = graphFromEdges(4, [[0, 1, 1]])
    const membership = louvain(graph)
    expect(new Set(membership).size).toBe(3)
    const ring = graphFromEdges(12, Array.from({ length: 12 }, (_, i) => [i, (i + 1) % 12, 1] as [number, number, number]))
    expect(new Set(louvain(ring, { resolution: 2 })).size).toBeGreaterThanOrEqual(new Set(louvain(ring, { resolution: 1 })).size)
  })
})

describe("planning a lane", () => {
  test("well separated groups become one topic each, every member pure", () => {
    const units = corpus(4, 8, 7)
    const plan = planLane(units, [])
    expect(plan.mode).toBe("full")
    expect(plan.topics).toHaveLength(4)
    for (const topic of plan.topics) expect(new Set(topic.unitKeys.map(groupOf)).size).toBe(1)
    expect(plan.unassigned).toEqual([])
  })

  test("groups smaller than the minimum stay unassigned", () => {
    const units = [...corpus(2, 6, 3), ...corpus(1, 2, 99).map((unit) => ({ ...unit, key: `small-${unit.key}` }))]
    const plan = planLane(units, [])
    expect(plan.topics.flatMap((topic) => topic.unitKeys).some((key) => key.startsWith("small-"))).toBe(false)
  })

  test("incremental: a few new units join their topic, ids and other members stay", () => {
    const all = corpus(3, 12, 11)
    const before = all.filter((unit) => !unit.key.endsWith("011"))
    const first = planLane(before, [])
    const previous = first.topics.map((topic, index) => ({ id: `kt_${String(index)}`, unitKeys: topic.unitKeys }))
    const second = planLane(all, previous)
    expect(second.mode).toBe("incremental")
    expect(second.retired).toEqual([])
    for (const topic of second.topics) {
      const old = previous.find((candidate) => candidate.id === topic.id)
      expect(old).toBeDefined()
      expect(topic.unitKeys).toEqual(expect.arrayContaining([...(old?.unitKeys ?? [])]))
      expect(new Set(topic.unitKeys.map(groupOf)).size).toBe(1)
    }
    expect(second.topics.flatMap((topic) => topic.unitKeys)).toHaveLength(all.length)
  })

  test("full recompute after a large change keeps the ids of topics whose core survived and retires the rest", () => {
    const units = corpus(3, 10, 5)
    const first = planLane(units, [])
    const previous = first.topics.map((topic, index) => ({ id: `kt_${String(index)}`, unitKeys: topic.unitKeys }))
    const gone = new Set(previous[0]?.unitKeys ?? [])
    const second = planLane(units.filter((unit) => !gone.has(unit.key)), previous)
    expect(second.mode).toBe("full")
    expect(second.retired).toEqual(["kt_0"])
    expect(second.topics.map((topic) => topic.id).sort()).toEqual(["kt_1", "kt_2"])
  })

  test("no units: every previous topic retires", () => {
    expect(planLane([], [{ id: "kt_a", unitKeys: ["x"] }])).toMatchObject({ topics: [], retired: ["kt_a"] })
  })

  test("matching is greedy by overlap and one-to-one", () => {
    const matched = matchCommunities([["a", "b", "c"], ["d", "e", "f"]], [
      { id: "kt_1", unitKeys: ["a", "b", "c", "d"] }, { id: "kt_2", unitKeys: ["a", "b"] }, { id: "kt_3", unitKeys: ["x"] },
    ], 0.5)
    expect([...matched.entries()]).toEqual([[0, "kt_1"]])
  })

  test("representatives are the units nearest the centroid", () => {
    const units = corpus(1, 9, 21, 0.1)
    const plan = planLane(units, [])
    const topic = plan.topics[0]
    if (topic === undefined) throw new Error("no topic")
    const reps = representativesOf(topic, new Map(units.map((unit) => [unit.key, unit])))
    expect(reps).toHaveLength(REPRESENTATIVES)
    expect(new Set(reps.map((unit) => unit.key)).size).toBe(REPRESENTATIVES)
  })

  test("a uniform group is one topic: the resolution's split is merged back", () => {
    const plan = planLane(corpus(1, 12, 5, 0.05), [])
    expect(plan.topics).toHaveLength(1)
    expect(plan.topics[0]?.unitKeys).toHaveLength(12)
  })

  test("a full recompute starts from the previous topics", () => {
    const units = corpus(3, 10, 13)
    const first = planLane(units, [])
    const previous = first.topics.map((topic, index) => ({ id: `kt_${String(index)}`, unitKeys: topic.unitKeys }))
    const forced = planLane(units, previous, { ...DEFAULT_CLUSTER_SETTINGS, maxUnassignedShare: -1 })
    expect(forced.mode).toBe("full")
    expect(forced.topics.map((topic) => [topic.id, topic.unitKeys])).toEqual(previous.map((topic) => [topic.id, topic.unitKeys]))
  })

  test("the settings are the frozen defaults", () => {
    expect(DEFAULT_CLUSTER_SETTINGS).toMatchObject({
      k: 40, minEdge: 0.12, resolution: 1, mergeAdjusted: 0.8, minUnits: 3, attachAdjusted: 0.3, matchJaccard: 0.5,
      crossSourceMinEdge: 0.4, sameSourceBoost: 0.4,
    })
  })

  test("source guard: a weak edge between facts of different files is dropped, one inside a file is kept and boosted; a file's facts on two subjects still split", () => {
    const random = rng(41)
    const [storyA, storyB] = basis(2, random)
    // Three unit vectors with pairwise cosine 0.3 (e_i + c·(1,1,1)): moderately similar, as facts sharing only some
    // wording are. Background 0, so the adjusted similarity is the cosine.
    const c = (-1.4 + Math.sqrt(1.96 + 2.52)) / 4.2
    const vectors = [0, 1, 2].map((axis) => normalize([0, 1, 2].map((at) => (at === axis ? 1 : 0) + c)) as Float32Array)
    const settings = { k: 2, minEdge: 0.12, crossSourceMinEdge: 0.4, sameSourceBoost: 0.4 }
    const background = 0
    const files = [new Set(["a"]), new Set(["b"]), new Set(["a"])]
    const edges = knnEdges(vectors, settings, background, files)
    const has = (i: number, j: number): [number, number, number] | undefined => edges.find((edge) => edge[0] === i && edge[1] === j)
    // Units 0 and 2 share file "a": the edge stays and carries the boost; 0–1 and 1–2 cross files and fall below 0.4.
    expect(has(0, 2)?.[2]).toBeCloseTo(0.7, 3)
    expect(has(0, 1)).toBeUndefined()
    expect(has(1, 2)).toBeUndefined()
    // Without source information every edge above minEdge is kept, unboosted.
    expect(knnEdges(vectors, settings, background).length).toBe(3)
    const fact = (story: Float32Array, file: string, index: number): TopicUnit => ({
      key: `${file}-${String(index)}`,
      vector: normalize(Array.from(story, (value) => value + 0.25 * (random() - 0.5))) as Float32Array,
      members: [{ factId: `distill:${file}:${String(index)}`, entryId: file, textKey: `t${file}${String(index)}` }],
    })
    const mixed = [
      ...Array.from({ length: 6 }, (_, index) => fact(storyA as Float32Array, "mixed", index)),
      ...Array.from({ length: 6 }, (_, index) => fact(storyB as Float32Array, "mixed", index + 6)),
    ]
    // A single file whose facts are about two unrelated subjects still splits.
    expect(planLane(mixed, []).topics.length).toBe(2)
  })
})

describe("naming decisions", () => {
  const inputs = [{ factId: "a", textKey: "1" }, { factId: "b", textKey: "1" }, { factId: "c", textKey: "1" }]
  const key = labelKeyOf(2, "m", "en", inputs)
  const current = { labelSource: "model" as const, labelLocked: false, labelKey: key, labelLanguage: "en", derivedFrom: ["a", "b", "c"] }
  const statements = new Map([["a", "1"], ["b", "1"], ["c", "1"], ["d", "1"]])

  test("the key does not depend on input order", () => {
    expect(labelKeyOf(2, "m", "en", [...inputs].reverse())).toBe(key)
    expect(labelKeyOf(3, "m", "en", inputs)).not.toBe(key)
  })

  test("a label is kept while its input facts are members with the same statement and overlap the representatives", () => {
    expect(keepsLabel(current, [...inputs, { factId: "d", textKey: "1" }], statements, 2, "m")).toBe(true)
    // An input was rewritten under the same id by a later distillation.
    expect(keepsLabel(current, inputs, new Map([...statements, ["a", "2"]]), 2, "m")).toBe(false)
    // An input left the topic (forgotten, closed, moved to another topic).
    expect(keepsLabel(current, inputs, new Map([["b", "1"], ["c", "1"]]), 2, "m")).toBe(false)
    // The prompt changed.
    expect(keepsLabel(current, inputs, statements, 3, "m")).toBe(false)
    // An owner's label is never replaced.
    expect(keepsLabel({ ...current, labelSource: "owner", labelLocked: true }, [], new Map(), 9, "x")).toBe(true)
    expect(keepsLabel({ ...current, labelSource: null, labelKey: null }, inputs, statements, 2, "m")).toBe(false)
  })

  test("neutral term: the most common title word, CJK by bigram, extensions and stop words ignored", () => {
    expect(neutralTerm(["billing-design.md", "billing-runbook.md", "Billing FAQ.txt"])).toBe("billing")
    expect(neutralTerm(["发布流程说明.md", "发布检查清单.md"])).toBe("发布")
    expect(neutralTerm(["a.md", "b.md"])).toBeUndefined()
    expect(neutralLabel(["x"])).toBe("Topic")
  })
})

describe("naming output validation", () => {
  test("accepts a plain label and one sentence; tidies quotes and the final period", () => {
    expect(parseTopicNaming('{"label": "\\"Release process.\\"", "description": "How releases are cut and checked."}'))
      .toEqual({ kind: "named", label: "Release process", description: "How releases are cut and checked." })
    expect(parseTopicNaming('{"label": "发布流程", "description": ""}')).toEqual({ kind: "named", label: "发布流程" })
  })

  test("discards invalid, empty, unsafe and overlong output", () => {
    expect(parseTopicNaming("not json")).toEqual({ kind: "discard", reason: "invalid_json" })
    expect(parseTopicNaming('["x"]')).toEqual({ kind: "discard", reason: "invalid_json" })
    expect(parseTopicNaming('{"label": 3}')).toEqual({ kind: "discard", reason: "invalid_json" })
    expect(parseTopicNaming('{"label": "", "description": ""}')).toEqual({ kind: "discard", reason: "no_subject" })
    expect(parseTopicNaming('{"label": "see https://x.y"}')).toEqual({ kind: "discard", reason: "unsafe" })
    expect(parseTopicNaming('{"label": "one two three four five six seven eight nine ten eleven"}')).toEqual({ kind: "discard", reason: "too_long" })
    expect(parseTopicNaming(`{"label": "${"很".repeat(25)}"}`)).toEqual({ kind: "discard", reason: "too_long" })
  })

  test("the prompt is deterministic JSON of clipped statements and file names", () => {
    const long = "x".repeat(900)
    const prompt = buildTopicNamingPrompt("en", [{ statement: "  The  budget is fixed " }, { statement: long }, { statement: " " }], ["a.md", "", "b.md"])
    expect(prompt).toBe(buildTopicNamingPrompt("en", [{ statement: "The budget is fixed" }, { statement: long }], ["a.md", "b.md"]))
    const parsed = JSON.parse(prompt) as { language: string; facts: string[]; files: string[] }
    expect(parsed.facts[0]).toBe("The budget is fixed")
    expect([...(parsed.facts[1] ?? "")].length).toBe(240)
    expect(parsed.files).toEqual(["a.md", "b.md"])
    expect(JSON.parse(buildTopicNamingPrompt(undefined, Array.from({ length: 12 }, (_, i) => ({ statement: `s${String(i)}` })))))
      .toEqual({ language: "auto", facts: ["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"] })
  })
})
