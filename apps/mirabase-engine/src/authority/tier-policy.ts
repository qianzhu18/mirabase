import type { CreateEntryRequest } from "../contract.js"
import { EngineError } from "../engine-error.js"
import {
  assertNever,
  TierWriteIntentSchema,
  type ProcessingTier,
  type TierWriteIntent,
} from "../processing-contracts.js"

const serverAuthorizationMarker: unique symbol = Symbol("server-tier-write-authorization")

export type ServerWriteAuthorization = {
  readonly writeIntent: TierWriteIntent
  readonly [serverAuthorizationMarker]: true
}

function authorizeTierWrite(value: unknown): ServerWriteAuthorization {
  const writeIntent = TierWriteIntentSchema.parse(value)
  return Object.freeze({ writeIntent, [serverAuthorizationMarker]: true })
}

export const KNOWLEDGE_APPEND_AUTHORIZATION = authorizeTierWrite({
  tier: "knowledge",
  intent: "append",
})

export const KNOWLEDGE_UPSERT_AUTHORIZATION = authorizeTierWrite({
  tier: "knowledge",
  intent: "upsert",
})

export const MEMORY_PROPOSAL_AUTHORIZATION = authorizeTierWrite({
  tier: "memory",
  intent: "propose",
})

export function authorizeMemoryConfirmation(reviewId: string): ServerWriteAuthorization {
  return authorizeTierWrite({ tier: "memory", intent: "confirm", review_id: reviewId })
}

export function authorizeMemoryPromotion(reviewId: string): ServerWriteAuthorization {
  return authorizeTierWrite({ tier: "memory", intent: "promote", review_id: reviewId })
}

export function authorizeFootprintSession(scope: {
  readonly tenantId: string
  readonly clientId: string
  readonly sessionId: string
  readonly expiresAt?: string
}): ServerWriteAuthorization {
  return authorizeTierWrite({
    tier: "footprint",
    intent: "session",
    tenant_id: scope.tenantId,
    client_id: scope.clientId,
    session_id: scope.sessionId,
    ...(scope.expiresAt === undefined ? {} : { expires_at: scope.expiresAt }),
  })
}

export function readAuthorizedWrite(value: unknown): TierWriteIntent {
  if (typeof value !== "object" || value === null || !(serverAuthorizationMarker in value)) {
    throw new EngineError("forbidden", 403, "server-authorized write intent required", "write_intent")
  }
  const writeIntent = "writeIntent" in value ? value.writeIntent : undefined
  return TierWriteIntentSchema.parse(writeIntent)
}

/**
 * Reads only `source.tier`, so the parameter is typed structurally and not tied to `CreateEntryRequest`: the internal
 * `DurableWriteRequest` of the write path passes through the same check.
 */
export function assertRequestedTier(
  request: { readonly source?: CreateEntryRequest["source"] },
  intent: TierWriteIntent,
): void {
  const requestedTier = request.source?.tier
  if (requestedTier !== undefined && requestedTier !== intent.tier) {
    throw new EngineError("forbidden", 403, "client tier does not match the server-authorized write intent", "source.tier")
  }
}

export function memoryIsConfirmed(intent: TierWriteIntent): boolean {
  switch (intent.tier) {
    case "knowledge":
    case "footprint":
      return false
    case "memory":
      const memoryIntent = intent.intent
      switch (memoryIntent) {
        case "confirm":
        case "promote":
        case "correct":
          return true
        case "propose":
          return false
        default:
          return assertNever(memoryIntent)
      }
    default:
      return assertNever(intent)
  }
}

export function durableIndexEligible(tier: ProcessingTier, memoryConfirmed: boolean): boolean {
  switch (tier) {
    case "knowledge":
      return true
    case "memory":
      return memoryConfirmed
    case "footprint":
      return false
    default:
      return assertNever(tier)
  }
}
