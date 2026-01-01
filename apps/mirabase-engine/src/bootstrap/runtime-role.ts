import type { RuntimeEnvironment } from "./runtime-boundary.js"

/**
 * Process roles. The same engine binary decides at startup which work it does, so ingest, processing and retrieval can
 * be deployed and scaled separately.
 *
 * - `ingest`: accepts writes and returns once the version and job are stored.
 * - `worker`: claims jobs, advances the stage state machine and runs all background backfills.
 * - `retriever`: the read paths (recall, search, answer).
 *
 * A role is not a deployment mode. `MIRABASE_CLOUD_AUTH_ISSUER` selects the cloud multi-tenant surface (see
 * cloud-api/runtime-config.ts) and `MIRABASE_DEVELOPER_API` selects `cloud_developer` (see developer-api/config.ts).
 * The two are orthogonal.
 */
export type EngineRole = "ingest" | "worker" | "retriever"

export const ENGINE_ROLES: readonly EngineRole[] = ["ingest", "worker", "retriever"]

const ROLE_SET = new Set<string>(ENGINE_ROLES)

/** Roles when `MIRABASE_ROLE` is unset: all of them, the single-process behavior. */
export const ALL_ROLES: ReadonlySet<EngineRole> = new Set(ENGINE_ROLES)

export class EngineRoleError extends Error {
  override readonly name = "EngineRoleError"

  constructor(message: string) {
    super(message)
  }
}

/**
 * Parses `MIRABASE_ROLE`: the literal `all`, or a comma-separated combination of `ingest`, `worker` and `retriever`
 * (`MIRABASE_ROLE=ingest,retriever`).
 *
 * 1. Unset or empty means `all`, so an upgrade does not silently remove work from a single-process deployment.
 * 2. `all` cannot be mixed with specific roles: `all,ingest` is ambiguous and is rejected.
 * 3. An unknown role name throws and lists the valid ones. Dropping it silently would shrink the role set with no
 *    error.
 *
 * Separators that select no role (`","`) are a configuration error.
 */
export function resolveEngineRoles(environment: RuntimeEnvironment): ReadonlySet<EngineRole> {
  const raw = environment["MIRABASE_ROLE"]?.trim()
  if (raw === undefined || raw === "") return ALL_ROLES

  const requested = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "")

  if (requested.length === 0) {
    throw new EngineRoleError(
      `MIRABASE_ROLE=${JSON.stringify(raw)} selects no role; `
        + `expected all, or a comma-separated list of ${ENGINE_ROLES.join(" / ")} (default all)`,
    )
  }

  if (requested.includes("all")) {
    if (requested.some((entry) => entry !== "all")) {
      throw new EngineRoleError(
        `MIRABASE_ROLE=${JSON.stringify(raw)} mixes all with specific roles; `
          + "use either all or a list of specific roles, not both",
      )
    }
    return ALL_ROLES
  }

  const unknown = requested.filter((entry) => !ROLE_SET.has(entry))
  if (unknown.length > 0) {
    throw new EngineRoleError(
      `MIRABASE_ROLE=${JSON.stringify(raw)} contains unknown roles ${unknown.join(" / ")}; `
        + `expected all, or a comma-separated list of ${ENGINE_ROLES.join(" / ")}`,
    )
  }

  // Duplicates are merged: `ingest,ingest` is redundant, not contradictory.
  return new Set(requested as EngineRole[])
}

/** For the startup banner. Uses the fixed order of `ENGINE_ROLES` so logs from different machines compare directly. */
export function describeEngineRoles(roles: ReadonlySet<EngineRole>): string {
  const active = ENGINE_ROLES.filter((role) => roles.has(role))
  return active.length === ENGINE_ROLES.length ? `all (${active.join(", ")})` : active.join(", ")
}
