import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { ContextResponseSchema, RoutedContextFlagSchema } from "../contracts/context-contract.js"
import { processUntilIdle } from "../ingest.js"
import { fileClient, type Json } from "./file-test-support.js"
import { entryIdOf, openReadWorld, send, type ReadWorld } from "./read-root-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"
import { ok } from "./write-root-test-support.js"

// The `duplicate` flag of the context pack (`docs/duplicate-flag.md`): other entries in the same Space, readable by the
// caller, whose current content is byte-for-byte identical to this one. The main risk is a leak: no unreadable twin may
// count, or the flag itself says "there is a file you cannot see with the same content".
// The fixture is the read-root one (`read-root-test-support.ts`): the owner is alice, carol's read root is `/team`.
// Each group of cases uses its own nonsense words, and every text is shorter than 300 characters, so relate does not
// mark the older copy as superseded (this fixture has no external index either, so relate is skipped anyway).

type Flag = { readonly type: string; readonly duplicate_of?: readonly string[]; readonly citation_id?: string; readonly grant_id?: string }
type Item = { readonly entry_id: string; readonly version_id: string; readonly flags?: readonly Flag[] }
type Pack = { readonly items: readonly Item[]; readonly rendered?: { readonly text: string } }

let world: ReadWorld

beforeAll(async () => { world = await openReadWorld() }, 120_000)
afterAll(async () => { await world.fixture.close() })

async function pack(token: string, task: string, extra: Json = {}): Promise<Pack> {
  return ok<Pack>(await send(world, "POST", "/v2/retrieval/context", { task, tier: "fast", ...extra }, token))
}

/**
 * The pack items of these entries: the same text appears once per pack (`context-dedup.ts`), and score and id decide
 * which passage stays.
 */
function itemsOf(result: Pack, entryIds: readonly string[]): readonly Item[] {
  return result.items.filter((item) => entryIds.includes(item.entry_id))
}

function duplicateOf(item: Item | undefined): readonly string[] | undefined {
  return item?.flags?.find((flag) => flag.type === "duplicate")?.duplicate_of
}

/** The `duplicate_of` of every item must be exactly the other readable entries of its group (in creation order). */
function expectTwins(result: Pack, readable: readonly string[]): void {
  const items = itemsOf(result, readable)
  expect(items.length, JSON.stringify(result.items)).toBeGreaterThan(0)
  for (const item of items) {
    const others = readable.filter((id) => id !== item.entry_id)
    expect(duplicateOf(item), JSON.stringify(item.flags)).toEqual(others.length === 0 ? undefined : others)
  }
}

async function write(path: string, body: string, token = world.admin.token): Promise<string> {
  await world.files.write(path, body, {}, token)
  await processUntilIdle(world.fixture.engine)
  return entryIdOf(world, path)
}

describe("semantics", () => {
  test("two paths with the same bytes: the hit carries duplicate pointing at the other; different content does not; the text rendering writes duplicate", async () => {
    const body = "Quokkaline rollout notes: phase two starts Monday."
    const first = await write("/dup/one.md", body)
    const second = await write("/dup/two.md", body)
    const different = await write("/dup/three.md", "Quokkaline rollout notes: phase two starts Tuesday.")
    const result = await pack(world.admin.token, "quokkaline rollout phase", { render: "text" })
    expectTwins(result, [first, second])
    const other = itemsOf(result, [different])[0]
    expect(other, JSON.stringify(result.items)).toBeDefined()
    expect(duplicateOf(other)).toBeUndefined()
    expect(result.rendered?.text).toContain("duplicate")
    // The flag covers only current content: after one copy changes, neither is a duplicate.
    await write("/dup/two.md", `${body} Updated.`)
    const after = await pack(world.admin.token, "quokkaline rollout phase")
    for (const item of itemsOf(after, [first, second])) expect(duplicateOf(item)).toBeUndefined()
  })

  test("the /v1 response contract still rejects duplicate; the developer API flag shape accepts it", () => {
    const flag = { type: "duplicate", duplicate_of: ["ent_a"] }
    expect(RoutedContextFlagSchema.safeParse(flag).success).toBe(true)
    expect(RoutedContextFlagSchema.safeParse({ type: "duplicate", duplicate_of: [] }).success).toBe(false)
    const v1 = (flags: readonly Json[]) => ContextResponseSchema.safeParse({
      items: [{ entry_id: "ent_b", version_id: "ver_b", is_current_version: true, title: "", text: "t", citation_id: "c1",
        locator: { type: "heading", heading_path: [] }, locators: [{ type: "heading", heading_path: [] }], flags }],
      tokens_used: 1, budget_tokens: 500, tokenizer: "cl100k_base", omitted: { count: 0, max_score: null },
      scope_used: { space_ids: [], folder_ids: [] }, partial: false,
    }).success
    expect(v1([{ type: "superseded" }])).toBe(true)
    expect(v1([flag])).toBe(false)
  })
})

describe("only entries the caller can read count", () => {
  test("Space-scoped key and another Space: the same bytes in another Space never show, also for the owner's own key", async () => {
    const body = "Wallabyte quarterly ledger closes on the ninth."
    const space = await ok<{ id: string }>(await send(world, "POST", "/v2/spaces", { name: "Ledger copies" }))
    const elsewhere = fileClient(world.app, () => world.admin.token, `/v2/spaces/${space.id}/files`)
    await elsewhere.write("/ledger.md", body)
    const here = await write("/ledger/a.md", body)
    const hereToo = await write("/ledger/b.md", body)
    await processUntilIdle(world.fixture.engine)
    const otherId = (await ok<{ id: string }>(await elsewhere.get("/ledger.md", "&view=meta"))).id
    const scoped = await world.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    for (const token of [scoped.token, world.admin.token]) {
      const result = await pack(token, "wallabyte quarterly ledger", { space_ids: [TREE_SPACE] })
      expectTwins(result, [here, hereToo])
      expect(JSON.stringify(result.items)).not.toContain(otherId)
    }
    // The owner names no Space: both Spaces are searched, the same text appears once in the pack (possibly the other
    // Space's copy), and a copy in another Space still does not count as a duplicate.
    const both = await pack(world.admin.token, "wallabyte quarterly ledger")
    const seen = itemsOf(both, [here, hereToo, otherId])
    expect(seen.length, JSON.stringify(both.items)).toBeGreaterThan(0)
    for (const item of seen) {
      expect(duplicateOf(item)).toEqual(item.entry_id === otherId ? undefined : [here, hereToo].filter((id) => id !== item.entry_id))
    }
    // A key that reads only the other Space: that copy has no twin and carries no flag.
    const other = await world.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [space.id] })
    const result = await pack(other.token, "wallabyte quarterly ledger")
    const item = itemsOf(result, [otherId])[0]
    expect(item, JSON.stringify(result.items)).toBeDefined()
    expect(duplicateOf(item)).toBeUndefined()
    expect(JSON.stringify(result.items)).not.toContain(here)
  })

  test("member with a read root: the same bytes outside the root do not show; the owner sees them", async () => {
    const body = "Numbatrix onboarding checklist lives here."
    const inside = await write("/team/numbat.md", body)
    const insideDeep = await write("/team/sub/numbat.md", body)
    const outside = await write("/numbat-outside.md", body)
    const carol = await pack(world.carol.token, "numbatrix onboarding checklist")
    expectTwins(carol, [inside, insideDeep])
    expect(JSON.stringify(carol.items)).not.toContain(outside)
    expectTwins(await pack(world.admin.token, "numbatrix onboarding checklist"), [inside, insideDeep, outside])
  })

  test("slots are taken after the access predicate: older copies outside the root cannot take the slot of the one inside", async () => {
    const body = "Bandicoot escalation ladder for weekend pages."
    for (const index of [1, 2, 3, 4]) await write(`/bandicoot-outside-${String(index)}.md`, body)
    const seed = await write("/team/bandicoot.md", body)
    const twin = await write("/team/sub/bandicoot.md", body)
    const carol = await pack(world.carol.token, "bandicoot escalation ladder")
    expectTwins(carol, [seed, twin])
  })

  test("key with a metadata scope: the same bytes with out-of-scope tags do not show; a key without a scope sees them", async () => {
    const issue = async (customer: string): Promise<string> => (await ok<{ token: string }>(await send(world, "POST", "/v2/api-keys", {
      actor_id: "principal-alice", name: `scope-${customer}`, metadata_scope: { customer },
      grant_capabilities: ["knowledge:read", "knowledge:write"],
    }), 201)).token
    const acmeKey = await issue("acme")
    const text = "Platypode renewal terms: net thirty, auto renew."
    const ingest = async (customer: string): Promise<string> => {
      const receipt = await ok<{ entry_id: string }>(await send(world, "POST", `/v2/spaces/${TREE_SPACE}/ingest`,
        { kind: "text", text, metadata: { customer } }), 202)
      await processUntilIdle(world.fixture.engine)
      return receipt.entry_id
    }
    const acme = await ingest("acme")
    const globex = await ingest("globex")
    const acmeAgain = await ingest("acme")
    const scoped = await pack(acmeKey, "platypode renewal terms")
    expectTwins(scoped, [acme, acmeAgain])
    expect(JSON.stringify(scoped.items)).not.toContain(globex)
    expectTwins(await pack(world.admin.token, "platypode renewal terms"), [acme, globex, acmeAgain])
  })

  test("a twin in the trash or with a purge requested no longer counts", async () => {
    const body = "Echidnaware incident review notes."
    const kept = await write("/ir/kept.md", body)
    const trashed = await write("/ir/trashed.md", body)
    const purged = await write("/ir/purged.md", body)
    expectTwins(await pack(world.admin.token, "echidnaware incident review"), [kept, trashed, purged])
    await ok(await world.files.remove("/ir/trashed.md"))
    await ok(await world.files.remove("/ir/purged.md"))
    await ok(await send(world, "POST", `/v2/entries/${purged}/purge`), 202)
    await processUntilIdle(world.fixture.engine)
    const result = await pack(world.admin.token, "echidnaware incident review")
    expectTwins(result, [kept])
    expect(JSON.stringify(result.items)).not.toMatch(new RegExp(`${trashed}|${purged}`, "u"))
  })

  test("the same bytes written on a branch: the main-line entry carries no flag", async () => {
    const body = "Bilbyform release train departs Thursday."
    const main = await write("/train/main.md", body)
    const branch = await world.branches.create("dup-flag-train")
    await world.branches.write(branch.id, "/train/copy.md", body)
    await world.branches.write(branch.id, "/train/main-copy.md", body)
    const result = await pack(world.admin.token, "bilbyform release train")
    expectTwins(result, [main])
  })
})
