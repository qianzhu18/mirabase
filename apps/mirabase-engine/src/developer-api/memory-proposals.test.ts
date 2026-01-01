import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { memoryDreamingEnabled } from "./config.js"
import {
  insertDreamProposal, memberDigest, sweepClosedDreamProposals, type DreamProposalKind, type NewDreamProposal,
} from "../dreaming/proposals.js"
import type { DreamCell } from "../dreaming/cells.js"
import { withEngineTenant } from "../engine.js"
import { deleteEntry } from "../entries/entries.js"
import { processUntilIdle } from "../ingest.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"
import {
  dream, dreamingFixtureOptions, factIdOf, failureOf, MEMBERS, ok, openDreamWorld, send, undo, writeAndDistill, TREE_SPACE,
  TREE_TENANT, type DreamWorld,
} from "./dreams-test-support.js"
import { TREE_ENV } from "./tree-test-support.js"

// Proposal skeleton of memory dreaming. Nothing produces proposals yet, so the tests insert them through
// `dreaming/proposals.ts`. Approval is covered in `dreams-approve.test.ts`.

let fixture: ApiKeyFixture
let world: DreamWorld

beforeEach(async () => {
  fixture = await createApiKeyFixture(dreamingFixtureOptions())
  world = await openDreamWorld(fixture)
})

afterEach(async () => {
  await fixture.close()
})

const ALPHA = "周六上午我把旧机房的备份磁带搬去了北郊仓库"
const BETA = "下周一要核对恢复手册的第三步"
const GAMMA = "机房空调的滤网每季度换一次"
const DELTA = "备份磁带要贴上季度标签"

const PROPOSALS = `/v2/spaces/${TREE_SPACE}/memory/proposals`

type Proposal = {
  readonly id: string
  readonly space_id: string
  readonly scope: string
  readonly agent_principal_id?: string
  readonly dream_id: string
  readonly kind: string
  readonly member_ids: readonly string[]
  readonly proposed_text?: string
  readonly evidence?: readonly { readonly memory_id: string; readonly entry_id: string; readonly quote: string }[]
  readonly status: string
  readonly reviewed_by_principal_id?: string
  readonly reviewed_at?: string
  readonly closed_at?: string
  readonly created_at: string
}

type Seeded = {
  readonly inside: string
  readonly outside: string
  readonly insideFacts: readonly [string, string]
  readonly outsideFacts: readonly [string, string]
  readonly dreamId: string
}

/** Two files (one inside `/team`, one outside) with two facts each, plus one run that the proposals attach to. */
async function seed(): Promise<Seeded> {
  const inside = await writeAndDistill(world, "/team/in.md", ALPHA, BETA)
  const outside = await writeAndDistill(world, "/other/out.md", GAMMA, DELTA)
  const report = await dream(world)
  return {
    inside, outside, dreamId: report.id,
    insideFacts: [await factIdOf(world, inside, `做过：${ALPHA}`), await factIdOf(world, inside, `要做：${BETA}`)],
    outsideFacts: [await factIdOf(world, outside, `做过：${GAMMA}`), await factIdOf(world, outside, `要做：${DELTA}`)],
  }
}

async function propose(input: {
  readonly dreamId: string
  readonly members: readonly string[]
  readonly kind?: DreamProposalKind
  readonly cell?: DreamCell
  readonly text?: string
}): Promise<string | undefined> {
  const proposal: NewDreamProposal = {
    tenantId: TREE_TENANT, spaceId: TREE_SPACE, cell: input.cell ?? "project", dreamRunId: input.dreamId,
    kind: input.kind ?? "merge", memberIds: input.members,
    ...(input.kind === "conflict" ? {} : {
      proposedText: input.text ?? "合并后的一句话",
      plan: { keep: input.members[0] ?? "", close: input.members.slice(1) },
    }),
    evidence: input.members.map((member) => ({
      memory_id: member, entry_id: member.split(":")[1] ?? "", version_id: "ver_quoted", quote: "逐字引文",
    })),
  }
  return fixture.engine.db.transaction((tx) => insertDreamProposal(tx, proposal))
}

async function mustPropose(input: Parameters<typeof propose>[0]): Promise<string> {
  const id = await propose(input)
  if (id === undefined) throw new Error("proposal was not written")
  return id
}

async function audit(action: string): Promise<number> {
  return (await fixture.admin.query<{ count: number }>("SELECT count(*)::int AS count FROM access_events WHERE action = $1", [action])).rows[0]?.count ?? 0
}

const reject = (id: string, token: string = world.admin.token, headers: Readonly<Record<string, string>> = {}): Promise<Response> =>
  send(world, "POST", `/v2/memory/proposals/${id}/reject`, {}, token, headers)

async function stored(): Promise<ReadonlyMap<string, string>> {
  const rows = await fixture.admin.query<{ id: string; state: string }>("SELECT id, state FROM memory_dream_proposals")
  return new Map(rows.rows.map((row) => [row.id, row.state]))
}

describe("reads and visibility", () => {
  test("the owner reads every field; the list is oldest first, defaults to open, filters by dream_id and status, and paginates; reads are audited", async () => {
    const seeded = await seed()
    const merge = await mustPropose({ dreamId: seeded.dreamId, members: [seeded.insideFacts[1], seeded.insideFacts[0]] })
    const conflict = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.outsideFacts], kind: "conflict" })
    const single = await ok<Proposal>(await send(world, "GET", `/v2/memory/proposals/${merge}`))
    expect(single).toEqual({
      id: merge, space_id: TREE_SPACE, scope: "project", dream_id: seeded.dreamId, kind: "merge",
      member_ids: [...seeded.insideFacts].toSorted(), proposed_text: "合并后的一句话",
      plan: { keep: seeded.insideFacts[1], close: [seeded.insideFacts[0]] },
      evidence: [seeded.insideFacts[1], seeded.insideFacts[0]].map((member) => ({
        memory_id: member, entry_id: seeded.inside, version_id: "ver_quoted", quote: "逐字引文",
      })),
      status: "open", created_at: single.created_at,
    })
    expect(single.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u)
    const conflictRead = await ok<Proposal>(await send(world, "GET", `/v2/memory/proposals/${conflict}`))
    expect(conflictRead.proposed_text).toBeUndefined()

    const page = await ok<{ data: Proposal[]; next_cursor?: string }>(await send(world, "GET", `${PROPOSALS}?limit=1`))
    expect(page.data.map((item) => item.id)).toEqual([merge])
    const rest = await ok<{ data: Proposal[]; next_cursor?: string }>(
      await send(world, "GET", `${PROPOSALS}?limit=1&cursor=${encodeURIComponent(page.next_cursor ?? "")}`))
    expect(rest.data.map((item) => item.id)).toEqual([conflict])
    expect(rest.next_cursor).toBeUndefined()
    expect((await ok<{ data: Proposal[] }>(await send(world, "GET", `${PROPOSALS}?dream_id=drm_0000000000000000`))).data).toEqual([])
    expect((await ok<{ data: Proposal[] }>(await send(world, "GET", `${PROPOSALS}?dream_id=${seeded.dreamId}`))).data).toHaveLength(2)
    expect((await ok<{ data: Proposal[] }>(await send(world, "GET", `${PROPOSALS}?status=rejected`))).data).toEqual([])
    expect(await audit("memory.proposal.read")).toBe(7)

    expect((await failureOf(await send(world, "GET", `${PROPOSALS}?bogus=1`))).status).toBe(422)
    expect((await failureOf(await send(world, "GET", `${PROPOSALS}?status=applied`))).status).toBe(422)
    expect((await failureOf(await send(world, "GET", `${PROPOSALS}?dream_id=tjb_1`))).status).toBe(422)
    expect((await failureOf(await send(world, "GET", `${PROPOSALS}?cursor=nope`))).status).toBe(422)
    expect(await failureOf(await send(world, "GET", "/v2/memory/proposals/mpr_0000000000000000")))
      .toMatchObject({ status: 404, code: "not_found", field: "proposal_id" })
  })

  test("a proposal with a member outside the read root is 404 and unlisted; one fully inside is visible; a key narrowed elsewhere gets 404", async () => {
    const seeded = await seed()
    const mixed = await mustPropose({ dreamId: seeded.dreamId, members: [seeded.insideFacts[0], seeded.outsideFacts[0]] })
    const insideOnly = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", read_root: "/team" }))
    const listed = await ok<{ data: Proposal[] }>(await send(world, "GET", PROPOSALS, undefined, world.carol.token))
    expect(listed.data.map((item) => item.id)).toEqual([insideOnly])
    expect(await failureOf(await send(world, "GET", `/v2/memory/proposals/${mixed}`, undefined, world.carol.token)))
      .toMatchObject({ status: 404, field: "proposal_id" })
    expect((await send(world, "GET", `/v2/memory/proposals/${insideOnly}`, undefined, world.carol.token)).status).toBe(200)
    expect((await ok<{ data: Proposal[] }>(await send(world, "GET", PROPOSALS))).data.map((item) => item.id)).toEqual([mixed, insideOnly])
    // A source in the trash also hides it.
    expect((await world.files.remove("/other/out.md")).status).toBeLessThan(300)
    expect((await failureOf(await send(world, "GET", `/v2/memory/proposals/${mixed}`))).status).toBe(404)

    await fixture.admin.query("INSERT INTO collections (id, tenant, name, owner_principal_id) VALUES ('col-prop-other', 'tenant-acme', 'Other', 'principal-alice')")
    const narrowed = await fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-prop-other"] })
    expect((await failureOf(await send(world, "GET", `/v2/memory/proposals/${insideOnly}`, undefined, narrowed.token))).status).toBe(404)
    expect((await failureOf(await send(world, "GET", PROPOSALS, undefined, narrowed.token))).status).toBe(404)
    expect((await failureOf(await reject(insideOnly, narrowed.token))).status).toBe(404)
  })

  test("an Agent-cell proposal is visible only to that Agent and the Space owner; the owner gets 403 on reject and the Agent can reject", async () => {
    const seeded = await seed()
    const agentDream = await dream(world, world.agent.token)
    const id = await mustPropose({
      dreamId: agentDream.id, members: [...seeded.insideFacts], cell: "agent:principal-editor",
    })
    const own = await ok<Proposal>(await send(world, "GET", `/v2/memory/proposals/${id}`, undefined, world.agent.token))
    expect(own).toMatchObject({ scope: "agent", agent_principal_id: "principal-editor" })
    expect((await send(world, "GET", `/v2/memory/proposals/${id}`)).status).toBe(200)
    expect((await failureOf(await send(world, "GET", `/v2/memory/proposals/${id}`, undefined, world.carol.token))).status).toBe(404)
    expect((await ok<{ data: Proposal[] }>(await send(world, "GET", PROPOSALS, undefined, world.carol.token))).data).toEqual([])
    expect((await failureOf(await reject(id, world.carol.token))).status).toBe(404)
    expect(await failureOf(await reject(id))).toMatchObject({ status: 403, code: "forbidden", field: "proposal_id" })
    expect((await ok<Proposal>(await reject(id, world.agent.token))).status).toBe("rejected")
  })

  test("with dreaming off the proposal routes do not exist; approving a row without a member snapshot turns it stale", async () => {
    const seeded = await seed()
    const id = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    expect(memoryDreamingEnabled(fixture.engine.env)).toBe(true)
    const off = fixture.appWithEnv(TREE_ENV)
    for (const [method, path] of [
      ["GET", PROPOSALS], ["GET", `/v2/memory/proposals/${id}`], ["POST", `/v2/memory/proposals/${id}/reject`],
      ["POST", `/v2/memory/proposals/${id}/approve`],
    ] as const) {
      const response = await Promise.resolve(off.request(path, {
        method, headers: keyHeaders(world.admin.token), ...(method === "POST" ? { body: "{}" } : {}),
      }))
      expect(response.status, `${method} ${path}`).toBe(404)
    }
    expect((await stored()).get(id)).toBe("open")
    expect(await failureOf(await send(world, "POST", `/v2/memory/proposals/${id}/approve`, {}))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect((await stored()).get(id)).toBe("stale")
  })
})

describe("reject", () => {
  test("reject sets rejected, records the decider, writes a veto and audits once; the same idempotency key replays; a second reject returns 409 proposal_closed; the group is not proposed again", async () => {
    const seeded = await seed()
    const id = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    const headers = { "idempotency-key": "reject-1" }
    const rejected = await ok<Proposal>(await reject(id, world.admin.token, headers))
    expect(rejected).toMatchObject({ id, status: "rejected", reviewed_by_principal_id: "principal-alice" })
    expect(rejected.reviewed_at).toBeDefined()
    expect(rejected.closed_at).toBe(rejected.reviewed_at)
    expect(await ok<Proposal>(await reject(id, world.admin.token, headers))).toEqual(rejected)
    expect(await failureOf(await reject(id))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect(await audit("memory.proposal.reject")).toBe(1)

    const vetoes = await fixture.admin.query<{ cell: string; action: string; subject: string; dream_run_id: string; created_by: string }>(
      "SELECT cell, action, subject, dream_run_id, created_by FROM memory_dream_vetoes WHERE action <> 'dormant'")
    expect(vetoes.rows).toEqual([{
      cell: "project", action: "proposal:merge", subject: memberDigest(seeded.insideFacts), dream_run_id: seeded.dreamId,
      created_by: "principal-alice",
    }])
    // Rejecting writes no suppression: the facts remain.
    expect((await fixture.admin.query("SELECT 1 FROM fact_suppressions")).rows).toEqual([])
    // The same members in any order are not proposed again for the same kind; another kind is.
    expect(await propose({ dreamId: seeded.dreamId, members: [seeded.insideFacts[1], seeded.insideFacts[0]] })).toBeUndefined()
    expect(await propose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts], kind: "supersede" })).toBeDefined()
    expect((await ok<{ data: Proposal[] }>(await send(world, "GET", `${PROPOSALS}?status=rejected`))).data.map((item) => item.id)).toEqual([id])
  })

  test("a second proposal for a group with an open one writes nothing", async () => {
    const seeded = await seed()
    await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    expect(await propose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })).toBeUndefined()
  })

  test("permissions: the project cell needs memory:confirm and knowledge:write; a member with a write root or read root gets 403 outside_write_root; a proposal-mode Agent gets 403", async () => {
    const seeded = await seed()
    const id = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    const noConfirm = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })
    expect((await failureOf(await reject(id, noConfirm.token))).status).toBe(403)
    const noWrite = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "memory:confirm"] })
    expect((await failureOf(await reject(id, noWrite.token))).status).toBe(403)

    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: "/team" }))
    expect(await failureOf(await reject(id, world.carol.token))).toMatchObject({ status: 403, code: "outside_write_root" })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor", write_root: null, read_root: "/team" }))
    expect(await failureOf(await reject(id, world.carol.token))).toMatchObject({ status: 403, code: "outside_write_root" })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-editor`, { role: "editor", write_mode: "proposal" }))
    expect(await failureOf(await reject(id, world.agent.token))).toMatchObject({ status: 403, code: "proposal_required" })
    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "viewer", read_root: null }))
    expect((await failureOf(await reject(id, world.carol.token))).status).toBe(403)
    expect((await stored()).get(id)).toBe("open")
    expect(await audit("memory.proposal.reject")).toBe(0)

    await ok(await send(world, "PUT", `${MEMBERS}/principal-carol`, { role: "editor" }))
    expect((await ok<Proposal>(await reject(id, world.carol.token))).reviewed_by_principal_id).toBe("principal-carol")
    expect((await failureOf(await send(world, "POST", `/v2/memory/proposals/${id}/reject`, { note: "x" }))).status).toBe(422)
  })
})

describe("undo, forget, purge and retention", () => {
  test("undoing a run withdraws its open proposals and leaves closed ones and other runs' proposals", async () => {
    const seeded = await seed()
    const open = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    const closed = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.outsideFacts] })
    await ok(await reject(closed))
    const later = await dream(world)
    const other = await mustPropose({ dreamId: later.id, members: [seeded.insideFacts[0], seeded.outsideFacts[0]] })
    await ok(await undo(world, seeded.dreamId))
    expect(await stored()).toEqual(new Map([[open, "withdrawn"], [closed, "rejected"], [other, "open"]]))
    const withdrawn = await ok<Proposal>(await send(world, "GET", `/v2/memory/proposals/${open}`))
    expect(withdrawn.closed_at).toBeDefined()
    expect(withdrawn.reviewed_by_principal_id).toBeUndefined()
    expect(await failureOf(await reject(open))).toMatchObject({ status: 409, code: "proposal_closed" })
    // Withdrawal writes no veto: the same group can be proposed again.
    expect(await propose({ dreamId: later.id, members: [...seeded.insideFacts] })).toBeDefined()
  })

  test("forgetting a member deletes every proposal that contains it, closed ones included, and leaves the rest", async () => {
    const seeded = await seed()
    const withMember = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    const closedWithMember = await mustPropose({ dreamId: seeded.dreamId, members: [seeded.insideFacts[0], seeded.outsideFacts[0]] })
    await ok(await reject(closedWithMember))
    const untouched = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.outsideFacts] })
    await ok(await send(world, "DELETE", `/v2/memories/${encodeURIComponent(seeded.insideFacts[0])}`))
    expect(await stored()).toEqual(new Map([[untouched, "open"]]))
    expect((await failureOf(await send(world, "GET", `/v2/memory/proposals/${withMember}`))).status).toBe(404)
    // The veto written by the reject holds no user text and stays.
    expect((await fixture.admin.query("SELECT 1 FROM memory_dream_vetoes WHERE action = 'proposal:merge'")).rows).toHaveLength(1)
  })

  test("purging a source deletes its proposals in the request transaction and leaves other Entries' proposals", async () => {
    const seeded = await seed()
    const fromInside = await mustPropose({ dreamId: seeded.dreamId, members: [seeded.insideFacts[0], seeded.outsideFacts[0]] })
    const outsideOnly = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.outsideFacts] })
    expect((await send(world, "POST", `/v2/entries/${seeded.inside}/purge`)).status).toBe(202)
    expect(await stored()).toEqual(new Map([[outsideOnly, "open"]]))
    expect((await failureOf(await send(world, "GET", `/v2/memory/proposals/${fromInside}`))).status).toBe(404)
    await processUntilIdle(fixture.engine)
    expect(await stored()).toEqual(new Map([[outsideOnly, "open"]]))
  })

  test("purge with the developer API off runs no statement on the proposal table; with it on it runs a DELETE", async () => {
    const seeded = await seed()
    const id = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    await fixture.admin.query("CREATE TABLE proposal_write_audit (op TEXT NOT NULL)")
    await fixture.admin.query(`CREATE FUNCTION proposal_write_audit_fn() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO proposal_write_audit VALUES (TG_OP); RETURN NULL; END $$`)
    await fixture.admin.query(`CREATE TRIGGER memory_dream_proposals_write_audit AFTER INSERT OR UPDATE OR DELETE ON memory_dream_proposals
      FOR EACH STATEMENT EXECUTE FUNCTION proposal_write_audit_fn()`)
    const writes = async (): Promise<readonly string[]> =>
      (await fixture.admin.query<{ op: string }>("SELECT op FROM proposal_write_audit")).rows.map((row) => row.op)

    const app = withEngineTenant({ ...fixture.engine, env: { ...fixture.engine.env, MIRABASE_DEVELOPER_API: "off" } }, TREE_TENANT)
    expect(await deleteEntry(app, seeded.inside, "purge")).toBeDefined()
    await processUntilIdle(app)
    expect((await fixture.admin.query("SELECT phase FROM lifecycle_purges WHERE entry_id = $1", [seeded.inside])).rows)
      .toEqual([{ phase: "completed" }])
    expect(await writes()).toEqual([])
    // An App database has no proposals; this row is inserted by the fixture and is left dangling.
    expect((await stored()).get(id)).toBe("open")

    // Control: with the developer API on, purge does delete, which shows the trigger is live.
    const other = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.outsideFacts] })
    expect((await send(world, "POST", `/v2/entries/${seeded.outside}/purge`)).status).toBe(202)
    expect(await writes()).toContain("DELETE")
    expect((await stored()).has(other)).toBe(false)
  })

  test("retention: closed proposals are deleted after 90 days; open and recently closed ones stay", async () => {
    const seeded = await seed()
    const open = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.insideFacts] })
    const closed = await mustPropose({ dreamId: seeded.dreamId, members: [...seeded.outsideFacts] })
    await ok(await reject(closed))
    expect(await sweepClosedDreamProposals(fixture.engine.db)).toBe(0)
    await fixture.admin.query("UPDATE memory_dream_proposals SET closed_at = closed_at - interval '91 days', decided_at = decided_at - interval '91 days' WHERE id = $1", [closed])
    expect(await sweepClosedDreamProposals(fixture.engine.db)).toBe(1)
    expect(await stored()).toEqual(new Map([[open, "open"]]))
  })
})
