import { describe, expect, test } from "vitest"

import { DeveloperApiConfigurationError } from "../developer-api/config.js"
import { CloudConfigurationError, resolveCloudRuntime } from "./runtime-config.js"
import { assertCloudStartupConfig, cloudStartupConfigProblems, StartupConfigurationError } from "./startup-config.js"
import type { Queryable } from "@mirabase/database"

const NO_DB: Queryable = { query: () => Promise.reject(new Error("no database")), exec: () => Promise.reject(new Error("no database")) }

const STORE = {
  MIRABASE_OBJECT_STORE_BUCKET: "bucket",
  MIRABASE_OBJECT_STORE_REGION: "us-east-1",
  MIRABASE_OBJECT_STORE_KEY_SECRET: "k".repeat(32),
}
const WORKER = {
  MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS: "300",
  MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE: "50",
  MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE: "500",
}
const DEVELOPER = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "ops-key" }

function thrown(run: () => void): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

describe("startup configuration reports every problem at once", () => {
  test("developer API with nothing configured lists the object store, both reclaim settings and the idempotency sweep together", () => {
    const error = thrown(() => assertCloudStartupConfig({ MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "ops-key" }, { processesJobs: true }))
    expect(error).toBeInstanceOf(StartupConfigurationError)
    const message = (error as Error).message
    expect(message).toMatch(/^startup configuration has 4 problems; refusing to start:/u)
    for (const name of [
      "MIRABASE_OBJECT_STORE_BUCKET", "MIRABASE_OBJECT_STORE_REGION", "MIRABASE_OBJECT_STORE_KEY_SECRET",
      "MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS", "MIRABASE_ORPHAN_UPLOAD_CLEANUP_BATCH_SIZE", "MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE",
    ]) expect(message).toContain(name)
    // Values are not echoed.
    expect(message).not.toContain("ops-key")
  })

  test("variables behind the switch are still checked when one fails: missing MIRABASE_API_KEY and object store are reported together", () => {
    const problems = cloudStartupConfigProblems({ MIRABASE_DEVELOPER_API: "on" }, { processesJobs: false })
    expect(problems.map((problem) => problem.constructor)).toEqual([DeveloperApiConfigurationError, CloudConfigurationError])
    expect(problems[0]?.message).toBe("MIRABASE_API_KEY is required when MIRABASE_DEVELOPER_API is on")
  })

  test("a single problem throws the original error with the same type and wording", () => {
    const store = thrown(() => assertCloudStartupConfig({ ...DEVELOPER, ...WORKER }, { processesJobs: true }))
    const original = thrown(() => resolveCloudRuntime({ ...DEVELOPER, ...WORKER }, NO_DB))
    expect(store).toBeInstanceOf(CloudConfigurationError)
    expect((store as Error).message).toBe((original as Error).message)
    const sweep = thrown(() => assertCloudStartupConfig({ ...DEVELOPER, ...STORE, ...WORKER, MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE: "" }, { processesJobs: true }))
    expect((sweep as Error).message).toBe("MIRABASE_IDEMPOTENCY_SWEEP_BATCH_SIZE is required when a cloud worker is enabled")
    const interval = thrown(() => assertCloudStartupConfig({ ...DEVELOPER, ...STORE, ...WORKER, MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS: "5" }, { processesJobs: true }))
    expect((interval as Error).message).toBe("MIRABASE_ORPHAN_UPLOAD_CLEANUP_INTERVAL_SECONDS=5 is invalid; expected an integer from 60 to 86400")
  })

  test("conditional requirements: no worker role skips reclaim settings, cloud surface off checks nothing, complete configuration has no problems", () => {
    expect(cloudStartupConfigProblems({ ...DEVELOPER, ...STORE }, { processesJobs: false })).toEqual([])
    expect(cloudStartupConfigProblems({}, { processesJobs: true })).toEqual([])
    expect(cloudStartupConfigProblems({ MIRABASE_DEVELOPER_API: "off" }, { processesJobs: true })).toEqual([])
    expect(cloudStartupConfigProblems({ ...DEVELOPER, ...STORE, ...WORKER }, { processesJobs: true })).toEqual([])
    expect(() => assertCloudStartupConfig({ ...DEVELOPER, ...STORE, ...WORKER }, { processesJobs: true })).not.toThrow()
  })

  test("the OIDC path is collected too: issuer without audience, missing object store and missing MIRABASE_API_KEY are reported together", () => {
    const problems = cloudStartupConfigProblems({ MIRABASE_CLOUD_AUTH_ISSUER: "https://idp.example.test" }, { processesJobs: false })
    expect(problems).toHaveLength(3)
    expect(problems.every((problem) => problem instanceof CloudConfigurationError)).toBe(true)
    expect(problems.map((problem) => problem.message).join("\n")).toContain("MIRABASE_CLOUD_AUTH_AUDIENCE")
  })
})
