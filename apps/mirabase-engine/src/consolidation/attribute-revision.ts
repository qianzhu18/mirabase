import type { Transaction } from "@mirabase/database"

import { acquireAdvisoryXactLock, tryAcquireAdvisoryXactLock } from "../db/advisory-lock.js"
import type { Db } from "../db/db.js"
import type { Engine } from "../engine.js"
import { labelLaneSql, labelScopeDimensions } from "../entries/label-lanes.js"
import { utcTimestampText } from "../lifecycle/llm-usage-events.js"
import { log } from "../observability/logger.js"
import { ATTRIBUTE_REVISION_RULE, publishClaimLink, revisionPathExists } from "./claim-links.js"
import { normalizeEntityName } from "./entity-identity.js"

/**
 * Revisions of single-valued attributes across facts (the `version_links` tier of the evaluation tuning).
 *
 * Fact ids are per entry and `fact-revision@1` links only claims of the same fact, so "lives in Paris" and a later
 * "lives in Berlin" are both open claims that do not know each other. This module orders open claims by (normalized
 * subject, normalized predicate) on a timeline and publishes `updates(new, old)` when the value changes. The evidence
 * ledger and the current view still decide; this module only publishes edges.
 *
 * Only deterministic material is used. The predicate must declare `cardinality: single`; an undeclared predicate is
 * treated as multi-valued. Time is `valid_from`, falling back to the time of the source entry (on a `/v2` timeline a value
 * stated as current holds from when it was said, `currentAt`). Plans, hypotheses,
 * negations and inferences are not current values and stay off the timeline; on a `/v2` timeline so do completed
 * actions and past events (`TIMELINE_FACT_STATUSES`).
 *
 * A timeline has one of two scopes. Under the evaluation adapter a tenant is one person, so the timeline covers the tenant. In `/v2`
 * (`MIRABASE_MEMORY_EVIDENCE`) a tenant has several Spaces and memory cells, so the timeline covers one memory cell of
 * one Space (`AttributePartition`): a subject with the same name in another Space or in another agent's private memory
 * is a different person and must not be superseded. The partition is recorded in the edge's `evidence` and edges are
 * relinked from it after a retraction, so deletion, rejection and correction paths do not check the flag again.
 */

const ATTRIBUTE_REVISION_RULE_NAME = ATTRIBUTE_REVISION_RULE.split("@")[0]

/**
 * Modalities and statuses of things that actually held. Plans, attempts, hypotheses and inferences do not count as
 * attribute values or as enumerated items.
 */
export const ASSERTED_CLAIM_MODALITIES: readonly string[] = ["observed", "stated", "completed"]
export const ASSERTED_FACT_STATUSES: readonly string[] = ["active", "completed"]

/**
 * Fact statuses on a `/v2` timeline (partition linking): only facts in effect (`active`). A value is "no longer current"
 * only if it was stated as holding, and "now: X" only if X holds now. A `completed` fact is a finished action or a past
 * event ("attended a support group on 2023-05-07", "lived in Oslo back in 2019"): it never claims to hold now, so it is
 * not replaced, and a later event does not end an earlier one. Before this rule the model's `cardinality: single` on
 * generic verbs (attended, visited, created, won) chained every event of a person into one timeline: on a
 * long-conversation test set most compact context packs carried a `stale` passage with "(no longer current; now: <a
 * later, unrelated event>)". Edges linked before this rule are removed by `ops/attribute-relink-cli.ts`. Linking by tenant (the
 * evaluation adapter) keeps `ASSERTED_FACT_STATUSES`.
 */
export const TIMELINE_FACT_STATUSES: readonly string[] = ["active"]

/**
 * Maximum claims read per reconciliation. Guards against a tenant whose model marks common predicates as single; at the
 * limit fewer edges are linked and nothing fails.
 */
const ATTRIBUTE_CLAIM_SCAN_LIMIT = 1_000

export type AttributeClaim = {
  readonly id: string
  readonly subject: string
  readonly predicate: string
  /** Normalized attribute value, used for comparison. */
  readonly value: string
  /** The model's original wording, used for display. */
  readonly label: string
  readonly category: string
  /**
   * Position on the timeline: `valid_from` (falling back to the time of the source), or for a value stated as current
   * on a `/v2` timeline, the later of that and the time it was stated (`currentAt`).
   */
  readonly time: number
  /** `valid_from` when `time` was moved to the time the value was stated; orders claims stated at the same moment. */
  readonly validTime?: number
  readonly observed: number
  /** Claims written in the same batch share a rank: `recorded_from` is the transaction time and cannot order them. */
  readonly arrival: number
  /**
   * Label lane of the source entry (`entries/label-lanes.ts`). Empty when linking by tenant (the evaluation adapter) or when the tenant
   * has no key with a metadata scope.
   */
  readonly lane: string
}

export type AttributeEdge = { readonly subject: AttributeClaim; readonly object: AttributeClaim }

type AttributeClaimRow = {
  readonly id: string
  readonly valid_from: string | Date | null
  readonly observed_at: string | Date | null
  readonly arrival: number | string
  readonly lane?: string | null
  readonly fact_status?: string | null
  readonly predicate: { readonly name?: unknown; readonly category?: unknown; readonly subject?: unknown; readonly object?: unknown }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/**
 * When a value stated as current holds by, on a `/v2` timeline. A fact in effect (`active`) was true when it was said:
 * "I moved to Lisbon last month", said on 2026-11-25, holds on 2026-11-25 even though its `valid_from` is in October.
 * Ordered by `valid_from` alone it fell before "I live in Singapore", said on 2026-11-20, and the older statement
 * superseded the newer one (seen in an evaluation run with a real model). Ordered by the time it was stated, the
 * newer statement wins. `observed` is the source's own time (`occurred_at`, a conversation's first message), not when
 * it was written, so importing an old conversation later does not make it newer. Only facts in effect are on a `/v2`
 * timeline (`TIMELINE_FACT_STATUSES`), so a completed event ("I lived in Rome in 2019") is not on it at all. The
 * evaluation adapter's tenant timelines keep `valid_from`, completed events included.
 */
function currentAt(valid: number, observed: number | undefined, status: string | null | undefined): number {
  return status === "active" && observed !== undefined && observed > valid ? observed : valid
}

function toClaim(row: AttributeClaimRow, statedAsCurrent: boolean): AttributeClaim | undefined {
  const predicate = normalizeEntityName(text(row.predicate.name))
  const subject = normalizeEntityName(text(row.predicate.subject))
  const value = normalizeEntityName(text(row.predicate.object))
  const moment = row.valid_from ?? row.observed_at
  if (predicate === "" || subject === "" || value === "" || moment === null) return undefined
  const valid = new Date(moment).getTime()
  const time = statedAsCurrent ? currentAt(valid, row.observed_at === null ? undefined : new Date(row.observed_at).getTime(), row.fact_status) : valid
  return {
    id: row.id, subject, predicate, value, label: text(row.predicate.object).trim(), category: text(row.predicate.category).trim(),
    time,
    ...(time === valid ? {} : { validTime: valid }),
    observed: new Date(row.observed_at ?? moment).getTime(),
    arrival: Number(row.arrival),
    lane: row.lane ?? "",
  }
}

/** Timeline scope in `/v2`: one memory cell of one Space. */
export type AttributePartition = { readonly spaceId: string; readonly cell: string }

/**
 * Relink by partition. A distillation commit waits for the cell's lock (`wait`) so that the later of two concurrent
 * conversations sees the earlier one. Governance paths hold the Space write lock and the exclusive suppression lock and
 * do not wait (`skip`): without the lock they only retract edges, and the next distillation of the cell relinks.
 */
export type AttributeCellRelink = AttributePartition & { readonly contended: "wait" | "skip" | "brief" }

/**
 * `brief`: a restore relinking its cell inside the worker's publish transaction (`reconcileEntryMemoriesOnPublish`).
 * It tries the lock for at most this long and then gives up without failing the publish: the cell is left to its next
 * distillation commit or `ops/attribute-relink-cli.ts`. A blocking wait there would hold the publish
 * transaction open behind a relink for as long as the relink takes.
 */
export const BRIEF_CELL_LOCK_WAIT_MS = 5_000
const BRIEF_CELL_LOCK_POLL_MS = 50

async function tryCellLockBriefly(tx: Transaction, key: readonly string[], waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs
  for (;;) {
    if (await tryAcquireAdvisoryXactLock(tx, key)) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => { setTimeout(resolve, BRIEF_CELL_LOCK_POLL_MS) })
  }
}

/**
 * Which timeline a distillation commit links: none, by tenant (the `version_links` tier of the evaluation tuning), or by the entry's
 * partition (`/v2` conversations).
 */
export type AttributeLinkScope = false | "tenant" | "cell"

/**
 * Returns the partition of an entry. The cell is computed as in `entryCellSql` in `dreaming/cells.ts`: an entry without
 * a private scope belongs to the project cell.
 */
export function attributePartition(
  entry: { readonly collection_id: string | null; readonly memory_scope: string | null } | undefined,
): AttributePartition | undefined {
  if (entry === undefined || entry.collection_id === null) return undefined
  return { spaceId: entry.collection_id, cell: entry.memory_scope === null || entry.memory_scope === "project" ? "project" : entry.memory_scope }
}

/**
 * Keeps only claims whose source entry is in the partition. A distilled fact id is `distill:<entry id>:<model id>` and
 * entry ids contain no colon (`DISTILLED_FACT_ID_PREFIX` in `entry-distillation.ts`, which imports this file, so the
 * literal is repeated here). The distillation ledger is not used because reconciliation runs before the ledger is
 * updated. Entries in the trash take no part in new edges.
 */
const PARTITION_SQL = `
        AND c.source_fact_id LIKE 'distill:%'
        AND EXISTS (
          SELECT 1 FROM entries e
           WHERE e.tenant = c.tenant AND e.id = split_part(c.source_fact_id, ':', 2) AND e.deleted = FALSE
             AND e.collection_id = $5
             AND (CASE WHEN e.memory_scope IS NULL OR e.memory_scope = 'project' THEN 'project' ELSE e.memory_scope END) = $6)`

/**
 * Loads the open claims of these predicates that belong on a timeline. Without a partition the scope is the tenant
 * (the evaluation adapter).
 */
async function loadAttributeClaims(
  db: Db | Transaction,
  tenant: string,
  names: readonly string[],
  partition?: AttributePartition,
): Promise<readonly AttributeClaim[]> {
  // Label lanes are read only when linking by partition (`/v2`) and the tenant has a key with a metadata scope.
  const laneDimensions = partition === undefined ? [] : await labelScopeDimensions(db, tenant)
  const lane = laneDimensions.length === 0 ? "" : `,
            (SELECT array_to_string(${labelLaneSql("lane_entry", "$7")}, E'\n') FROM entries lane_entry
              WHERE lane_entry.tenant = c.tenant AND lane_entry.id = split_part(c.source_fact_id, ':', 2)) AS lane`
  const result = await db.query<AttributeClaimRow>(
    `SELECT c.id, c.valid_from, c.predicate, f.status AS fact_status, dense_rank() OVER (ORDER BY c.recorded_from) AS arrival,
            (SELECT min(o.observed_at) FROM claim_evidence ce
               JOIN observations o ON o.id = ce.observation_id AND o.tenant = ce.tenant
              WHERE ce.claim_id = c.id AND ce.tenant = c.tenant) AS observed_at${lane}
       FROM claims c JOIN facts f ON f.id = c.source_fact_id AND f.tenant = c.tenant
      WHERE c.tenant = $1 AND c.typing = 'typed' AND c.recorded_to IS NULL
        AND c.polarity = 'positive' AND c.explicitness = 'explicit'
        AND c.modality = ANY($2::text[]) AND f.status = ANY($3::text[])
        AND c.predicate->>'cardinality' = 'single' AND lower(c.predicate->>'name') = ANY($4::text[])${partition === undefined ? "" : PARTITION_SQL}
      ORDER BY c.recorded_from DESC, c.id
      LIMIT ${ATTRIBUTE_CLAIM_SCAN_LIMIT}`,
    [tenant, ASSERTED_CLAIM_MODALITIES, partition === undefined ? ASSERTED_FACT_STATUSES : TIMELINE_FACT_STATUSES, names,
      ...(partition === undefined ? [] : [partition.spaceId, partition.cell]),
      ...(laneDimensions.length === 0 ? [] : [laneDimensions])],
  )
  return result.rows.flatMap((row) => toClaim(row, partition !== undefined) ?? [])
}

/** Timeline order: time, then source time, then arrival. Times never change, so the order has no cycles. */
function byTimeline(left: AttributeClaim, right: AttributeClaim): number {
  return left.time - right.time || (left.validTime ?? left.time) - (right.validTime ?? right.time) || left.observed - right.observed
    || left.arrival - right.arrival || left.id.localeCompare(right.id)
}

function sameMoment(left: AttributeClaim, right: AttributeClaim): boolean {
  return left.time === right.time && (left.validTime ?? left.time) === (right.validTime ?? right.time) && left.observed === right.observed
    && left.arrival === right.arrival
}

function attributeKey(claim: AttributeClaim): string {
  return JSON.stringify([claim.subject, claim.predicate])
}

/**
 * Attribute key for partition linking in `/v2`: subject and predicate plus the object category. The prompt asks for
 * reusable generic verbs, so a price and a headcount of the same subject can share a predicate and would otherwise look
 * like successive values of one attribute. The category (price, headcount, city) separates them. Inconsistent
 * categories only lose an edge and never create a wrong one. Linking by tenant (the evaluation adapter) does not use the category.
 */
function partitionAttributeKey(claim: AttributeClaim): string {
  // The lane is part of the key: a subject and predicate with the same names under different metadata scopes are not
  // the same attribute (`entries/label-lanes.ts`).
  return JSON.stringify([claim.subject, claim.predicate, claim.category.toLowerCase(), claim.lane])
}

function groupByAttribute(claims: readonly AttributeClaim[], keyOf: (claim: AttributeClaim) => string = attributeKey): readonly (readonly AttributeClaim[])[] {
  const groups = new Map<string, AttributeClaim[]>()
  for (const claim of claims) groups.set(keyOf(claim), [...groups.get(keyOf(claim)) ?? [], claim])
  return [...groups.values()].map((group) => [...group].sort(byTimeline))
}

/**
 * Reports whether two or more different values appear at the same instant. A single-valued attribute has one value at a
 * time, so this means the group mixes several attributes (a regular price and an early-bird price in one sentence, both
 * of category price) or the order is unknown. Such a group gets no edges: a wrong edge marks the current value as old
 * and removes it from `MEMORY.md`, which is worse than a missing edge. Used only for partition linking in `/v2`.
 */
export function conflatesAttributes(timeline: readonly AttributeClaim[]): boolean {
  for (let index = 0; index < timeline.length;) {
    const head = timeline[index]
    if (head === undefined) break
    const moment = timeline.slice(index).filter((claim) => sameMoment(head, claim))
    if (new Set(moment.map((claim) => claim.value)).size > 1) return true
    index += moment.length
  }
  return false
}

/**
 * Returns the revision edges of one attribute timeline. Walks in time order holding the claims that still stand; each
 * new instant supersedes those with a different value. Restatements of the same value do not supersede each other, so
 * Paris, Berlin, Paris yields two edges and in Berlin, Berlin, Rome the last supersedes both. Different values at the
 * same instant in one batch cannot be ordered and are not linked to each other.
 */
export function attributeRevisionEdges(timeline: readonly AttributeClaim[]): readonly AttributeEdge[] {
  const edges: AttributeEdge[] = []
  let standing: readonly AttributeClaim[] = []
  for (let index = 0; index < timeline.length;) {
    const head = timeline[index]
    if (head === undefined) break
    const moment = timeline.slice(index).filter((claim) => sameMoment(head, claim))
    const newValues = new Map(moment.map((claim) => [claim.value, claim]))
    const replaced = standing.filter((claim) => !newValues.has(claim.value))
    edges.push(...[...newValues.values()].flatMap((subject) => replaced.map((object) => ({ subject, object }))))
    standing = [...standing.filter((claim) => newValues.has(claim.value)), ...moment]
    index += moment.length
  }
  return edges
}

/** The revision edges the current rules derive from these claims (partition linking also keys by category and lane). */
function edgesOf(claims: readonly AttributeClaim[], partition?: AttributePartition): readonly AttributeEdge[] {
  // Partition linking (`/v2`) also keys by category and skips groups that mix attributes.
  const timelines = partition === undefined
    ? groupByAttribute(claims)
    : groupByAttribute(claims, partitionAttributeKey).filter((timeline) => !conflatesAttributes(timeline))
  return timelines.flatMap(attributeRevisionEdges)
}

/** Publishes the edges not yet in the graph; returns how many were published. */
async function publishEdges(tx: Transaction, tenant: string, edges: readonly AttributeEdge[], partition?: AttributePartition): Promise<number> {
  if (edges.length === 0) return 0
  const existing = await tx.query<{ readonly subject_claim_id: string; readonly object_claim_id: string }>(
    `SELECT subject_claim_id, object_claim_id FROM claim_links
      WHERE tenant = $1 AND rule = $2 AND subject_claim_id = ANY($3::text[])`,
    [tenant, ATTRIBUTE_REVISION_RULE_NAME, [...new Set(edges.map((edge) => edge.subject.id))]],
  )
  const published = new Set(existing.rows.map((row) => JSON.stringify([row.subject_claim_id, row.object_claim_id])))
  let added = 0
  for (const { subject, object } of edges) {
    if (published.has(JSON.stringify([subject.id, object.id]))) continue
    // The timeline has no cycles, but the graph also holds `fact-revision` edges. An edge that would close a cycle is
    // skipped so that it does not roll back the whole distillation.
    if (await revisionPathExists(tx, tenant, object.id, subject.id)) {
      log.warn("claim_link.attribute_revision_cycle", { subject_claim_id: subject.id, object_claim_id: object.id })
      continue
    }
    await publishClaimLink(tx, tenant, {
      kind: "updates",
      subjectClaimId: subject.id,
      objectClaimId: object.id,
      rule: ATTRIBUTE_REVISION_RULE,
      evidence: {
        rule: ATTRIBUTE_REVISION_RULE, subjectClaimId: subject.id, objectClaimId: object.id, subject: subject.subject, predicate: subject.predicate,
        ...(partition === undefined ? {} : { spaceId: partition.spaceId, cell: partition.cell }),
      },
    })
    added += 1
  }
  return added
}

async function publishMissingEdges(tx: Transaction, tenant: string, names: readonly string[], partition?: AttributePartition): Promise<void> {
  await publishEdges(tx, tenant, edgesOf(await loadAttributeClaims(tx, tenant, names, partition), partition), partition)
}

/** The advisory lock key of a `/v2` cell, shared by distillation commits, governance relinks and the relink CLI. */
export function partitionLockKey(tenant: string, partition: AttributePartition): readonly string[] {
  return ["claims", "attribute-revision", tenant, partition.spaceId, partition.cell]
}

type RetractedEdge = { readonly predicate: string | null; readonly space_id: string | null; readonly cell: string | null }

/** Partitions and predicates to relink, keyed by the JSON of `[spaceId, cell]`. */
export type RetractedAttributeCells = Map<string, { readonly partition: AttributePartition; readonly names: Set<string> }>

/**
 * Retracts the attribute revision edges that touch the claims of these facts. `closedOnly` retracts only edges of
 * closed claims (reconciliation); before a physical delete the claims are still open and all edges are retracted.
 */
async function retractEdges(tx: Transaction, tenant: string, factIds: readonly string[], closedOnly: boolean): Promise<readonly RetractedEdge[]> {
  return (await tx.query<RetractedEdge>(
    `DELETE FROM claim_links l USING claims c
      WHERE l.tenant = $1 AND l.rule = $2 AND c.tenant = $1 AND c.source_fact_id = ANY($3::text[])
        ${closedOnly ? "AND c.recorded_to IS NOT NULL " : ""}AND c.id IN (l.subject_claim_id, l.object_claim_id)
      RETURNING l.evidence->>'predicate' AS predicate, l.evidence->>'spaceId' AS space_id, l.evidence->>'cell' AS cell`,
    [tenant, ATTRIBUTE_REVISION_RULE_NAME, [...factIds]],
  )).rows
}

/**
 * Retracts the `/v2` (partition) edges touching open claims of these facts whose fact is no longer in effect
 * (`TIMELINE_FACT_STATUSES`). Edges linked by tenant (the evaluation adapter) keep completed facts and are not touched.
 */
async function retractOffTimelineEdges(tx: Transaction, tenant: string, factIds: readonly string[]): Promise<readonly RetractedEdge[]> {
  return (await tx.query<RetractedEdge>(
    `DELETE FROM claim_links l USING claims c, facts f
      WHERE l.tenant = $1 AND l.rule = $2 AND l.evidence ? 'spaceId'
        AND c.tenant = $1 AND c.source_fact_id = ANY($3::text[]) AND c.id IN (l.subject_claim_id, l.object_claim_id)
        AND f.tenant = c.tenant AND f.id = c.source_fact_id AND NOT (f.status = ANY($4::text[]))
      RETURNING l.evidence->>'predicate' AS predicate, l.evidence->>'spaceId' AS space_id, l.evidence->>'cell' AS cell`,
    [tenant, ATTRIBUTE_REVISION_RULE_NAME, [...factIds], TIMELINE_FACT_STATUSES],
  )).rows
}

/**
 * Groups retracted edges by the partition recorded on them into predicates to relink. Edges without a partition (linked
 * by tenant under the evaluation adapter) are left out.
 */
function retractedByPartition(rows: readonly RetractedEdge[]): RetractedAttributeCells {
  const pending: RetractedAttributeCells = new Map()
  for (const row of rows) {
    if (row.predicate === null || row.space_id === null || row.cell === null) continue
    const partition = { spaceId: row.space_id, cell: row.cell }
    const key = JSON.stringify([partition.spaceId, partition.cell])
    const slot = pending.get(key) ?? { partition, names: new Set<string>() }
    slot.names.add(row.predicate)
    pending.set(key, slot)
  }
  return pending
}

async function writtenSingleNames(tx: Transaction, tenant: string, factIds: readonly string[]): Promise<readonly string[]> {
  const written = await tx.query<{ readonly name: string | null }>(
    `SELECT DISTINCT lower(predicate->>'name') AS name FROM claims
      WHERE tenant = $1 AND source_fact_id = ANY($2::text[]) AND typing = 'typed'
        AND recorded_to IS NULL AND predicate->>'cardinality' = 'single'`,
    [tenant, [...factIds]],
  )
  return written.rows.flatMap((row) => row.name ?? [])
}

/**
 * Reconciles attribute revisions after facts are stored or retired, in the same transaction as the fact write. Revision
 * edges are derived from live claims, so when a claim closes its edges are retracted: once the source of Berlin is
 * deleted, Paris must not stay superseded by an edge without provenance. This runs on the default path too and writes
 * nothing when no edge of this rule matches.
 *
 * `relink` takes three forms:
 * - `true` (only the `version_links` tier): serialized per tenant; relinks the single-valued predicates written by this
 *   batch and those of retracted edges across the tenant. Of two concurrent commits that each write one claim, only the
 *   one that takes the lock second sees the other.
 * - `AttributeCellRelink` (`/v2` conversation distillation): the same, scoped to and locked on one memory cell of one
 *   Space.
 * - `false`: the batch adds nothing to a timeline. Cells recorded on retracted edges are still relinked: after Berlin
 *   is deleted from Paris, Berlin, Rome, Rome must supersede Paris. The lock is tried without waiting; on failure the
 *   cell is left to its next distillation.
 */
export async function settleAttributeRevisions(
  engine: Engine,
  factIds: readonly string[],
  relink: boolean | AttributeCellRelink,
  options: { readonly briefWaitMs?: number } = {},
): Promise<void> {
  if (factIds.length === 0) return
  await engine.db.transaction(async (tx) => {
    const own = typeof relink === "object" ? relink : undefined
    let ownLocked = false
    if (relink === true) await acquireAdvisoryXactLock(tx, ["claims", "attribute-revision", engine.tenant])
    else if (own?.contended === "wait") {
      await acquireAdvisoryXactLock(tx, partitionLockKey(engine.tenant, own))
      ownLocked = true
    } else if (own?.contended === "brief") {
      ownLocked = await tryCellLockBriefly(tx, partitionLockKey(engine.tenant, own), options.briefWaitMs ?? BRIEF_CELL_LOCK_WAIT_MS)
      if (!ownLocked) log.warn("attribute_revision.cell_relink_deferred", { space_id: own.spaceId, cell: own.cell })
    } else if (own !== undefined) ownLocked = await tryAcquireAdvisoryXactLock(tx, partitionLockKey(engine.tenant, own))
    const retracted = await retractEdges(tx, engine.tenant, factIds, true)
    if (relink === true) {
      const names = [...new Set([...retracted.flatMap((row) => row.predicate ?? []), ...await writtenSingleNames(tx, engine.tenant, factIds)])]
      if (names.length > 0) await publishMissingEdges(tx, engine.tenant, names)
      return
    }
    // A fact that left the timeline in place (its status flipped from `active` to `completed` without a new claim:
    // the claim's content hash leaves out the status) takes its `/v2` edges with it; the cell is relinked below.
    const pending = retractedByPartition([...retracted, ...await retractOffTimelineEdges(tx, engine.tenant, factIds)])
    const ownKey = own === undefined ? undefined : JSON.stringify([own.spaceId, own.cell])
    if (own !== undefined && ownKey !== undefined && ownLocked) {
      const slot = pending.get(ownKey) ?? { partition: { spaceId: own.spaceId, cell: own.cell }, names: new Set<string>() }
      for (const name of await writtenSingleNames(tx, engine.tenant, factIds)) slot.names.add(name)
      pending.set(ownKey, slot)
    }
    await relinkCells(tx, engine.tenant, pending, ownLocked ? ownKey : undefined, own !== undefined && !ownLocked ? ownKey : undefined)
  })
}

/**
 * Relinks cell by cell. `held` is the cell whose lock the caller already holds; `contended` is the cell whose lock was
 * just tried and not obtained (it is left to the next distillation). Locks are taken in key order so that two
 * transactions retracting edges in two cells cannot wait on each other.
 */
async function relinkCells(tx: Transaction, tenant: string, pending: RetractedAttributeCells, held?: string, contended?: string): Promise<void> {
  for (const [key, { partition, names }] of [...pending].sort(([left], [right]) => left.localeCompare(right))) {
    if (names.size === 0 || key === contended) continue
    if (key !== held && !await tryAcquireAdvisoryXactLock(tx, partitionLockKey(tenant, partition))) continue
    await publishMissingEdges(tx, tenant, [...names], partition)
  }
}

/**
 * A physical delete of facts (forget) takes two steps around `DELETE FROM facts`. Deleting a claim cascades to its
 * edges, after which the cells to relink are unknown, so edges are retracted and their partitions recorded before the
 * delete, and `relinkRetractedAttributeCells` runs after it: after Berlin is forgotten from Paris, Berlin, Rome, Rome
 * must supersede Paris, or Paris becomes the current value again.
 */
export async function retractAttributeEdgesOf(tx: Transaction, tenant: string, factIds: readonly string[]): Promise<RetractedAttributeCells> {
  if (factIds.length === 0) return new Map()
  return retractedByPartition(await retractEdges(tx, tenant, factIds, false))
}

export async function relinkRetractedAttributeCells(tx: Transaction, tenant: string, cells: RetractedAttributeCells): Promise<void> {
  await relinkCells(tx, tenant, cells)
}

/**
 * Result of rebuilding one cell: counts only, no text. An edge is counted as a (new-value claim, old-value claim) pair.
 * `removed` is split by reason (`removed_completed + removed_lanes + removed_other`); edges the rebuild could not
 * re-evaluate are kept and counted apart (`kept_trashed`, `kept_unloaded`).
 */
export type AttributeCellRebuild = AttributePartition & {
  readonly before: number
  readonly after: number
  readonly removed: number
  readonly added: number
  /** An end is a fact no longer in effect (`completed`): the `TIMELINE_FACT_STATUSES` rule of 2026-12-02. */
  readonly removed_completed: number
  /** Both ends loaded, in different label lanes (`entries/label-lanes.ts`). */
  readonly removed_lanes: number
  /** Everything else: ordering, categories, mixed attributes, closed or ineligible claims. */
  readonly removed_other: number
  /** Kept: an end belongs to an Entry in the trash. It cannot be re-evaluated until the Entry is restored. */
  readonly kept_trashed: number
  /** Kept: an end is on the timeline but beyond the scan limit of its predicate. */
  readonly kept_unloaded: number
}

const CELL_EDGE_FILTER = "tenant = $1 AND rule = $2 AND evidence->>'spaceId' = $3 AND evidence->>'cell' = $4"

type CellEdge = { readonly id: string; readonly subject: string; readonly object: string; readonly predicate: string | null }

/** Where an end of an existing edge stands for a rebuild. */
type EndState = "loaded" | "trashed" | "unloaded" | "completed" | "ineligible"

type EndRow = {
  readonly id: string
  readonly on_timeline: boolean
  readonly completed: boolean
  readonly trashed: boolean
}

/**
 * Reads the ends of existing edges directly (no scan limit): whether each is on the `/v2` timeline of `partition` by
 * the same predicate as `loadAttributeClaims` (apart from the predicate name and the limit), off it because its fact
 * is completed, or in the trash.
 */
async function edgeEnds(tx: Transaction, tenant: string, partition: AttributePartition, claimIds: readonly string[]): Promise<ReadonlyMap<string, EndRow>> {
  if (claimIds.length === 0) return new Map()
  const rows = (await tx.query<EndRow>(
    `SELECT c.id,
            (c.typing = 'typed' AND c.recorded_to IS NULL AND c.polarity = 'positive' AND c.explicitness = 'explicit'
              AND c.modality = ANY($3::text[]) AND c.predicate->>'cardinality' = 'single' AND c.source_fact_id LIKE 'distill:%'
              AND e.id IS NOT NULL AND NOT e.deleted AND e.collection_id = $4
              AND (CASE WHEN e.memory_scope IS NULL OR e.memory_scope = 'project' THEN 'project' ELSE e.memory_scope END) = $5
              AND f.status = ANY($6::text[])) AS on_timeline,
            COALESCE(f.status = ANY($7::text[]) AND NOT (f.status = ANY($6::text[])), FALSE) AS completed,
            COALESCE(e.deleted, FALSE) AS trashed
       FROM claims c
       LEFT JOIN facts f ON f.tenant = c.tenant AND f.id = c.source_fact_id
       LEFT JOIN entries e ON e.tenant = c.tenant AND e.id = split_part(c.source_fact_id, ':', 2)
      WHERE c.tenant = $1 AND c.id = ANY($2::text[])`,
    [tenant, [...new Set(claimIds)], ASSERTED_CLAIM_MODALITIES, partition.spaceId, partition.cell, TIMELINE_FACT_STATUSES, ASSERTED_FACT_STATUSES],
  )).rows
  return new Map(rows.map((row) => [row.id, row]))
}

function endState(id: string, loaded: ReadonlyMap<string, AttributeClaim>, ends: ReadonlyMap<string, EndRow>): EndState {
  if (loaded.has(id)) return "loaded"
  const end = ends.get(id)
  if (end === undefined) return "ineligible"
  if (end.trashed) return "trashed"
  if (end.on_timeline) return "unloaded"
  return end.completed ? "completed" : "ineligible"
}

/**
 * Rebuilds one `/v2` cell with the current rules and returns what changed (`ops/attribute-relink-cli.ts`).
 *
 * Each predicate of the cell's edges is loaded on its own (each up to the scan limit), the edges the rules derive are
 * compared with the existing ones, and an existing edge is removed only when the rebuild re-evaluated both of its
 * ends: each was loaded, or read and found off the timeline (completed, closed, moved, no longer single). An edge with
 * an end in the trash, or an end on the timeline that the scan limit left out, is kept as it is: removing it would be
 * permanent, because a restore and later commits do not see it again.
 *
 * `apply: false` reads only: no lock, no write (the caller runs it in a read-only transaction). Cycle checks of new
 * edges run only on apply, so a dry run's `added` can exceed the applied one by the edges a cycle check would skip
 * (logged as `claim_link.attribute_revision_cycle`). `apply: true` waits for the cell's lock (the same lock as
 * distillation commits and governance relinks), so a rebuild does not interleave with a commit.
 */
export async function rebuildAttributeCell(
  tx: Transaction, tenant: string, partition: AttributePartition, options: { readonly apply: boolean },
): Promise<AttributeCellRebuild> {
  if (options.apply) await acquireAdvisoryXactLock(tx, partitionLockKey(tenant, partition))
  const existing = (await tx.query<CellEdge>(
    `SELECT id, subject_claim_id AS subject, object_claim_id AS object, evidence->>'predicate' AS predicate
       FROM claim_links WHERE ${CELL_EDGE_FILTER}`,
    [tenant, ATTRIBUTE_REVISION_RULE_NAME, partition.spaceId, partition.cell],
  )).rows
  const names = [...new Set(existing.flatMap((edge) => edge.predicate ?? []))].sort()
  const loaded = new Map<string, AttributeClaim>()
  for (const name of names) for (const claim of await loadAttributeClaims(tx, tenant, [name], partition)) loaded.set(claim.id, claim)
  const target = edgesOf([...loaded.values()], partition)
  const targetKeys = new Set(target.map((edge) => JSON.stringify([edge.subject.id, edge.object.id])))
  const ends = await edgeEnds(tx, tenant, partition, existing.flatMap((edge) => [edge.subject, edge.object]).filter((id) => !loaded.has(id)))
  const counts = { removed_completed: 0, removed_lanes: 0, removed_other: 0, kept_trashed: 0, kept_unloaded: 0 }
  const removed: string[] = []
  for (const edge of existing) {
    if (targetKeys.has(JSON.stringify([edge.subject, edge.object]))) continue
    const states = [endState(edge.subject, loaded, ends), endState(edge.object, loaded, ends)]
    if (states.includes("trashed")) { counts.kept_trashed += 1; continue }
    if (states.includes("unloaded")) { counts.kept_unloaded += 1; continue }
    removed.push(edge.id)
    const subject = loaded.get(edge.subject)
    const object = loaded.get(edge.object)
    if (states.includes("completed")) counts.removed_completed += 1
    else if (subject !== undefined && object !== undefined && subject.lane !== object.lane) counts.removed_lanes += 1
    else counts.removed_other += 1
  }
  const existingKeys = new Set(existing.map((edge) => JSON.stringify([edge.subject, edge.object])))
  let added = target.filter((edge) => !existingKeys.has(JSON.stringify([edge.subject.id, edge.object.id]))).length
  if (options.apply) {
    if (removed.length > 0) {
      await tx.query("DELETE FROM claim_links WHERE tenant = $1 AND rule = $2 AND id = ANY($3::text[])", [tenant, ATTRIBUTE_REVISION_RULE_NAME, removed])
    }
    added = await publishEdges(tx, tenant, target, partition)
  }
  return {
    ...partition, before: existing.length, after: existing.length - removed.length + added, removed: removed.length, added, ...counts,
  }
}

/** The `/v2` cells (Space and memory cell) that have attribute revision edges, in key order. */
export async function attributeRevisionCells(tx: Transaction, tenant: string, spaceId?: string): Promise<readonly AttributePartition[]> {
  return (await tx.query<{ readonly space_id: string; readonly cell: string }>(
    `SELECT DISTINCT evidence->>'spaceId' AS space_id, evidence->>'cell' AS cell FROM claim_links
      WHERE tenant = $1 AND rule = $2 AND evidence->>'spaceId' IS NOT NULL AND evidence->>'cell' IS NOT NULL
        ${spaceId === undefined ? "" : "AND evidence->>'spaceId' = $3"}
      ORDER BY 1, 2`,
    [tenant, ATTRIBUTE_REVISION_RULE_NAME, ...(spaceId === undefined ? [] : [spaceId])],
  )).rows.map((row) => ({ spaceId: row.space_id, cell: row.cell }))
}

/** Returns the claims among these that were replaced by an attribute revision. */
export async function attributeRevisedClaims(db: Db | Transaction, tenant: string, claimIds: readonly string[]): Promise<readonly string[]> {
  if (claimIds.length === 0) return []
  const result = await db.query<{ readonly object_claim_id: string }>(
    "SELECT DISTINCT object_claim_id FROM claim_links WHERE tenant = $1 AND rule = $2 AND object_claim_id = ANY($3::text[])",
    [tenant, ATTRIBUTE_REVISION_RULE_NAME, [...claimIds]],
  )
  return result.rows.map((row) => row.object_claim_id)
}

/**
 * Which fact replaced a fact with a new value, and since when (the timeline instant: `valid_from`, or the source time).
 */
export type AttributeSuccessor = {
  readonly factId: string
  readonly successorFactId: string
  /** UTC text with microseconds, in the format of `/v2/memories` times. Fixed width, so string order is time order. */
  readonly since: string
}

/**
 * Returns the facts among these that were replaced by an attribute revision, one row per edge. Only edges whose two
 * claims are both open count: an edge left on a closed claim is history. Visibility is not checked here; the caller
 * decides whether it may read the successor.
 */
export async function attributeSuccessorsOf(
  db: Db | Transaction, tenant: string, factIds: readonly string[], matchOn: "predecessor" | "successor" = "predecessor",
): Promise<readonly AttributeSuccessor[]> {
  if (factIds.length === 0) return []
  const since = `(COALESCE(newer.valid_from, (SELECT min(o.observed_at) FROM claim_evidence ce
               JOIN observations o ON o.id = ce.observation_id AND o.tenant = ce.tenant
              WHERE ce.claim_id = newer.id AND ce.tenant = newer.tenant)))`
  const result = await db.query<{ readonly fact_id: string; readonly successor_fact_id: string; readonly since: string | null }>(
    `SELECT older.source_fact_id AS fact_id, newer.source_fact_id AS successor_fact_id, ${utcTimestampText(since)} AS since
       FROM claim_links l
       JOIN claims older ON older.tenant = l.tenant AND older.id = l.object_claim_id
       JOIN claims newer ON newer.tenant = l.tenant AND newer.id = l.subject_claim_id
      WHERE l.tenant = $1 AND l.rule = $2 AND ${matchOn === "predecessor" ? "older" : "newer"}.source_fact_id = ANY($3::text[])
        AND older.recorded_to IS NULL AND newer.recorded_to IS NULL AND ${matchOn === "predecessor" ? "newer" : "older"}.source_fact_id IS NOT NULL`,
    [tenant, ATTRIBUTE_REVISION_RULE_NAME, [...factIds]],
  )
  return result.rows.flatMap((row) => row.since === null ? [] : [{ factId: row.fact_id, successorFactId: row.successor_fact_id, since: row.since }])
}

/**
 * The mirror of `attributeSuccessorsOf`: for each of these facts, the facts it replaced through an attribute
 * revision edge, with the moment the newer value took over. Visibility is the caller's to judge.
 */
export function attributePredecessorsOf(db: Db | Transaction, tenant: string, factIds: readonly string[]): Promise<readonly AttributeSuccessor[]> {
  return attributeSuccessorsOf(db, tenant, factIds, "successor")
}

/** One claim in a run of equal values. When its source fails authorization, the run is displayed from another claim. */
export type AttributeValueClaim = { readonly id: string; readonly label: string; readonly from: string }

export type AttributeValue = {
  readonly value: string
  readonly label: string
  readonly claimIds: readonly string[]
  readonly claims: readonly AttributeValueClaim[]
  readonly from: string
  /** When the next value starts; absent for the current value. */
  readonly to?: string
}

export type AttributeTimeline = {
  readonly subject: string
  readonly predicate: string
  readonly categories: readonly string[]
  /**
   * In time order, with consecutive claims of the same value merged into one run. The last run is the current value.
   */
  readonly values: readonly AttributeValue[]
}

function compressTimeline(timeline: readonly AttributeClaim[]): AttributeTimeline | undefined {
  const runs: { value: string; label: string; claims: AttributeValueClaim[]; from: number }[] = []
  for (const claim of timeline) {
    const member = { id: claim.id, label: claim.label, from: new Date(claim.time).toISOString() }
    const last = runs.at(-1)
    if (last?.value === claim.value) last.claims.push(member)
    else runs.push({ value: claim.value, label: claim.label, claims: [member], from: claim.time })
  }
  const [first] = timeline
  if (first === undefined || runs.length < 2) return undefined
  return {
    subject: first.subject,
    predicate: first.predicate,
    categories: [...new Set(timeline.map((claim) => claim.category).filter((category) => category !== ""))],
    values: runs.map((run, index) => {
      const next = runs[index + 1]
      return {
        value: run.value, label: run.label, claims: run.claims, claimIds: run.claims.map((claim) => claim.id), from: new Date(run.from).toISOString(),
        ...(next === undefined ? {} : { to: new Date(next.from).toISOString() }),
      }
    }),
  }
}

/** Loads the attribute timelines, among those that already have revision edges, that contain these claims. */
export async function loadAttributeTimelines(db: Db | Transaction, tenant: string, claimIds: readonly string[]): Promise<readonly AttributeTimeline[]> {
  if (claimIds.length === 0) return []
  const links = await db.query<{ readonly predicate: string | null }>(
    `SELECT DISTINCT evidence->>'predicate' AS predicate FROM claim_links
      WHERE tenant = $1 AND rule = $2 AND (subject_claim_id = ANY($3::text[]) OR object_claim_id = ANY($3::text[]))`,
    [tenant, ATTRIBUTE_REVISION_RULE_NAME, [...claimIds]],
  )
  const names = links.rows.flatMap((row) => row.predicate ?? [])
  if (names.length === 0) return []
  const seeds = new Set(claimIds)
  return groupByAttribute(await loadAttributeClaims(db, tenant, names))
    .filter((timeline) => timeline.some((claim) => seeds.has(claim.id)))
    .flatMap((timeline) => compressTimeline(timeline) ?? [])
}
