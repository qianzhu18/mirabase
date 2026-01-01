import type { Queryable, Transaction } from "@mirabase/database"

import { authorizeAccountMemory, lockAccountMemory } from "../../memory-store/store.js"
import { guardTenantLifecycleWrite } from "../../db/tenant-lifecycle-fence.js"
import type { Engine } from "../../engine.js"
import { EngineError } from "../../engine-error.js"
import { accountMemoryScope, type AccountMemoryContext } from "../../recall/account-memory-scope.js"
import { recordAccessEvent } from "../../access/access-events.js"
import { writeAttributionColumns } from "../../observability/provider-calls.js"
import type { AuthContext } from "../../access/auth/index.js"
import { TRACE_COUNTS_READABLE } from "../request-logs/trace-read.js"
import type { CloudRetrievalOutcome } from "./retrieval-service.js"

export type CloudRetrievalTraceMode = "retrieve" | "answer"

/**
 * Who ran the retrieval (migration 0140), as the four columns `key_id`, `client`, `client_name`, `client_version`. The
 * key is the credential that was authorized; the client is the one the request recorded (`noteRequestClient`), NULL with
 * the developer API off.
 */
function traceAttribution(auth: AuthContext): readonly (string | null)[] {
  return [auth.api_key?.key_id ?? null, ...writeAttributionColumns().slice(1)]
}

export type AccountMemoryTraceAuthority = {
  readonly auth: AuthContext
  readonly entryIds: readonly string[]
  readonly context?: AccountMemoryContext
}

/** Remove captured evidence when a later authority check revokes this attempt. */
export async function discardCloudRetrievalTrace(engine: Engine, traceId: string): Promise<void> {
  await engine.db.query("DELETE FROM recall_traces WHERE id = $1 AND tenant = $2", [traceId, engine.tenant])
}

/**
 * Share the memory writer's account lock. Metadata row locks also fence generic
 * source retirement, which uses NOWAIT before its existing deletion closure.
 * The trace is therefore committed before purge can sweep it, or rejected after
 * retirement; it cannot be inserted behind an already completed purge sweep.
 */
async function persistWithAccountMemoryAuthority(
  engine: Engine,
  traceId: string,
  authority: AccountMemoryTraceAuthority | undefined,
  write: (queryable: Queryable) => Promise<unknown>,
): Promise<void> {
  if (authority === undefined || authority.entryIds.length === 0) {
    await write(engine.db)
    return
  }
  try {
    await engine.db.transaction(async (tx: Transaction) => {
      await guardTenantLifecycleWrite(tx, authority.auth.tenant_id)
      await authorizeAccountMemory(tx, authority.auth, false)
      await lockAccountMemory(tx, authority.auth.tenant_id, authority.auth.principal_id)
      const scope = accountMemoryScope(authority.auth.tenant_id, authority.auth.principal_id, authority.context)
      const ids = [...new Set(authority.entryIds)]
      const params = [...scope.params]
      const idsParam = `$${params.push(ids)}::text[]`
      const current = await tx.query<{ readonly entry_id: string }>(
        `SELECT memory_item.entry_id FROM account_memory_items memory_item
         JOIN entries en ON en.id = memory_item.entry_id AND en.tenant = memory_item.tenant
         WHERE memory_item.principal_id = $2 AND memory_item.entry_id = ANY(${idsParam})
           AND ${scope.clauses.join(" AND ")}
         ORDER BY memory_item.id FOR SHARE OF memory_item`,
        params,
      )
      if (current.rows.length !== ids.length) {
        throw new EngineError("evidence_changed", 409, "Evidence changed before trace persistence.")
      }
      await write(tx)
    })
  } catch (error) {
    if (error instanceof EngineError && (error.code === "evidence_changed" || error.code === "forbidden")) {
      await discardCloudRetrievalTrace(engine, traceId)
    }
    throw error
  }
}

/**
 * Backfills the generated text when an answer finishes. The row must already exist (written by
 * `persistCloudRetrievalTrace`): it is written before the model is called so any model-stage error frame carrying a
 * trace_id can be looked up.
 */
export async function persistCloudAnswerText(
  engine: Engine,
  traceId: string,
  answer: string,
  authority?: AccountMemoryTraceAuthority,
): Promise<void> {
  await persistWithAccountMemoryAuthority(engine, traceId, authority, (queryable) => queryable.query(
    `UPDATE recall_traces SET answer = $2 WHERE id = $1`,
    [traceId, answer],
  ))
}

/**
 * `context_only` does no retrieval and has no retrieval metrics, but the trace row is still written first so frames
 * carrying a trace_id can be looked up. Neither the question nor the page text is stored (`question` is an empty
 * string, as for answer).
 */
export async function persistCloudPageOnlyTrace(
  engine: Engine,
  auth: AuthContext,
  traceId: string,
): Promise<void> {
  await engine.db.query(
    // `final_count` stays NULL: nothing was retrieved, so this is not a retrieval without results.
    `INSERT INTO recall_traces (id, tenant, principal_id, question, mode, answer, citations, retrieval,
                                key_id, client, client_name, client_version)
     VALUES ($1, $2, $3, '', 'answer', NULL, '[]'::jsonb, $4, $5, $6, $7, $8)`,
    [
      traceId,
      auth.tenant_id,
      auth.principal_id,
      JSON.stringify({ surface: "cloud", context_only: true, principal_id: auth.principal_id, final_count: 0 }),
      ...traceAttribution(auth),
    ],
  )
  await recordAccessEvent(engine.db, auth, {
    action: "retrieval.answer",
    resourceKind: "recall",
    resourceId: traceId,
  })
}

/**
 * Persists one context route call. `pack_id` is the row id and the feedback endpoint looks it up by it. The task is not
 * stored, as for answer: it is text for the model, and only the plan and usage are needed here. `citations` are
 * recorded per entry so a purge removes the row through `entry_id`.
 */
export async function persistContextTrace(
  engine: Engine,
  auth: AuthContext,
  input: {
    readonly traceId: string
    readonly citations: readonly { readonly entry_id: string; readonly version_id: string; readonly citation_id: string; readonly source: string }[]
    readonly retrieval: Readonly<Record<string, unknown>>
    /**
     * `/v2/retrieval/answer` also writes a `context` trace row so `pack_id` can receive feedback; it is audited as an
     * answer.
     */
    readonly action?: "retrieval.context" | "retrieval.answer"
  },
): Promise<void> {
  await engine.db.query(
    `INSERT INTO recall_traces (id, tenant, principal_id, question, mode, answer, citations, retrieval,
                                key_id, client, client_name, client_version, final_count)
     VALUES ($1, $2, $3, '', 'context', NULL, $4, $5, $6, $7, $8, $9, $10)`,
    [input.traceId, auth.tenant_id, auth.principal_id, JSON.stringify(input.citations),
      JSON.stringify({
        surface: "cloud", principal_id: auth.principal_id,
        // A pack built by a key with a metadata scope records that key: the feedback endpoint accepts only packs the
        // scoped key built itself (`context-feedback.ts`). Unscoped keys do not emit this field.
        ...(auth.api_key?.metadata_scope === undefined ? {} : { scoped_key_id: auth.api_key.key_id }),
        ...input.retrieval,
      }),
      ...traceAttribution(auth),
      // The number of sources the pack cites; 0 is a pack that found nothing.
      input.citations.length],
  )
  await recordAccessEvent(engine.db, auth, { action: input.action ?? "retrieval.context", resourceKind: "recall", resourceId: input.traceId })
}

/**
 * Stamps retrieval traces written by the developer API. `GET /v2/retrieval/traces/{id}` can read every `recall_traces`
 * row of the caller, including older rows whose `fts_count` and `fused_count` were counted before authorization and
 * include candidates outside the read root. Only stamped rows expose branch and fused counts (`trace-read.ts`).
 *
 * The stamp follows the developer API identity (`path_scoped`, set only by the `registerDeveloperRoutes` middleware).
 * Only search writes such rows there, and it counts only candidates that passed the authorization re-check (`runSearch`
 * passes `readableCounts`; `developer-api/retrieval-trace-stamp.test.ts` ties the stamp to readable counts). `/v1`
 * identities lack the flag and their traces are unchanged.
 */
export function traceCountsStamp(auth: AuthContext): { readonly counts?: typeof TRACE_COUNTS_READABLE } {
  return auth.path_scoped === true ? { counts: TRACE_COUNTS_READABLE } : {}
}

/**
 * A trace_id is returned only after its `recall_traces` row is written, so every id a user receives can be looked up.
 */
export async function persistCloudRetrievalTrace(
  engine: Engine,
  auth: AuthContext,
  outcome: CloudRetrievalOutcome,
  mode: CloudRetrievalTraceMode,
  answer?: string,
): Promise<void> {
  const metrics = outcome.metrics
  await persistWithAccountMemoryAuthority(engine, outcome.traceId,
    outcome.accountMemory === undefined ? undefined : { auth, ...outcome.accountMemory },
    (queryable) => queryable.query(
    `INSERT INTO recall_traces (id, tenant, principal_id, question, mode, answer, citations, retrieval,
                                key_id, client, client_name, client_version, final_count)
     VALUES ($1, $2, $8, $3, $4, $5, $6, $7, $9, $10, $11, $12, $13)`,
    [
      outcome.traceId,
      auth.tenant_id,
      // Answer does not persist the raw model prompt. The column is NOT NULL, so an empty string marks it as redacted.
      // Recall calls no model and keeps the query for retrieval diagnostics and export.
      mode === "answer" ? "" : outcome.query,
      mode,
      answer ?? null,
      JSON.stringify(
        outcome.results.map((evidence) => ({
          entry_id: evidence.entry_id,
          version_id: evidence.version_id,
          chunk_id: evidence.chunk_id,
        })),
      ),
      JSON.stringify({
        surface: "cloud",
        policy: outcome.policy,
        profile: outcome.policy.profile,
        semantic_projection: outcome.policy.semanticProjection,
        evidence_unit: outcome.policy.evidenceUnit,
        ...(outcome.evidenceLedger === undefined ? {} : {
          evidence_ledger: {
            ...outcome.evidenceLedger,
            // The source-backed ledger is auditable without persisting prompt text.
            intent: { ...outcome.evidenceLedger.intent, query: "" },
          },
        }),
        principal_id: auth.principal_id,
        vector_count: metrics.vectorCount,
        entry_vector_count: metrics.entryVectorCount,
        fts_count: metrics.ftsCount,
        fact_projection_count: metrics.factProjectionCount,
        episode_relation_projection_count: metrics.relationProjectionCount,
        fused_count: metrics.fusedCount,
        ranked_count: metrics.rankedCount,
        funnel: {
          candidates_per_branch: outcome.policy.candidatesPerBranch,
          rerank_pool: outcome.policy.rerankPool,
          top_k: metrics.topK,
          max_chunks_per_entry: outcome.policy.maxChunksPerEntry,
          ...metrics.selectionFunnel,
        },
        final_count: outcome.results.length,
        top_k: metrics.topK,
        library_count: metrics.libraryCount,
        source_types: metrics.sourceTypes,
        languages: metrics.languages,
        embedder: metrics.embedder,
        reranker: metrics.reranker,
        partial: outcome.partial,
        candidates_degraded: metrics.candidatesDegraded,
        rerank_skipped: metrics.rerankSkipped,
        rerank_applied: outcome.rerankApplied,
        deadline_ms: metrics.deadlineMs,
        duration_ms: metrics.durationMs,
        stages: metrics.stages,
        ...traceCountsStamp(auth),
      }),
      // `principal_id` is also a column (migration 0061) so it can be queried and indexed for audit. The copy inside
      // the `retrieval` JSON stays: export and diagnostics read it.
      auth.principal_id,
      ...traceAttribution(auth),
      // Also a column (migration 0140), so searches without results can be counted without reading the JSON.
      outcome.results.length,
    ],
  ))
  // The audit resource id is the trace_id, not each entry: per-entry events would write 50 audit rows for a retrieval
  // with top-k 50, and the trace's citations already record those entries.
  await recordAccessEvent(engine.db, auth, {
    action: mode === "answer" ? "retrieval.answer" : "retrieval.recall",
    resourceKind: "recall",
    resourceId: outcome.traceId,
  })
}
