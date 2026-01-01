import { afterEach, beforeEach, expect, test } from "vitest"

import { batchEvents } from "../cloud-api/webhooks/deliver.js"
import { runWebhookDeliveries, webhookWorkerOptions } from "../cloud-api/webhooks/index.js"
import { verifyWebhookSignature } from "../webhooks/secret.js"
import { sweepWebhookDeliveries } from "../webhooks/store.js"
import { startWorkerPool } from "../jobs/worker-pool.js"
import { createMirabaseTenantLifecyclePort, processPendingTenantDeletionCleanupForWorker } from "../tenancy/tenant-lifecycle.js"
import { fileClient } from "./file-test-support.js"
import { TREE_SPACE, TREE_TENANT } from "./tree-test-support.js"
import {
  column, createHook, deliver, deliveries, due, openWebhookWorld, readHook, send, SPACE, WEBHOOKS, type Webhook, type WebhookWorld,
} from "./webhook-test-support.js"
import { failureOf, ok } from "./write-root-test-support.js"

// Webhooks: management endpoints, signatures, batches and retries, backoff, each disable reason, read root and ops
// filtering, and a missing encryption key.
// Concurrent claims and fencing are covered in `webhooks.concurrency.test.ts` and the address checks in
// `webhooks/target.test.ts`.

let world: WebhookWorld

beforeEach(async () => { world = await openWebhookWorld() }, 120_000)
afterEach(async () => { await world.fixture.close() })

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

test("create: only the 201 carries secret, reads and lists do not; defaults to all ops starting from now; the URL is normalized; an invalid URL returns 422", async () => {
  const created = await createHook(world, { url: "https://HOOKS.example.com:443/in", description: "sync" })
  expect(created.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/u)
  expect(created).toMatchObject({
    id: expect.stringMatching(/^whk_/u), space_id: TREE_SPACE, url: "https://hooks.example.com/in", description: "sync",
    ops: ["create", "update", "move", "delete", "restore"], status: "active", consecutive_failures: 0,
    created_by_principal_id: "principal-alice",
  })
  const head = await ok<{ cursor: string }>(await send(world, "GET", `${SPACE}/changes`))
  expect(created.cursor).toBe(head.cursor)
  const read = await readHook(world, created.id)
  expect(read).not.toHaveProperty("secret")
  const listed = await ok<{ data: readonly Webhook[] }>(await send(world, "GET", WEBHOOKS))
  expect(listed.data.map((hook) => hook.id)).toEqual([created.id])
  expect(listed.data[0]).not.toHaveProperty("secret")
  // The database holds only ciphertext.
  const stored = await column<Buffer>(world, "SELECT secret_ciphertext AS value FROM webhooks WHERE id = $1", [created.id])
  expect(stored?.toString("utf8")).not.toContain(created.secret?.slice(6) ?? "?")

  for (const url of ["http://hooks.example.com/in", "https://10.0.0.1/in", "https://localhost/in", "https://hooks.example.com:8443/in"]) {
    const failure = await failureOf(await send(world, "POST", WEBHOOKS, { url }))
    expect(failure, url).toMatchObject({ status: 422, code: "invalid_webhook_url", field: "url", action: "fix_webhook_url" })
  }
  expect((await failureOf(await send(world, "POST", WEBHOOKS, { url: "https://hooks.example.com/in", ops: [] }))).status).toBe(422)
  expect((await failureOf(await send(world, "POST", WEBHOOKS, { url: "https://hooks.example.com/in", ops: ["create", "create"] }))).status).toBe(422)
})

test("idempotent replay does not return secret; rotate-secret takes effect at once and its replay returns only webhook_id; four actions are audited", async () => {
  const headers = { "idempotency-key": "create-1" }
  const first = await createHook(world, {}, world.admin.token, headers)
  const replay = await createHook(world, {}, world.admin.token, headers)
  expect(replay.id).toBe(first.id)
  expect(replay).not.toHaveProperty("secret")
  const rotated = await ok<{ webhook_id: string; secret?: string }>(await send(world, "POST", `/v2/webhooks/${first.id}/rotate-secret`, undefined, world.admin.token, { "idempotency-key": "rot-1" }))
  expect(rotated.webhook_id).toBe(first.id)
  expect(rotated.secret).toMatch(/^whsec_/u)
  expect(rotated.secret).not.toBe(first.secret)
  const again = await ok<{ webhook_id: string; secret?: string }>(await send(world, "POST", `/v2/webhooks/${first.id}/rotate-secret`, undefined, world.admin.token, { "idempotency-key": "rot-1" }))
  expect(again).toEqual({ webhook_id: first.id })

  // The new secret signs; the old one no longer verifies.
  await world.files.write("/a.md", "alpha")
  await deliver(world)
  const sent = world.transport.sent.at(-1)
  const header = sent?.headers["mirabase-signature"] ?? ""
  expect(verifyWebhookSignature({ secret: rotated.secret ?? "", header, body: sent?.body ?? "", nowSeconds: nowSeconds() })).toBe(true)
  expect(verifyWebhookSignature({ secret: first.secret ?? "", header, body: sent?.body ?? "", nowSeconds: nowSeconds() })).toBe(false)

  await ok(await send(world, "PATCH", `/v2/webhooks/${first.id}`, { description: "x" }))
  expect((await send(world, "DELETE", `/v2/webhooks/${first.id}`)).status).toBe(204)
  expect((await failureOf(await send(world, "GET", `/v2/webhooks/${first.id}`))).code).toBe("webhook_not_found")
  const audit = await world.fixture.admin.query<{ action: string }>(
    "SELECT action FROM access_events WHERE resource_kind = 'webhook' ORDER BY created_at, id",
  )
  expect(audit.rows.map((row) => row.action)).toEqual(["webhook.create", "webhook.rotate_secret", "webhook.update", "webhook.delete"])
})

test("delivery: the signature verifies, headers and payload have the expected shape, the cursor advances, and delivery records hold only sequence numbers and status", async () => {
  const hook = await createHook(world)
  await world.files.write("/notes/a.md", "alpha")
  expect(await deliver(world)).toBe(1)
  expect(world.transport.sent).toHaveLength(1)
  const [sent] = world.transport.sent
  if (sent === undefined) throw new Error("nothing sent")
  expect(sent.url.href).toBe("https://hooks.example.com/in")
  expect(sent.addresses).toEqual(["93.184.216.34"])
  expect(sent.headers).toMatchObject({
    "content-type": "application/json", "user-agent": "Mirabase-Webhooks/1",
    "mirabase-webhook-id": hook.id, "mirabase-delivery-id": expect.stringMatching(/^whd_/u),
  })
  expect(verifyWebhookSignature({ secret: hook.secret ?? "", header: sent.headers["mirabase-signature"] ?? "", body: sent.body, nowSeconds: nowSeconds() })).toBe(true)
  // A tampered payload and a timestamp outside the window both fail verification.
  expect(verifyWebhookSignature({ secret: hook.secret ?? "", header: sent.headers["mirabase-signature"] ?? "", body: `${sent.body} `, nowSeconds: nowSeconds() })).toBe(false)
  expect(verifyWebhookSignature({ secret: hook.secret ?? "", header: sent.headers["mirabase-signature"] ?? "", body: sent.body, nowSeconds: nowSeconds() + 301 })).toBe(false)
  expect(sent.payload).toMatchObject({ type: "space.changes", webhook_id: hook.id, space_id: TREE_SPACE, delivery_id: sent.headers["mirabase-delivery-id"] })
  expect(sent.payload.events.some((event) => event.op === "create" && event.path === "/notes/a.md")).toBe(true)
  const head = await ok<{ cursor: string }>(await send(world, "GET", `${SPACE}/changes`))
  expect(sent.payload.cursor).toBe(head.cursor)

  const after = await readHook(world, hook.id)
  expect(after).toMatchObject({ cursor: head.cursor, consecutive_failures: 0, status: "active" })
  expect(after.last_success_at).toMatch(/Z$/u)
  const records = await deliveries(world, hook.id)
  expect(records).toEqual([expect.objectContaining({
    delivery_id: sent.payload.delivery_id, outcome: "delivered", http_status: 204, attempt: 1,
    event_count: sent.payload.events.length, first_seq: sent.payload.events[0]?.seq,
  })])
  expect(JSON.stringify(records)).not.toContain("hooks.example.com")
  // Without new events nothing is claimed.
  expect(await deliver(world)).toBe(0)
})

test("retrying a batch keeps delivery_id and range and does not grow with new events; backoff is computed in SQL, from 30 seconds up to 1 hour", async () => {
  const hook = await createHook(world)
  await world.files.write("/a.md", "alpha")
  world.transport.reply = () => 500
  await deliver(world)
  const first = world.transport.sent[0]
  const gap = await column<number>(world,
    "SELECT EXTRACT(EPOCH FROM next_attempt_at - last_failure_at)::float8 AS value FROM webhooks WHERE id = $1", [hook.id])
  expect(gap).toBeGreaterThanOrEqual(27)
  expect(gap).toBeLessThanOrEqual(33)
  // Nothing is claimed during backoff.
  expect(await deliver(world)).toBe(0)

  await world.files.write("/b.md", "beta")
  await due(world, hook.id)
  await deliver(world)
  const second = world.transport.sent[1]
  expect(second?.payload.delivery_id).toBe(first?.payload.delivery_id)
  expect(second?.payload.events).toEqual(first?.payload.events)
  expect(second?.body).toBe(first?.body)

  // 12th failure: capped at 1 hour, ±10%.
  await world.fixture.admin.query("UPDATE webhooks SET consecutive_failures = 11 WHERE id = $1", [hook.id])
  await due(world, hook.id)
  await deliver(world)
  const capped = await column<number>(world,
    "SELECT EXTRACT(EPOCH FROM next_attempt_at - last_failure_at)::float8 AS value FROM webhooks WHERE id = $1", [hook.id])
  expect(capped).toBeGreaterThanOrEqual(3240)
  expect(capped).toBeLessThanOrEqual(3960)

  world.transport.reply = () => 200
  await due(world, hook.id)
  await deliver(world)
  const sends = world.transport.sent
  // After delivery the next batch (/b.md) is sent with a new delivery_id.
  const last = sends.at(-1)
  expect(last?.payload.delivery_id).not.toBe(first?.payload.delivery_id)
  expect(last?.payload.events.some((event) => event.path === "/b.md")).toBe(true)
  const records = await deliveries(world, hook.id)
  expect(records.filter((record) => record.delivery_id === first?.payload.delivery_id).map((record) => [record.attempt, record.outcome, record.error_code ?? record.http_status]))
    .toEqual([[13, "delivered", 200], [12, "failed", "http_status"], [2, "failed", "http_status"], [1, "failed", "http_status"]])
  expect((await readHook(world, hook.id)).consecutive_failures).toBe(0)
})

test("20 consecutive failures disable with failing; a 410 from the receiver disables at once with receiver_gone; a disabled webhook is not delivered", async () => {
  const failing = await createHook(world)
  await world.files.write("/a.md", "alpha")
  world.transport.reply = () => 503
  await world.fixture.admin.query("UPDATE webhooks SET consecutive_failures = 19 WHERE id = $1", [failing.id])
  await deliver(world)
  expect(await readHook(world, failing.id)).toMatchObject({ status: "disabled", disabled_reason: "failing", consecutive_failures: 20 })
  expect((await readHook(world, failing.id)).next_attempt_at).toBeUndefined()
  expect((await deliveries(world, failing.id))[0]).toMatchObject({ attempt: 20, outcome: "failed", http_status: 503 })

  const gone = await createHook(world, { url: "https://gone.example.com/in" })
  await world.files.write("/b.md", "beta")
  world.transport.reply = (request) => (request.url.hostname === "gone.example.com" ? 410 : 500)
  await deliver(world)
  expect(await readHook(world, gone.id)).toMatchObject({ status: "disabled", disabled_reason: "receiver_gone", consecutive_failures: 1 })
  const before = world.transport.sent.length
  await world.files.write("/c.md", "gamma")
  expect(await deliver(world)).toBe(0)
  expect(world.transport.sent).toHaveLength(before)
})

test("create and re-enable need knowledge:read and knowledge:manage: a manage-only key gets 403 instead of a subscription that would be disabled on first delivery", async () => {
  const manageOnly = (await world.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:manage"] })).token
  const refused = await failureOf(await send(world, "POST", WEBHOOKS, { url: "https://hooks.example.com/in" }, manageOnly))
  expect(refused).toMatchObject({ status: 403 })
  expect(await column<number>(world, "SELECT count(*)::int AS value FROM webhooks", [])).toBe(0)

  const hook = await createHook(world)
  await ok(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, { status: "disabled" }))
  expect((await failureOf(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, { status: "active" }, manageOnly))).status).toBe(403)
  // Changes that do not re-enable still need only manage.
  expect(await ok<Webhook>(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, { description: "x" }, manageOnly)))
    .toMatchObject({ status: "disabled", description: "x" })
  expect(await ok<Webhook>(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, { status: "active" }))).toMatchObject({ status: "active" })
})

test("a receiver status outside 100..599 counts as one failure with backoff and a record without the status code, and does not loop on the lease", async () => {
  const hook = await createHook(world)
  await world.files.write("/a.md", "alpha")
  world.transport.reply = () => 999
  expect(await deliver(world)).toBe(1)
  expect(await readHook(world, hook.id)).toMatchObject({ status: "active", consecutive_failures: 1 })
  const records = await deliveries(world, hook.id)
  expect(records).toHaveLength(1)
  expect(records[0]).toMatchObject({ attempt: 1, outcome: "failed", error_code: "http_status" })
  expect(records[0]?.http_status).toBeUndefined()
  const gap = await column<number>(world,
    "SELECT EXTRACT(EPOCH FROM next_attempt_at - last_failure_at)::float8 AS value FROM webhooks WHERE id = $1", [hook.id])
  expect(gap).toBeGreaterThanOrEqual(27)
  expect(gap).toBeLessThanOrEqual(33)
  expect(await column<boolean>(world, "SELECT lease_token IS NULL AS value FROM webhooks WHERE id = $1", [hook.id])).toBe(true)
  // The 20th failure disables with failing as usual.
  await world.fixture.admin.query("UPDATE webhooks SET consecutive_failures = 19 WHERE id = $1", [hook.id])
  await due(world, hook.id)
  world.transport.reply = () => 99
  await deliver(world)
  expect(await readHook(world, hook.id)).toMatchObject({ status: "disabled", disabled_reason: "failing", consecutive_failures: 20 })
})

test("a host resolving to a private address fails with blocked_address without connecting", async () => {
  const hook = await createHook(world, { url: "https://rebind.example.com/in" })
  world.answers.set("rebind.example.com", ["93.184.216.34", "169.254.169.254"])
  await world.files.write("/a.md", "alpha")
  await deliver(world)
  expect(world.transport.sent).toHaveLength(0)
  expect((await deliveries(world, hook.id))[0]).toMatchObject({ outcome: "failed", error_code: "blocked_address" })
  expect((await readHook(world, hook.id)).consecutive_failures).toBe(1)
})

test("a cursor older than retention disables with cursor_expired; re-enabling needs reset_cursor and starts from now", async () => {
  const hook = await createHook(world)
  await world.files.write("/a.md", "alpha")
  // Retention deleted the events after the cursor.
  await world.fixture.admin.query("DELETE FROM space_change_events WHERE space_id = $1", [TREE_SPACE])
  await deliver(world)
  expect(world.transport.sent).toHaveLength(0)
  expect(await readHook(world, hook.id)).toMatchObject({ status: "disabled", disabled_reason: "cursor_expired" })
  expect(await failureOf(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, { status: "active" })))
    .toMatchObject({ status: 422, field: "reset_cursor" })
  const reopened = await ok<Webhook>(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, { status: "active", reset_cursor: true }))
  const head = await ok<{ cursor: string }>(await send(world, "GET", `${SPACE}/changes`))
  expect(reopened).toMatchObject({ status: "active", cursor: head.cursor, consecutive_failures: 0 })
  expect(reopened.disabled_reason).toBeUndefined()
  await world.files.write("/b.md", "beta")
  await deliver(world)
  expect(world.transport.sent[0]?.payload.events.every((event) => event.path !== "/a.md")).toBe(true)
  // Creating with an expired cursor returns 410.
  const stale = `${head.cursor.split(".").slice(0, 2).join(".")}.0`
  expect((await failureOf(await send(world, "POST", WEBHOOKS, { url: "https://hooks.example.com/x", cursor: stale }))).code).toBe("cursor_expired")
})

test("a revoked or expired creating key disables with credential_revoked; a creator who is no longer owner disables with access_lost", async () => {
  const writer = await world.fixture.seedKey({ principalId: "principal-alice" })
  const revoked = await createHook(world)
  const expiring = await world.fixture.seedKey({ principalId: "principal-alice" })
  const byExpiring = await createHook(world, { url: "https://other.example.com/in" }, expiring.token)
  await world.fixture.admin.query("UPDATE api_keys SET revoked_at = now() WHERE id = $1", [world.admin.id])
  await world.fixture.admin.query("UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [expiring.id])
  await world.files.write("/a.md", "alpha", {}, writer.token)
  await deliver(world)
  expect(world.transport.sent).toHaveLength(0)
  for (const hook of [revoked, byExpiring]) {
    expect(await ok<Webhook>(await send(world, "GET", `/v2/webhooks/${hook.id}`, undefined, writer.token)))
      .toMatchObject({ status: "disabled", disabled_reason: "credential_revoked" })
  }

  // The other Space changed owner: the creator is no longer the owner.
  const other = await ok<{ id: string }>(await send(world, "POST", "/v2/spaces", { name: "other" }, writer.token), 201)
  const moved = await ok<Webhook>(await send(world, "POST", `/v2/spaces/${other.id}/webhooks`, { url: "https://third.example.com/in" }, writer.token), 201)
  await fileClient(world.app, () => writer.token, `/v2/spaces/${other.id}/files`).write("/b.md", "beta")
  await world.fixture.admin.query("UPDATE collections SET owner_principal_id = 'principal-carol' WHERE id = $1", [other.id])
  // A subscription on the main Space: the creator lost knowledge:manage.
  const demoted = await createHook(world, { url: "https://fourth.example.com/in" }, writer.token)
  await world.files.write("/c.md", "gamma", {}, writer.token)
  await world.fixture.admin.query("UPDATE principals SET capabilities = ARRAY['knowledge:read', 'knowledge:write'] WHERE id = 'principal-alice'")
  await deliver(world)
  expect(world.transport.sent).toHaveLength(0)
  for (const hook of [moved, demoted]) {
    expect(await column<string>(world, "SELECT disabled_reason AS value FROM webhooks WHERE id = $1", [hook.id]), hook.url).toBe("access_lost")
  }
})

test("ops filter: a batch that is filtered out entirely is not sent, the cursor advances and no delivery is recorded", async () => {
  const hook = await createHook(world, { ops: ["delete"] })
  await world.files.write("/a.md", "alpha")
  await deliver(world)
  expect(world.transport.sent).toHaveLength(0)
  const head = await ok<{ cursor: string }>(await send(world, "GET", `${SPACE}/changes`))
  expect((await readHook(world, hook.id)).cursor).toBe(head.cursor)
  expect(await deliveries(world, hook.id)).toEqual([])
  expect((await world.files.remove("/a.md")).status).toBe(200)
  await deliver(world)
  expect(world.transport.sent).toHaveLength(1)
  expect(world.transport.sent[0]?.payload.events.map((event) => event.op)).toEqual(["delete"])
})

test("read root: events in a batch are rewritten or dropped by the creator's read root, with the same function as changes", async () => {
  await ok(await send(world, "PUT", `${SPACE}/members/principal-carol`, { role: "editor", read_root: null }))
  await world.files.write("/team/keep.md", "x")
  await ok(await send(world, "PUT", `${SPACE}/members/principal-carol`, { role: "editor", read_root: "/team" }))
  const start = Number(await column<string>(world, "SELECT seq::text AS value FROM space_change_heads WHERE space_id = $1", [TREE_SPACE]))
  await world.files.write("/team/in.md", "inside")
  await world.files.write("/outside.md", "outside")
  const end = Number(await column<string>(world, "SELECT seq::text AS value FROM space_change_heads WHERE space_id = $1", [TREE_SPACE]))
  const row = {
    tenant: TREE_TENANT, space_id: TREE_SPACE, ops: ["create", "update", "move", "delete", "restore"] as const,
    batch_first_seq: String(start + 1), batch_last_seq: String(end),
  }
  const owner = await batchEvents(world.fixture.engine.db, row, "principal-alice")
  const scoped = await batchEvents(world.fixture.engine.db, row, "principal-carol")
  expect(owner.map((event) => event.path)).toEqual(expect.arrayContaining(["/team/in.md", "/outside.md"]))
  expect(scoped.map((event) => event.path)).toContain("/team/in.md")
  expect(scoped.map((event) => event.path)).not.toContain("/outside.md")
  expect(await batchEvents(world.fixture.engine.db, { ...row, ops: ["delete"] }, "principal-alice")).toEqual([])
})

test("manual disable and re-enable: a disabled webhook is not delivered; re-enabling resets the count, is due at once and resends the in-flight batch unchanged", async () => {
  const hook = await createHook(world)
  await world.files.write("/a.md", "alpha")
  world.transport.reply = () => 500
  await deliver(world)
  const disabled = await ok<Webhook>(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, { status: "disabled" }))
  expect(disabled).toMatchObject({ status: "disabled", disabled_reason: "manual", consecutive_failures: 1 })
  await due(world, hook.id)
  expect(await deliver(world)).toBe(0)
  world.transport.reply = () => 200
  const reopened = await ok<Webhook>(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, { status: "active", url: "https://moved.example.com/in" }))
  expect(reopened).toMatchObject({ status: "active", consecutive_failures: 0, url: "https://moved.example.com/in" })
  await deliver(world)
  expect(world.transport.sent).toHaveLength(2)
  expect(world.transport.sent[1]?.payload.delivery_id).toBe(world.transport.sent[0]?.payload.delivery_id)
  expect(world.transport.sent[1]?.url.hostname).toBe("moved.example.com")
  expect((await failureOf(await send(world, "PATCH", `/v2/webhooks/${hook.id}`, {}))).status).toBe(422)
})

test("access: owner plus knowledge:manage; a key narrowed to another Space always gets 404; at most 10 per Space", async () => {
  const hook = await createHook(world)
  expect((await failureOf(await send(world, "GET", WEBHOOKS, undefined, world.carol.token))).status).toBe(403)
  expect((await failureOf(await send(world, "POST", WEBHOOKS, { url: "https://hooks.example.com/in" }, world.carol.token))).status).toBe(403)
  expect((await failureOf(await send(world, "GET", `/v2/webhooks/${hook.id}`, undefined, world.carol.token))).status).toBe(403)
  const readOnly = (await world.fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read", "knowledge:write"] })).token
  expect((await failureOf(await send(world, "GET", WEBHOOKS, undefined, readOnly))).status).toBe(403)
  expect((await failureOf(await send(world, "POST", WEBHOOKS, { url: "https://hooks.example.com/in" }, readOnly))).status).toBe(403)
  const narrowed = (await world.fixture.seedKey({ principalId: "principal-alice", allowedSpaceIds: ["col-elsewhere"] })).token
  for (const [method, path, body] of [
    ["POST", WEBHOOKS, { url: "https://hooks.example.com/in" }],
    ["GET", WEBHOOKS, undefined],
    ["GET", `/v2/webhooks/${hook.id}`, undefined],
    ["PATCH", `/v2/webhooks/${hook.id}`, { description: "x" }],
    ["DELETE", `/v2/webhooks/${hook.id}`, undefined],
    ["POST", `/v2/webhooks/${hook.id}/rotate-secret`, undefined],
    ["GET", `/v2/webhooks/${hook.id}/deliveries`, undefined],
  ] as const) {
    expect((await failureOf(await send(world, method, path, body, narrowed))).status, `${method} ${path}`).toBe(404)
  }
  for (let index = 1; index < 10; index += 1) await createHook(world, { url: `https://h${String(index)}.example.com/in` })
  expect(await failureOf(await send(world, "POST", WEBHOOKS, { url: "https://h10.example.com/in" })))
    .toMatchObject({ status: 409, code: "too_many_webhooks", action: "delete_unused_webhooks" })
})

test("list paginates, newest first", async () => {
  const ids: string[] = []
  for (let index = 0; index < 3; index += 1) ids.push((await createHook(world, { url: `https://p${String(index)}.example.com/in` })).id)
  const first = await ok<{ data: readonly Webhook[]; next_cursor?: string }>(await send(world, "GET", `${WEBHOOKS}?limit=2`))
  expect(first.data.map((hook) => hook.id)).toEqual([ids[2], ids[1]])
  const second = await ok<{ data: readonly Webhook[]; next_cursor?: string }>(await send(world, "GET", `${WEBHOOKS}?limit=2&cursor=${first.next_cursor ?? ""}`))
  expect(second.data.map((hook) => hook.id)).toEqual([ids[0]])
  expect(second.next_cursor).toBeUndefined()
})

test("delivery records are kept 30 days; tenant deletion clears both tables", async () => {
  const hook = await createHook(world)
  await world.files.write("/a.md", "alpha")
  await deliver(world)
  await world.fixture.admin.query("UPDATE webhook_deliveries SET created_at = now() - interval '31 days' WHERE webhook_id = $1", [hook.id])
  await world.files.write("/b.md", "beta")
  await deliver(world)
  expect(await sweepWebhookDeliveries(world.fixture.engine.db)).toBe(1)
  expect(await deliveries(world, hook.id)).toHaveLength(1)
  await createMirabaseTenantLifecyclePort(world.fixture.engine).deleteTenant({ tenantId: TREE_TENANT })
  await processPendingTenantDeletionCleanupForWorker(world.fixture.engine)
  for (const table of ["webhooks", "webhook_deliveries"]) {
    expect((await world.fixture.admin.query(`SELECT 1 FROM ${table}`)).rows).toEqual([])
  }
})

test("without an encryption key: write endpoints return 503 webhooks_unavailable, read and delete work, and the worker gets no hook and delivers nothing", async () => {
  const hook = await createHook(world)
  await world.fixture.close()
  world = await openWebhookWorld({ secrets: false })
  const refused = await send(world, "POST", WEBHOOKS, { url: "https://hooks.example.com/in" })
  expect(((await refused.clone().json()) as { error: { retryable: boolean } }).error.retryable).toBe(false)
  expect(await failureOf(refused)).toMatchObject({ status: 503, code: "webhooks_unavailable", action: "feature_not_enabled" })
  expect((await ok<{ data: readonly unknown[] }>(await send(world, "GET", WEBHOOKS))).data).toEqual([])
  expect(hook.id).toMatch(/^whk_/u)
  // Delete needs no encryption key: a row inserted directly can still be deleted.
  await world.fixture.admin.query(
    `INSERT INTO webhooks (tenant, id, space_id, url, ops, principal_id, secret_ciphertext, secret_nonce, cursor_seq, next_attempt_at)
     VALUES ($1, 'whk_seeded', $2, 'https://hooks.example.com/in', ARRAY['create'], 'principal-alice', decode(repeat('ab', 32), 'hex'),
             decode(repeat('cd', 12), 'hex'), 0, now())`, [TREE_TENANT, TREE_SPACE])
  expect((await failureOf(await send(world, "PATCH", "/v2/webhooks/whk_seeded", { description: "x" }))).status).toBe(503)
  expect((await send(world, "DELETE", "/v2/webhooks/whk_seeded")).status).toBe(204)
  expect(webhookWorkerOptions(world.fixture.engine)).toEqual({})
  expect(await runWebhookDeliveries(world.fixture.engine)).toBe(0)
})

test("feature off: the worker gets no hook", async () => {
  await world.fixture.close()
  world = await openWebhookWorld({ engineEnv: {} })
  expect(world.fixture.engine.changeFeed.enabled).toBe(false)
  expect(webhookWorkerOptions(world.fixture.engine)).toEqual({})
  expect(await runWebhookDeliveries(world.fixture.engine)).toBe(0)
})

test("wiring: the hook exists only with the feature on and an encryption key, with a 2-second interval; half configuration fails at once; a committed change wakes the same process without waiting for the interval", async () => {
  const engine = world.fixture.engine
  const options = webhookWorkerOptions(engine)
  expect(options.webhookDeliveriesIntervalMs).toBe(2_000)
  expect(options.runWebhookDeliveries).toBeTypeOf("function")
  expect(options.subscribeWebhookDeliveries).toBeTypeOf("function")
  expect(() => startWorkerPool(engine, { count: 0, webhookDeliveriesIntervalMs: 2_000 })).toThrow(/require runWebhookDeliveries/u)
  expect(() => startWorkerPool(engine, { count: 0, runWebhookDeliveries: () => Promise.resolve() })).toThrow(/webhookDeliveriesIntervalMs/u)

  await createHook(world)
  let resolve: () => void = () => undefined
  const delivered = new Promise<void>((done) => { resolve = done })
  let runs = 0
  const pool = startWorkerPool(engine, {
    count: 0,
    // The interval is one hour, so delivery can only come from the post-commit wake.
    webhookDeliveriesIntervalMs: 3_600_000,
    ...(options.subscribeWebhookDeliveries === undefined ? {} : { subscribeWebhookDeliveries: options.subscribeWebhookDeliveries }),
    runWebhookDeliveries: async (signal) => {
      runs += 1
      await options.runWebhookDeliveries?.(signal)
      if (world.transport.sent.length > 0) resolve()
    },
  })
  try {
    await world.files.write("/a.md", "alpha")
    await delivered
  } finally {
    await pool.stop()
  }
  expect(runs).toBeGreaterThanOrEqual(2)
  expect(world.transport.sent).toHaveLength(1)
})
