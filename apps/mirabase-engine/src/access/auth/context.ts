import { accountDenied, identityOverride, unauthorized } from "./errors.js"
import {
  AGENT_ROLE,
  DEFAULT_AGENT_CAPABILITIES,
  DirectoryPrincipalSchema,
  type AuthContext,
  type AuthRequestInput,
  type AuthServices,
} from "./model.js"

const MAX_BEARER_TOKEN_LENGTH = 16_384
const SERVER_CONTROLLED_FIELDS = [
  "tenant_id",
  "tenantId",
  "user_id",
  "userId",
  "principal_id",
  "principalId",
  "roles",
  "entitlements",
  "capabilities",
] as const
const NORMALIZED_SERVER_CONTROLLED_FIELDS = new Set(
  SERVER_CONTROLLED_FIELDS.map((field) => field.toLowerCase().replaceAll("_", "")),
)

export type OverrideInputRoot = "request" | "query" | "body" | "header"

function isServerControlledField(field: string): boolean {
  return SERVER_CONTROLLED_FIELDS.some((candidate) => candidate === field)
}

function findOverride(value: unknown, path: string, visited: Set<unknown>): string | undefined {
  if (value === null || typeof value !== "object" || visited.has(value)) return undefined
  visited.add(value)

  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findOverride(item, `${path}[${index}]`, visited)
      if (found !== undefined) return found
    }
    return undefined
  }

  for (const [field, nested] of Object.entries(value)) {
    const fieldPath = `${path}.${field}`
    if (isServerControlledField(field)) return fieldPath
    const found = findOverride(nested, fieldPath, visited)
    if (found !== undefined) return found
  }
  return undefined
}

export function assertNoAuthContextOverrides(
  value: unknown,
  root: OverrideInputRoot = "request",
): void {
  const field = findOverride(value, root, new Set<unknown>())
  if (field !== undefined) throw identityOverride(field)
}

/** Public HTTP headers never carry identity coordinates; accept only the verified JWT/directory. */
export function assertNoAuthContextHeaderOverrides(
  headers: Readonly<Record<string, string>>,
): void {
  for (const name of Object.keys(headers)) {
    const normalized = name.toLowerCase().replaceAll("-", "_")
    const unprefixed = normalized.replace(/^x_(?:mirabase_)?/, "")
    if (NORMALIZED_SERVER_CONTROLLED_FIELDS.has(unprefixed.replaceAll("_", ""))) {
      throw identityOverride(`header.${name.toLowerCase()}`)
    }
  }
}

function unique<T>(values: readonly T[]): readonly T[] {
  return Object.freeze([...new Set(values)])
}

export async function resolveAuthContext(
  request: AuthRequestInput,
  services: AuthServices,
): Promise<AuthContext> {
  if (request.query !== undefined) assertNoAuthContextOverrides(request.query, "query")
  if (request.body !== undefined) assertNoAuthContextOverrides(request.body, "body")

  const bearer = request.authorization === undefined
    ? undefined
    : /^Bearer ([^\s,]+)$/i.exec(request.authorization)?.[1]
  if (bearer === undefined || bearer.length > MAX_BEARER_TOKEN_LENGTH) throw unauthorized()

  const verified = await services.verifier.verifyAccessToken(bearer)
  if (!verified.ok) throw verified.account_denied === undefined ? unauthorized() : accountDenied(verified.account_denied)

  const directoryRecord = await services.directory.findPrincipal(verified.identity)
  const parsed = DirectoryPrincipalSchema.safeParse(directoryRecord)
  if (!parsed.success) throw unauthorized()

  const roles = unique(parsed.data.roles)
  const capabilities = parsed.data.capabilities
    ?? (roles.includes(AGENT_ROLE) ? DEFAULT_AGENT_CAPABILITIES : [])
  const apiKey = verified.api_key
  // The identity row and the key row live in two tables; a mismatch means the directory is corrupted. Return 401
  // instead of trusting either side.
  if (apiKey !== undefined
    && (apiKey.principal_id !== parsed.data.principal_id || apiKey.tenant_id !== parsed.data.tenant_id)) {
    throw unauthorized()
  }
  return Object.freeze({
    principal_id: parsed.data.principal_id,
    tenant_id: parsed.data.tenant_id,
    roles,
    entitlements: unique(parsed.data.entitlements),
    capabilities: unique(apiKey === undefined ? capabilities
      : capabilities.filter((capability) => apiKey.capabilities.includes(capability))),
    ...(verified.delegation === undefined ? {} : { delegation: verified.delegation }),
    ...(apiKey === undefined ? {} : { api_key: Object.freeze({
      key_id: apiKey.key_id,
      ...(apiKey.allowed_space_ids === undefined ? {} : { allowed_space_ids: apiKey.allowed_space_ids }),
      ...(apiKey.metadata_scope === undefined ? {} : { metadata_scope: apiKey.metadata_scope }),
      ...(apiKey.oauth === undefined ? {} : { oauth: apiKey.oauth }),
    }) }),
  })
}
