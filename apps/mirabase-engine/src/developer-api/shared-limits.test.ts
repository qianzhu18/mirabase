import { afterEach, expect, test } from "vitest"

import { createDeveloperLimiter } from "../cloud-api/developer-limits.js"
import { resolveDeveloperLimits } from "./config.js"
import { configureSharedLimits, createSharedLimitStore, type SharedLimitStore } from "../cloud-api/shared-limits.js"
import { waitForDeveloperRetrievalLease } from "../cloud-api/resources/retrieval-concurrency.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/model.js"
import { createApiKeyFixture, keyHeaders, type ApiKeyFixture } from "./api-key-test-support.js"

// `MIRABASE_DEVELOPER_SHARED_LIMITS=on` (migration 0130): several API replicas share one allowance. Each `appWithEnv`
// call builds a new application with a new in-process rate limiter, which stands for another replica. With sharing on
// their allowances are combined in the database; with it off each counts separately.

const ON = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "shared-ops-key" } as const
const AUDIT = "/v2/audit/events"

let fixture: ApiKeyFixture
let store: SharedLimitStore | undefined

afterEach(async () => {
  configureSharedLimits(undefined)
  await store?.stop()
  store = undefined
  await fixture.close()
})

async function open(): Promise<string> {
  fixture = await createApiKeyFixture()
  await fixture.admin.query("UPDATE principals SET roles = ARRAY['tenant_admin'] WHERE id = 'principal-alice'")
  return (await fixture.seedKey({ principalId: "principal-alice" })).token
}

function share(): void {
  store = createSharedLimitStore(fixture.engine.db, { holder: "test_replica" })
  configureSharedLimits(store)
}

test("off: two replicas each have their own allowance", async () => {
  const token = await open()
  const replicas = [fixture.appWithEnv({ ...ON, MIRABASE_DEVELOPER_READ_RPM: "3" }), fixture.appWithEnv({ ...ON, MIRABASE_DEVELOPER_READ_RPM: "3" })]
  const statuses: number[] = []
  for (let index = 0; index < 6; index += 1) statuses.push((await replicas[index % 2]!.request(AUDIT, { headers: keyHeaders(token) })).status)
  expect(statuses).toEqual([200, 200, 200, 200, 200, 200])
})

test("on: two replicas share one allowance and RateLimit headers decrease continuously across replicas", async () => {
  const token = await open()
  share()
  const replicas = [fixture.appWithEnv({ ...ON, MIRABASE_DEVELOPER_READ_RPM: "3" }), fixture.appWithEnv({ ...ON, MIRABASE_DEVELOPER_READ_RPM: "3" })]
  const seen: { status: number; remaining: string | null; limit: string | null; retry: string | null }[] = []
  for (let index = 0; index < 5; index += 1) {
    const response = await replicas[index % 2]!.request(AUDIT, { headers: keyHeaders(token) })
    seen.push({ status: response.status, remaining: response.headers.get("ratelimit-remaining"), limit: response.headers.get("ratelimit-limit"), retry: response.headers.get("retry-after") })
  }
  expect(seen.map((item) => item.status)).toEqual([200, 200, 200, 429, 429])
  expect(seen.map((item) => item.remaining)).toEqual(["2", "1", "0", "0", "0"])
  expect(seen.every((item) => item.limit === "3")).toBe(true)
  expect(Number(seen[3]!.retry)).toBeGreaterThanOrEqual(1)
})

test("a database error does not block requests: the in-process decision is used", async () => {
  const token = await open()
  const broken: SharedLimitStore = {
    holder: "broken",
    takeRate: () => Promise.reject(new Error("database unavailable")),
    takeSlots: () => Promise.reject(new Error("database unavailable")),
    releaseSlots: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  }
  configureSharedLimits(broken)
  const app = fixture.appWithEnv({ ...ON, MIRABASE_DEVELOPER_READ_RPM: "2" })
  const statuses: number[] = []
  for (let index = 0; index < 3; index += 1) statuses.push((await app.request(AUDIT, { headers: keyHeaders(token) })).status)
  expect(statuses).toEqual([200, 200, 429])
})

test("per-Space write slot: while one replica holds it another gets 429 after queueing, and gets it once released", async () => {
  await open()
  share()
  const limits = { ...resolveDeveloperLimits({ ...ON, MIRABASE_DEVELOPER_SPACE_WRITE_CONCURRENCY: "1" }), slotWaitMs: 200 }
  const [a, b] = [createDeveloperLimiter(limits), createDeveloperLimiter(limits)]
  const held = await a.waitForSpaceWrite("tenant_alice", "col-default-alice")
  await expect(b.waitForSpaceWrite("tenant_alice", "col-default-alice")).rejects.toMatchObject({ code: "rate_limited", status: 429 })
  held.release()
  await expect.poll(async () => {
    try {
      const slot = await b.waitForSpaceWrite("tenant_alice", "col-default-alice")
      slot.release()
      return "taken"
    } catch {
      return "busy"
    }
  }, { timeout: 3000 }).toBe("taken")
})

test("retrieval slots: one principal across two replicas is bound by the combined limit", async () => {
  await open()
  share()
  const env = { ...ON, MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY: "1", MIRABASE_DEVELOPER_SLOT_WAIT_MS: "150" }
  const auth: AuthContext = {
    principal_id: PrincipalIdSchema.parse("principal-alice"),
    tenant_id: TenantIdSchema.parse("tenant_alice"),
    roles: ["tenant_admin"],
    entitlements: [],
    capabilities: ["knowledge:read"],
    api_key: { key_id: "key_x" },
  }
  const first = await waitForDeveloperRetrievalLease(env, auth)
  await expect(waitForDeveloperRetrievalLease(env, auth)).rejects.toMatchObject({ code: "rate_limited", status: 429 })
  first.release()
  await expect.poll(async () => {
    try {
      const lease = await waitForDeveloperRetrievalLease(env, auth)
      lease.release()
      return "taken"
    } catch {
      return "busy"
    }
  }, { timeout: 3000 }).toBe("taken")
})
