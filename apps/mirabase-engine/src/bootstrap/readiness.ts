import type { Db } from "@mirabase/database"
import type { EmbedderReadiness } from "../adapters/embedding-probe.js"
import { embedderReadinessProblem } from "../adapters/embedding-probe.js"
import type { EngineRole } from "./runtime-role.js"
import type { RuntimeEnvironment } from "./runtime-boundary.js"
import { ledgerServesTracks, readLedgerCompatibility, unknownLedgerTrack } from "../migrations/backward-compatibility.js"
import { schemaEdition } from "../migrations/registry.js"
import { CORE_TRACK } from "../migrations/types.js"
import { serviceAuthority, serviceIdentity, type ServiceAuthorityStatus, type ServiceIdentity } from "../ops/service-status.js"

/**
 * Readiness and liveness are separate questions and separate endpoints.
 *
 * `/health` answers "the process is alive". It touches neither the database nor the configuration, because the
 * orchestrator uses it to decide whether to restart the container; a database blip must not restart the whole cluster.
 *
 * `/ready` answers "can it take traffic now" and must check dependencies. The orchestrator uses it to take the replica
 * out of the load balancer, which is cheap and reversible.
 *
 * The criteria depend on the role: ingest and retriever replicas must be able to serve requests (database, object
 * store, identity configuration, embedding); a worker-only replica must be able to claim and advance jobs (database,
 * object store, running pool).
 */
export type ReadinessCheck = {
  readonly name: string
  readonly ok: boolean
  /** Failure reason. Only configuration-level facts: no credentials, connection strings or upstream response bodies. */
  readonly detail?: string
}

export type ReadinessReport = {
  readonly ready: boolean
  readonly roles: readonly string[]
  readonly checks: readonly ReadinessCheck[]
  readonly service: ServiceIdentity
  readonly migration: {
    readonly current: number
    readonly required: number
    readonly ready: boolean
  }
  readonly authority: ServiceAuthorityStatus
}

export type ReadinessDependencies = {
  readonly db: Db
  readonly roles: ReadonlySet<EngineRole>
  /** True only in the cloud deployment mode. Otherwise the identity and object store checks are skipped. */
  readonly cloudConfigured: boolean
  /**
   * Whether the object store is usable. Required in cloud mode: without it clients get a 202 while the bytes are not
   * stored.
   */
  readonly objectStoreAvailable: boolean
  readonly embedder: EmbedderReadiness
  readonly workerPoolRunning: boolean
  readonly requiredMigration: number
  readonly environment?: RuntimeEnvironment
  /**
   * True after SIGTERM (`bootstrap/http-drain.ts`): the replica is leaving and takes no new traffic.
   */
  readonly draining?: () => boolean
  /**
   * Reuses the database check for a short time (`createReadinessDatabaseCache`). `/ready` needs no credential, so
   * without it every call from anyone costs a query on a pooled connection.
   */
  readonly databaseCache?: ReadinessDatabaseCache
}

type DatabaseCheck = { readonly check: ReadinessCheck; readonly currentMigration: number; readonly serves: boolean }

export type ReadinessDatabaseCache = (check: () => Promise<DatabaseCheck>) => Promise<DatabaseCheck>

/**
 * How long one database check answers `/ready`. Short against any probe interval (load balancers and orchestrators
 * ask every few seconds), so a probe sees a database failure about as fast as before. The other checks (draining,
 * worker pool) are read from memory on every call and are not cached.
 */
export const READINESS_DATABASE_TTL_MS = 1000

/**
 * One check at a time, its answer kept for `ttlMs` after it arrives: concurrent calls share the query in flight, and a
 * database that answers slowly is not asked again while it is still answering.
 */
export function createReadinessDatabaseCache(
  ttlMs: number = READINESS_DATABASE_TTL_MS,
  now: () => number = () => performance.now(),
): ReadinessDatabaseCache {
  let last: { readonly until: number; readonly value: DatabaseCheck } | undefined
  let inFlight: Promise<DatabaseCheck> | undefined
  return async (check) => {
    if (last !== undefined && now() < last.until) return last.value
    inFlight ??= check()
      .then((value) => {
        last = { until: now() + ttlMs, value }
        return value
      })
      .finally(() => { inFlight = undefined })
    return inFlight
  }
}

async function checkDatabase(
  db: Db,
  requiredMigration: number,
): Promise<DatabaseCheck> {
  try {
    // One round trip proves both the connection and the ledger head. It is read again here, after the check in openDb,
    // so readiness stays truthful if the ledger changes after startup.
    //
    // The criterion is not equality: in a zero-downtime upgrade migrations run first, so the database can be ahead of
    // this code. The replica stays ready if all extra migrations are marked backward compatible
    // (`migrations/backward-compatibility.ts`).
    //
    // Every track of the installed edition must serve, and the ledger must have no other track. The head reported is
    // the core track's (`requiredMigration`).
    const ledger = await readLedgerCompatibility(db)
    const schema = ledger.get(CORE_TRACK) ?? { head: 0, minimumCodeVersion: 0, versions: 0 }
    const heads = new Map(schemaEdition().tracks.map((track) => [track.track, track.migrations.at(-1)?.version ?? 0]))
    heads.set(CORE_TRACK, requiredMigration)
    const foreign = unknownLedgerTrack(ledger, heads)
    const serves = ledgerServesTracks(ledger, heads)
    return {
      check: {
        name: "database",
        ok: serves,
        ...(serves
          ? {}
          : {
            detail: foreign !== undefined
              ? "migration ledger has a track this build does not have"
              : schema.versions !== undefined && schema.versions < schema.head
                ? `migration ledger has ${schema.versions} versions below head ${schema.head}`
                : `migration ${schema.head} does not match required ${requiredMigration}`,
          }),
      },
      currentMigration: schema.head,
      serves,
    }
  } catch (error) {
    // The driver's error text is not passed on: it can contain connection string fragments and host names.
    return {
      check: {
        name: "database",
        ok: false,
        detail: error instanceof Error ? error.name : "query failed",
      },
      currentMigration: 0,
      serves: false,
    }
  }
}

export async function checkReadiness(deps: ReadinessDependencies): Promise<ReadinessReport> {
  const runDatabaseCheck = (): Promise<DatabaseCheck> => checkDatabase(deps.db, deps.requiredMigration)
  const database = await (deps.databaseCache === undefined ? runDatabaseCheck() : deps.databaseCache(runDatabaseCheck))
  const checks: ReadinessCheck[] = [database.check]

  if (deps.cloudConfigured) {
    checks.push({
      name: "object_store",
      ok: deps.objectStoreAvailable,
      ...(deps.objectStoreAvailable ? {} : { detail: "object storage is not configured or not reachable" }),
    })
    // Identity: only confirms that the configuration parsed. JWKS need not be fetched yet: discovery runs once at the
    // first verification (see cloud-api/auth), so readiness does not depend on the IdP being reachable.
    checks.push({ name: "cloud_auth_config", ok: true })
  }

  // An embedding dimension mismatch is a hard failure of the write path (every write is a 503), so the replica is not
  // ready. An unknown dimension is not: the upstream may not be up yet, and a real mismatch fails in the index stage.
  const embeddingProblem = embedderReadinessProblem(deps.embedder)
  checks.push({
    name: "embedding",
    ok: embeddingProblem === undefined,
    ...(embeddingProblem === undefined ? {} : { detail: embeddingProblem }),
  })

  if (deps.draining?.() === true) checks.push({ name: "draining", ok: false, detail: "process is shutting down" })

  if (deps.roles.has("worker")) {
    checks.push({
      name: "worker_pool",
      ok: deps.workerPoolRunning,
      ...(deps.workerPoolRunning ? {} : { detail: "this process has the worker role but the worker pool is not running" }),
    })
  }

  return {
    ready: checks.every((check) => check.ok),
    roles: [...deps.roles].sort(),
    checks,
    service: serviceIdentity(deps.roles),
    migration: {
      current: database.currentMigration,
      required: deps.requiredMigration,
      // `current` may exceed `required` when the extra migrations are backward compatible.
      ready: database.serves,
    },
    authority: serviceAuthority(deps.environment ?? {}),
  }
}
