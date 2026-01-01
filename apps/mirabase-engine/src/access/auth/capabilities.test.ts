import { expect, test } from "vitest"

import {
  canAnswerKnowledge,
  canConfirmMemory,
  canCreateMemoryCandidate,
  canManageKnowledge,
  canReadKnowledge,
  canWriteKnowledge,
  requireAccessibleObject,
  requireCapability,
} from "./capabilities.js"
import {
  DEFAULT_AGENT_CAPABILITIES,
  PrincipalIdSchema,
  TenantIdSchema,
  type AuthContext,
  type Capability,
} from "./model.js"

const TENANT_ACME = TenantIdSchema.parse("tenant-acme")
const TENANT_OTHER = TenantIdSchema.parse("tenant-other")

function contextWith(capabilities: readonly Capability[]): AuthContext {
  return {
    principal_id: PrincipalIdSchema.parse("principal-alice"),
    tenant_id: TENANT_ACME,
    roles: ["member"],
    entitlements: [],
    capabilities,
  }
}

const CAPABILITY_HELPERS = [
  ["knowledge:read", canReadKnowledge],
  ["knowledge:answer", canAnswerKnowledge],
  ["knowledge:write", canWriteKnowledge],
  ["knowledge:manage", canManageKnowledge],
  ["memory:candidate", canCreateMemoryCandidate],
  ["memory:confirm", canConfirmMemory],
] as const satisfies readonly [Capability, (context: AuthContext) => boolean][]

test.each(CAPABILITY_HELPERS)("recognizes the %s capability", (capability, helper) => {
  // Given: a context granted exactly one capability.
  const context = contextWith([capability])

  // When: its dedicated helper checks the context.
  const granted = helper(context)

  // Then: the fixed capability is recognized.
  expect(granted).toBe(true)
})

test("gives the default Agent only read access", () => {
  expect(DEFAULT_AGENT_CAPABILITIES).toEqual(["knowledge:read"])
})

test("rejects a required capability that was not granted", () => {
  // Given: a read-only knowledge principal.
  const context = contextWith(["knowledge:read"])

  // When/Then: a write requirement fails with the generic capability denial.
  expect(() => requireCapability(context, "knowledge:write")).toThrow(expect.objectContaining({
    code: "forbidden",
    status: 403,
  }))
})

const INACCESSIBLE_OBJECTS = [
  {
    name: "cross-tenant",
    context: contextWith(["knowledge:read"]),
    value: { tenant_id: TENANT_OTHER, id: "entry-other" },
  },
  {
    name: "same-tenant without permission",
    context: contextWith([]),
    value: { tenant_id: TENANT_ACME, id: "entry-private" },
  },
] as const

test.each(INACCESSIBLE_OBJECTS)("makes a $name object non-enumerable", ({ context, value }) => {
  // Given: a resource that must not reveal whether it exists to this principal.

  // When/Then: tenant mismatch and missing capability share one external result.
  expect(() => requireAccessibleObject(context, value, "knowledge:read")).toThrow(expect.objectContaining({
    code: "not_found",
    status: 404,
    message: "resource not found",
  }))
})

test("returns an accessible same-tenant object", () => {
  // Given: a readable object in the principal's tenant.
  const context = contextWith(["knowledge:read"])
  const value = { tenant_id: TENANT_ACME, id: "entry-visible" }

  // When: the shared object guard authorizes it.
  const accessible = requireAccessibleObject(context, value, "knowledge:read")

  // Then: the original typed resource is returned for route handling.
  expect(accessible).toBe(value)
})
