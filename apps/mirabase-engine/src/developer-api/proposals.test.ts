import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { processUntilIdle } from "../ingest.js"
import { BRANCHES } from "./branch-test-support.js"
import type { Json } from "./file-test-support.js"
import {
  BIG, decide, failure, ok, openProposalWorld, PREFER, propose, proposalUrl, scalar, send, SPACE, uploadBig, type ProposalWorld, type Receipt,
} from "./proposal-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// Proposals: 202 at each entry point and the cases where the preference has no effect, the visibility matrix, the
// version and event written by approval, 409s, the per-author cap and purge.
// Concurrency is covered in `proposals.concurrency.test.ts`.

let world: ProposalWorld

beforeEach(async () => { world = await openProposalWorld() }, 60_000)
afterEach(async () => { await world.fixture.close() })

async function metaOf(path: string): Promise<{ id: string; latest_version_id: string } & Json> {
  return ok(await world.files.get(path, "&view=meta"))
}

async function textOf(path: string): Promise<string> {
  return (await world.files.get(path)).text()
}

async function proposal(id: string, token = world.owner.token): Promise<Json> {
  return ok(await send(world, "GET", proposalUrl(id), undefined, token))
}

async function writes(): Promise<number> {
  const row = (await world.fixture.admin.query<{ used: string }>(
    "SELECT COALESCE(sum(used), 0)::text AS used FROM api_usage_counters WHERE metric = 'writes'",
  )).rows[0]
  return Number(row?.used ?? 0)
}

describe("entry points", () => {
  test("PUT: a proposal-mode Agent editing another member's file with the preference gets 202, the file is unchanged, a held version and a proposal row are added, and 1 write is counted", async () => {
    const theirs = await world.files.write("/theirs.md", "human text")
    const before = await writes()
    const response = await world.files.put("/theirs.md", "agent text", PREFER, world.author.token)
    expect(response.status, await response.clone().text()).toBe(202)
    expect(response.headers.get("preference-applied")).toBe("handling=proposal")
    const receipt = await response.json() as Receipt
    expect(receipt).toEqual({
      applied: false, proposal_id: expect.stringMatching(/^prop/u) as unknown, entry_id: theirs.entry.id,
      base_version_id: theirs.version_id, proposed_version_id: expect.any(String) as unknown,
    })
    expect(await textOf("/theirs.md")).toBe("human text")
    expect((await metaOf("/theirs.md")).latest_version_id).toBe(theirs.version_id)
    expect((await world.fixture.admin.query("SELECT index_state FROM versions WHERE id = $1", [receipt.proposed_version_id])).rows)
      .toEqual([{ index_state: "held" }])
    expect(await writes()).toBe(before + 1)
    // Creating a proposal writes no change event: the visible state of the Entry is unchanged.
    expect(await scalar(world, "SELECT 1 FROM space_change_events WHERE version_id = $1", [receipt.proposed_version_id])).toBe(0)
    expect(await proposal(receipt.proposal_id, world.author.token)).toMatchObject({
      id: receipt.proposal_id, space_id: TREE_SPACE, entry_id: theirs.entry.id, path: "/theirs.md", status: "open",
      base_version_id: theirs.version_id, proposed_version_id: receipt.proposed_version_id,
      author_principal_id: "principal-carol", size_bytes: 10, media_type: "text/markdown", sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) as unknown,
    })
    const audit = await world.fixture.admin.query("SELECT action, resource_kind FROM access_events WHERE action = 'proposal.create'")
    expect(audit.rows).toEqual([{ action: "proposal.create", resource_kind: "proposal" }])
  })

  test("the preference has no effect on own files, new files, humans, the owner and direct mode, which write directly; strict is not accepted; without it the write is still 403; DELETE is still 403", async () => {
    await world.files.write("/theirs.md", "human text")
    const mine = await world.files.put("/mine.md", "draft", PREFER, world.author.token)
    expect(mine.status).toBe(201)
    expect(mine.headers.get("preference-applied")).toBeNull()
    const again = await world.files.put("/mine.md", "draft 2", PREFER, world.author.token)
    expect(again.status).toBe(200)
    expect(again.headers.get("preference-applied")).toBeNull()
    const human = await world.files.put("/theirs.md", "editor text", PREFER, world.reviewer.token)
    expect(human.status).toBe(200)
    expect(human.headers.get("preference-applied")).toBeNull()
    expect((await world.files.put("/theirs.md", "owner text", PREFER)).status).toBe(200)

    for (const prefer of [undefined, "handling=strict", "handling=lenient", "respond-async"]) {
      const refused = await world.files.put("/theirs.md", "agent text", prefer === undefined ? {} : { prefer }, world.author.token)
      expect(await failure(refused), String(prefer)).toMatchObject({ status: 403, code: "proposal_required" })
    }
    expect(await failure(await world.files.remove("/theirs.md", PREFER, world.author.token))).toMatchObject({ status: 403, code: "proposal_required" })

    await ok(await send(world, "PUT", `${SPACE}/members/principal-carol`, { role: "editor", write_mode: "direct" }))
    const direct = await world.files.put("/theirs.md", "direct agent text", PREFER, world.author.token)
    expect(direct.status).toBe(200)
    expect(await textOf("/theirs.md")).toBe("direct agent text")
    expect(await scalar(world, "SELECT 1 FROM change_proposals")).toBe(0)
  })

  test("If-Match is still checked and a mismatch returns 412 without a proposal; content equal to latest returns 200 version_created:false without a proposal", async () => {
    const theirs = await world.files.write("/theirs.md", "human text")
    const stale = await world.files.put("/theirs.md", "agent text", { ...PREFER, "if-match": "\"ver_nope\"" }, world.author.token)
    expect(await failure(stale)).toMatchObject({ status: 412, code: "precondition_failed", current_version_id: theirs.version_id })
    const same = await world.files.put("/theirs.md", "human text", PREFER, world.author.token)
    expect(same.status).toBe(200)
    expect(await same.json()).toMatchObject({ version_id: theirs.version_id, version_created: false })
    const matching = await world.files.put("/theirs.md", "agent text", { ...PREFER, "if-match": `"${theirs.version_id}"` }, world.author.token)
    expect(matching.status).toBe(202)
    expect(await scalar(world, "SELECT 1 FROM change_proposals")).toBe(1)
  })

  test("idempotency key: the same key replays the same 202 receipt, and the same key without the preference is a different input", async () => {
    await world.files.write("/theirs.md", "human text")
    const headers = { ...PREFER, "idempotency-key": "prop-key-1" }
    const first = await ok<Receipt>(await world.files.put("/theirs.md", "agent text", headers, world.author.token), 202)
    const replay = await world.files.put("/theirs.md", "agent text", headers, world.author.token)
    expect(replay.status).toBe(202)
    expect(await replay.json()).toEqual(first)
    expect(await scalar(world, "SELECT 1 FROM change_proposals")).toBe(1)
    const without = await world.files.put("/theirs.md", "agent text", { "idempotency-key": "prop-key-1" }, world.author.token)
    expect(await failure(without)).toMatchObject({ status: 409, code: "conflict" })
  })

  test("PATCH: the edit is computed on latest and the proposal stores the full resulting bytes", async () => {
    await world.files.write("/theirs.md", "line one\nline two\n")
    const response = await world.files.patch("/theirs.md", [{ old_text: "two", new_text: "2" }], PREFER, world.author.token)
    expect(response.status, await response.clone().text()).toBe(202)
    expect(response.headers.get("preference-applied")).toBe("handling=proposal")
    const receipt = await response.json() as Receipt
    expect(await textOf("/theirs.md")).toBe("line one\nline two\n")
    const diff = await ok<Json>(await send(world, "GET", `${proposalUrl(receipt.proposal_id, "diff")}`, undefined, world.reviewer.token))
    expect(diff).toMatchObject({ basis: "original", identical: false, from_version_id: receipt.base_version_id, to_version_id: receipt.proposed_version_id })
    expect(String(diff["unified_diff"])).toContain("-line two")
    expect(String(diff["unified_diff"])).toContain("+line 2")
  })

  test("files/batch: the preference applies to every put in the batch; the proposed item has status 202 with a proposal and own files are written directly", async () => {
    await world.files.write("/theirs.md", "human text")
    const response = await send(world, "POST", `${SPACE}/files/batch`, {
      items: [{ op: "put", path: "/theirs.md", content: "agent text" }, { op: "put", path: "/new.md", content: "new" }],
    }, world.author.token, PREFER)
    expect(response.status).toBe(200)
    expect(response.headers.get("preference-applied")).toBe("handling=proposal")
    const body = await response.json() as { data: readonly Json[] }
    expect(body.data[0]).toMatchObject({ path: "/theirs.md", status: 202, proposal: { applied: false } })
    expect(body.data[0]?.["write"]).toBeUndefined()
    expect(body.data[1]).toMatchObject({ path: "/new.md", status: 201, write: { version_created: true } })
    expect(await textOf("/theirs.md")).toBe("human text")

    // Every file in the batch is the caller's own: the preference changes nothing and there is no Preference-Applied.
    const own = await send(world, "POST", `${SPACE}/files/batch`, { items: [{ op: "put", path: "/new.md", content: "new 2" }] }, world.author.token, PREFER)
    expect(own.headers.get("preference-applied")).toBeNull()
  })

  test("endpoints that never read Prefer do not validate wait: files/batch, uploads complete and branch merge succeed with an invalid or oversized wait; PUT still returns 422", async () => {
    const batch = await send(world, "POST", `${SPACE}/files/batch`, { items: [{ op: "put", path: "/w.md", content: "w" }] }, world.owner.token, { prefer: "wait=900" })
    expect(batch.status, await batch.clone().text()).toBe(200)
    await world.files.write("/theirs.md", "human text")
    // An invalid wait does not block handling=proposal in the same header.
    const proposed = await send(world, "POST", `${SPACE}/files/batch`, {
      items: [{ op: "put", path: "/theirs.md", content: "agent text" }],
    }, world.author.token, { prefer: "wait=abc, handling=proposal" })
    expect(proposed.status, await proposed.clone().text()).toBe(200)
    expect((await proposed.json() as { data: readonly Json[] }).data[0]).toMatchObject({ status: 202, proposal: { applied: false } })

    const upload = await uploadBig(world, "/big.pdf", world.owner.token)
    const completed = await send(world, "POST", `/v2/uploads/${upload.id}/complete`, { parts: upload.parts }, world.owner.token, { prefer: "wait=abc" })
    expect(completed.status, await completed.clone().text()).toBe(200)

    const branch = await ok<{ id: string }>(await send(world, "POST", BRANCHES, { name: "wait-tolerant" }), 201)
    expect((await world.branches.put(branch.id, "/from-branch.md", "b")).status).toBeLessThan(300)
    const merged = await world.branches.merge(branch.id, { message: "m" }, { prefer: "wait=900" })
    expect(merged.status, await merged.clone().text()).toBe(200)

    expect(await failure(await world.files.put("/w.md", "w2", { prefer: "wait=900" }))).toMatchObject({ status: 422, field: "Prefer" })
  })

  test("uploads complete: the preference gives 202, the ledger records the proposal, and completing again returns the same receipt", async () => {
    await world.files.write("/big.pdf", "small placeholder", { "content-type": "application/pdf" })
    const upload = await uploadBig(world, "/big.pdf", world.author.token)
    const refused = await send(world, "POST", `/v2/uploads/${upload.id}/complete`, { parts: upload.parts }, world.author.token)
    expect(await failure(refused)).toMatchObject({ status: 403, code: "proposal_required" })
    const response = await send(world, "POST", `/v2/uploads/${upload.id}/complete`, { parts: upload.parts }, world.author.token, PREFER)
    expect(response.status, await response.clone().text()).toBe(202)
    expect(response.headers.get("preference-applied")).toBe("handling=proposal")
    const receipt = await response.json() as Receipt
    expect(await textOf("/big.pdf")).toBe("small placeholder")
    const replay = await send(world, "POST", `/v2/uploads/${upload.id}/complete`, { parts: upload.parts }, world.author.token)
    expect(replay.status).toBe(202)
    expect(await replay.json()).toEqual(receipt)
    expect(await proposal(receipt.proposal_id)).toMatchObject({ size_bytes: BIG.byteLength, media_type: "application/pdf" })
    // Approval makes the stored original a new version without copying bytes.
    await ok(await decide(world, receipt.proposal_id, "approve", world.owner.token))
    expect((await world.files.get("/big.pdf")).headers.get("content-length")).toBe(String(BIG.byteLength))
  })

  test("branch merge: a put on another member's file becomes a proposal and leaves the branch; a delete on another member's file is still 403 and nothing in the merge is written", async () => {
    await world.files.write("/theirs.md", "human text")
    await world.files.write("/other.md", "keep me")
    const branch = await ok<{ id: string }>(await send(world, "POST", BRANCHES, { name: "agent-work" }, world.author.token), 201)
    expect((await world.branches.put(branch.id, "/theirs.md", "agent text", {}, "", world.author.token)).status).toBeLessThan(300)
    expect((await world.branches.put(branch.id, "/fresh.md", "agent new", {}, "", world.author.token)).status).toBeLessThan(300)

    const refused = await world.branches.merge(branch.id, { message: "m" }, {}, world.author.token)
    expect(await failure(refused)).toMatchObject({ status: 403, code: "proposal_required" })

    const response = await world.branches.merge(branch.id, { message: "m" }, PREFER, world.author.token)
    expect(response.status, await response.clone().text()).toBe(200)
    expect(response.headers.get("preference-applied")).toBe("handling=proposal")
    const result = await response.json() as Json & { proposed_items: readonly Json[]; merged: readonly string[] }
    expect(result.merged).toEqual(["/fresh.md"])
    expect(result.proposed_items).toEqual([{ path: "/theirs.md", entry_id: (await metaOf("/theirs.md")).id, proposal_id: expect.any(String) as unknown }])
    expect(result["state"]).toBe("merged")
    expect(await textOf("/theirs.md")).toBe("human text")
    expect(await textOf("/fresh.md")).toBe("agent new")

    const second = await ok<{ id: string }>(await send(world, "POST", BRANCHES, { name: "agent-delete" }, world.author.token), 201)
    expect((await world.branches.ops(second.id, [{ op: "delete", path: "/other.md" }], {}, world.author.token)).status).toBe(200)
    const deletion = await world.branches.merge(second.id, { message: "m" }, PREFER, world.author.token)
    expect(await failure(deletion)).toMatchObject({ status: 403, code: "proposal_required" })
    expect(await textOf("/other.md")).toBe("keep me")
  })
})

describe("visibility", () => {
  test("the author and reviewers can see it; a viewer, another proposal-mode Agent and a key narrowed to another Space get the same 404 as a missing proposal", async () => {
    await world.files.write("/theirs.md", "human text")
    const receipt = await propose(world, "/theirs.md", "agent text")
    const narrowed = await world.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-elsewhere"] })
    const list = (token: string): Promise<Response> => send(world, "GET", `${SPACE}/proposals`, undefined, token)
    for (const token of [world.author.token, world.owner.token, world.reviewer.token]) {
      expect((await send(world, "GET", proposalUrl(receipt.proposal_id), undefined, token)).status).toBe(200)
      expect((await send(world, "GET", proposalUrl(receipt.proposal_id, "diff"), undefined, token)).status).toBe(200)
      expect((await ok<{ data: readonly Json[] }>(await list(token))).data.map((item) => item["id"])).toEqual([receipt.proposal_id])
    }
    for (const token of [world.viewer.token, world.stranger.token, narrowed.token]) {
      expect(await failure(await send(world, "GET", proposalUrl(receipt.proposal_id), undefined, token))).toMatchObject({ status: 404, code: "not_found" })
      expect((await send(world, "GET", proposalUrl(receipt.proposal_id, "diff"), undefined, token)).status).toBe(404)
    }
    // Write endpoints: a viewer's key lacks `knowledge:write` and gets 403 on capability first; a caller with write
    // capability that cannot see the proposal gets the same 404 as a missing one.
    for (const token of [world.stranger.token, narrowed.token]) {
      for (const action of ["approve", "reject", "withdraw"] as const) {
        expect((await decide(world, receipt.proposal_id, action, token)).status, action).toBe(404)
      }
    }
    expect((await decide(world, receipt.proposal_id, "approve", world.viewer.token)).status).toBe(403)
    expect((await ok<{ data: readonly Json[] }>(await list(world.viewer.token))).data).toEqual([])
    expect((await ok<{ data: readonly Json[] }>(await list(world.stranger.token))).data).toEqual([])
    expect((await list(narrowed.token)).status).toBe(404)

    // A direct-mode Agent is a reviewer.
    await ok(await send(world, "PUT", `${SPACE}/members/principal-agent`, { role: "editor", write_mode: "direct" }))
    expect((await send(world, "GET", proposalUrl(receipt.proposal_id), undefined, world.stranger.token)).status).toBe(200)

    // `visibleVersionSql` is not widened: a held version is still visible only to the owner and the author.
    const versionUrl = `/v2/entries/${receipt.entry_id}/versions/${receipt.proposed_version_id}`
    expect((await send(world, "GET", versionUrl, undefined, world.reviewer.token)).status).toBe(404)
    expect((await send(world, "GET", versionUrl, undefined, world.author.token)).status).toBe(200)
    expect((await send(world, "GET", versionUrl, undefined, world.owner.token)).status).toBe(200)
  })

  test("list: status defaults to open, filters by entry_id and author_id, is oldest first and paginates by (created_at, id); principal_id is an identity override", async () => {
    await world.files.write("/a.md", "a")
    await world.files.write("/b.md", "b")
    const first = await propose(world, "/a.md", "a2")
    const second = await propose(world, "/b.md", "b2")
    const third = await propose(world, "/a.md", "a3")
    await ok(await decide(world, third.proposal_id, "withdraw", world.author.token))
    // Proposal ids are random: the larger id gets the earlier time, so ordering by id would contradict oldest first.
    // Microseconds are compared only in the database.
    const [low, high] = [first.proposal_id, second.proposal_id].sort()
    await world.fixture.admin.query("UPDATE change_proposals SET created_at = '2026-01-01 00:00:00.000002+00' WHERE id = $1", [low])
    await world.fixture.admin.query("UPDATE change_proposals SET created_at = '2026-01-01 00:00:00.000001+00' WHERE id = $1", [high])
    const page = await ok<{ data: readonly Json[]; next_cursor?: string }>(await send(world, "GET", `${SPACE}/proposals?limit=1`))
    expect(page.data.map((item) => item["id"])).toEqual([high])
    const rest = await ok<{ data: readonly Json[]; next_cursor?: string }>(await send(world, "GET", `${SPACE}/proposals?limit=1&cursor=${String(page.next_cursor)}`))
    expect(rest.data.map((item) => item["id"])).toEqual([low])
    expect(rest.next_cursor).toBeUndefined()
    expect(await failure(await send(world, "GET", `${SPACE}/proposals?cursor=${encodeURIComponent(String(low))}`))).toMatchObject({ status: 422, field: "cursor" })
    const byEntry = await ok<{ data: readonly Json[] }>(await send(world, "GET", `${SPACE}/proposals?entry_id=${first.entry_id}`))
    expect(byEntry.data.map((item) => item["id"])).toEqual([first.proposal_id])
    const withdrawn = await ok<{ data: readonly Json[] }>(await send(world, "GET", `${SPACE}/proposals?status=withdrawn&author_id=principal-carol`))
    expect(withdrawn.data).toMatchObject([{ id: third.proposal_id, status: "withdrawn", closed_at: expect.any(String) as unknown }])
    expect((await ok<{ data: readonly Json[] }>(await send(world, "GET", `${SPACE}/proposals?author_id=principal-agent`))).data).toEqual([])
    expect(await failure(await send(world, "GET", `${SPACE}/proposals?status=accepted`))).toMatchObject({ status: 422, field: "status" })
    expect((await send(world, "GET", `${SPACE}/proposals?principal_id=principal-carol`)).status).toBe(403)
  })
})

describe("approve, reject and withdraw", () => {
  test("approve: the held version becomes a new version authored by the Agent with the message, an update event is written, 1 write is counted and the proposal is approved", async () => {
    const theirs = await world.files.write("/theirs.md", "human text")
    const receipt = await propose(world, "/theirs.md", "agent text")
    const before = await writes()
    const response = await decide(world, receipt.proposal_id, "approve", world.reviewer.token, { message: "looks right" })
    const body = await ok<Json>(response, 200)
    expect(body).toMatchObject({
      id: receipt.proposal_id, status: "approved", reviewed_by_principal_id: "principal-editor",
      approved_version_id: expect.any(String) as unknown, reviewed_at: expect.any(String) as unknown, closed_at: expect.any(String) as unknown,
    })
    const approved = String(body["approved_version_id"])
    expect(await textOf("/theirs.md")).toBe("agent text")
    expect(await writes()).toBe(before + 1)
    const version = (await world.fixture.admin.query<Json>(
      "SELECT actor_kind, actor_ref, message, index_state, parent_version_ids FROM versions WHERE id = $1", [approved],
    )).rows[0]
    expect(version).toEqual({ actor_kind: "agent", actor_ref: "principal-carol", message: "looks right", index_state: "indexed", parent_version_ids: [theirs.version_id] })
    const events = await world.fixture.admin.query("SELECT op FROM space_change_events WHERE version_id = $1", [approved])
    expect(events.rows).toEqual([{ op: "update" }])
    const row = (await world.fixture.admin.query<Json>("SELECT status, handled_by, accepted_version_id FROM change_proposals WHERE id = $1", [receipt.proposal_id])).rows[0]
    expect(row).toEqual({ status: "accepted", handled_by: "principal-editor", accepted_version_id: approved })
    const lineage = await ok<{ data: readonly Json[] }>(await send(world, "GET", `/v2/entries/${receipt.entry_id}/lineage`))
    expect(lineage.data[0]).toMatchObject({ version_id: approved, kind: "proposal_accept", proposal_id: receipt.proposal_id })
    await processUntilIdle(world.fixture.engine)
    expect((await metaOf("/theirs.md")).latest_version_id).toBe(approved)
    expect((await world.fixture.admin.query("SELECT action FROM access_events WHERE action = 'proposal.approve'")).rows).toHaveLength(1)
  })

  test("who can do what: the author cannot approve and a reviewer cannot withdraw; withdraw and reject change only the proposal row; acting on a closed proposal returns 409 proposal_closed; idempotent replay takes precedence", async () => {
    await world.files.write("/theirs.md", "human text")
    const one = await propose(world, "/theirs.md", "agent 1")
    const two = await propose(world, "/theirs.md", "agent 2")
    expect(await failure(await decide(world, one.proposal_id, "approve", world.author.token))).toMatchObject({ status: 403, code: "forbidden" })
    expect(await failure(await decide(world, one.proposal_id, "withdraw", world.reviewer.token))).toMatchObject({ status: 403, code: "forbidden" })

    const key = { "idempotency-key": "reject-1" }
    const rejected = await ok<Json>(await decide(world, one.proposal_id, "reject", world.reviewer.token, {}, key))
    expect(rejected).toMatchObject({ status: "rejected", reviewed_by_principal_id: "principal-editor" })
    expect(await ok<Json>(await decide(world, one.proposal_id, "reject", world.reviewer.token, {}, key))).toEqual(rejected)
    expect(await failure(await decide(world, one.proposal_id, "approve", world.owner.token))).toMatchObject({
      status: 409, code: "proposal_closed", action: "stop_retrying", retryable: false,
    })

    const withdrawn = await ok<Json>(await decide(world, two.proposal_id, "withdraw", world.author.token))
    expect(withdrawn).toMatchObject({ status: "withdrawn", closed_at: expect.any(String) as unknown })
    expect(withdrawn["reviewed_by_principal_id"]).toBeUndefined()
    expect(await failure(await decide(world, two.proposal_id, "withdraw", world.author.token))).toMatchObject({ status: 409, code: "proposal_closed" })
    expect(await textOf("/theirs.md")).toBe("human text")
    expect(await failure(await decide(world, one.proposal_id, "approve", world.owner.token, { message: "x".repeat(121) }))).toMatchObject({ status: 422 })
    expect(await failure(await decide(world, one.proposal_id, "reject", world.owner.token, { message: "no" }))).toMatchObject({ status: 422 })
  })

  test("a moved baseline and a trashed Entry both return 409 proposal_conflict with current_version_id and leave the proposal open; diff against=latest", async () => {
    await world.files.write("/theirs.md", "base\n")
    const stale = await propose(world, "/theirs.md", "agent\n")
    const moved = await world.files.write("/theirs.md", "owner moved on\n")
    expect(await failure(await decide(world, stale.proposal_id, "approve", world.owner.token))).toMatchObject({
      status: 409, code: "proposal_conflict", current_version_id: moved.version_id, action: "resubmit_proposal",
    })
    expect(await proposal(stale.proposal_id)).toMatchObject({ status: "open" })
    const latest = await ok<Json>(await send(world, "GET", `${proposalUrl(stale.proposal_id, "diff")}?against=latest`))
    expect(latest).toMatchObject({ from_version_id: moved.version_id, to_version_id: stale.proposed_version_id })

    const fresh = await propose(world, "/theirs.md", "agent again\n")
    await ok(await world.files.remove("/theirs.md"))
    expect(await failure(await decide(world, fresh.proposal_id, "approve", world.owner.token))).toMatchObject({ status: 409, code: "proposal_conflict" })
    const trashed = await proposal(fresh.proposal_id)
    expect(trashed).toMatchObject({ status: "open" })
    expect(trashed["path"]).toBeUndefined()
    expect((await send(world, "GET", proposalUrl(fresh.proposal_id, "diff"))).status).toBe(404)
    // Reject does not check the state of the Entry.
    expect((await decide(world, fresh.proposal_id, "reject", world.owner.token)).status).toBe(200)
  })

  test("an author has at most 100 open proposals per Space; another returns 409 too_many_open_proposals until one is withdrawn", async () => {
    for (let batch = 0; batch < 3; batch += 1) {
      const items = Array.from({ length: batch === 2 ? 1 : 50 }, (_, index) => ({ op: "put", path: `/f${String(batch * 50 + index)}.md`, content: "owner" }))
      await ok(await send(world, "POST", `${SPACE}/files/batch`, { items }))
    }
    let first: string | undefined
    for (let batch = 0; batch < 2; batch += 1) {
      const items = Array.from({ length: 50 }, (_, index) => ({ op: "put", path: `/f${String(batch * 50 + index)}.md`, content: "agent" }))
      const body = await ok<{ data: readonly Json[] }>(await send(world, "POST", `${SPACE}/files/batch`, { items }, world.author.token, PREFER))
      expect(body.data.every((item) => item["status"] === 202)).toBe(true)
      first ??= String((body.data[0]?.["proposal"] as Json)["proposal_id"])
    }
    const over = await world.files.put("/f100.md", "agent", PREFER, world.author.token)
    expect(await failure(over)).toMatchObject({ status: 409, code: "too_many_open_proposals", action: "review_or_withdraw_proposals" })
    // Another author is unaffected.
    expect((await world.files.put("/f100.md", "stranger", PREFER, world.stranger.token)).status).toBe(202)
    await ok(await decide(world, String(first), "withdraw", world.author.token))
    expect((await world.files.put("/f100.md", "agent", PREFER, world.author.token)).status).toBe(202)
  }, 120_000)

  test("purge deletes the proposal and erases its receipt from the idempotency ledger; reading the proposal then returns 404", async () => {
    await world.files.write("/theirs.md", "human text")
    const receipt = await ok<Receipt>(await world.files.put("/theirs.md", "agent text", { ...PREFER, "idempotency-key": "purged-prop" }, world.author.token), 202)
    expect(await scalar(world, "SELECT 1 FROM cloud_idempotency_ledger WHERE response_body->>'proposal_id' = $1", [receipt.proposal_id])).toBe(1)
    expect((await send(world, "POST", `/v2/entries/${receipt.entry_id}/purge`)).status).toBe(202)
    await processUntilIdle(world.fixture.engine)
    expect(await scalar(world, "SELECT 1 FROM change_proposals WHERE id = $1", [receipt.proposal_id])).toBe(0)
    expect(await scalar(world, "SELECT 1 FROM cloud_idempotency_ledger WHERE response_body->>'proposal_id' = $1", [receipt.proposal_id])).toBe(0)
    expect((await send(world, "GET", proposalUrl(receipt.proposal_id), undefined, world.author.token)).status).toBe(404)
    const replay = await world.files.put("/theirs.md", "agent text", { ...PREFER, "idempotency-key": "purged-prop" }, world.author.token)
    expect(replay.status).toBe(410)
  })
})
