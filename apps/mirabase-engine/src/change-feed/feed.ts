import { createHash, createHmac, randomBytes } from "node:crypto"

import type { Db, Queryable, Transaction } from "@mirabase/database"

import { developerApiEnabled, processingEventsEnabled } from "../developer-api/config.js"
import type { EntryRow } from "../entries/entry-state.js"
import { pathCanBeLinked } from "../paths/eligibility.js"
import { notifyChangesCommitted } from "./committed.js"
import { createChangeWaiterHub, type ChangeWaiterHub } from "./waiters.js"

/**
 * Write side of the per-Space change feed.
 *
 * Write sites only call `recordChange`, which buffers what happened in the transaction. `appendChangeEvents` does the
 * actual write: the port wraps `Db.transaction` and runs it after the callback and before COMMIT, so the append is
 * always the last step of the transaction by construction. A rollback discards the buffer.
 *
 * When the switch is off the port does not wrap, the handle is not in `openTransactions`, and `recordChange` does
 * nothing and adds no statement. Write sites do not fetch the port from `engine`, because some paths have only the
 * transaction handle; whether the handle is registered is the switch.
 *
 * Lock order: every transaction that gets here already holds `FOR UPDATE` on the Space row, taken by the
 * `space_transition_write_fence` trigger (migration 0053) for transactions that change `entries` and by
 * `openPathWriter` for path-only ones. The row lock on heads and the `FOR KEY SHARE` of the foreign key therefore come
 * after the Space lock, so purge, job rollback and `/v2` writes cannot form a cycle.
 */
export type ChangeOp = "create" | "update" | "move" | "delete" | "restore" | ProcessingOp

/** The content operations. `GET .../changes` without `ops` and the default webhook subscription deliver only these. */
export const CONTENT_CHANGE_OPS = ["create", "update", "move", "delete", "restore"] as const

/**
 * Processing events (`MIRABASE_DEVELOPER_PROCESSING_EVENTS`, off by default) report milestones of a version's
 * processing, not content changes. `searchable` is written in the publish transaction. `processed` is written in the
 * transaction that ends the version's last follow-up job, or in the publish transaction after `searchable` when there
 * is none. `processing_failed` is written in the transaction where the main chain gives up and the version becomes
 * failed or discarded. A version without searchable content gets only `processed` with `detail.state = "no_content"`.
 */
export const PROCESSING_OPS = ["searchable", "processed", "processing_failed"] as const
export type ProcessingOp = (typeof PROCESSING_OPS)[number]

/**
 * Facts carried by a processing event (`space_change_events.detail`, migration 0135): ids, states and counts only,
 * never text.
 */
export type ProcessingDetail = {
  readonly state: "searchable" | "processed" | "no_content" | "failed" | "discarded"
  readonly degraded?: boolean
  readonly memory_count?: number
  readonly error_code?: string
}

export type ChangeDraft = {
  readonly entryId: string
  readonly op: ChangeOp
  /** Defaults to the entry's latest version at commit. */
  readonly versionId?: string
  /** Only for a move across Spaces: the same entry is recorded once in each Space. */
  readonly spaceId?: string
  readonly detail?: ProcessingDetail
}

export type ChangeEvent = {
  readonly tenant: string
  readonly spaceId: string
  readonly entryId: string
  readonly op: ChangeOp
  readonly path: string | null
  readonly versionId: string | null
  readonly actorPrincipalId: string | null
  /**
   * Ancestors of the node after this event (before it, for `delete`), used to rewrite and filter the change feed by
   * read root. Null for an entry without a path. Node ids, not user text.
   */
  readonly ancestorIds?: readonly string[] | null
  /** Only for `move`: the ancestors before the move. */
  readonly priorAncestorIds?: readonly string[] | null
  readonly detail?: ProcessingDetail
}

type OpenTransaction = {
  readonly drafts: ChangeDraft[]
  /** Paths recorded before their nodes are removed; they cannot be joined at commit. */
  readonly retiredPaths: Map<string, string>
  readonly retiredAncestors: Map<string, readonly string[]>
  /**
   * Ancestors before a move. If a file moves several times in one transaction the first value is kept: the caller sees
   * the difference across the transaction.
   */
  readonly priorAncestors: Map<string, readonly string[]>
  /**
   * Entries with a version that reached a terminal state in this transaction. `Prefer: wait` waiters are woken for
   * them; no event is written.
   */
  readonly settled: Set<string>
  /**
   * Whether processing events are on (`MIRABASE_DEVELOPER_PROCESSING_EVENTS=on`). When off, the map below stays empty.
   */
  readonly processing: boolean
  /**
   * Versions (version to entry) whose publish or follow-up job ended in this transaction. Checked before commit to
   * decide whether to write `processed`.
   */
  readonly finishedSteps: Map<string, string>
  actor: string | undefined
}

const openTransactions = new WeakMap<object, OpenTransaction>()

export function recordChange(tx: Transaction, draft: ChangeDraft): void {
  openTransactions.get(tx)?.drafts.push(draft)
}

/**
 * Savepoints inside a transaction: on a rollback to a savepoint the events recorded since must be dropped too, or the
 * commit would write events for rolled-back writes. Take `changeMark` before `SAVEPOINT` and call `rewindChanges` after
 * `ROLLBACK TO SAVEPOINT`.
 */
export function changeMark(tx: Transaction): number | undefined {
  return openTransactions.get(tx)?.drafts.length
}

export function rewindChanges(tx: Transaction, mark: number | undefined): void {
  const open = openTransactions.get(tx)
  if (open !== undefined && mark !== undefined) open.drafts.splice(mark)
}

/**
 * Records that a version of this entry reached a terminal state (published, no recallable content, failed, discarded,
 * canceled). Derived state is not a change, so no event is written; this only wakes `Prefer: wait` waiters, which would
 * otherwise wait for the 5-second recheck. Returns whether the handle is registered, that is, whether the switch is on.
 */
export function recordVersionSettled(tx: Transaction, entryId: string): boolean {
  const open = openTransactions.get(tx)
  open?.settled.add(entryId)
  return open !== undefined
}

/**
 * Records a processing event (`searchable`, `processing_failed`, or `processed` for a version without searchable
 * content). Does nothing when the switch is off or the handle is not registered.
 */
export function recordProcessingEvent(
  tx: Transaction,
  input: { readonly entryId: string; readonly versionId: string; readonly op: ProcessingOp; readonly detail: ProcessingDetail },
): void {
  const open = openTransactions.get(tx)
  if (open?.processing !== true) return
  open.drafts.push({ entryId: input.entryId, op: input.op, versionId: input.versionId, detail: input.detail })
}

/** Stages whose end triggers the check for `processed`. Snapshot, projection and deletion do not count. */
const PROCESSED_STAGES: ReadonlySet<string> = new Set(["publish", "relate", "classify", "summarize", "distill", "cue"])

/**
 * Notes that this transaction ended a job (done, failed for good, dead, canceled, capability not configured, parked).
 * For publish and follow-up stages, the version is checked for `processed` before commit.
 */
export function noteProcessingStepFinished(tx: Transaction, input: { readonly entryId: string; readonly versionId: string; readonly stage: string }): void {
  const open = openTransactions.get(tx)
  if (open?.processing !== true || !PROCESSED_STAGES.has(input.stage)) return
  open.finishedSteps.set(input.versionId, input.entryId)
}

type ProcessedFacts = {
  readonly status: string
  readonly busy: boolean
  readonly parked: boolean
  readonly failed: boolean
  readonly memory_count: number | null
}

// Follow-up jobs of the version: any queued or running job that is not parked means it is not done (a subset of the
// `jobs_active_stage_uq` predicate). Parked and failed jobs do not block `processed`; they make it `degraded`. A memory's
// cue job (`stage-cue.ts`) is waited for but never degrades: the memory works without generated cues, and the version
// status (`cloud-api/write-status.ts`) treats it the same way.
const PROCESSED_FACTS_SQL = `
SELECT v.status,
       EXISTS (SELECT 1 FROM jobs AS j WHERE j.version_id = v.id AND j.status IN ('queued', 'running') AND NOT j.parked
                 AND j.stage IN ('relate', 'classify', 'summarize', 'distill', 'cue')) AS busy,
       EXISTS (SELECT 1 FROM jobs AS j WHERE j.version_id = v.id AND j.status IN ('queued', 'running') AND j.parked
                 AND j.stage IN ('relate', 'classify', 'summarize', 'distill')) AS parked,
       EXISTS (SELECT 1 FROM jobs AS j WHERE j.version_id = v.id AND j.status IN ('failed', 'dead')
                 AND (j.status = 'failed' OR j.dead_reason IS NOT NULL)
                 AND j.stage IN ('relate', 'classify', 'summarize', 'distill')) AS failed,
       (SELECT cardinality(d.fact_ids) FROM entry_distillations AS d WHERE d.tenant = e.tenant AND d.entry_id = e.id) AS memory_count
  FROM versions AS v JOIN entries AS e ON e.id = v.entry_id
 WHERE v.id = $1`

/**
 * Decides whether the versions that ended a job are fully processed. When two follow-up jobs end concurrently, each
 * transaction sees the other as still running and neither would write. A transaction-level advisory lock per version
 * makes the later one wait and see the earlier commit. Locks are taken in version id order so several versions in one
 * transaction cannot deadlock. The lock is taken before the events are appended, so the heads row lock comes after it.
 */
async function processedDrafts(tx: Transaction, open: OpenTransaction): Promise<void> {
  for (const [versionId, entryId] of [...open.finishedSteps.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`mirabase.processed:${versionId}`])
    const facts = (await tx.query<ProcessedFacts>(PROCESSED_FACTS_SQL, [versionId])).rows[0]
    if (facts === undefined || facts.status !== "published" || facts.busy) continue
    open.drafts.push({
      entryId, op: "processed", versionId,
      detail: {
        state: "processed", degraded: facts.parked || facts.failed,
        ...(facts.memory_count === null ? {} : { memory_count: facts.memory_count }),
      },
    })
  }
}

/**
 * Attributes the events of this transaction to a principal. Authoritative write entry points call it once; background
 * jobs do not, so their events have no principal.
 */
export function attributeChanges(tx: Transaction, principalId: string): void {
  const open = openTransactions.get(tx)
  if (open !== undefined) open.actor = principalId
}

/**
 * Records the path of a node about to be deleted, which cannot be looked up at commit, together with its ancestors for
 * read root checks.
 */
export function rememberRetiredPath(tx: Transaction, entryId: string, path: string, ancestorIds?: readonly string[]): void {
  const open = openTransactions.get(tx)
  open?.retiredPaths.set(entryId, path)
  if (ancestorIds !== undefined) open?.retiredAncestors.set(entryId, ancestorIds)
}

export function rememberPriorAncestors(tx: Transaction, entryId: string, ancestorIds: readonly string[]): void {
  const open = openTransactions.get(tx)
  if (open !== undefined && !open.priorAncestors.has(entryId)) open.priorAncestors.set(entryId, ancestorIds)
}

export const SPACE_CHANGE_CHANNEL = "mirabase_space_change"

export type ChangeFeed = {
  readonly enabled: boolean
  readonly processingEvents: boolean
  readonly instrument: (db: Db) => Db
  readonly topic: (tenant: string, spaceId: string) => string
  readonly waiters: ChangeWaiterHub
}

type EntryFacts = {
  readonly id: string
  readonly tenant: string
  readonly collection_id: string | null
  readonly tier: EntryRow["tier"]
  readonly memory_scope: string | null
  readonly source_type: string
  readonly latest_version_id: string | null
  readonly node_space_id: string | null
  readonly node_ancestor_ids: readonly string[] | null
  readonly path: string | null
}

// Paths and ancestor names are read in the same statement and reflect the state just before commit, so a `create`
// recorded before `linkFile` still gets its path.
const ENTRY_FACTS_SQL = `
  SELECT e.id, e.tenant, e.collection_id, e.tier, e.memory_scope, e.source_type, e.latest_version_id,
         n.space_id AS node_space_id, n.ancestor_ids AS node_ancestor_ids,
         CASE WHEN n.id IS NULL THEN NULL ELSE '/' || array_to_string(ARRAY(
           SELECT ancestor.name
             FROM unnest(n.ancestor_ids) WITH ORDINALITY AS step(id, position)
             JOIN path_nodes AS ancestor ON ancestor.tenant = n.tenant AND ancestor.id = step.id
            ORDER BY step.position
         ) || n.name, '/') END AS path
    FROM entries AS e
    LEFT JOIN path_nodes AS n ON n.entry_id = e.id
   WHERE e.id = ANY($1::text[])`

async function resolveEvents(tx: Transaction, open: OpenTransaction): Promise<readonly ChangeEvent[]> {
  const ids = [...new Set(open.drafts.map((draft) => draft.entryId))]
  const facts = new Map((await tx.query<EntryFacts>(ENTRY_FACTS_SQL, [ids])).rows.map((row) => [row.id, row]))
  return open.drafts.flatMap((draft): readonly ChangeEvent[] => {
    const entry = facts.get(draft.entryId)
    if (entry === undefined || !pathCanBeLinked(entry)) return []
    const spaceId = draft.spaceId ?? entry.collection_id
    if (spaceId === null) return []
    const live = entry.node_space_id === spaceId
    const livePath = live ? entry.path : null
    return [{
      tenant: entry.tenant,
      spaceId,
      entryId: draft.entryId,
      op: draft.op,
      path: livePath ?? open.retiredPaths.get(draft.entryId) ?? null,
      versionId: draft.versionId ?? entry.latest_version_id,
      actorPrincipalId: open.actor ?? null,
      ancestorIds: (live ? entry.node_ancestor_ids : null) ?? open.retiredAncestors.get(draft.entryId) ?? null,
      priorAncestorIds: draft.op === "move" ? open.priorAncestors.get(draft.entryId) ?? null : null,
      ...(draft.detail === undefined ? {} : { detail: draft.detail }),
    }]
  })
}

function bySpace(events: readonly ChangeEvent[]): readonly (readonly ChangeEvent[])[] {
  const groups = new Map<string, ChangeEvent[]>()
  for (const event of events) {
    const key = JSON.stringify([event.tenant, event.spaceId])
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [event])
    else group.push(event)
  }
  // A transaction that spans several Spaces locks the heads rows in a fixed order.
  return [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, group]) => group)
}

/**
 * The row lock behind `seq + n` is held until commit, so sequence order equals commit order and a rollback leaves no
 * gap. Do not replace it with a global sequence plus xmin: a transaction that takes its number first can commit later,
 * and a reader that has passed it would lose the event for good.
 *
 * One statement does three things: heads, events and the notification. PostgreSQL delivers the notification only at
 * COMMIT.
 */
export async function appendChangeEvents(
  tx: Transaction,
  events: readonly ChangeEvent[],
  topic: ChangeFeed["topic"],
): Promise<readonly string[]> {
  const topics: string[] = []
  for (const group of bySpace(events)) {
    const first = group[0]
    if (first === undefined) continue
    const digest = topic(first.tenant, first.spaceId)
    topics.push(digest)
    if (group.some((event) => event.detail !== undefined)) {
      await appendWithDetail(tx, group, digest)
      continue
    }
    await tx.query(
      `WITH head AS (
         INSERT INTO space_change_heads (tenant, space_id, seq) VALUES ($1, $2, $3)
         ON CONFLICT (tenant, space_id) DO UPDATE SET seq = space_change_heads.seq + EXCLUDED.seq
         RETURNING seq
       ), written AS (
         INSERT INTO space_change_events
           (tenant, space_id, seq, entry_id, op, path, version_id, actor_principal_id, created_at, ancestor_ids, prior_ancestor_ids)
         SELECT $1::text, $2::text, head.seq - $3::bigint + item.position, item.entry_id, item.op, item.path,
                item.version_id, $9::text, clock_timestamp(),
                CASE WHEN item.ancestors IS NULL THEN NULL
                     ELSE ARRAY(SELECT jsonb_array_elements_text(item.ancestors::jsonb)) END,
                CASE WHEN item.prior IS NULL THEN NULL
                     ELSE ARRAY(SELECT jsonb_array_elements_text(item.prior::jsonb)) END
           FROM head, unnest($4::text[], $5::text[], $6::text[], $7::text[], $11::text[], $12::text[])
             WITH ORDINALITY AS item(entry_id, op, path, version_id, ancestors, prior, position)
       )
       SELECT pg_notify($10, $8) FROM head`,
      [
        first.tenant, first.spaceId, group.length,
        group.map((event) => event.entryId),
        group.map((event) => event.op),
        group.map((event) => event.path),
        group.map((event) => event.versionId),
        digest,
        first.actorPrincipalId,
        SPACE_CHANGE_CHANNEL,
        // Ancestor lists differ in length and do not fit a two-dimensional array, so they are passed as JSON text and
        // expanded in SQL.
        group.map((event) => ancestorsJson(event.ancestorIds)),
        group.map((event) => ancestorsJson(event.priorAncestorIds)),
      ],
    )
  }
  return topics
}

async function appendWithDetail(tx: Transaction, group: readonly ChangeEvent[], digest: string): Promise<void> {
  const first = group[0]
  if (first === undefined) return
  await tx.query(
    `WITH head AS (
       INSERT INTO space_change_heads (tenant, space_id, seq) VALUES ($1, $2, $3)
       ON CONFLICT (tenant, space_id) DO UPDATE SET seq = space_change_heads.seq + EXCLUDED.seq
       RETURNING seq
     ), written AS (
       INSERT INTO space_change_events
         (tenant, space_id, seq, entry_id, op, path, version_id, actor_principal_id, created_at, ancestor_ids, prior_ancestor_ids, detail)
       SELECT $1::text, $2::text, head.seq - $3::bigint + item.position, item.entry_id, item.op, item.path,
              item.version_id, $9::text, clock_timestamp(),
              CASE WHEN item.ancestors IS NULL THEN NULL
                   ELSE ARRAY(SELECT jsonb_array_elements_text(item.ancestors::jsonb)) END,
              CASE WHEN item.prior IS NULL THEN NULL
                   ELSE ARRAY(SELECT jsonb_array_elements_text(item.prior::jsonb)) END,
              item.detail::jsonb
         FROM head, unnest($4::text[], $5::text[], $6::text[], $7::text[], $11::text[], $12::text[], $13::text[])
           WITH ORDINALITY AS item(entry_id, op, path, version_id, ancestors, prior, detail, position)
     )
     SELECT pg_notify($10, $8) FROM head`,
    [
      first.tenant, first.spaceId, group.length,
      group.map((event) => event.entryId),
      group.map((event) => event.op),
      group.map((event) => event.path),
      group.map((event) => event.versionId),
      digest,
      first.actorPrincipalId,
      SPACE_CHANGE_CHANNEL,
      group.map((event) => ancestorsJson(event.ancestorIds)),
      group.map((event) => ancestorsJson(event.priorAncestorIds)),
      group.map((event) => (event.detail === undefined ? null : JSON.stringify(event.detail))),
    ],
  )
}

function ancestorsJson(ids: readonly string[] | null | undefined): string | null {
  return ids === null || ids === undefined ? null : JSON.stringify(ids)
}

/**
 * Notification only, no sequence, so heads is not touched. The topic is the Space digest, so long-polling callers are
 * woken too and find nothing new.
 */
async function notifySettled(tx: Transaction, entryIds: ReadonlySet<string>, topic: ChangeFeed["topic"]): Promise<readonly string[]> {
  const spaces = await tx.query<{ readonly tenant: string; readonly collection_id: string }>(
    "SELECT DISTINCT tenant, collection_id FROM entries WHERE id = ANY($1::text[]) AND collection_id IS NOT NULL",
    [[...entryIds]],
  )
  const digests = spaces.rows.map((row) => topic(row.tenant, row.collection_id))
  if (digests.length > 0) {
    await tx.query("SELECT pg_notify($1, item.digest) FROM unnest($2::text[]) AS item(digest)", [SPACE_CHANGE_CHANNEL, digests])
  }
  return digests
}

/** A purge step. Events cannot be deleted, which would leave a gap, but the path is user text and must not remain. */
export async function eraseChangePathsOfEntry(tx: Queryable, tenantId: string, entryId: string): Promise<void> {
  await tx.query(
    "UPDATE space_change_events SET path = NULL WHERE tenant = $1 AND entry_id = $2 AND path IS NOT NULL",
    [tenantId, entryId],
  )
}

function instrumentDb(db: Db, topic: ChangeFeed["topic"], waiters: ChangeWaiterHub, processing: boolean): Db {
  return {
    query: (sql, params) => db.query(sql, params),
    exec: (sql) => db.exec(sql),
    close: () => db.close(),
    transaction: async (callback) => {
      let published: readonly string[] = []
      let appendedEvents = false
      const result = await db.transaction(async (tx) => {
        const open: OpenTransaction = {
          drafts: [], retiredPaths: new Map(), retiredAncestors: new Map(), priorAncestors: new Map(), settled: new Set(),
          processing, finishedSteps: new Map(), actor: undefined,
        }
        openTransactions.set(tx, open)
        const outcome = await callback(tx)
        if (open.finishedSteps.size > 0) await processedDrafts(tx, open)
        // Runs before the append: appending events must stay the last step of the transaction.
        const settled = open.settled.size > 0 ? await notifySettled(tx, open.settled, topic) : []
        const appended = open.drafts.length > 0 ? await appendChangeEvents(tx, await resolveEvents(tx, open), topic) : []
        published = [...settled, ...appended]
        appendedEvents = appended.length > 0
        return outcome
      })
      // Wakes in-process waiters after commit. Other processes rely on NOTIFY.
      for (const digest of published) waiters.publish(digest)
      if (appendedEvents) notifyChangesCommitted()
      return result
    },
  }
}

/**
 * `MIRABASE_API_KEY` is required when the switch is on (`resolveDeveloperApiConfig`) and is the same on all replicas,
 * so it is the HMAC root. It stays in this closure and never enters `engine.env`. During rotation digests differ
 * between replicas and the Hub falls back to the 5-second recheck: slower, not wrong. It can be missing only in test
 * setups that bypass `resolveCloudRuntime`, which get a random in-process value.
 */
function topicSigner(env: Readonly<Record<string, string | undefined>>): ChangeFeed["topic"] {
  const secret = env["MIRABASE_API_KEY"]?.trim() || randomBytes(32).toString("hex")
  return (tenant, spaceId) => createHmac("sha256", secret)
    .update(JSON.stringify(["mirabase.space-change/1", tenant, spaceId]), "utf8")
    .digest("hex")
}

function disabledTopic(tenant: string, spaceId: string): string {
  return createHash("sha256").update(JSON.stringify([tenant, spaceId]), "utf8").digest("hex")
}

export function createChangeFeed(env: Readonly<Record<string, string | undefined>>): ChangeFeed {
  const enabled = developerApiEnabled(env)
  const processingEvents = processingEventsEnabled(env)
  const topic = enabled ? topicSigner(env) : disabledTopic
  const waiters = createChangeWaiterHub()
  return {
    enabled,
    processingEvents,
    instrument: enabled ? (db) => instrumentDb(db, topic, waiters, processingEvents) : (db) => db,
    topic,
    waiters,
  }
}
