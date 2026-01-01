/**
 * The open-source build's SQL fragments (`OPEN_schemaBuild().accountSql` and `.planSql`, `migrations/schema-sql.ts`) on
 * a real database.
 *
 * In this repository the engine binds the hosted fragments, so nothing else executes the open ones. Each must be valid
 * where the call sites put it: as an expression given a bound placeholder (the statement must still mention the
 * placeholder, or the bind is refused) and given a column; and each must answer what the hosted tables answer when
 * they are empty, without naming them.
 */
import { afterAll, beforeAll, expect, test } from "vitest"

import { openDb, type Db } from "../db/db.js"
import { runAcrossAllTenants } from "../db/db-tenant-scope.js"
import * as planSql from "../jobs/plan-sql.js"
import { schemaBuild } from "../migrations/registry.js"
import { OPEN_ACCOUNT_SQL as accounts, OPEN_PLAN_SQL as plans } from "../migrations/schema-sql.js"
import * as accountState from "./account-state.js"

let db: Db

beforeAll(async () => {
  db = await openDb()
}, 120_000)

afterAll(async () => {
  await db?.close()
})

async function valueOf(expression: (argument: string) => string): Promise<readonly [unknown, unknown]> {
  return runAcrossAllTenants("test-open-sql", async () => {
    const bound = await db.query<{ readonly value: unknown }>(`SELECT ${expression("$1")} AS value`, ["tenant-a"])
    const column = await db.query<{ readonly value: unknown }>(
      `SELECT ${expression("row.tenant")} AS value FROM (VALUES ('tenant-a'::text)) AS row(tenant)`,
    )
    return [bound.rows[0]?.value, column.rows[0]?.value] as const
  })
}

test("conditions are false for every tenant, with a placeholder and with a column", async () => {
  for (const condition of [
    accounts.developerAccountBlockedSql,
    accounts.developerAccountSuspendedSql,
    plans.freePlanTenantSql,
    (tenant: string) => plans.freePlanTenantSql(tenant, { prepaidBilling: true }),
    plans.purchasedTokensHeldSql,
    plans.planPausedSql,
  ]) {
    expect(await valueOf(condition)).toEqual([false, false])
    // The way call sites negate it.
    expect(await valueOf((tenant) => `NOT ${condition(tenant)}`)).toEqual([true, true])
  }
})

test("there is no approval status and every tenant is on the standard plan", async () => {
  expect(await valueOf(accounts.developerAccountApprovalStatusSql)).toEqual([null, null])
  expect(await valueOf(accounts.developerAccountPlanSql)).toEqual(["standard", "standard"])
})

test("the statements return no rows and accept the parameters their call sites bind", async () => {
  await runAcrossAllTenants("test-open-sql", async () => {
    expect((await db.query(accounts.DEVELOPER_ACCOUNT_ROLES_SQL, ["tenant-a", ["p1", "p2"]])).rows).toEqual([])
    expect((await db.query(accounts.MCP_CONNECTION_REVOKE_SQL, ["tenant-a", "key-1"])).rows).toEqual([])
    expect((await db.query(accounts.DEVELOPER_ACCOUNT_LABELS_SQL)).rows).toEqual([])
    expect((await db.query(plans.pausedFreeTierTenantsSql())).rows).toEqual([])
    expect((await db.query(plans.pausedFreeTierTenantsSql({ prepaidBilling: true }))).rows).toEqual([])
    // As an arm of the claim's plan rules: one text column, and `$1` is still used by the first arm.
    const caps = `SELECT running.tenant FROM jobs running
       WHERE running.status = 'running' AND ${plans.freePlanTenantSql("running.tenant")}
       GROUP BY running.tenant HAVING count(*) >= $1
      UNION
      ${plans.pausedFreeTierTenantsSql()}`
    expect((await db.query(caps, [2])).rows).toEqual([])
  })
})

test("closed-account fragments add nothing to the cost statements", () => {
  expect(accounts.CLOSED_ACCOUNT_NOT_FOLDED_SQL).toBe("")
  expect(accounts.closedAccountProviderUsageUnionSql(" AND closed_tenant = $3")).toBe("")
  expect(accounts.closedAccountRequestUsageUnionSql(" AND closed_tenant = $3")).toBe("")
  expect(accounts.CLOSED_ACCOUNT_REQUEST_ALLOCATION_UNION_SQL).toBe("")
})

test("no fragment names a table", () => {
  const text = [
    accounts.developerAccountBlockedSql("$1"), accounts.developerAccountSuspendedSql("$1"),
    accounts.developerAccountApprovalStatusSql("$1"), accounts.developerAccountPlanSql("$1"),
    accounts.DEVELOPER_ACCOUNT_ROLES_SQL, accounts.MCP_CONNECTION_REVOKE_SQL, accounts.DEVELOPER_ACCOUNT_LABELS_SQL,
    plans.freePlanTenantSql("$1"), plans.purchasedTokensHeldSql("$1"), plans.pausedFreeTierTenantsSql(), plans.planPausedSql("$1"),
  ].join("\n")
  expect(text).not.toMatch(/\b(?:FROM|JOIN|UPDATE|INTO)\s+[a-z_]/iu)
})

test("open code reads the fragments of its build's migration sequence, and the open ones only in the open build", () => {
  expect(schemaBuild().accountSql === accounts).toBe(schemaBuild().edition === "open")
  expect(schemaBuild().planSql === plans).toBe(schemaBuild().edition === "open")
  const bound = schemaBuild().accountSql
  expect(accountState.developerAccountBlockedSql("$1")).toBe(bound.developerAccountBlockedSql("$1"))
  expect(accountState.developerAccountSuspendedSql("$1")).toBe(bound.developerAccountSuspendedSql("$1"))
  expect(accountState.developerAccountApprovalStatusSql("$1")).toBe(bound.developerAccountApprovalStatusSql("$1"))
  expect(accountState.developerAccountPlanSql("$1")).toBe(bound.developerAccountPlanSql("$1"))
  expect(accountState.developerAccountRolesSql()).toBe(bound.DEVELOPER_ACCOUNT_ROLES_SQL)
  expect(accountState.mcpConnectionRevokeSql()).toBe(bound.MCP_CONNECTION_REVOKE_SQL)
  expect(accountState.closedAccountNotFoldedSql()).toBe(bound.CLOSED_ACCOUNT_NOT_FOLDED_SQL)
  expect(accountState.closedAccountProviderUsageUnionSql(" AND closed_tenant = $3")).toBe(bound.closedAccountProviderUsageUnionSql(" AND closed_tenant = $3"))
  expect(accountState.closedAccountRequestUsageUnionSql(" AND closed_tenant = $3")).toBe(bound.closedAccountRequestUsageUnionSql(" AND closed_tenant = $3"))
  expect(accountState.closedAccountRequestAllocationUnionSql()).toBe(bound.CLOSED_ACCOUNT_REQUEST_ALLOCATION_UNION_SQL)
  expect(accountState.developerAccountLabelsSql()).toBe(bound.DEVELOPER_ACCOUNT_LABELS_SQL)
  for (const options of [{}, { prepaidBilling: true }]) {
    expect(planSql.freePlanTenantSql("$1", options)).toBe(schemaBuild().planSql.freePlanTenantSql("$1", options))
    expect(planSql.pausedFreeTierTenantsSql(options)).toBe(schemaBuild().planSql.pausedFreeTierTenantsSql(options))
  }
  expect(planSql.purchasedTokensHeldSql("$1")).toBe(schemaBuild().planSql.purchasedTokensHeldSql("$1"))
  expect(planSql.planPausedSql("$1")).toBe(schemaBuild().planSql.planPausedSql("$1"))
})
