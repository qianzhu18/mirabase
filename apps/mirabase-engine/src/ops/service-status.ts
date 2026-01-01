import type { RuntimeEnvironment } from "../bootstrap/runtime-boundary.js"
import type { EngineRole } from "../bootstrap/runtime-role.js"
import { deploymentFeatures } from "../developer-api/deployment-features.js"
import {
  MIRABASE_CONTRACT_VERSION,
  MIRABASE_DEVELOPER_MCP_PROTOCOL_VERSIONS,
  MIRABASE_DEVELOPER_SPEC_SHA256,
  MIRABASE_ENGINE_VERSION,
  MIRABASE_MCP_PROTOCOL_VERSION,
  MIRABASE_PUBLIC_SPEC_SHA256,
  MIRABASE_SUPPORTED_CONTRACT_VERSIONS,
} from "../version.js"

export type ServiceAuthorityStatus = {
  readonly kind: "mirabase-service"
  readonly epoch: string
  readonly active: true
}

export type ServiceIdentity = {
  readonly name: "mirabase-service"
  readonly version: typeof MIRABASE_ENGINE_VERSION
  readonly roles: readonly string[]
}

function sortedRoles(roles: ReadonlySet<EngineRole>): readonly string[] {
  return [...roles].sort()
}

export function serviceIdentity(roles: ReadonlySet<EngineRole>): ServiceIdentity {
  return {
    name: "mirabase-service",
    version: MIRABASE_ENGINE_VERSION,
    roles: sortedRoles(roles),
  }
}

export function serviceAuthority(environment: RuntimeEnvironment): ServiceAuthorityStatus {
  const configured = environment["MIRABASE_AUTHORITY_EPOCH"]?.trim()
  return {
    kind: "mirabase-service",
    // `local` is an explicit development epoch, not an inferred tenant or placement.
    epoch: configured === undefined || configured === "" ? "local" : configured,
    active: true,
  }
}

function serviceDigest(environment: RuntimeEnvironment): string | undefined {
  const value = environment["MIRABASE_SERVICE_DIGEST"]?.trim()
  return value !== undefined && /^sha256:[a-f0-9]{64}$/.test(value) ? value : undefined
}

export function serviceDiscovery(
  environment: RuntimeEnvironment,
  roles: ReadonlySet<EngineRole>,
  requiredMigration: number,
  /**
   * Only the `cloud_developer` deployment mode includes `developer_spec_sha256` and `features`; for other modes the
   * document is unchanged.
   */
  servesDeveloperApi = false,
): Readonly<Record<string, unknown>> {
  const digest = serviceDigest(environment)
  return {
    service: "mirabase-service",
    service_version: MIRABASE_ENGINE_VERSION,
    ...(digest === undefined ? {} : { release_digest: digest }),
    roles: sortedRoles(roles),
    contract_version: MIRABASE_CONTRACT_VERSION,
    supported_contract_versions: [...MIRABASE_SUPPORTED_CONTRACT_VERSIONS],
    public_spec_sha256: MIRABASE_PUBLIC_SPEC_SHA256,
    // Negotiable `/mcp` protocol versions for `cloud_developer` (`MIRABASE_DEVELOPER_MCP_PROTOCOL_VERSIONS`); other
    // deployment modes have exactly one.
    mcp_protocol_versions: servesDeveloperApi ? [...MIRABASE_DEVELOPER_MCP_PROTOCOL_VERSIONS] : [MIRABASE_MCP_PROTOCOL_VERSION],
    migration: { required: requiredMigration },
    authority: serviceAuthority(environment),
    ...(servesDeveloperApi
      ? { developer_spec_sha256: MIRABASE_DEVELOPER_SPEC_SHA256, features: deploymentFeatures(environment) }
      : {}),
  }
}

export function isSupportedContractVersion(requested: string | undefined): boolean {
  if (requested === undefined || requested.trim() === "") return true
  return MIRABASE_SUPPORTED_CONTRACT_VERSIONS.includes(
    requested.trim() as typeof MIRABASE_CONTRACT_VERSION,
  )
}

/**
 * Optional answer request fields added after (comma-separated). Builds with version may or may not accept a
 * given field, so the caller reads this header and sends a field only when it is listed; an older engine would answer
 * 422 otherwise.
 */
export const MIRABASE_ANSWER_FEATURES = ["output_language"] as const

export function applyServiceContractHeaders(headers: Headers): void {
  headers.set("Mirabase-Service-Version", MIRABASE_ENGINE_VERSION)
  headers.set("Mirabase-Answer-Features", MIRABASE_ANSWER_FEATURES.join(","))
  headers.set("Mirabase-Contract-Version", MIRABASE_CONTRACT_VERSION)
  headers.set("Mirabase-Spec-SHA256", MIRABASE_PUBLIC_SPEC_SHA256)
}
