import type { Transaction } from "@mirabase/database"

import type { Db } from "../db/db.js"
import { EngineError } from "../engine-error.js"
import { hashParts } from "../processing/lineage-hash.js"

// Claim graph and the current-view reducer for the two planes.
//
// Publishing rules:
// - The rule table is closed: only registered deterministic rules may publish durable edges. Similarity and embedding
//   distance are not rules and must never become rules; they may only nominate candidates.
// - Both ends of an edge must be existing claims of the same tenant, and the evidence field must not be empty.
// - Edges are immutable and are deleted in cascade with either end. The current view is recomputed by the reducer and
//   never written back.
export const CLAIM_LINK_KINDS = ["supports", "refutes", "updates", "supersedes", "derived_from"] as const
export type ClaimLinkKind = (typeof CLAIM_LINK_KINDS)[number]

// `fact-revision@1`: the revision chain of one fact. When the dual write closes the old claim and opens a new one it
// publishes `updates(new, old)` with the shared `source_fact_id` as evidence; no similarity judgment is involved.
// `attribute-revision@1`: revisions of one single-valued attribute across facts, published deterministically by
// `attribute-revision.ts` from subject, predicate, object and time.
// The registry is a `ReadonlySet` so that it cannot be extended at compile time.
export const ATTRIBUTE_REVISION_RULE = "attribute-revision@1"
export const CLAIM_LINK_RULES: ReadonlySet<string> = new Set(["fact-revision@1", "declared@1", ATTRIBUTE_REVISION_RULE])

// Revision edges must form a DAG. This checks whether the object can reach the subject along existing revision edges;
// if so the new edge would close a cycle, and every claim in a cycle would mark the others stale in the reducer and
// disappear. The BFS is bounded: revision chains are short, and beyond the limit the path is treated as unreachable.
const REVISION_CYCLE_SCAN_LIMIT = 256

export async function revisionPathExists(
  tx: Transaction,
  tenant: string,
  fromClaimId: string,
  toClaimId: string,
): Promise<boolean> {
  const visited = new Set([fromClaimId])
  let frontier = [fromClaimId]
  while (frontier.length > 0 && visited.size < REVISION_CYCLE_SCAN_LIMIT) {
    const rows = await tx.query<{ readonly object_claim_id: string }>(
      `SELECT object_claim_id FROM claim_links
        WHERE tenant = $1 AND kind IN ('updates', 'supersedes') AND subject_claim_id = ANY($2::text[])`,
      [tenant, frontier],
    )
    const next: string[] = []
    for (const row of rows.rows) {
      if (row.object_claim_id === toClaimId) return true
      if (visited.has(row.object_claim_id)) continue
      visited.add(row.object_claim_id)
      next.push(row.object_claim_id)
    }
    frontier = next
  }
  return false
}

export type ClaimLinkInput = {
  readonly kind: ClaimLinkKind
  readonly subjectClaimId: string
  readonly objectClaimId: string
  readonly rule: string
  readonly evidence: Readonly<Record<string, unknown>>
}

export function stableClaimLinkId(tenant: string, input: ClaimLinkInput): string {
  return `clk_${hashParts([
    tenant,
    input.kind,
    input.subjectClaimId,
    input.objectClaimId,
    input.rule,
  ]).slice(0, 32)}`
}

export async function publishClaimLink(
  tx: Transaction,
  tenant: string,
  input: ClaimLinkInput,
): Promise<string> {
  if (!CLAIM_LINK_RULES.has(input.rule)) {
    throw new EngineError(
      "validation_error",
      422,
      `claim link rule must be one of the registered deterministic rules: ${[...CLAIM_LINK_RULES].join(", ")}`,
      "claimLink.rule",
    )
  }
  if (input.subjectClaimId === input.objectClaimId) {
    throw new EngineError("validation_error", 422, "claim link needs two distinct claims", "claimLink")
  }
  if (Object.keys(input.evidence).length === 0) {
    throw new EngineError("validation_error", 422, "claim link requires grounding evidence", "claimLink.evidence")
  }
  const endpoints = await tx.query<{ readonly id: string }>(
    "SELECT id FROM claims WHERE tenant = $1 AND id = ANY($2::text[])",
    [tenant, [input.subjectClaimId, input.objectClaimId]],
  )
  if (endpoints.rows.length !== 2) {
    throw new EngineError(
      "validation_error",
      422,
      "claim link endpoints must be existing claims in the same tenant",
      "claimLink",
    )
  }
  if (
    (input.kind === "updates" || input.kind === "supersedes")
    && await revisionPathExists(tx, tenant, input.objectClaimId, input.subjectClaimId)
  ) {
    throw new EngineError(
      "validation_error",
      422,
      "revision links must stay acyclic: the object already revises the subject",
      "claimLink",
    )
  }
  const [rule, ruleVersion] = input.rule.split("@")
  const id = stableClaimLinkId(tenant, input)
  await tx.query(
    `INSERT INTO claim_links (
       id, tenant, kind, subject_claim_id, object_claim_id, rule, rule_version, evidence
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO NOTHING`,
    [
      id,
      tenant,
      input.kind,
      input.subjectClaimId,
      input.objectClaimId,
      rule ?? input.rule,
      ruleVersion ?? "1",
      JSON.stringify(input.evidence),
    ],
  )
  return id
}

export type ClaimLinkRow = {
  readonly id: string
  readonly kind: ClaimLinkKind
  readonly subject_claim_id: string
  readonly object_claim_id: string
  readonly rule: string
  readonly rule_version: string
}

// Bounded graph expansion: hop and candidate budgets apply before retrieval fusion. The budget also applies to seeds
// (excess seeds are truncated in lexicographic order), and seeds are filtered by existence first, so every returned
// claim id is a real row. Edges are capped at a fixed multiple of the node budget so that a high-fan-out node cannot
// inflate the result in one hop.
const EDGE_BUDGET_FACTOR = 4

export async function expandClaimLinks(
  db: Db | Transaction,
  tenant: string,
  seedClaimIds: readonly string[],
  options: { readonly maxHops?: number; readonly budget?: number } = {},
): Promise<{ readonly claimIds: readonly string[]; readonly links: readonly ClaimLinkRow[] }> {
  const maxHops = options.maxHops ?? 2
  const budget = options.budget ?? 64
  const edgeBudget = budget * EDGE_BUDGET_FACTOR
  const requested = [...new Set(seedClaimIds)].sort()
  const existing = requested.length === 0
    ? { rows: [] as { readonly id: string }[] }
    : await db.query<{ readonly id: string }>(
      "SELECT id FROM claims WHERE tenant = $1 AND id = ANY($2::text[])",
      [tenant, requested],
    )
  const seeds = existing.rows.map((row) => row.id).sort().slice(0, budget)
  const visited = new Set(seeds)
  const collectedById = new Map<string, ClaimLinkRow>()
  let frontier = seeds
  for (let hop = 0; hop < maxHops && frontier.length > 0 && visited.size < budget; hop += 1) {
    const rows = await db.query<ClaimLinkRow & { readonly recorded_at: string }>(
      `SELECT id, kind, subject_claim_id, object_claim_id, rule, rule_version, recorded_at
         FROM claim_links
        WHERE tenant = $1 AND (subject_claim_id = ANY($2::text[]) OR object_claim_id = ANY($2::text[]))
        ORDER BY recorded_at, id`,
      [tenant, frontier],
    )
    const next: string[] = []
    for (const row of rows.rows) {
      if (collectedById.size >= edgeBudget) break
      if (collectedById.has(row.id)) continue
      collectedById.set(row.id, row)
      for (const endpoint of [row.subject_claim_id, row.object_claim_id]) {
        if (visited.has(endpoint) || visited.size >= budget) continue
        visited.add(endpoint)
        next.push(endpoint)
      }
    }
    frontier = next
  }
  return { claimIds: [...visited].sort(), links: [...collectedById.values()] }
}

export const MEMORY_VIEW_POLICY = "memory-view@1"
export const KNOWLEDGE_VIEW_POLICY = "knowledge-view@1"

export type CurrentViewDecision = {
  readonly claimId: string
  readonly rationale: string
}

export type CurrentViewExclusion = {
  readonly claimId: string
  readonly reason: "stale_or_superseded" | "contradicted"
}

export type CurrentView = {
  readonly policy: string
  readonly selected: readonly CurrentViewDecision[]
  readonly excluded: readonly CurrentViewExclusion[]
  readonly materializedAt: string
}

type ViewClaimRow = {
  readonly id: string
  readonly recorded_from: string
  readonly recorded_to: string | null
}

export type CurrentViewScope = {
  // Restricts the view to a set of claims (the recall candidates). Direct link endpoints of these claims are loaded as
  // well, so supersession and refutation within one hop are decided correctly; deeper context is not loaded, because
  // boundedness comes before whole-graph accuracy. Omit for the whole tenant.
  readonly claimIds?: readonly string[]
}

async function loadViewInputs(
  db: Db | Transaction,
  tenant: string,
  scope: CurrentViewScope,
): Promise<{ readonly claims: readonly ViewClaimRow[]; readonly links: readonly ClaimLinkRow[] }> {
  if (scope.claimIds === undefined) {
    const claims = await db.query<ViewClaimRow>(
      "SELECT id, recorded_from, recorded_to FROM claims WHERE tenant = $1 ORDER BY recorded_from, id",
      [tenant],
    )
    const links = await db.query<ClaimLinkRow>(
      `SELECT id, kind, subject_claim_id, object_claim_id, rule, rule_version
         FROM claim_links WHERE tenant = $1 ORDER BY recorded_at, id`,
      [tenant],
    )
    return { claims: claims.rows, links: links.rows }
  }
  const scoped = [...new Set(scope.claimIds)].sort()
  const links = scoped.length === 0
    ? { rows: [] as ClaimLinkRow[] }
    : await db.query<ClaimLinkRow>(
      `SELECT id, kind, subject_claim_id, object_claim_id, rule, rule_version
         FROM claim_links
        WHERE tenant = $1 AND (subject_claim_id = ANY($2::text[]) OR object_claim_id = ANY($2::text[]))
        ORDER BY recorded_at, id`,
      [tenant, scoped],
    )
  const withEndpoints = [...new Set([
    ...scoped,
    ...links.rows.flatMap((row) => [row.subject_claim_id, row.object_claim_id]),
  ])].sort()
  const claims = withEndpoints.length === 0
    ? { rows: [] as ViewClaimRow[] }
    : await db.query<ViewClaimRow>(
      `SELECT id, recorded_from, recorded_to FROM claims
        WHERE tenant = $1 AND id = ANY($2::text[])
        ORDER BY recorded_from, id`,
      [tenant, withEndpoints],
    )
  return { claims: claims.rows, links: links.rows }
}

// Shared by both planes: closed claims (revised or logically deleted) are no longer served, and objects of
// `updates`/`supersedes` are excluded as `stale_or_superseded`. The planes differ in how they treat contradiction.
// Memory is contradiction-sensitive: a claim refuted by a surviving claim is marked `contradicted`. Knowledge changes
// only through authorized revision: `refutes` edges stay available for audit but do not change selection. History is
// kept: excluded claims stay in `excluded[]` with a reason, and the reducer changes no row.
export function reduceCurrentView(
  policy: string,
  claims: readonly ViewClaimRow[],
  links: readonly ClaimLinkRow[],
  options: { readonly refutesExclude: boolean },
): CurrentView {
  const excludedReasons = new Map<string, CurrentViewExclusion["reason"]>()
  for (const claim of claims) {
    if (claim.recorded_to !== null) excludedReasons.set(claim.id, "stale_or_superseded")
  }
  for (const link of links) {
    if (link.kind === "updates" || link.kind === "supersedes") {
      excludedReasons.set(link.object_claim_id, "stale_or_superseded")
    }
  }
  if (options.refutesExclude) {
    // The refutation chain is evaluated to a fixed point (grounded semantics), not in one forward pass: when X refutes
    // Y and Y refutes Z, Y is excluded and Z survives, regardless of the order in which links were recorded. Claims in
    // a cycle of mutual refutation are all kept, since the conflict is undecided.
    const attackers = new Map<string, string[]>()
    for (const link of links) {
      if (link.kind !== "refutes") continue
      if (excludedReasons.has(link.subject_claim_id)) continue
      if (excludedReasons.has(link.object_claim_id)) continue
      const list = attackers.get(link.object_claim_id) ?? []
      list.push(link.subject_claim_id)
      attackers.set(link.object_claim_id, list)
    }
    const live = claims.filter((claim) => !excludedReasons.has(claim.id)).map((claim) => claim.id)
    const label = new Map<string, "in" | "out">()
    let changed = true
    while (changed) {
      changed = false
      for (const id of live) {
        if (label.has(id)) continue
        const attackedBy = attackers.get(id) ?? []
        if (attackedBy.every((attacker) => label.get(attacker) === "out")) {
          label.set(id, "in")
          changed = true
          continue
        }
        if (attackedBy.some((attacker) => label.get(attacker) === "in")) {
          label.set(id, "out")
          changed = true
        }
      }
    }
    for (const id of live) {
      if (label.get(id) === "out") excludedReasons.set(id, "contradicted")
    }
  }

  const selected: CurrentViewDecision[] = []
  const excluded: CurrentViewExclusion[] = []
  for (const claim of claims) {
    const reason = excludedReasons.get(claim.id)
    if (reason === undefined) {
      selected.push({ claimId: claim.id, rationale: `${policy}: no superseding or refuting support` })
    } else {
      excluded.push({ claimId: claim.id, reason })
    }
  }
  return { policy, selected, excluded, materializedAt: new Date().toISOString() }
}

// Memory plane: contradiction-sensitive. Revised or superseded claims are excluded, and claims refuted by a surviving
// claim are marked `contradicted`.
export async function memoryCurrentView(
  db: Db | Transaction,
  tenant: string,
  scope: CurrentViewScope = {},
): Promise<CurrentView> {
  const { claims, links } = await loadViewInputs(db, tenant, scope)
  return reduceCurrentView(MEMORY_VIEW_POLICY, claims, links, { refutesExclude: true })
}

// Knowledge plane: revision-driven. Supersession happens only through `supersedes`/`updates` edges; `refutes` edges
// stay available for audit and do not change selection.
export async function knowledgeCurrentView(
  db: Db | Transaction,
  tenant: string,
  scope: CurrentViewScope = {},
): Promise<CurrentView> {
  const { claims, links } = await loadViewInputs(db, tenant, scope)
  return reduceCurrentView(KNOWLEDGE_VIEW_POLICY, claims, links, { refutesExclude: false })
}
