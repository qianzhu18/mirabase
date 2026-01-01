import { afterEach, beforeEach, describe, expect, test } from "vitest"

import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/index.js"
import { developerAnswerLeaseLimit, retrievalLeaseLimit } from "../cloud-api/resources/retrieval-concurrency.js"
import { resolveDeveloperLimits } from "../developer-api/config.js"
import { DEVELOPER_PLANS, modelQuotas, planLimits } from "../developer-api/plans.js"
import { engineConfigEnv } from "../engine.js"
import { developerDistillLimits } from "../ingest/stage-distill.js"
import { OPEN_PLAN_POLICY, PlanPolicyMissingError, planPolicy, planPolicyOf, usePlanPolicyForTest } from "./plan-policy.js"

// The open build's plan policy (cutover step S6): plans change nothing. Every assertion runs under `OPEN_PLAN_POLICY`,
// whichever policy the build under test installs, so the open default stays covered in a downstream repository too.

const FREE_VARIABLES = {
  MIRABASE_DEVELOPER_FREE_STORAGE_BYTES: "0",
  MIRABASE_DEVELOPER_FREE_READ_RPM: "1",
  MIRABASE_DEVELOPER_FREE_RUNNING_JOBS: "1",
  MIRABASE_DEVELOPER_FREE_DISTILL_WINDOWS: "1",
  MIRABASE_DEVELOPER_GRANT_TOKENS_PER_DAY: "junk",
}

const keyed: AuthContext = {
  principal_id: PrincipalIdSchema.parse("principal-open-policy"),
  tenant_id: TenantIdSchema.parse("tenant-open-policy"),
  roles: ["member"],
  entitlements: [],
  capabilities: [],
  api_key: { key_id: "key_open_policy" },
} as AuthContext

describe("the open plan policy", () => {
  let restore: () => void

  beforeEach(() => {
    restore = usePlanPolicyForTest(OPEN_PLAN_POLICY)
  })

  afterEach(() => {
    restore()
  })

  test("limits pass through for every plan, and the limits carry no plan figures", () => {
    const limits = resolveDeveloperLimits({})
    expect(limits).not.toHaveProperty("planFigures")
    for (const plan of DEVELOPER_PLANS) expect(planLimits(limits, plan)).toBe(limits)
  })

  test("there is no model quota and no daily spend ceiling", () => {
    const limits = resolveDeveloperLimits({})
    for (const plan of DEVELOPER_PLANS) expect(modelQuotas(limits, plan)).toBeUndefined()
    expect(planPolicy().modelSpendPerDay(limits)).toBeUndefined()
  })

  test("the job claim has no plan rule", () => {
    expect(planPolicy().claimRunningCap(resolveDeveloperLimits({}))).toBeUndefined()
    expect(planPolicy().claimExclusionSql({})).toBeUndefined()
    expect(planPolicy().claimExclusionSql({ prepaidBilling: true })).toBeUndefined()
  })

  test("the free-plan variables are not read: not parsed at startup and not passed to the engine", () => {
    expect(resolveDeveloperLimits(FREE_VARIABLES)).toEqual(resolveDeveloperLimits({}))
    expect(engineConfigEnv({ ...FREE_VARIABLES, MIRABASE_DEVELOPER_READ_RPM: "7" })).toEqual({ MIRABASE_DEVELOPER_READ_RPM: "7" })
  })

  test("a key whose plan is not known gets the deployment's retrieval and answer slots", () => {
    expect(retrievalLeaseLimit({}, keyed)).toBe(8)
    expect(developerAnswerLeaseLimit({}, keyed)).toBe(6)
    expect(retrievalLeaseLimit({ MIRABASE_DEVELOPER_RETRIEVAL_CONCURRENCY: "3" }, keyed)).toBe(3)
    expect(developerAnswerLeaseLimit({ MIRABASE_DEVELOPER_ANSWER_CONCURRENCY: "5" }, keyed)).toBe(5)
  })

  test("distillation uses the deployment's rate and window limit whatever tier the account is on", () => {
    const env = { MIRABASE_DISTILL_PAID_RATE_PER_HOUR: "900", MIRABASE_DISTILL_TENANT_RATE_PER_HOUR: "7", MIRABASE_DEVELOPER_DISTILL_WINDOWS: "40", ...FREE_VARIABLES }
    expect(developerDistillLimits(env, false)).toEqual({ perHour: 900, windows: 40 })
    expect(developerDistillLimits(env, true)).toEqual({ perHour: 900, windows: 40 })
    expect(developerDistillLimits({}, true)).toEqual({ perHour: 2400, windows: 300 })
  })
})

describe("which policy a process runs", () => {
  test("the open edition without an installed policy runs the open one", () => {
    expect(planPolicyOf(undefined, "open")).toBe(OPEN_PLAN_POLICY)
  })

  test("an installed policy wins in any edition", () => {
    const policy = { ...OPEN_PLAN_POLICY }
    expect(planPolicyOf(policy, "open")).toBe(policy)
    expect(planPolicyOf(policy, "hosted")).toBe(policy)
  })

  test("another edition without its policy fails instead of running without plan limits", () => {
    expect(() => planPolicyOf(undefined, "hosted")).toThrow(PlanPolicyMissingError)
    expect(() => planPolicyOf(undefined, "hosted")).toThrow(/hosted schema edition is installed without its plan policy/u)
  })
})
