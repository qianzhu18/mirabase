import { forbidden, resourceNotFound } from "./errors.js"
import type { AuthContext, Capability, TenantId } from "./model.js"

export type TenantScopedObject = {
  readonly tenant_id: TenantId
}

export function hasCapability(context: AuthContext, capability: Capability): boolean {
  return context.capabilities.includes(capability)
}

export function requireCapability(context: AuthContext, capability: Capability): void {
  if (!hasCapability(context, capability)) throw forbidden(capability)
}

export function requireAccessibleObject<T extends TenantScopedObject>(
  context: AuthContext,
  value: T | undefined,
  capability: Capability,
): T {
  if (
    value === undefined
    || value.tenant_id !== context.tenant_id
    || !hasCapability(context, capability)
  ) throw resourceNotFound()
  return value
}

export function canReadKnowledge(context: AuthContext): boolean {
  return hasCapability(context, "knowledge:read")
}

export function canAnswerKnowledge(context: AuthContext): boolean {
  return hasCapability(context, "knowledge:answer")
}

export function canWriteKnowledge(context: AuthContext): boolean {
  return hasCapability(context, "knowledge:write")
}

export function canManageKnowledge(context: AuthContext): boolean {
  return hasCapability(context, "knowledge:manage")
}

export function canCreateMemoryCandidate(context: AuthContext): boolean {
  return hasCapability(context, "memory:candidate")
}

export function canConfirmMemory(context: AuthContext): boolean {
  return hasCapability(context, "memory:confirm")
}
