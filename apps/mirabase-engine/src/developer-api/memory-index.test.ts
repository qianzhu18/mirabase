import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { factDigestSql } from "../dreaming/marks.js"
import { processUntilIdle } from "../ingest.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture, type SeededApiKey } from "./api-key-test-support.js"
import {
  DREAMING_ENV, dreamingFixtureOptions, factIdOf, ok, openDreamWorld, send, writeAndDistill, TREE_SPACE, TREE_TENANT,
  type DreamWorld,
} from "./dreams-test-support.js"
import { errorOf, fileClient, type Json } from "./file-test-support.js"

// Read path with dreaming on: D2 grouping, the new `MEMORY.md` format and `RECENT.md`. Distillation is real with a
// scripted model.
// Confirmed distilled facts are created by the fixture, which sets `review_state` or the source version's
// `conversationReview` directly.

const MEMORY_FILE = "/.mirabase/memory/MEMORY.md"
const RECENT_FILE = "/.mirabase/memory/RECENT.md"

type Memory = {
  readonly id: string
  readonly text: string
  readonly group_id?: string
  readonly sources?: readonly { readonly memory_id: string; readonly entry_id: string }[]
}

let fixture: ApiKeyFixture
let world: DreamWorld

beforeEach(async () => {
  fixture = await createApiKeyFixture(dreamingFixtureOptions())
  world = await openDreamWorld(fixture)
})

afterEach(async () => {
  await fixture.close()
})

async function remember(text: string, kind: string): Promise<string> {
  const created = await ok<{ id: string }>(await send(world, "POST", "/v2/memories", { scope: "project", space_id: TREE_SPACE, kind, text }), 201)
  await processUntilIdle(fixture.engine)
  return created.id
}

async function confirm(...factIds: readonly string[]): Promise<void> {
  await fixture.admin.query("UPDATE facts SET review_state = 'confirmed' WHERE id = ANY($1::text[])", [[...factIds]])
}

async function read(path: string, token: string = world.admin.token): Promise<{ readonly body: string; readonly etag: string }> {
  const response = await world.files.get(path, "", token)
  expect(response.status, await response.clone().text()).toBe(200)
  return { body: await response.text(), etag: response.headers.get("etag") ?? "" }
}

/** Writes a marker that matches the fact's current content, the row D1 would write. */
async function markDormant(factId: string): Promise<void> {
  await fixture.admin.query(
    `INSERT INTO memory_fact_marks (tenant, fact_id, space_id, cell, entry_id, version_id, fact_digest, state, reason, dream_run_id)
     SELECT $1, $2, $3, 'project', ledger.entry_id, ledger.version_id, ${factDigestSql("f")}, 'dormant', 'quote_missing', 'drm_fixture'
       FROM entry_distillations ledger JOIN facts f ON f.tenant = ledger.tenant AND f.id = $2
      WHERE ledger.tenant = $1 AND ledger.entry_id = split_part($2, ':', 2)`,
    [TREE_TENANT, factId, TREE_SPACE],
  )
}

async function spaceMemories(token: string = world.admin.token): Promise<readonly Memory[]> {
  return (await ok<{ data: readonly Memory[] }>(await send(world, "GET", `/v2/memories?space_id=${TREE_SPACE}&limit=100`, undefined, token))).data
}

describe("new MEMORY.md format", () => {
  test("has sections with human-written entries first, confirmed distilled facts next and a citation table; the same input gives the same bytes; plain distilled and sensitive facts are excluded", async () => {
    const rule = await remember("用中文回答", "preference")
    const ship = await remember("周三发布", "decision")
    await remember("我住在北京的朝阳区", "preference")
    const entry = await writeAndDistill(world, "/notes/a.md", "搬了旧机房的备份磁带", "核对恢复手册")
    const confirmed = await factIdOf(world, entry, "做过：搬了旧机房的备份磁带")
    const sensitive = await writeAndDistill(world, "/notes/home.md", "我住在北京的朝阳区", "附近有地铁")
    await confirm(confirmed, await factIdOf(world, sensitive, "做过：我住在北京的朝阳区"))

    const first = await read(MEMORY_FILE)
    expect(first.body).toBe([
      "# Memory", "",
      "## Rules and preferences", "", "- 用中文回答 [m1]", "",
      "## Decisions and progress", "", "- 周三发布 [m2]", "",
      "## Facts", "", "- 做过：搬了旧机房的备份磁带 [m3]", "",
      "## References", "", `[m1]: ${rule}`, `[m2]: ${ship}`, `[m3]: ${confirmed}`, "",
    ].join("\n"))
    expect(first.body).not.toMatch(/\d{4}-\d{2}-\d{2}/u)
    expect(first.etag).toMatch(/^"mf2\.[0-9a-f]{64}"$/u)
    const again = await read(MEMORY_FILE)
    expect(again).toEqual(first)

    const head = await world.files.head(MEMORY_FILE)
    expect(head.headers.get("etag")).toBe(first.etag)
    const cached = await world.app.request(`/v2/spaces/${TREE_SPACE}/files?path=${encodeURIComponent(MEMORY_FILE)}`, {
      headers: keyHeaders(world.admin.token, { "if-none-match": first.etag }),
    })
    expect(cached.status).toBe(304)

    // Another fact enters only after it is confirmed, and the bytes change.
    await confirm(await factIdOf(world, entry, "要做：核对恢复手册"))
    const changed = await read(MEMORY_FILE)
    expect(changed.etag).not.toBe(first.etag)
    expect(changed.body).toContain("- 要做：核对恢复手册 [m4]")
  })

  test("includes conversation-confirmed facts; a marker cannot hide a confirmed fact and MEMORY.md bytes are unchanged", async () => {
    const entry = await writeAndDistill(world, "/notes/talk.md", "定了周五上线", "先发灰度")
    const fact = await factIdOf(world, entry, "做过：定了周五上线")
    expect((await read(MEMORY_FILE)).body).toBe("# Memory\n")
    await fixture.admin.query(
      `UPDATE captures SET provenance = COALESCE(provenance, '{}'::jsonb) || '{"conversationReview": "confirmed"}'::jsonb
        WHERE version_id = (SELECT version_id FROM entry_distillations WHERE entry_id = $1)`,
      [entry],
    )
    const confirmed = await read(MEMORY_FILE)
    expect(confirmed.body).toContain(`- 做过：定了周五上线 [m1]`)
    expect(confirmed.body).toContain(`[m1]: ${fact}`)
    // A conversation-confirmed fact has a NULL `review_state`: a marker matching its content has no effect and the file
    // does not change.
    await markDormant(fact)
    expect(await read(MEMORY_FILE)).toEqual(confirmed)
    const memory = await ok<{ dormant?: unknown }>(await send(world, "GET", `/v2/memories/${encodeURIComponent(fact)}`))
    expect(memory.dormant).toBeUndefined()
  })

  test("a deployment with dreaming off keeps the old mf1 format without distilled facts", async () => {
    const off = await createApiKeyFixture({ ...dreamingFixtureOptions(), engineEnv: { ...DREAMING_ENV, MIRABASE_MEMORY_DREAMING: "off" } })
    try {
      await off.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
      const admin = await off.seedKey({ principalId: "principal-alice" })
      const app = off.appWithEnv({ ...DREAMING_ENV, MIRABASE_MEMORY_DREAMING: "off" })
      const created = await app.request("/v2/memories", {
        method: "POST", headers: keyHeaders(admin.token), body: JSON.stringify({ scope: "project", space_id: TREE_SPACE, kind: "decision", text: "周三发布" }),
      })
      expect(created.status).toBe(201)
      await processUntilIdle(off.engine)
      const files = fileClient(app, () => admin.token)
      const response = await files.get(MEMORY_FILE)
      expect(await response.text()).toBe("# Memory\n\n## Project\n\n- (decision) 周三发布\n")
      expect(response.headers.get("etag")).toMatch(/^"mf1\./u)
      // With dreaming off `RECENT.md` is only a reserved path under `/.mirabase/`: it cannot be read and a write
      // returns 403 reserved_path.
      expect((await files.get(RECENT_FILE)).status).not.toBe(200)
      expect((await errorOf(await files.put(RECENT_FILE, "x")))["code"]).toBe("reserved_path")
    } finally {
      await off.close()
    }
  })
})

describe("callers with different read roots", () => {
  let carol: SeededApiKey
  let reader: SeededApiKey
  let sameA: string
  let sameB: string
  let jia: string
  let yi: string

  beforeEach(async () => {
    const entryA = await writeAndDistill(world, "/a/x.md", "同一句话", "甲说的")
    const entryB = await writeAndDistill(world, "/b/y.md", "同一句话", "乙说的")
    sameA = await factIdOf(world, entryA, "做过：同一句话")
    sameB = await factIdOf(world, entryB, "做过：同一句话")
    jia = await factIdOf(world, entryA, "要做：甲说的")
    yi = await factIdOf(world, entryB, "要做：乙说的")
    await confirm(sameA, sameB, jia, yi)
    await ok(await send(world, "PUT", `/v2/spaces/${TREE_SPACE}/members/principal-carol`, { role: "editor", read_root: "/a" }))
    await ok(await send(world, "PUT", `/v2/spaces/${TREE_SPACE}/members/principal-reader`, { role: "viewer", read_root: "/b" }))
    carol = world.carol
    reader = await fixture.seedKey({ principalId: "principal-reader", capabilities: ["knowledge:read"] })
  })

  test("MEMORY.md: group ids, line counts, citations and ETags differ and contain no id outside the read root", async () => {
    const forCarol = await read(MEMORY_FILE, carol.token)
    expect(forCarol.body).toBe([
      "# Memory", "", "## Facts", "", "- 做过：同一句话 [m1]", "- 要做：甲说的 [m2]", "",
      "## References", "", `[m1]: ${sameA}`, `[m2]: ${jia}`, "",
    ].join("\n"))
    const forReader = await read(MEMORY_FILE, reader.token)
    expect(forReader.body).toBe([
      "# Memory", "", "## Facts", "", "- 做过：同一句话 [m1]", "- 要做：乙说的 [m2]", "",
      "## References", "", `[m1]: ${sameB}`, `[m2]: ${yi}`, "",
    ].join("\n"))
    const forAdmin = await read(MEMORY_FILE)
    // The owner sees both members: the statement is written once and the group id is the smaller id.
    expect(forAdmin.body.match(/^- 做过：同一句话/gmu)).toHaveLength(1)
    expect(forAdmin.body).toContain(`: ${[sameA, sameB].toSorted()[0] ?? ""}\n`)
    expect(new Set([forCarol.etag, forReader.etag, forAdmin.etag]).size).toBe(3)
  })

  test("/v2/memories: one row per group; group id and sources count only visible members", async () => {
    const forCarol = (await spaceMemories(carol.token)).filter((memory) => memory.id.startsWith("distill:"))
    expect(forCarol.map((memory) => memory.id).toSorted()).toEqual([sameA, jia].toSorted())
    const carolGroup = forCarol.find((memory) => memory.id === sameA)
    expect(carolGroup).toMatchObject({ group_id: sameA, sources: [{ memory_id: sameA }] })
    expect(JSON.stringify(forCarol)).not.toContain(sameB)

    const forAdmin = (await spaceMemories()).filter((memory) => memory.text === "做过：同一句话")
    expect(forAdmin).toHaveLength(1)
    const both = [sameA, sameB].toSorted()
    expect(forAdmin[0]).toMatchObject({ id: both[0], group_id: both[0] })
    expect(forAdmin[0]?.sources?.map((source) => source.memory_id)).toEqual(both)

    // Reading a member by id returns that member with the group id and the visible members of its group.
    const member = await ok<Memory>(await send(world, "GET", `/v2/memories/${encodeURIComponent(both[1] ?? "")}`))
    expect(member).toMatchObject({ id: both[1], group_id: both[0] })
    expect(member.sources?.map((source) => source.memory_id)).toEqual(both)
    const asCarol = await ok<Memory>(await send(world, "GET", `/v2/memories/${encodeURIComponent(sameA)}`, undefined, carol.token))
    expect(asCarol).toMatchObject({ group_id: sameA, sources: [{ memory_id: sameA }] })

    // Filtering by entry_id: a grouped row carries only the representative's entry_id, yet the other member's source
    // Entry must also find the group.
    const sources = forAdmin[0]?.sources ?? []
    expect(new Set(sources.map((source) => source.entry_id)).size).toBe(2)
    for (const source of sources) {
      const listed = (await ok<{ data: readonly Memory[] }>(await send(world, "GET", `/v2/memories?space_id=${TREE_SPACE}&entry_id=${source.entry_id}&limit=100`))).data
      expect(listed.map((memory) => memory.id)).toContain(both[0])
    }
  })
})

describe("grouping and forget", () => {
  test("the same statement forms one group in the project cell and one in the private cell", async () => {
    await writeAndDistill(world, "/notes/p.md", "共同的一句", "项目里的")
    const privateEntry = await writeAndDistill(world, "/notes/q.md", "共同的一句", "私有的")
    await fixture.admin.query("UPDATE entries SET memory_scope = 'agent:principal-editor' WHERE id = $1", [privateEntry])
    const groups = (await spaceMemories()).filter((memory) => memory.text === "做过：共同的一句")
    expect(groups).toHaveLength(2)
    for (const group of groups) expect(group.sources).toHaveLength(1)
  })

  test("after forgetting a group its row disappears from the list and MEMORY.md", async () => {
    const first = await writeAndDistill(world, "/notes/r.md", "要忘的一句", "留着的一句")
    const second = await writeAndDistill(world, "/notes/s.md", "要忘的一句", "另一句")
    const forget = await factIdOf(world, first, "做过：要忘的一句")
    await confirm(forget, await factIdOf(world, second, "做过：要忘的一句"), await factIdOf(world, first, "要做：留着的一句"))
    // The fact id also contains the statement (the scripted model builds ids that way), so only text lines are counted.
    expect((await read(MEMORY_FILE)).body.match(/^- 做过：要忘的一句/gmu)).toHaveLength(1)
    expect((await spaceMemories()).filter((memory) => memory.text === "做过：要忘的一句")).toHaveLength(1)

    await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(forget)}`))
    const after = await read(MEMORY_FILE)
    expect(after.body).not.toContain("- 做过：要忘的一句")
    expect(after.body).not.toContain(forget)
    expect(after.body).toContain("要做：留着的一句")
    expect((await spaceMemories()).filter((memory) => memory.text === "做过：要忘的一句")).toEqual([])
  })
})

describe("RECENT.md", () => {
  test("the window applies before grouping: an older member with a smaller id does not hide one written this week", async () => {
    const first = await writeAndDistill(world, "/notes/old.md", "用 pnpm 装依赖", "旧文件的另一句")
    const second = await writeAndDistill(world, "/notes/new.md", "用 pnpm 装依赖", "新文件的另一句")
    const [older, newer] = [
      await factIdOf(world, first, "做过：用 pnpm 装依赖"), await factIdOf(world, second, "做过：用 pnpm 装依赖"),
    ].toSorted()
    if (older === undefined || newer === undefined) throw new Error("two members expected")
    // The smaller id was written 30 days ago: grouping first and filtering by the representative's time would drop the
    // whole group from the window.
    await fixture.admin.query("UPDATE facts SET created_at = now() - interval '30 days' WHERE id = $1", [older])
    const recent = await read(RECENT_FILE)
    expect(recent.body.match(/做过：用 pnpm 装依赖/gu)).toHaveLength(1)
    expect(recent.body).toContain(`]: ${newer}\n`)
    expect(recent.body).not.toContain(older)
    // The list still groups over all time: the representative is the smaller id.
    const listed = (await spaceMemories()).filter((memory) => memory.text === "做过：用 pnpm 装依赖")
    expect(listed.map((memory) => memory.id)).toEqual([older])
  })

  test("RECENT.md covers the last 7 days, newest first, with candidates marked; dormant and older facts are excluded; every write returns 405", async () => {
    const decision = await remember("周三发布", "decision")
    const entry = await writeAndDistill(world, "/notes/recent.md", "上周的旧事", "还没确认的事")
    const old = await factIdOf(world, entry, "做过：上周的旧事")
    const candidate = await factIdOf(world, entry, "要做：还没确认的事")
    await fixture.admin.query("UPDATE facts SET created_at = now() - interval '8 days' WHERE id = $1", [old])
    await fixture.admin.query("UPDATE facts SET status = 'deleted', review_state = 'pending' WHERE id = $1", [candidate])

    const recent = await read(RECENT_FILE)
    expect(recent.body).toBe([
      "# Recent memory", "",
      "- (task, candidate) 要做：还没确认的事 [r1]",
      "- (decision, confirmed) 周三发布 [r2]", "",
      "## References", "", `[r1]: ${candidate}`, `[r2]: ${decision}`, "",
    ].join("\n"))
    expect(recent.etag).toMatch(/^"rf1\.[0-9a-f]{64}"$/u)
    expect((await read(RECENT_FILE)).body).toBe(recent.body)

    await markDormant(candidate)
    expect((await read(RECENT_FILE)).body).not.toContain("还没确认的事")

    const put = await world.files.put(RECENT_FILE, "我来改")
    expect(put.status).toBe(405)
    expect(await errorOf(put)).toMatchObject({ code: "virtual_file", field: "path" })
    expect((await world.files.remove(RECENT_FILE)).status).toBe(405)
    const batch = await world.files.batch([{ op: "put", path: RECENT_FILE, content: "我来改" }])
    const item = (await batch.json() as { data: readonly { status: number; error: Json }[] }).data[0]
    expect(item).toMatchObject({ status: 405, error: { code: "virtual_file" } })
    const tree = await send(world, "POST", `/v2/spaces/${TREE_SPACE}/tree/operations`, { operations: [{ op: "mkdir", path: RECENT_FILE }] })
    expect(tree.status).toBe(405)
  })
})
