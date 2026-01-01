import type { Queryable } from "@mirabase/database"

import { log } from "../observability/logger.js"
import type { AuthContext } from "../access/auth/index.js"
import { ANSWER_REPLAY_PREFIX as REPLAY_PREFIX, CLOUD_IDEMPOTENCY_TTL_SECONDS } from "../requests/idempotency.js"
import { entryVisibility, visibleVersionSql } from "../entries/entry-store.js"

/**
 * Replays answers retried with an `Idempotency-Key`. Within 24 hours the same retry key (`billableReadRetryKey` in
 * `request-charge.ts`) returns the first answer without retrieval or a model call, so model tokens and the per-request
 * fee are charged once. Replays are stored in `cloud_idempotency_ledger` under the `answer-retry:` prefix, which cannot
 * collide with write-command keys. Two concurrent retries may each compute an answer: no lock is held while waiting for
 * the model.
 *
 * A replay is served only if the caller may still see it. Spaces are resolved with current read access and must include
 * every Space recorded with the answer. Every cited entry must be readable, not in the trash and not superseded
 * (`superseded_by`), and the cited version must still be the current version. Every distilled fact used must still
 * exist and not be `deleted`. Otherwise the request is answered and charged anew.
 *
 * Purge, Space deletion, every memory write and the approval or undo of a dreaming run clear all replays of the tenant
 * (`forgetAnswerReplays` in `idempotency.ts`), so purged or corrected content is never replayed.
 */

export type AnswerReplayRefs = {
  /** Spaces resolved when the answer was produced. */
  readonly spaces: readonly string[]
  /** Cited entries and versions. */
  readonly versions: readonly { readonly entry_id: string; readonly version_id: string }[]
  /** Distilled facts (memories) used. */
  readonly facts: readonly string[]
}

type Stored = { readonly body: unknown; readonly refs: AnswerReplayRefs }

function stringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

function refsOf(value: unknown): AnswerReplayRefs | undefined {
  if (value === null || typeof value !== "object") return undefined
  const spaces = "spaces" in value ? value.spaces : undefined
  const facts = "facts" in value ? value.facts : undefined
  const versions = "versions" in value ? value.versions : undefined
  if (!stringList(spaces) || !stringList(facts) || !Array.isArray(versions)) return undefined
  const pairs: { readonly entry_id: string; readonly version_id: string }[] = []
  for (const item of versions) {
    if (item === null || typeof item !== "object") return undefined
    const entry = "entry_id" in item ? item.entry_id : undefined
    const version = "version_id" in item ? item.version_id : undefined
    if (typeof entry !== "string" || typeof version !== "string") return undefined
    pairs.push({ entry_id: entry, version_id: version })
  }
  return { spaces, facts, versions: pairs }
}

export async function readAnswerReplay(
  db: Queryable,
  auth: { readonly tenant_id: string; readonly principal_id: string },
  retryKey: string,
): Promise<Stored | undefined> {
  const row = (await db.query<{ readonly response_body: unknown }>(
    `SELECT response_body FROM cloud_idempotency_ledger
      WHERE tenant = $1 AND principal_id = $2 AND idempotency_key = $3 AND request_fingerprint = $4
        AND expires_at > clock_timestamp()`,
    [auth.tenant_id, auth.principal_id, `${REPLAY_PREFIX}${retryKey}`, retryKey],
  )).rows[0]
  const stored = row?.response_body
  if (stored === null || typeof stored !== "object" || !("body" in stored) || !("refs" in stored)) return undefined
  const refs = refsOf(stored.refs)
  return refs === undefined ? undefined : { body: stored.body, refs }
}

/**
 * Reports whether a replay may still be shown to the caller (see the file header). `spaces` are the Spaces resolved now
 * with current access.
 */
export async function answerReplayStillValid(
  db: Queryable,
  auth: AuthContext,
  refs: AnswerReplayRefs,
  spaces: readonly string[],
): Promise<boolean> {
  const now = new Set(spaces)
  if (!refs.spaces.every((space) => now.has(space))) return false
  if (refs.versions.length > 0) {
    const params: unknown[] = []
    const scope = entryVisibility(params, auth)
    const versions = params.push(refs.versions.map((ref) => ref.version_id))
    const entries = params.push(refs.versions.map((ref) => ref.entry_id))
    const within = params.push([...spaces])
    const clauses = [
      ...scope.where, "e.deleted = FALSE", "e.superseded_by IS NULL", `ver.id = ANY($${String(versions)}::text[])`, `e.id = ANY($${String(entries)}::text[])`,
      "e.current_version_id = ver.id", `e.collection_id = ANY($${String(within)}::text[])`, visibleVersionSql(params, auth),
    ]
    const found = (await db.query<{ readonly version_id: string; readonly entry_id: string }>(
      `SELECT ver.id AS version_id, e.id AS entry_id ${scope.from} JOIN versions AS ver ON ver.entry_id = e.id
        WHERE ${clauses.join(" AND ")}`,
      params,
    )).rows
    const live = new Set(found.map((row) => `${row.entry_id}\u0000${row.version_id}`))
    if (!refs.versions.every((ref) => live.has(`${ref.entry_id}\u0000${ref.version_id}`))) return false
  }
  const facts = [...new Set(refs.facts)]
  if (facts.length > 0) {
    const kept = (await db.query<{ readonly n: number }>(
      "SELECT count(*)::int AS n FROM facts WHERE tenant = $1 AND id = ANY($2::text[]) AND status <> 'deleted'",
      [auth.tenant_id, facts],
    )).rows[0]?.n ?? 0
    if (kept !== facts.length) return false
  }
  return true
}

export async function storeAnswerReplay(
  db: Queryable,
  auth: { readonly tenant_id: string; readonly principal_id: string },
  retryKey: string,
  body: unknown,
  refs: AnswerReplayRefs,
): Promise<void> {
  // A failed write only means this answer cannot be replayed; a finished answer must not become a 500. An existing key
  // (its replay was invalidated and the answer recomputed) is replaced.
  await db.query(
    `INSERT INTO cloud_idempotency_ledger (
       tenant, principal_id, idempotency_key, request_fingerprint, response_status, response_body, expires_at
     ) VALUES ($1, $2, $3, $4, 200, $5::jsonb, clock_timestamp() + make_interval(secs => $6::int))
     ON CONFLICT (tenant, principal_id, idempotency_key) DO UPDATE
       SET request_fingerprint = EXCLUDED.request_fingerprint, response_status = EXCLUDED.response_status,
           response_body = EXCLUDED.response_body, expires_at = EXCLUDED.expires_at, created_at = clock_timestamp()`,
    [auth.tenant_id, auth.principal_id, `${REPLAY_PREFIX}${retryKey}`, retryKey, JSON.stringify({ body, refs }), CLOUD_IDEMPOTENCY_TTL_SECONDS],
  ).catch((error: unknown) => { log.warn("answer_replay.store_failed", { tenant: auth.tenant_id }, error) })
}
