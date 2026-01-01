import type { InfraFact, RequestFact } from "./cost-facts.js"

/**
 * Rules for estimating each tenant's share of the infrastructure bill. The bill covers the whole account and has no
 * per-tenant metering, so it is split by share:
 *
 * 1. Each day's bill is split by service into two pools:
 *    - Storage pool: all object storage (`Amazon Simple Storage Service`) plus `OTHER_STORAGE_WEIGHT` (30%) of the
 *      other services, since the main database and the vector index grow with stored data.
 *    - Request pool: the remaining 70% of the other services (compute, load balancing, network, logs, database
 *      compute), which follows request volume.
 * 2. The storage pool is split by each tenant's `storage_bytes` (the cumulative quota counter, current value).
 * 3. The request pool is split by each tenant's developer API request count for the day (`request_usage_hourly`).
 * 4. A day without requests splits the request pool by storage share too; without storage either, the day is reported
 *    as unallocated.
 *
 * This is an estimate for seeing who spends and at what scale, not a basis for invoices. The two weights are constants
 * rather than configuration because changing them changes the accounting basis.
 * Known biases: storage shares use the current value, not the day's; requests from tenants outside the developer API in
 * the same account are not counted, so the whole request pool lands on developer API tenants.
 */
export const STORAGE_SERVICES: readonly string[] = ["Amazon Simple Storage Service"]
export const OTHER_STORAGE_WEIGHT = 0.3
export const INFRA_ALLOCATION_METHOD = "storage_and_request_share_v1"

export type InfraAllocation = {
  readonly byTenant: ReadonlyMap<string, number>
  /** The request pool split by route, for the cost per thousand requests. */
  readonly byRoute: ReadonlyMap<string, number>
  readonly byDay: ReadonlyMap<string, number>
  readonly byService: ReadonlyMap<string, number>
  readonly unallocated: number
  readonly total: number
  /** Rows not in USD: excluded from totals and reported separately. */
  readonly skippedNonUsd: number
}

function add(map: Map<string, number>, key: string, amount: number): void {
  map.set(key, (map.get(key) ?? 0) + amount)
}

function shareOut(pool: number, weights: ReadonlyMap<string, number>, into: Map<string, number>): boolean {
  let total = 0
  for (const weight of weights.values()) total += weight
  if (!(total > 0) || pool === 0) return total > 0
  for (const [key, weight] of weights) add(into, key, pool * (weight / total))
  return true
}

export function allocateInfraCost(input: {
  readonly infra: readonly InfraFact[]
  readonly requests: readonly RequestFact[]
  readonly storage: readonly { readonly tenant: string; readonly bytes: number }[]
  readonly days?: ReadonlySet<string>
}): InfraAllocation {
  const byTenant = new Map<string, number>()
  const byRoute = new Map<string, number>()
  const byDay = new Map<string, number>()
  const byService = new Map<string, number>()
  let unallocated = 0
  let total = 0
  let skippedNonUsd = 0
  const storageWeights = new Map(input.storage.filter((row) => row.bytes > 0).map((row) => [row.tenant, row.bytes]))
  const requestsByDay = new Map<string, { tenants: Map<string, number>; routes: Map<string, number> }>()
  for (const row of input.requests) {
    let day = requestsByDay.get(row.day)
    if (day === undefined) {
      day = { tenants: new Map(), routes: new Map() }
      requestsByDay.set(row.day, day)
    }
    add(day.tenants, row.tenant, row.requests)
    add(day.routes, row.route, row.requests)
  }
  const pools = new Map<string, { storage: number; request: number }>()
  for (const row of input.infra) {
    if (input.days !== undefined && !input.days.has(row.day)) continue
    if (row.currency !== "USD") {
      skippedNonUsd += row.amount
      continue
    }
    total += row.amount
    add(byDay, row.day, row.amount)
    add(byService, row.service, row.amount)
    const pool = pools.get(row.day) ?? { storage: 0, request: 0 }
    if (STORAGE_SERVICES.includes(row.service)) pool.storage += row.amount
    else {
      pool.storage += row.amount * OTHER_STORAGE_WEIGHT
      pool.request += row.amount * (1 - OTHER_STORAGE_WEIGHT)
    }
    pools.set(row.day, pool)
  }
  for (const [day, pool] of pools) {
    const requests = requestsByDay.get(day)
    const hasRequests = requests !== undefined && [...requests.tenants.values()].some((value) => value > 0)
    const hasStorage = storageWeights.size > 0
    let storagePool = pool.storage
    let requestPool = pool.request
    if (!hasRequests) {
      storagePool += requestPool
      requestPool = 0
    } else if (!hasStorage) {
      requestPool += storagePool
      storagePool = 0
    }
    if (storagePool !== 0 && !shareOut(storagePool, storageWeights, byTenant)) unallocated += storagePool
    if (requestPool !== 0 && requests !== undefined) {
      shareOut(requestPool, requests.tenants, byTenant)
      shareOut(requestPool, requests.routes, byRoute)
    }
  }
  return { byTenant, byRoute, byDay, byService, unallocated, total, skippedNonUsd }
}
