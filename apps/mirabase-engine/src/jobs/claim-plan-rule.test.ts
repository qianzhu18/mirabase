import { afterEach, beforeEach, expect, test } from "vitest"

import type { Db } from "@mirabase/database"
import { openDb } from "../db/db.js"
import { OPEN_PLAN_POLICY, planPolicy, usePlanPolicyForTest } from "../hosted-seam/plan-policy.js"
import { claimNextJob, createWorkerId, type ClaimOptions } from "./fencing.js"

// The plan rule of the job claim comes from the build's plan policy (cutover step S6). Under the open policy the claim
// issues no plan statement at all, even when a caller passes a running limit; under the build's own policy it issues
// exactly the policy's statement.

let db: Db

beforeEach(async () => {
  db = await openDb()
})

afterEach(async () => {
  await db.close()
})

async function seedJob(id: string, tenant: string, status = "queued"): Promise<void> {
  await db.query(
    "INSERT INTO jobs (id, tenant, entry_id, version_id, stage, status) VALUES ($1, $2, $3, $4, 'parse', $5)",
    [id, tenant, `entry_${id}`, `version_${id}`, status],
  )
}

/** Claims once and returns the claimed job id with every statement the claim sent. */
async function claimRecorded(options: ClaimOptions): Promise<{ readonly id: string | undefined; readonly statements: readonly string[] }> {
  const statements: string[] = []
  const recording: Db = {
    query: (text, params) => {
      statements.push(text)
      return db.query(text, params)
    },
    exec: (text) => db.exec(text),
    transaction: (callback) => db.transaction((tx) => callback({
      query: (text, params) => {
        statements.push(text)
        return tx.query(text, params)
      },
      exec: (text) => tx.exec(text),
    })),
    close: () => db.close(),
  }
  const lease = await claimNextJob(recording, createWorkerId(), options)
  return { id: lease?.id, statements }
}

test("under the open plan policy a running limit adds no statement to the claim and holds no tenant", async () => {
  const restore = usePlanPolicyForTest(OPEN_PLAN_POLICY)
  try {
    await seedJob("first", "tenant_a")
    await seedJob("second", "tenant_a")
    await seedJob("third", "tenant_a")
    const plain = await claimRecorded({})
    const limited = await claimRecorded({ freePlanRunningCap: 1, freePlanPaidTier: true })
    expect(plain.id).toBe("first")
    // One job of the tenant is already running, at the limit passed: with a plan rule this tenant would be held.
    expect(limited.id).toBe("second")
    expect(limited.statements).toEqual(plain.statements)
    expect(limited.statements.filter((text) => /running\.tenant|plan/iu.test(text))).toEqual([])
  } finally {
    restore()
  }
})

test("under the build's own plan policy the claim sends the policy's statement, once, or none when it has none", async () => {
  await seedJob("only", "tenant_b")
  const expected = planPolicy().claimExclusionSql({ prepaidBilling: false })
  const { id, statements } = await claimRecorded({ freePlanRunningCap: 2 })
  expect(id).toBe("only")
  expect(statements.filter((text) => text === expected)).toHaveLength(expected === undefined ? 0 : 1)
  // Without a running limit there is no plan rule in any build.
  await seedJob("next", "tenant_b")
  const plain = await claimRecorded({})
  expect(plain.statements.filter((text) => text === expected)).toEqual([])
})
