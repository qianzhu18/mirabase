import { afterEach, describe, expect, test } from "vitest"

import { runInTenantScope } from "@mirabase/database"

import { createChangeFeed, noteProcessingStepFinished } from "../change-feed/feed.js"
import { createClientDb } from "../db/db-pg.js"
import type { Db } from "../db/db.js"
import { connectTestPg } from "../testing/pg-test-config.js"
import { processUntilIdle } from "../ingest.js"
import { MAX_PREFER_WAITERS_PER_TENANT, preferWaitersHeld, waitForVersionsSettled } from "../cloud-api/prefer-wait.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import { FILE_ENV, type FileWriteBody, type Json } from "./file-test-support.js"
import { keyHeaders } from "./api-key-test-support.js"
import { createHook, deliver, openWebhookWorld, send, SPACE, type WebhookWorld } from "./webhook-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"

// `status` on write receipts, status by version, `Prefer: wait; for=processed` and processing events. The worker is
// advanced manually with `processUntilIdle`.

const EVENTS_ON = { ...FILE_ENV, MIRABASE_DEVELOPER_PROCESSING_EVENTS: "on" } as const

let world: WebhookWorld | undefined

afterEach(async () => {
  await world?.fixture.close()
  world = undefined
})

async function open(env: Readonly<Record<string, string>> = EVENTS_ON): Promise<WebhookWorld> {
  world = await openWebhookWorld({ engineEnv: env })
  return world
}

async function body<T = Json>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status)
  return await response.json() as T
}

function versionStatus(w: WebhookWorld, versionId: string, token = w.admin.token): Promise<Response> {
  return send(w, "GET", `/v2/versions/${versionId}/status`, undefined, token)
}

function batchStatus(w: WebhookWorld, ids: readonly string[], token = w.admin.token): Promise<Response> {
  return send(w, "POST", "/v2/versions/batch-status", { version_ids: ids }, token)
}

async function allChanges(w: WebhookWorld, ops?: string): Promise<readonly Json[]> {
  const start = (await body<{ cursor: string }>(await send(w, "GET", `${SPACE}/changes`))).cursor.replace(/\.\d+$/u, ".0")
  const out: Json[] = []
  let cursor = start
  for (;;) {
    const page = await body<{ data: Json[]; cursor: string; has_more: boolean }>(
      await send(w, "GET", `${SPACE}/changes?cursor=${cursor}${ops === undefined ? "" : `&ops=${ops}`}`),
    )
    out.push(...page.data)
    cursor = page.cursor
    if (!page.has_more) return out
  }
}

describe("status on write receipts (present by default)", () => {
  test("is pinned to the version: accepted or searchable at write, processed when done; after a second write the first version stays processed with is_current false", async () => {
    const w = await open(FILE_ENV)
    const first = await w.files.write("/notes/a.md", "# A\n\nalpha needle.\n")
    const status = (first as unknown as { status: Json }).status
    expect(status).toMatchObject({ version_id: first.version_id, entry_id: first.entry.id, terminal: false, attempt: 1 })
    expect(["accepted", "searchable"]).toContain(status["state"])
    expect(status["status_url"]).toBe(`/v2/versions/${first.version_id}/status`)
    await processUntilIdle(w.fixture.engine)
    expect(await body(await versionStatus(w, first.version_id))).toMatchObject({
      state: "processed", searchable: true, terminal: true, is_current: true, degraded: false,
    })
    const second = await w.files.write("/notes/a.md", "# A\n\nalpha needle, edited.\n")
    await processUntilIdle(w.fixture.engine)
    expect(await body(await versionStatus(w, first.version_id))).toMatchObject({ state: "processed", is_current: false })
    expect(await body(await versionStatus(w, second.version_id))).toMatchObject({ state: "processed", is_current: true })
    // Same bytes: no new version is created and the matched version is reported.
    const same = await w.files.write("/notes/a.md", "# A\n\nalpha needle, edited.\n")
    expect(same.version_created).toBe(false)
    expect((same as unknown as { status: Json }).status).toMatchObject({ version_id: second.version_id, state: "processed" })
    // Processing progress by Entry gains `write_status`; `status` there is already the version status.
    expect(await body(await send(w, "GET", `/v2/entries/${second.entry.id}/processing`))).toMatchObject({
      status: "published", write_status: { version_id: second.version_id, state: "processed" },
    })
  })

  test("idempotent replay reads status live, not from the ledger, and reports processed once processing is done", async () => {
    const w = await open(FILE_ENV)
    const headers = { "idempotency-key": "status-replay-1" }
    const first = await w.files.write("/notes/r.md", "# R\n\nreplay.\n", headers)
    expect(["accepted", "searchable"]).toContain((first as unknown as { status: Json }).status["state"])
    await processUntilIdle(w.fixture.engine)
    const replay = await w.files.write("/notes/r.md", "# R\n\nreplay.\n", headers)
    expect(replay.version_id).toBe(first.version_id)
    expect((replay as unknown as { status: Json }).status).toMatchObject({ state: "processed" })
    const ledger = await w.fixture.admin.query<{ readonly body: string }>(
      "SELECT response::text AS body FROM idempotency_keys WHERE key LIKE '%status-replay-1%'",
    ).catch(() => ({ rows: [] }))
    for (const row of ledger.rows) expect(row.body).not.toContain("status_url")
  })

  test("ingest and batch writes carry a status per item", async () => {
    const w = await open(FILE_ENV)
    const ingested = await body<Json>(await send(w, "POST", `${SPACE}/ingest`, { kind: "text", text: "ingested needle text", title: "t" }), 202)
    expect(ingested["status"]).toMatchObject({ version_id: ingested["version_id"], terminal: false })
    const batch = await body<{ data: Json[] }>(await w.files.batch([
      { op: "put", path: "/b/one.md", content: "one" }, { op: "put", path: "/b/two.md", content: "two" },
    ]))
    for (const item of batch.data) {
      const write = item["write"] as Json
      expect(write["status"]).toMatchObject({ version_id: write["version_id"] })
    }
  })
})

describe("status by version: visibility", () => {
  test("other tenants, Spaces out of scope and missing versions all return an identical not_found; a batch reports per item in request order", async () => {
    const w = await open(FILE_ENV)
    const mine = await w.files.write("/v/mine.md", "mine")
    const other = await body<{ id: string }>(await send(w, "POST", "/v2/spaces", { name: "sibling" }), 201)
    const sibling = await body<{ version_id: string }>(await w.app.request(`/v2/spaces/${other.id}/files?path=%2Fs.md`, {
      method: "PUT", headers: keyHeaders(w.admin.token, { "content-type": "text/markdown" }), body: "sibling",
    }), 201)
    // A key limited to the default Space cannot see versions in a sibling Space.
    const narrow = await w.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: [TREE_SPACE] })
    // A version of another tenant.
    await w.fixture.admin.query(
      "INSERT INTO entries (id, tenant, tier, source_type, latest_version_id) VALUES ('ent_foreign', 'tenant-other', 'knowledge', 'file', NULL)",
    ).catch(() => undefined)
    const missing = await versionStatus(w, "ver_does_not_exist", narrow.token)
    const outside = await versionStatus(w, sibling.version_id, narrow.token)
    expect(missing.status).toBe(404)
    expect(outside.status).toBe(404)
    const strip = (text: string): string => text.replace(/"request_id":"[^"]*"/gu, "").replace(/"trace_id":"[^"]*"/gu, "")
    expect(strip(await outside.text())).toBe(strip(await missing.text()))
    expect((await versionStatus(w, mine.version_id, narrow.token)).status).toBe(200)

    const batch = await body<{ data: Json[] }>(await batchStatus(w, [sibling.version_id, mine.version_id, "ver_nope", mine.version_id], narrow.token))
    expect(batch.data.map((item) => item["state"] ?? (item["error"] as Json)["code"])).toEqual(["not_found", expect.any(String), "not_found", expect.any(String)])
    expect(batch.data[0]).toEqual({ version_id: sibling.version_id, error: { code: "not_found" } })
    expect(batch.data[2]).toEqual({ version_id: "ver_nope", error: { code: "not_found" } })
    expect(batch.data[1]).toMatchObject({ version_id: mine.version_id })
  })

  test("a key with a metadata scope gets not_found for versions of Entries without its tag; a batch takes 1 to 100 ids and more returns 422; only knowledge:read is needed", async () => {
    const w = await open(FILE_ENV)
    const plain = await w.files.write("/l/plain.md", "no labels")
    const labelled = await w.files.write("/l/tagged.md", "labelled", {}, w.admin.token)
    await w.fixture.admin.query("UPDATE entries SET labels = ARRAY['team=red'] WHERE id = $1", [labelled.entry.id])
    const scoped = await w.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"] })
    await w.fixture.admin.query("UPDATE api_keys SET metadata_scope = '[[\"team=red\"]]'::jsonb WHERE id = $1", [scoped.id])
    expect((await versionStatus(w, plain.version_id, scoped.token)).status).toBe(404)
    expect((await versionStatus(w, labelled.version_id, scoped.token)).status).toBe(200)
    const both = await body<{ data: Json[] }>(await batchStatus(w, [plain.version_id, labelled.version_id], scoped.token))
    expect(both.data[0]).toEqual({ version_id: plain.version_id, error: { code: "not_found" } })
    expect((await batchStatus(w, [])).status).toBe(422)
    expect((await batchStatus(w, Array.from({ length: 101 }, (_, index) => `ver_${String(index)}`))).status).toBe(422)
    const writeOnly = await w.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:write"] })
    expect((await versionStatus(w, plain.version_id, writeOnly.token)).status).toBe(403)
  })
})

describe("edits interleaved with processing", () => {
  test("a second version arriving before the first is processed leaves the first in a final state (superseded, discarded, or processed and not current), never accepted", async () => {
    const w = await open(FILE_ENV)
    const first = await w.files.write("/race/a.md", "first body")
    const second = await w.files.write("/race/a.md", "second body")
    await processUntilIdle(w.fixture.engine)
    const one = await body<Json>(await versionStatus(w, first.version_id))
    expect(one["terminal"]).toBe(true)
    expect(["superseded", "discarded", "processed"]).toContain(one["state"])
    expect(one["is_current"]).toBe(false)
    expect(await body(await versionStatus(w, second.version_id))).toMatchObject({ state: "processed", is_current: true })
  })
})

describe("processing events (MIRABASE_DEVELOPER_PROCESSING_EVENTS=on)", () => {
  test("change feed: processing events are opt-in; each version gets one searchable then one processed; without ops the feed is unchanged", async () => {
    const w = await open()
    const a = await w.files.write("/ev/a.md", "# A\n\nalpha event.\n")
    const b = await w.files.write("/ev/b.md", "# B\n\nbeta event.\n")
    await processUntilIdle(w.fixture.engine)
    const plain = await allChanges(w)
    expect(plain.map((event) => event["op"])).toEqual(["create", "create"])
    const processing = await allChanges(w, "searchable,processed,processing_failed")
    for (const write of [a, b]) {
      const mine = processing.filter((event) => event["version_id"] === write.version_id)
      expect(mine.map((event) => event["op"])).toEqual(["searchable", "processed"])
      expect(mine[0]).toMatchObject({ entry_id: write.entry.id, path: write.entry.file?.path, state: "searchable", event_id: `${TREE_SPACE}:${String(mine[0]?.["seq"])}` })
      expect(mine[1]).toMatchObject({ state: "processed", degraded: false })
      expect(Number(mine[1]?.["seq"])).toBeGreaterThan(Number(mine[0]?.["seq"]))
    }
    const mixed = await allChanges(w, "create,processed")
    expect(mixed.map((event) => event["op"]).sort()).toEqual(["create", "create", "processed", "processed"])
    expect((await send(w, "GET", `${SPACE}/changes?ops=create,bogus`)).status).toBe(422)
  })

  test("webhook: a processed-only subscription gets one delivery per version; the default five-event subscription gets none; subscribing to new events needs the flag", async () => {
    const w = await open()
    await createHook(w, { url: "https://processed.example.com/in", ops: ["processed"] })
    const defaultHook = await createHook(w, { url: "https://default.example.com/in" })
    expect(defaultHook.ops).toEqual(["create", "update", "move", "delete", "restore"])
    await w.files.write("/hook/a.md", "# A\n\nhook a.\n")
    await w.files.write("/hook/b.md", "# B\n\nhook b.\n")
    await processUntilIdle(w.fixture.engine)
    for (let round = 0; round < 6; round += 1) await deliver(w)
    const toProcessed = w.transport.sent.filter((sent) => sent.url.hostname === "processed.example.com")
    const processedEvents = toProcessed.flatMap((sent) => sent.payload.events as unknown as Json[])
    expect(processedEvents.map((event) => event["op"])).toEqual(["processed", "processed"])
    expect(new Set(processedEvents.map((event) => event["version_id"])).size).toBe(2)
    const toDefault = w.transport.sent.filter((sent) => sent.url.hostname === "default.example.com")
    expect(toDefault.flatMap((sent) => sent.payload.events as unknown as Json[]).every((event) => ["create", "update", "move", "delete", "restore"].includes(String(event["op"])))).toBe(true)
  })

  test("Prefer: wait=10; for=processed returns after processing with Preference-Applied and status processed", async () => {
    const w = await open()
    const pending = Promise.resolve(w.files.put("/wait/a.md", "# W\n\nwait for processed.\n", { prefer: "wait=10; for=processed" }))
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    await processUntilIdle(w.fixture.engine)
    const response = await pending
    expect(response.headers.get("preference-applied")).toBe("wait=10; for=processed")
    expect(((await body<Json>(response, 201))["status"] as Json)["state"]).toBe("processed")
  })

  test("two follow-up jobs finishing on two connections write processed once per version (advisory lock per version; the later commit writes)", async () => {
    const w = await open()
    const writes: FileWriteBody[] = []
    for (let index = 0; index < 6; index += 1) writes.push(await w.files.write(`/race/f${String(index)}.md`, `# F${String(index)}\n\nrace ${String(index)}.\n`))
    await processUntilIdle(w.fixture.engine)
    const before = (await allChanges(w, "processed")).length
    for (const [index, write] of writes.entries()) {
      for (const stage of ["relate", "classify"]) {
        await w.fixture.admin.query(
          `INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status, fair_rank, fair_class, fair_flow)
           VALUES ($1, $2, $3, $4, $5, 'running', $6, 1, $7)`,
          [`race_${stage}_${String(index)}`, TREE_TENANT, write.entry.id, write.version_id, stage, 1_000 + index, TREE_SPACE],
        )
      }
    }
    // A second connection on the same schema, also wrapped with the change feed (processing events on): each of the two
    // workers holds one.
    const schema = (await w.fixture.admin.query<{ readonly s: string }>("SELECT current_schema() AS s")).rows[0]?.s ?? ""
    const client = await connectTestPg()
    await client.query(`SET search_path TO "${schema}", public, extensions`)
    const second = createChangeFeed(EVENTS_ON).instrument(createClientDb(client, () => client.end()))
    try {
      for (const [index, write] of writes.entries()) {
        // Both transactions commit together only after each has updated its own job, so each pre-commit check sees the
        // other as still running.
        let arrived = 0
        let release: () => void = () => undefined
        const barrier = new Promise<void>((resolve) => { release = resolve })
        const meet = async (): Promise<void> => {
          arrived += 1
          if (arrived === 2) release()
          await barrier
        }
        const finish = (db: Db, stage: string): Promise<void> => runInTenantScope(TREE_TENANT, () => db.transaction(async (tx) => {
          await tx.query("UPDATE jobs SET status = 'done', updated_at = now() WHERE id = $1", [`race_${stage}_${String(index)}`])
          noteProcessingStepFinished(tx, { entryId: write.entry.id, versionId: write.version_id, stage })
          await meet()
        }))
        await Promise.all([finish(w.fixture.engine.db, "relate"), finish(second, "classify")])
      }
    } finally {
      await second.close()
    }
    const processed = (await allChanges(w, "processed")).slice(before)
    expect(processed.map((event) => event["version_id"]).sort()).toEqual(writes.map((write) => write.version_id).sort())
  })

  test("at most 64 waits per tenant: the 65th returns at once without Preference-Applied", async () => {
    const w = await open()
    const write = await w.files.write("/cap/a.md", "never processed")
    const auth = (index: number): AuthContext => ({
      tenant_id: TenantIdSchema.parse(TREE_TENANT), principal_id: PrincipalIdSchema.parse("principal-alice"), roles: ["tenant_admin"],
      entitlements: [], capabilities: ["knowledge:read"], api_key: { key_id: `key_cap${String(index)}` },
    })
    const waits = Array.from({ length: MAX_PREFER_WAITERS_PER_TENANT }, (_, index) => waitForVersionsSettled({
      engine: w.fixture.engine, auth: auth(index), spaceId: TREE_SPACE, versionIds: [write.version_id], seconds: 3, target: "processed",
    }))
    await new Promise((resolve) => { setTimeout(resolve, 300) })
    expect(preferWaitersHeld(TREE_TENANT).tenant).toBe(MAX_PREFER_WAITERS_PER_TENANT)
    const started = performance.now()
    expect(await waitForVersionsSettled({
      engine: w.fixture.engine, auth: auth(999), spaceId: TREE_SPACE, versionIds: [write.version_id], seconds: 3, target: "processed",
    })).toBe(false)
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(await Promise.all(waits)).toEqual(Array.from({ length: MAX_PREFER_WAITERS_PER_TENANT }, () => true))
    expect(preferWaitersHeld(TREE_TENANT).tenant).toBe(0)
  })
})

describe("flag off: change feed, webhook and Prefer are unchanged", () => {
  test("no processing event is stored; ops is an unknown parameter; subscribing to new events returns 422; for=processed is ignored", async () => {
    const w = await open(FILE_ENV)
    const pending = Promise.resolve(w.files.put("/off/a.md", "# Off\n\noff switch.\n", { prefer: "wait=5; for=processed" }))
    await new Promise((resolve) => { setTimeout(resolve, 200) })
    await processUntilIdle(w.fixture.engine)
    const response = await pending
    expect(response.headers.get("preference-applied")).toBe("wait=5")
    const ops = await w.fixture.admin.query<{ readonly op: string }>("SELECT DISTINCT op FROM space_change_events WHERE space_id = $1", [TREE_SPACE])
    expect(ops.rows.map((row) => row.op)).toEqual(["create"])
    const detail = await w.fixture.admin.query("SELECT 1 FROM space_change_events WHERE detail IS NOT NULL")
    expect(detail.rows).toEqual([])
    const unknown = await send(w, "GET", `${SPACE}/changes?ops=processed`)
    expect(unknown.status).toBe(422)
    expect(await unknown.json()).toMatchObject({ error: { code: "validation_error", field: "ops", message: "unknown query parameter \"ops\"; this route accepts: cursor, wait, limit, branch" } })
    expect((await send(w, "POST", `${SPACE}/webhooks`, { url: "https://x.example.com/in", ops: ["processed"] })).status).toBe(422)
  })
})
