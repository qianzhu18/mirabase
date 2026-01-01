import { afterAll, beforeAll, describe, expect, test } from "vitest"

import { BIG, decide, ok, openProposalWorld, propose, send, SPACE, uploadBig, type ProposalWorld } from "./proposal-test-support.js"
import { TREE_SPACE } from "./tree-test-support.js"

// How each new version's bytes were written: `edit` on every versions read (`/v2/entries/{id}/versions`,
// `…/files/versions`, a version by id, lineage, and the dossier's `stored_by`). Recorded at write time in
// `captures.provenance.edit` (`entries/version-edit.ts`), so a version written before has none and reads as unknown.

type Edit = { readonly kind: string; readonly edits?: number; readonly bytes_changed?: number; readonly size_bytes?: number; readonly previous_size_bytes?: number }
type Version = { readonly id: string; readonly edit?: Edit }
type LineageVersion = { readonly version_id: string; readonly kind: string; readonly edit?: Edit }

let world: ProposalWorld
let knowledge: ProposalWorld["app"]

const bytes = (text: string): number => Buffer.byteLength(text, "utf8")

async function versionsOf(entryId: string): Promise<readonly Version[]> {
  return (await ok<{ data: readonly Version[] }>(await send(world, "GET", `/v2/entries/${entryId}/versions?limit=50`))).data
}

async function lineageOf(entryId: string): Promise<readonly LineageVersion[]> {
  return (await ok<{ data: readonly LineageVersion[] }>(await send(world, "GET", `/v2/entries/${entryId}/lineage?limit=50`))).data
}

beforeAll(async () => {
  world = await openProposalWorld()
  knowledge = world.fixture.appWithEnv({ MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "tree-ops-key", MIRABASE_KNOWLEDGE_MAP: "on" })
}, 120_000)

afterAll(async () => { await world.fixture.close() })

describe("edit on versions", () => {
  test("PUT creates and rewrites, PATCH records a partial edit, revert is a rewrite; every versions read says the same", async () => {
    const first = "# Plan\n\nShip on Friday.\nRollback is ready.\n"
    const created = await world.files.write("/plan.md", first)
    const second = "# Plan\n\nShip on Monday.\nRollback is ready.\nOn call: Ana.\n"
    const rewritten = await world.files.write("/plan.md", second)
    const patched = await ok<{ version_id: string }>(await world.files.patch("/plan.md", [
      { old_text: "Monday", new_text: "Tuesday" }, { old_text: "Ana", new_text: "Bo" },
    ]))
    const third = second.replace("Monday", "Tuesday").replace("Ana", "Bo")
    const reverted = await ok<{ latest_version_id: string }>(await send(world, "POST", `/v2/entries/${created.entry.id}/revert`, { version_id: created.version_id }))

    const versions = await versionsOf(created.entry.id)
    const edits = new Map(versions.map((version) => [version.id, version.edit]))
    expect(edits.get(created.version_id)).toEqual({ kind: "create", size_bytes: bytes(first), bytes_changed: bytes(first) })
    expect(edits.get(rewritten.version_id)).toEqual({ kind: "rewrite", size_bytes: bytes(second), previous_size_bytes: bytes(first) })
    expect(edits.get(patched.version_id)).toEqual({
      kind: "patch", edits: 2, size_bytes: bytes(third), previous_size_bytes: bytes(second),
      bytes_changed: bytes("Monday") + bytes("Tuesday") + bytes("Ana") + bytes("Bo"),
    })
    expect(edits.get(reverted.latest_version_id)).toEqual({ kind: "rewrite", size_bytes: bytes(first), previous_size_bytes: bytes(third) })

    // The same records by path, by version id, in the lineage and in the dossier.
    const byPath = (await ok<{ data: readonly Version[] }>(await send(world, "GET", `${SPACE}/files/versions?path=${encodeURIComponent("/plan.md")}&limit=50`))).data
    expect(byPath).toEqual(versions)
    const one = await ok<Version>(await send(world, "GET", `/v2/entries/${created.entry.id}/versions/${patched.version_id}`))
    expect(one.edit).toEqual(edits.get(patched.version_id))
    const lineage = await lineageOf(created.entry.id)
    expect(lineage.map((version) => [version.kind, version.edit?.kind])).toEqual([["revert", "rewrite"], ["edit", "patch"], ["edit", "rewrite"], ["create", "create"]])
    const dossier = await ok<{ stored_by: { data: readonly { version_id: string; edit?: Edit }[] } }>(await knowledge.request(
      `/v2/entries/${created.entry.id}/dossier`, { headers: { authorization: `Bearer ${world.owner.token}` } },
    ))
    expect(new Map(dossier.stored_by.data.map((version) => [version.version_id, version.edit]))).toEqual(edits)
  })

  test("a copy is a create of the source's size; a replace by upload is a rewrite of the declared size", async () => {
    const text = "copy me\n"
    await world.files.write("/source.md", text)
    await ok(await send(world, "POST", `${SPACE}/tree/operations`, { operations: [{ op: "copy", from: "/source.md", to: "/copied.md" }] }))
    const copied = await ok<{ id: string }>(await world.files.get("/copied.md", "&view=meta"))
    expect((await versionsOf(copied.id)).map((version) => version.edit)).toEqual([{ kind: "create", size_bytes: bytes(text), bytes_changed: bytes(text) }])

    const small = await world.files.write("/report.pdf", "%PDF-small", { "content-type": "application/pdf" })
    const upload = await uploadBig(world, "/report.pdf", world.owner.token)
    await ok(await send(world, "POST", `/v2/uploads/${upload.id}/complete`, { parts: upload.parts }))
    const versions = await versionsOf(small.entry.id)
    expect(versions.map((version) => version.edit)).toEqual([
      { kind: "rewrite", size_bytes: BIG.byteLength, previous_size_bytes: bytes("%PDF-small") },
      { kind: "create", size_bytes: bytes("%PDF-small"), bytes_changed: bytes("%PDF-small") },
    ])
  })

  test("an accepted proposal carries how the proposal was written", async () => {
    const base = await world.files.write("/theirs.md", "human text\n")
    const receipt = await propose(world, "/theirs.md", "agent text\n")
    await ok(await decide(world, receipt.proposal_id, "approve", world.owner.token))
    const [accepted] = await versionsOf(base.entry.id)
    expect(accepted?.edit).toEqual({ kind: "rewrite", size_bytes: bytes("agent text\n"), previous_size_bytes: bytes("human text\n") })
    expect((await lineageOf(base.entry.id))[0]).toMatchObject({ kind: "proposal_accept", edit: { kind: "rewrite" } })
  })

  test("a version written without the record reads as unknown: no edit key at all", async () => {
    const written = await world.files.write("/old.md", "before the record\n")
    await world.fixture.admin.query("UPDATE captures SET provenance = provenance - 'edit' WHERE version_id = $1", [written.version_id])
    const [version] = await versionsOf(written.entry.id)
    expect(version).not.toHaveProperty("edit")
    expect((await lineageOf(written.entry.id))[0]).not.toHaveProperty("edit")
  })

  test("the record follows the version's own visibility: a principal removed from the Space reads no versions at all", async () => {
    const written = await world.files.write("/private/owner.md", "owner only\n")
    expect((await send(world, "GET", `/v2/entries/${written.entry.id}/versions`, undefined, world.viewer.token)).status).toBe(200)
    expect((await send(world, "DELETE", `${SPACE}/members/principal-reader`)).status).toBeLessThan(300)
    const response = await send(world, "GET", `/v2/entries/${written.entry.id}/versions`, undefined, world.viewer.token)
    expect(response.status).toBe(404)
    expect(await response.text()).not.toContain("size_bytes")
    expect(TREE_SPACE).toBe("col-default-alice")
  })
})

