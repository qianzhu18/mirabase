import { describe, expect, test } from "vitest"

import { schemaBuild } from "../migrations/registry.js"
import { DeveloperApiConfigurationError, resolveDeveloperLimits } from "./config.js"
import { planLimits } from "./plans.js"

// `0` lifts the stored quotas (storage and monthly writes) on a deployment without prepaid tokens; the hosted build's
// defaults and the hosted service are unchanged. The open build has no stored quota unless a variable sets one (owner
// 2026-12-05). The database side is in `usage-quota.test.ts`.

const UNLIMITED = {
  MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES: "0",
  MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES: "0",
  MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH: "0",
  MIRABASE_DEVELOPER_TENANT_WRITES_PER_MONTH: "0",
}

describe("stored quotas: 0 means no limit", () => {
  test("hosted build: defaults are unchanged", () => {
    const limits = resolveDeveloperLimits({}, "hosted")
    expect(limits.spaceStorageBytes).toBe(10 * 1024 ** 3)
    expect(limits.tenantStorageBytes).toBe(100 * 1024 ** 3)
    expect(limits.spaceWritesPerMonth).toBe(100_000)
    expect(limits.tenantWritesPerMonth).toBe(1_000_000)
    expect(resolveDeveloperLimits({ MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES: " " }, "hosted").tenantStorageBytes).toBe(100 * 1024 ** 3)
  })

  test("open build: no stored quota unless a variable sets one; a set value and a malformed one behave as in the hosted build", () => {
    const limits = resolveDeveloperLimits({}, "open")
    expect(limits.spaceStorageBytes).toBeUndefined()
    expect(limits.tenantStorageBytes).toBeUndefined()
    expect(limits.spaceWritesPerMonth).toBeUndefined()
    expect(limits.tenantWritesPerMonth).toBeUndefined()
    expect(resolveDeveloperLimits({ MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES: " " }, "open").tenantStorageBytes).toBeUndefined()
    const set = resolveDeveloperLimits({ MIRABASE_DEVELOPER_SPACE_WRITES_PER_MONTH: "50" }, "open")
    expect(set.spaceWritesPerMonth).toBe(50)
    expect(set.tenantWritesPerMonth).toBeUndefined()
    expect(() => resolveDeveloperLimits({ MIRABASE_DEVELOPER_SPACE_STORAGE_BYTES: "1e9" }, "open")).toThrow(DeveloperApiConfigurationError)
    // Rate and concurrency limits protect the deployment itself and keep their defaults.
    expect(limits.readRequestsPerMinute).toBe(resolveDeveloperLimits({}, "hosted").readRequestsPerMinute)
    expect(limits.tenantQueuedJobs).toBe(resolveDeveloperLimits({}, "hosted").tenantQueuedJobs)
  })

  test("without an edition, the build's own one decides", () => {
    expect(resolveDeveloperLimits({})).toEqual(resolveDeveloperLimits({}, schemaBuild().edition))
  })

  test("0 resolves to no limit for each of the four, independently", () => {
    const limits = resolveDeveloperLimits(UNLIMITED)
    expect(limits.spaceStorageBytes).toBeUndefined()
    expect(limits.tenantStorageBytes).toBeUndefined()
    expect(limits.spaceWritesPerMonth).toBeUndefined()
    expect(limits.tenantWritesPerMonth).toBeUndefined()
    const one = resolveDeveloperLimits({ MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES: " 0 " }, "hosted")
    expect(one.tenantStorageBytes).toBeUndefined()
    expect(one.spaceStorageBytes).toBe(10 * 1024 ** 3)
  })

  test("other limits still refuse 0, and malformed quota values still fail at startup", () => {
    expect(() => resolveDeveloperLimits({ MIRABASE_DEVELOPER_TENANT_SPACES: "0" })).toThrow(DeveloperApiConfigurationError)
    for (const value of ["-1", "00", "0.0", "off", "1e9"]) {
      expect(() => resolveDeveloperLimits({ MIRABASE_DEVELOPER_TENANT_STORAGE_BYTES: value }), value).toThrow(DeveloperApiConfigurationError)
    }
  })

  test("with prepaid tokens on (the hosted service), 0 fails at startup instead of lifting the quota", () => {
    for (const name of Object.keys(UNLIMITED)) {
      expect(() => resolveDeveloperLimits({ MIRABASE_DEVELOPER_BILLING: "on", [name]: "0" }), name).toThrow(DeveloperApiConfigurationError)
    }
    expect(resolveDeveloperLimits({ MIRABASE_DEVELOPER_BILLING: "off", ...UNLIMITED }).tenantStorageBytes).toBeUndefined()
  })

  test("a plan without a rule of its own has no stored quota either", () => {
    expect(planLimits(resolveDeveloperLimits(UNLIMITED), "standard").tenantStorageBytes).toBeUndefined()
  })
})
