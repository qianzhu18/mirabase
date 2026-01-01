// Skip reasons that describe deployment configuration or account usage are visible to admins only. They must not leak
// through `distill_delayed` (one-to-one with `distill_paused`), through `d4.skipped` of a dreaming report read by a
// Space read-only key, or through `d4_available`.
import { afterEach, expect, test } from "vitest"

import type { AuthContext } from "../access/auth/model.js"
import { forAudience, seesDeploymentState } from "../cloud-api/memory-processing.js"
import type { ApiKeyFixture } from "./api-key-test-support.js"
import { answering, dreamD4, generated, openD4World, scriptedJudge, seedPair, setD4, type D4World } from "./dreams-d4-test-support.js"
import { ok, send, TREE_SPACE, TREE_TENANT, type Dream } from "./dreams-test-support.js"

let fixture: ApiKeyFixture | undefined
let world: D4World
afterEach(async () => { await fixture?.close(); fixture = undefined })

const narrowedAuth = { principal_id: "principal-end-user", tenant_id: "t", roles: [], entitlements: [], capabilities: ["knowledge:read"], api_key: { key_id: "k", allowed_space_ids: ["col-a"] } } as unknown as AuthContext

test("a paused pending looks identical to an ordinary pending for a narrowed key", () => {
  expect(seesDeploymentState(narrowedAuth)).toBe(false)
  expect(forAudience({ state: "pending", reason: "distill_paused" }, narrowedAuth)).toEqual({ state: "pending" })
  expect(forAudience({ state: "pending" }, narrowedAuth)).toEqual({ state: "pending" })
  expect(forAudience({ state: "skipped", reason: "model_not_configured" }, narrowedAuth)).toMatchObject({ state: "skipped", reason: "distill_unavailable" })
  expect(forAudience({ state: "skipped", reason: "distill_disabled" }, narrowedAuth)).toMatchObject({ state: "skipped", reason: "distill_unavailable" })
})

type D4Report = Dream & { readonly d4?: Readonly<Record<string, unknown>> }
type Settings = { readonly d4_available?: boolean }

async function asReader(report: D4Report): Promise<{ readonly dream: D4Report; readonly listed: D4Report; readonly settings: Settings }> {
  if (fixture === undefined) throw new Error("no fixture")
  const reader = await fixture.seedKey({ principalId: "principal-alice", capabilities: ["knowledge:read"], allowedSpaceIds: [TREE_SPACE] })
  const dream = await ok<D4Report>(await send(world, "GET", `/v2/memory/dreams/${report.id}`, undefined, reader.token))
  const page = await ok<{ data: D4Report[] }>(await send(world, "GET", `/v2/spaces/${TREE_SPACE}/memory/dreams`, undefined, reader.token))
  const settings = await ok<Settings>(await send(world, "GET", `/v2/spaces/${TREE_SPACE}/memory/settings`, undefined, reader.token))
  const listed = page.data.find((item) => item.id === report.id)
  if (listed === undefined) throw new Error("dream not listed")
  return { dream, listed, settings }
}

test("usage exhausted (distill_paused): an admin sees the reason and a Space read-only key sees unavailable", async () => {
  ({ fixture, world } = await openD4World(answering("same")))
  await setD4(world, "shadow")
  await seedPair(world, { first: "把部署环境切到东京", second: "把部署环境切到新加坡" })
  await fixture.admin.query(
    `INSERT INTO tenant_distill_settings (tenant, paused_until) VALUES ($1, now() + interval '1 day')
     ON CONFLICT (tenant) DO UPDATE SET paused_until = EXCLUDED.paused_until`, [TREE_TENANT])
  const report = await dreamD4(world) as D4Report
  expect(report.d4).toMatchObject({ status: "skipped", skipped: "distill_paused" })
  const seen = await asReader(report)
  expect(seen.dream.d4).toMatchObject({ status: "skipped", skipped: "unavailable" })
  expect(seen.listed.d4).toMatchObject({ status: "skipped", skipped: "unavailable" })
  expect(seen.settings.d4_available).toBeUndefined()
  expect((await ok<Settings>(await send(world, "GET", `/v2/spaces/${TREE_SPACE}/memory/settings`))).d4_available).toBe(true)
})

test("no judge model (model_not_configured): a read-only key sees unavailable; a Space with D4 off reports space_off to everyone", async () => {
  ({ fixture, world } = await openD4World(scriptedJudge(() => generated({}), { configured: false })))
  await seedPair(world, { first: "把部署环境切到东京", second: "把部署环境切到新加坡" })
  // D4 is off by default, which is a fact about this Space, so it is checked before the model: a deployment without a
  // model must not report model_not_configured every time.
  const off = await dreamD4(world) as D4Report
  expect(off.d4).toMatchObject({ status: "skipped", skipped: "space_off" })
  expect((await asReader(off)).dream.d4).toMatchObject({ status: "skipped", skipped: "space_off" })
  await setD4(world, "shadow")
  const report = await dreamD4(world) as D4Report
  expect(report.d4).toMatchObject({ status: "skipped", skipped: "model_not_configured" })
  const seen = await asReader(report)
  expect(seen.dream.d4).toMatchObject({ status: "skipped", skipped: "unavailable" })
  expect(seen.settings.d4_available).toBeUndefined()
  expect((await ok<Settings>(await send(world, "GET", `/v2/spaces/${TREE_SPACE}/memory/settings`))).d4_available).toBe(false)
})
