import { expect, test } from "vitest"

import type { ChunkHit } from "../chunk-hit.js"
import { sameSubject } from "../recency.js"
import { newestFirstOnTopic } from "./route-context.js"

const hit = (id: string, score: number): ChunkHit => ({ chunk_id: id, score } as ChunkHit)
/** The hits in these cases are all about the same subject; the grouping cases are at the end of the file. */
const together = (): boolean => true
const DATES: Readonly<Record<string, string>> = { old: "2026-11-10", mid: "2026-11-12", new: "2026-11-16" }
const dateOf = (item: ChunkHit): string | undefined => DATES[item.chunk_id]
const all = (): boolean => true
const view = (hits: readonly ChunkHit[]): readonly (readonly [string, number])[] =>
  hits.toSorted((left, right) => right.score - left.score).map((item) => [item.chunk_id, item.score] as const)

test("the newest hit on a topic gets the highest score, even when input order is not score order", () => {
  expect(view(newestFirstOnTopic([hit("old", 0.8), hit("mid", 0.78), hit("new", 0.76)], all, dateOf, together)))
    .toEqual([["new", 0.8], ["mid", 0.78], ["old", 0.76]])
  // Rehydration returns hits in arbitrary order (here the older one first with a lower score): the newest already ranks
  // first and must not be displaced.
  expect(view(newestFirstOnTopic([hit("old", 0.16), hit("new", 0.18)], all, dateOf, together))).toEqual([["new", 0.18], ["old", 0.16]])
})

test("hits without a date, outside the band or off the topic stay in place", () => {
  const hits = [hit("old", 0.8), hit("undated", 0.79), hit("new", 0.75), hit("far", 0.5)]
  expect(view(newestFirstOnTopic(hits, all, (item) => (item.chunk_id === "far" ? "2027-01-01" : dateOf(item)), together)))
    .toEqual([["new", 0.8], ["undated", 0.79], ["old", 0.75], ["far", 0.5]])
  expect(newestFirstOnTopic(hits, (item) => item.chunk_id !== "new", dateOf, together)).toBe(hits)
})

test("a band with a single date has nothing to order and is returned unchanged", () => {
  const hits = [hit("a", 0.8), hit("b", 0.79)]
  expect(newestFirstOnTopic(hits, all, () => "2026-11-16", together)).toBe(hits)
  expect(newestFirstOnTopic([hit("a", 0.8)], all, dateOf, together)).toHaveLength(1)
})

// Reordering applies only within one subject. Only explicit identity counts: the same entry, the same web page or the
// same `subject_key`. Similar paths or titles do not.

type Doc = {
  readonly id: string; readonly score: number; readonly date: string
  readonly entry?: string; readonly source?: string; readonly keys?: readonly string[]
  /** Only describes the document's name: `sameSubject` ignores names. */
  readonly path?: string; readonly title?: string
}
const docs = (list: readonly Doc[]): { readonly hits: readonly ChunkHit[]; readonly date: (item: ChunkHit) => string | undefined; readonly topic: (left: ChunkHit, right: ChunkHit) => boolean } => {
  const byId = new Map(list.map((doc) => [doc.id, doc]))
  const ref = (item: ChunkHit) => {
    const doc = byId.get(item.chunk_id)
    return { entryId: doc?.entry ?? item.chunk_id, ...(doc?.source === undefined ? {} : { source: doc.source }), ...(doc?.keys === undefined ? {} : { subjectKeys: doc.keys }) }
  }
  return {
    hits: list.map((doc) => hit(doc.id, doc.score)),
    date: (item) => byId.get(item.chunk_id)?.date,
    topic: (left, right) => sameSubject(ref(left), ref(right)),
  }
}

test("a newer hit with a close score on a different subject is not swapped", () => {
  const { hits, date, topic } = docs([
    { id: "atlas", score: 0.9, date: "2026-11-01", path: "/atlas/status.md" },
    { id: "borealis", score: 0.81, date: "2026-11-15", path: "/borealis/status.md" },
  ])
  expect(newestFirstOnTopic(hits, all, date, topic)).toBe(hits)
})

test("similar names are not the same subject: deep shared folders, long shared titles, Chinese paths", () => {
  // Four shared words {team, projects, weekly, status} give a name Jaccard of 0.667; name matching would let Borealis
  // displace Atlas.
  const cases: readonly (readonly [Doc, Doc])[] = [
    [{ id: "atlas", score: 0.9, date: "2026-11-01", path: "/team/projects/weekly/atlas-status.md" }, { id: "borealis", score: 0.81, date: "2026-11-15", path: "/team/projects/weekly/borealis-status.md" }],
    [{ id: "atlas", score: 0.9, date: "2026-11-01", title: "Weekly project status report: Atlas" }, { id: "borealis", score: 0.81, date: "2026-11-15", title: "Weekly project status report: Borealis" }],
    [{ id: "atlas", score: 0.9, date: "2026-11-01", path: "/团队/项目周报/阿特拉斯进展.md" }, { id: "borealis", score: 0.81, date: "2026-11-15", path: "/团队/项目周报/北极光进展.md" }],
    [{ id: "atlas", score: 0.9, date: "2026-11-01", path: "/notes/atlas-status.md" }, { id: "borealis", score: 0.81, date: "2026-11-15", path: "/notes/borealis-status.md" }],
    // Names that differ only by date do not count either: they may be two issues of one report or two people's notes
    // with the same name. Reordering requires a shared `subject_key`.
    [{ id: "old", score: 0.8, date: "2026-11-10", path: "/status-1110.md" }, { id: "new", score: 0.76, date: "2026-11-16", path: "/status-1116.md" }],
    [{ id: "old", score: 0.8, date: "2026-11-10", title: "升级记录（11 月 10 日）" }, { id: "new", score: 0.76, date: "2026-11-16", title: "升级记录（11 月 16 日）" }],
  ]
  for (const pair of cases) {
    const { hits, date, topic } = docs(pair)
    expect(newestFirstOnTopic(hits, all, date, topic), JSON.stringify(pair)).toBe(hits)
  }
  // Two entries with different `subject_key` values are not the same subject.
  const keyed = docs([{ id: "atlas", score: 0.9, date: "2026-11-01", keys: ["atlas"] }, { id: "borealis", score: 0.81, date: "2026-11-15", keys: ["borealis"] }])
  expect(newestFirstOnTopic(keyed.hits, all, keyed.date, keyed.topic)).toBe(keyed.hits)
})

test("an ambiguous document cannot join two projects into one group: every pair in a group must be the same subject", () => {
  // `bridge` shares one `subject_key` with each side; connected components would merge Atlas and Borealis and put
  // Borealis's newer date first.
  const { hits, date, topic } = docs([
    { id: "atlas", score: 0.9, date: "2026-11-01", keys: ["atlas"] },
    { id: "bridge", score: 0.85, date: "2026-11-05", keys: ["atlas", "borealis"] },
    { id: "borealis", score: 0.81, date: "2026-11-15", keys: ["borealis"] },
  ])
  expect(view(newestFirstOnTopic(hits, all, date, topic))).toEqual([["bridge", 0.9], ["atlas", 0.85], ["borealis", 0.81]])
})

test("the same entry, web page or subject_key is swapped", () => {
  const versions = docs([{ id: "old", score: 0.8, date: "2026-11-10", entry: "ent-1" }, { id: "new", score: 0.76, date: "2026-11-16", entry: "ent-1" }])
  expect(view(newestFirstOnTopic(versions.hits, all, versions.date, versions.topic))).toEqual([["new", 0.8], ["old", 0.76]])
  const page = docs([
    { id: "old", score: 0.8, date: "2026-11-10", source: "https://example.com/status" },
    { id: "new", score: 0.76, date: "2026-11-16", source: "https://example.com/status" },
  ])
  expect(view(newestFirstOnTopic(page.hits, all, page.date, page.topic))).toEqual([["new", 0.8], ["old", 0.76]])
  const keyed = docs([
    { id: "old", score: 0.8, date: "2026-11-10", path: "/notes/core-version-1110.md", keys: ["core-version"] },
    { id: "new", score: 0.76, date: "2026-11-16", path: "/notes/core-version-1116.md", keys: ["core-version"] },
  ])
  expect(view(newestFirstOnTopic(keyed.hits, all, keyed.date, keyed.topic))).toEqual([["new", 0.8], ["old", 0.76]])
})

test("two topics are reordered separately and scores never move across topics", () => {
  const { hits, date, topic } = docs([
    { id: "atlas-old", score: 0.9, date: "2026-11-01", keys: ["atlas"] },
    { id: "borealis-old", score: 0.88, date: "2026-11-02", keys: ["borealis"] },
    { id: "atlas-new", score: 0.86, date: "2026-11-10", keys: ["atlas"] },
    { id: "borealis-new", score: 0.84, date: "2026-11-15", keys: ["borealis"] },
  ])
  expect(view(newestFirstOnTopic(hits, all, date, topic))).toEqual([["atlas-new", 0.9], ["borealis-new", 0.88], ["atlas-old", 0.86], ["borealis-old", 0.84]])
})
