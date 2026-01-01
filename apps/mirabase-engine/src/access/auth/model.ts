import { z } from "zod"

import type { AccountDenial } from "./errors.js"

export const PrincipalIdSchema = z.string().trim().min(1).max(256).brand<"PrincipalId">()
export type PrincipalId = z.infer<typeof PrincipalIdSchema>

export const TenantIdSchema = z.string().trim().min(1).max(256).brand<"TenantId">()
export type TenantId = z.infer<typeof TenantIdSchema>

export const CAPABILITIES = [
  "knowledge:read",
  "knowledge:answer",
  "knowledge:write",
  "knowledge:manage",
  "memory:candidate",
  "memory:confirm",
] as const

export const CapabilitySchema = z.enum(CAPABILITIES)
export type Capability = z.infer<typeof CapabilitySchema>

export const AGENT_ROLE = "agent"
export const DEFAULT_AGENT_CAPABILITIES = [
  "knowledge:read",
] as const satisfies readonly Capability[]

export const MCP_DELEGATION_ACTIONS = [
  "read",
  "recall",
  "write",
  "manage",
  "memory.candidate",
  "memory.confirm",
] as const

export const McpDelegationActionSchema = z.enum(MCP_DELEGATION_ACTIONS)
export type McpDelegationAction = z.infer<typeof McpDelegationActionSchema>

/**
 * Delegation facts copied only from a successfully signature-verified OIDC JWT.
 *
 * Grant liveness and JTI revocation remain Evo's responsibility at the byte-transparent hop;
 * Mirabase keeps these coordinates for authorization/audit continuity and never introspects them.
 */
export type VerifiedMcpDelegation = {
  readonly marker: "v1"
  readonly grant_id: string
  readonly grant_version: number
  readonly actions: readonly McpDelegationAction[]
  readonly space_ids: readonly string[]
  readonly jti: string
  readonly client_id: string
}

const AuthorizationLabelSchema = z.string().trim().min(1).max(128)

export const VerifiedExternalIdentitySchema = z.object({
  issuer: z.string().url().max(2_048),
  subject: z.string().trim().min(1).max(256),
}).strict()

export type VerifiedExternalIdentity = z.infer<typeof VerifiedExternalIdentitySchema>

export const DirectoryPrincipalSchema = z.object({
  principal_id: PrincipalIdSchema,
  tenant_id: TenantIdSchema,
  roles: z.array(AuthorizationLabelSchema).max(64),
  entitlements: z.array(AuthorizationLabelSchema).max(64),
  capabilities: z.array(CapabilitySchema).max(CAPABILITIES.length).optional(),
}).strict()

export type DirectoryPrincipal = z.infer<typeof DirectoryPrincipalSchema>

/**
 * An API key is a credential, not a principal: after resolution `principal_id` is still the principal it is bound to
 * and `capabilities` is the intersected effective set. An absent `allowed_space_ids` means the key is not narrowed by
 * Space.
 */
export type AuthApiKey = {
  readonly key_id: string
  readonly allowed_space_ids?: readonly string[]
  /**
   * Metadata scope of the key (`cloud-api/key-metadata-scope.ts`): one group of `key=value` pairs per key. Groups are
   * ANDed and values within a group are ORed; the first value of each group is the one stamped on writes. Absent means
   * not narrowed by metadata. A scoped key can only use allowlisted routes.
   */
  readonly metadata_scope?: readonly (readonly string[])[]
  /**
   * Present when the key is an MCP OAuth connection: only `mbat_` access tokens verified by the hosted authorization
   * server carry it, never a static key. Open code reads it and does not verify it.
   */
  readonly oauth?: AuthOAuthGrant
}

/** Facts of an MCP OAuth connection, read on every request. */
export type AuthOAuthGrant = {
  readonly grant_id: string
  /**
   * Protected resource the token was issued for (RFC 8707 `resource`), the only address where it is valid: `…/mcp`,
   * `…/mcp/lean` or `…/mcp/full`.
   */
  readonly resource: string
  /** Granted OAuth scopes (`mcp:read`, `mcp:write`, `mcp:memory`, `mcp:answer`). */
  readonly scopes: readonly string[]
  /**
   * Toolset used on `/mcp`, fixed at authorization and `lean` by default. `/mcp/lean` and `/mcp/full` are chosen by
   * path.
   */
  readonly toolset: "lean" | "full"
  /**
   * Why writes are blocked: the connection is read-only or the account disabled MCP writes. Absent when writes are
   * allowed. When present, the write capabilities are already removed.
   */
  readonly writes_blocked?: "connection_read_only" | "account_writes_disabled"
}

export type AuthContext = {
  readonly principal_id: PrincipalId
  readonly tenant_id: TenantId
  readonly roles: readonly string[]
  readonly entitlements: readonly string[]
  readonly capabilities: readonly Capability[]
  readonly delegation?: VerifiedMcpDelegation
  readonly api_key?: AuthApiKey
  /**
   * The request came through the developer API (`/v2` or its `/mcp`), so reads are narrowed to the member's read root
   * (`space_acl.read_root_node_id`). Set only by the middleware of `registerDeveloperRoutes` and by `jobAuth` of tree
   * jobs. Other identities do not have this field: `spaceAccessMode` still returns a string and the access SQL is
   * unchanged.
   */
  readonly path_scoped?: true
}

/**
 * Produced only by the key verifier: every field is read from `api_keys` at verification time, and nothing is parsed
 * from the token.
 */
export type VerifiedApiKey = AuthApiKey & {
  readonly tenant_id: string
  readonly principal_id: string
  readonly capabilities: readonly Capability[]
}

export type TokenVerificationResult =
  | {
    readonly ok: true
    readonly identity: VerifiedExternalIdentity
    readonly delegation?: VerifiedMcpDelegation
    readonly api_key?: VerifiedApiKey
  }
  /**
   * `account_denied`: the credential is genuine but the account is pending approval or rejected. `resolveAuthContext`
   * turns it into a 403.
   */
  | { readonly ok: false; readonly account_denied?: AccountDenial }

export interface IdentityTokenVerifier {
  verifyAccessToken(token: string): Promise<TokenVerificationResult>
}

export interface PrincipalDirectory {
  findPrincipal(identity: VerifiedExternalIdentity): Promise<DirectoryPrincipal | undefined>
}

export type AuthRequestInput = {
  readonly authorization: string | undefined
  readonly query?: unknown
  readonly body?: unknown
}

export type AuthServices = {
  readonly verifier: IdentityTokenVerifier
  readonly directory: PrincipalDirectory
}
