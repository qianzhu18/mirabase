/**
 * Who reports the client address: the number of hops behind the load balancer (`MIRABASE_CLIENT_IP_HOPS`) and whether
 * Cloudflare sits in front (`MIRABASE_TRUSTED_EDGE`, `MIRABASE_EDGE_SECRET`). The console (signup, verification codes,
 * invitation claims, the Turnstile `remoteip`) and the public knowledge repositories (per-IP limits for anonymous MCP)
 * share this setting. The decision logic is in `cloud-api/client-ip.ts`.
 *
 * Behind the Cloudflare proxy the load balancer's peer is a Cloudflare address and the real client is in
 * `CF-Connecting-IP`. The header is trusted only when the peer is Cloudflare and the request carries the secret header
 * added by the Transform Rule of the deployment's own zone. A Worker in any Cloudflare account also reaches the origin
 * from Cloudflare addresses and can set `CF-Connecting-IP` freely. The default is `off`, which reads neither header.
 *
 * Secret rotation: `MIRABASE_EDGE_SECRET_PREVIOUS` holds a second secret and the engine accepts both. Change the engine
 * first, then the Cloudflare Transform Rule, then set the previous secret to the new value. Normally both are equal.
 */
export const TRUSTED_EDGE_ENV = "MIRABASE_TRUSTED_EDGE"
export const EDGE_SECRET_ENV = "MIRABASE_EDGE_SECRET"
export const EDGE_SECRET_PREVIOUS_ENV = "MIRABASE_EDGE_SECRET_PREVIOUS"
export const CLIENT_IP_HOPS_ENV = "MIRABASE_CLIENT_IP_HOPS"
export const EDGE_WORKER_CEILING_ENV = "MIRABASE_EDGE_WORKER_ANON_PER_MINUTE"
const DEFAULT_EDGE_WORKER_CEILING = 600
/** Header that the zone's Transform Rule adds to origin requests; its value is `MIRABASE_EDGE_SECRET`. */
export const EDGE_SECRET_HEADER = "x-mirabase-edge"
const EDGE_SECRET_MIN_BYTES = 32

export type TrustedEdge = "off" | "cloudflare"

export type TrustedProxy = {
  /** Which hop of `X-Forwarded-For`, counted from the right, is the peer seen by the load balancer: 1 behind an ALB. */
  readonly hops: number
  readonly edge: TrustedEdge
  /**
   * Present only when `edge` is `cloudflare`: the current secret and the previous one during rotation (they may be
   * equal). A credential: never in `engine.env` and never logged.
   */
  readonly edgeSecrets?: readonly string[] | undefined
  /**
   * Maximum anonymous requests per minute across all `cf-worker:<zone>` identities. Per-zone buckets rely on a Worker
   * being unable to change the `CF-Worker` header of cross-zone subrequests, which Cloudflare does not document; this
   * ceiling holds whatever the zone is. It is in process and per surface (one for the console, one for the knowledge
   * repositories), so N replicas allow N times as much. Present only when `edge` is `cloudflare`.
   */
  readonly workerCeiling?: WorkerCeiling | undefined
}

export type WorkerCeiling = { readonly perMinute: number; take(now?: number): boolean }

/** Creates a one-minute sliding window with per-second buckets. */
export function createWorkerCeiling(perMinute: number): WorkerCeiling {
  const slots = new Map<number, number>()
  let total = 0
  return {
    perMinute,
    take(now = Date.now()) {
      const second = Math.floor(now / 1000)
      for (const [slot, count] of slots) {
        if (slot <= second - 60) {
          slots.delete(slot)
          total -= count
        }
      }
      if (total >= perMinute) return false
      slots.set(second, (slots.get(second) ?? 0) + 1)
      total += 1
      return true
    },
  }
}

export const DEFAULT_TRUSTED_PROXY: TrustedProxy = { hops: 1, edge: "off" }

type Env = Readonly<Record<string, string | undefined>>

/**
 * Resolves the trusted proxy settings and fails at startup on an invalid value. The caller supplies the error type,
 * since the console and the knowledge repositories each have their own. Messages name only the variable and never echo
 * its value.
 */
export function resolveTrustedProxy(env: Env, fail: (message: string) => Error): TrustedProxy {
  const rawHops = env[CLIENT_IP_HOPS_ENV]?.trim()
  let hops = DEFAULT_TRUSTED_PROXY.hops
  if (rawHops !== undefined && rawHops !== "") {
    hops = /^[1-9]\d*$/u.test(rawHops) ? Number(rawHops) : Number.NaN
    if (!Number.isSafeInteger(hops)) throw fail(`${CLIENT_IP_HOPS_ENV} must be a positive integer`)
  }
  const rawEdge = env[TRUSTED_EDGE_ENV]?.trim()
  if (rawEdge === undefined || rawEdge === "" || rawEdge === "off") return { hops, edge: "off" }
  if (rawEdge !== "cloudflare") throw fail(`${TRUSTED_EDGE_ENV} must be off or cloudflare`)
  const secret = env[EDGE_SECRET_ENV]?.trim() ?? ""
  if (Buffer.byteLength(secret, "utf8") < EDGE_SECRET_MIN_BYTES) {
    throw fail(`${EDGE_SECRET_ENV} must be at least ${EDGE_SECRET_MIN_BYTES} bytes when ${TRUSTED_EDGE_ENV} is cloudflare`)
  }
  const previous = env[EDGE_SECRET_PREVIOUS_ENV]?.trim() ?? ""
  if (previous !== "" && Buffer.byteLength(previous, "utf8") < EDGE_SECRET_MIN_BYTES) {
    throw fail(`${EDGE_SECRET_PREVIOUS_ENV} must be at least ${EDGE_SECRET_MIN_BYTES} bytes when set`)
  }
  const rawCeiling = env[EDGE_WORKER_CEILING_ENV]?.trim()
  let ceiling = DEFAULT_EDGE_WORKER_CEILING
  if (rawCeiling !== undefined && rawCeiling !== "") {
    ceiling = /^[1-9]\d*$/u.test(rawCeiling) ? Number(rawCeiling) : Number.NaN
    if (!Number.isSafeInteger(ceiling)) throw fail(`${EDGE_WORKER_CEILING_ENV} must be a positive integer`)
  }
  return {
    hops, edge: "cloudflare", edgeSecrets: previous === "" || previous === secret ? [secret] : [secret, previous],
    workerCeiling: createWorkerCeiling(ceiling),
  }
}
