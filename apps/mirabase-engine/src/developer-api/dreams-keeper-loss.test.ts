import { afterEach, describe, expect, test } from "vitest"

import { sweepMemoryLifecycle } from "../cloud-api/memory-lifecycle-sweep.js"
import { processUntilIdle } from "../ingest.js"
import type { ApiKeyFixture } from "./api-key-test-support.js"
import {
  answering, D4_ENV, dreamD4, generated, openD4World, scriptedJudge, seedPair, setD4, type D4World, type ScriptedJudge,
} from "./dreams-d4-test-support.js"
import { ok, send, TREE_SPACE } from "./dreams-test-support.js"

// A dreaming approval keeps one fact and closes the other with a suppression, so the closed fact's entry never distils
// it again. When the kept fact's source then goes away, the closed fact must come back: its own entry still states it.
// Before `memory_provenance` the memory was lost. The judge is a stub; routes, key, database and worker are real.

const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`

type Proposal = { readonly id: string; readonly plan?: { readonly keep: string; readonly close: readonly string[] } }

let fixture: ApiKeyFixture
let world: D4World

afterEach(async () => {
  await fixture.close()
})

async function open(judge: ScriptedJudge): Promise<void> {
  ({ fixture, world } = await openD4World(judge, D4_ENV))
  await setD4(world, "propose")
}

type Merged = { readonly keep: string; readonly close: string; readonly keepEntry: string; readonly closeEntry: string; readonly dreamId: string }

/** Two facts judged the same, the proposal approved: `keep` stays, `close` is closed in its favour. */
async function approved(): Promise<Merged> {
  const pair = await seedPair(world)
  const dream = await dreamD4(world)
  const proposal = (await ok<{ data: readonly Proposal[] }>(await send(world, "GET", `${PROPOSALS}?limit=100`))).data[0]
  if (proposal?.plan === undefined) throw new Error("no proposal")
  await ok(await send(world, "POST", `/v2/memory/proposals/${proposal.id}/approve`, {}))
  const keep = proposal.plan.keep
  const close = proposal.plan.close[0] ?? ""
  return {
    keep, close, dreamId: dream.id,
    keepEntry: keep === pair.left ? pair.leftEntry : pair.rightEntry,
    closeEntry: close === pair.left ? pair.leftEntry : pair.rightEntry,
  }
}

async function stored(id: string): Promise<{ readonly status: string; readonly review_state: string | null } | undefined> {
  return (await fixture.admin.query<{ status: string; review_state: string | null }>("SELECT status, review_state FROM facts WHERE id = $1", [id])).rows[0]
}

async function provenance(memoryId: string): Promise<readonly { readonly entry_id: string; readonly state: string; readonly origin: string; readonly via_memory_id: string | null }[]> {
  return (await fixture.admin.query<{ entry_id: string; state: string; origin: string; via_memory_id: string | null }>(
    "SELECT entry_id, state, origin, via_memory_id FROM memory_provenance WHERE memory_id = $1 ORDER BY origin DESC, entry_id",
    [memoryId],
  )).rows
}

async function inLedger(factId: string, entryId: string): Promise<boolean> {
  return (await fixture.admin.query("SELECT 1 FROM entry_distillations WHERE entry_id = $1 AND $2 = ANY(fact_ids)", [entryId, factId])).rows.length === 1
}

const count = async (sql: string): Promise<number> => (await fixture.admin.query<{ count: number }>(sql)).rows[0]?.count ?? 0

describe("the kept fact of a merge loses its source", () => {
  test("a merge joins the sources: the kept fact inherits the closed fact's rows, and the closed fact's own rows are retired", async () => {
    await open(answering("same"))
    const merged = await approved()
    expect(await provenance(merged.keep)).toEqual([
      { entry_id: merged.keepEntry, state: "live", origin: "source", via_memory_id: null },
      { entry_id: merged.closeEntry, state: "live", origin: "merge", via_memory_id: merged.close },
    ])
    expect(await provenance(merged.close)).toEqual([{ entry_id: merged.closeEntry, state: "retired", origin: "source", via_memory_id: null }])
    // A merge is not a replacement: no `updates` relation.
    expect(await count("SELECT count(*)::int AS count FROM memory_relations")).toBe(0)
    // While the kept fact stands there is nothing to bring back.
    expect(await sweepMemoryLifecycle(fixture.engine)).toMatchObject({ revived: 0 })
    expect((await stored(merged.close))?.status).toBe("deleted")
  })

  test("purging the kept fact's entry brings the closed fact back: in effect, in its ledger, suppression lifted, and the next distillation keeps it", async () => {
    await open(answering("same"))
    const merged = await approved()
    expect((await send(world, "POST", `/v2/entries/${merged.keepEntry}/purge`)).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect(await stored(merged.keep)).toBeUndefined()
    // Before the sweep the memory is gone from both sides: this is the state that used to be final.
    expect(await stored(merged.close)).toEqual({ status: "deleted", review_state: `superseded:dream:${merged.dreamId}` })

    expect(await sweepMemoryLifecycle(fixture.engine)).toMatchObject({ revived: 1 })
    expect(await stored(merged.close)).toEqual({ status: "active", review_state: null })
    expect(await inLedger(merged.close, merged.closeEntry)).toBe(true)
    expect(await provenance(merged.close)).toEqual([{ entry_id: merged.closeEntry, state: "live", origin: "source", via_memory_id: null }])
    expect(await count("SELECT count(*)::int AS count FROM memory_fact_links")).toBe(0)
    expect(await count("SELECT count(*)::int AS count FROM fact_suppressions")).toBe(0)
    expect((await fixture.admin.query<{ state: string }>("SELECT state FROM memory_dream_actions WHERE action = 'merge'")).rows).toEqual([{ state: "undone" }])
    const listed = (await ok<{ data: readonly { id: string }[] }>(await send(world, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`))).data
    expect(listed.map((memory) => memory.id)).toContain(merged.close)

    // Distilled again from scratch (the ledger row is dropped and rebuilt): without the lifted suppression the fact
    // would be filtered out here.
    await ok(await send(world, "PATCH", `/v2/entries/${merged.closeEntry}`, { memory_exclude: true }))
    await ok(await send(world, "PATCH", `/v2/entries/${merged.closeEntry}`, { memory_exclude: false }))
    await processUntilIdle(fixture.engine)
    expect((await stored(merged.close))?.status).toBe("active")
    // A second round finds nothing more to do.
    expect(await sweepMemoryLifecycle(fixture.engine)).toMatchObject({ revived: 0 })
  })

  test("trashing the kept fact's entry does the same, and restoring it brings the kept fact back beside the revived one", async () => {
    await open(answering("same"))
    const merged = await approved()
    expect((await send(world, "DELETE", `/v2/entries/${merged.keepEntry}`)).status).toBeLessThan(300)
    await processUntilIdle(fixture.engine)
    expect((await stored(merged.keep))?.status).toBe("deleted")
    expect(await sweepMemoryLifecycle(fixture.engine)).toMatchObject({ revived: 1 })
    expect(await stored(merged.close)).toEqual({ status: "active", review_state: null })

    await ok(await send(world, "POST", `/v2/entries/${merged.keepEntry}/restore`))
    await processUntilIdle(fixture.engine)
    expect((await stored(merged.keep))?.status).toBe("active")
    expect((await stored(merged.close))?.status).toBe("active")
  })

  test("a supersede records that the kept fact updates the closed one; losing the kept fact brings the old value back and removes the relation", async () => {
    // The newer member is the one written later (the second file, about Singapore); quotes are the statements without
    // their prefix, which appear in the text.
    await open(scriptedJudge((prompt, _signal, ids) => {
      const members = (JSON.parse(prompt) as { members: { id: string; statement: string }[] }).members
      const quoteOf = (id: string): string => (members.find((member) => member.id === id)?.statement ?? "").replace(/^[^：]*：/u, "")
      const newer = members.find((member) => member.statement.includes("新加坡"))?.id ?? ""
      return generated({ relation: "supersede", newer, evidence: ids.map((id) => ({ memory_id: id, quote: quoteOf(id) })), times: [] })
    }))
    const merged = await approved()
    expect((await fixture.admin.query<{ memory_id: string; related_memory_id: string; relation: string }>(
      "SELECT memory_id, related_memory_id, relation FROM memory_relations",
    )).rows).toEqual([{ memory_id: merged.keep, related_memory_id: merged.close, relation: "updates" }])
    // The old value's text does not support the new value: nothing is inherited.
    expect((await provenance(merged.keep)).map((row) => row.origin)).toEqual(["source"])
    expect((await send(world, "POST", `/v2/entries/${merged.keepEntry}/purge`)).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect(await sweepMemoryLifecycle(fixture.engine)).toMatchObject({ revived: 1 })
    expect((await stored(merged.close))?.status).toBe("active")
    expect(await count("SELECT count(*)::int AS count FROM memory_relations")).toBe(0)
  })

  test("a closed fact whose statement was forgotten in the meantime stays gone", async () => {
    await open(answering("same"))
    const merged = await approved()
    // The same sentence is forgotten through another entry's copy: a `forget` suppression in the cell.
    const scope = (await fixture.admin.query<{ scope: string }>("SELECT scope FROM fact_suppressions ORDER BY scope LIMIT 1")).rows[0]?.scope
    expect(scope).toBeDefined()
    await fixture.admin.query("UPDATE fact_suppressions SET reason = 'forget'")
    expect((await send(world, "POST", `/v2/entries/${merged.keepEntry}/purge`)).status).toBe(202)
    await processUntilIdle(fixture.engine)
    expect(await sweepMemoryLifecycle(fixture.engine)).toMatchObject({ revived: 0 })
    expect((await stored(merged.close))?.status).toBe("deleted")
  })
})
