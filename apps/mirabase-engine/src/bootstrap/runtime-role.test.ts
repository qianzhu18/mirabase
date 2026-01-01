import { describe, expect, test } from "vitest"

import type { EngineRole } from "./runtime-role.js"
import {
  ALL_ROLES,
  ENGINE_ROLES,
  EngineRoleError,
  describeEngineRoles,
  resolveEngineRoles,
} from "./runtime-role.js"

const roles = (value?: string): ReadonlySet<EngineRole> =>
  resolveEngineRoles(value === undefined ? {} : { MIRABASE_ROLE: value })

describe("resolveEngineRoles", () => {
  test("defaults to all roles when unset", () => {
    expect(roles()).toEqual(ALL_ROLES)
    // An empty `MIRABASE_ROLE=` is the same as unset.
    expect(roles("")).toEqual(ALL_ROLES)
    expect(roles("   ")).toEqual(ALL_ROLES)
  })

  test("expands the literal all to every role", () => {
    expect(roles("all")).toEqual(ALL_ROLES)
    expect(roles(" ALL ")).toEqual(ALL_ROLES)
  })

  test("a single role selects only itself", () => {
    for (const role of ENGINE_ROLES) {
      expect([...roles(role)]).toEqual([role])
    }
  })

  test("combines comma-separated roles and tolerates blanks and case", () => {
    expect(roles("ingest,retriever")).toEqual(new Set(["ingest", "retriever"]))
    expect(roles(" Worker , INGEST ")).toEqual(new Set(["worker", "ingest"]))
  })

  test("deduplicates repeated roles without an error", () => {
    expect([...roles("worker,worker")]).toEqual(["worker"])
  })

  test("rejects an unknown role name and lists the valid ones", () => {
    expect(() => roles("ingester")).toThrow(EngineRoleError)
    expect(() => roles("ingester")).toThrow(/ingester/)
    expect(() => roles("ingester")).toThrow(/ingest \/ worker \/ retriever/)
    expect(() => roles("ingest,retreiver")).toThrow(/retreiver/)
  })

  test("rejects all mixed with specific roles", () => {
    expect(() => roles("all,ingest")).toThrow(EngineRoleError)
    expect(() => roles("all,ingest")).toThrow(/mixes all with specific roles/)
    expect(() => roles("ingest,all")).toThrow(EngineRoleError)
  })

  test("rejects separators that select no role", () => {
    expect(() => roles(",")).toThrow(EngineRoleError)
    expect(() => roles(" , , ")).toThrow(EngineRoleError)
  })
})

describe("describeEngineRoles", () => {
  test("describes the full set as all", () => {
    expect(describeEngineRoles(ALL_ROLES)).toBe("all (ingest, worker, retriever)")
  })

  test("describes a subset in a fixed order regardless of input order", () => {
    expect(describeEngineRoles(roles("retriever,ingest"))).toBe("ingest, retriever")
    expect(describeEngineRoles(roles("ingest,retriever"))).toBe("ingest, retriever")
  })
})
