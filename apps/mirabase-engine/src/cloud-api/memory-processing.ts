import { z } from "zod"

import type { Queryable } from "@mirabase/database"

import type { Engine } from "../engine.js"
import { AGENT_CONVERSATION_SOURCE_TYPE } from "../entries/source-types.js"
import { isPendingVersionStatus } from "../fresh-text/buffer.js"
import { isFactExtractorConfigured } from "../adapters/llm.js"
import { autoDistillEnabled } from "../ingest/auto-distill-switch.js"
import { DEVELOPER_INGEST_SOURCE_TYPES, documentMemory } from "../ingest/stage-distill.js"
import { TENANT_ADMIN_ROLE } from "./api-key-service.js"
import { hasCapability } from "../access/auth/capabilities.js"
import type { AuthContext } from "../access/auth/model.js"
import { developerDocUrl, type Remediation } from "./developer-remediation.js"
import { authContentNarrowed } from "../access/space-access.js"

/**
 * Progress of memory distillation for a conversation batch (`conversation` in `POST /v2/spaces/{s}/ingest`).
 *
 * A processing job reaching `succeeded` means the index is built and the content is searchable. Distillation is queued
 * separately after publish and has usually not run yet, so callers need a state to wait on.
 *
 * - `pending`: the version is still processing, or distillation is queued, running or awaiting retry;
 * - `ready`: distillation settled; `count` is the number of facts written for this batch, including candidates and
 *   those the model marked historical (0 means nothing was distilled);
 * - `failed`: distillation exhausted its retries;
 * - `skipped`: this version will not be distilled.
 *
 * `reason` explains a `skipped` state. `pending` carries `distill_paused` only while distillation for the tenant is
 * paused for usage until `paused_until`. A reason with a next step also carries `remediation`, shaped like the same
 * field in the error envelope.
 *
 * Set for conversation batches and, on the developer API, for what is distilled as document memory (`documentMemory`
 * in `ingest/stage-distill.ts`): files when files are distilled, and texts and web pages written through `ingest`
 *. Their distillation no longer depends on attribution, so the state says whether the memories follow the
 * latest version. Other entries (written memories, entries written with the developer API off) have none: they are not distilled, or their
 * distillation depends on attribution and the write made no promise of memories.
 */
export const MEMORY_PROCESSING_REASONS = [
  "memory_excluded",
  "distill_disabled",
  "model_not_configured",
  "distill_paused",
  "processing_failed",
  "nothing_to_distill",
  "distill_unavailable",
] as const

export type MemoryProcessingReason = (typeof MEMORY_PROCESSING_REASONS)[number]

/**
 * Maps a reason to a next action. `action` uses the same stable vocabulary as `remediation.action` in errors, so
 * callers can branch on it. Reasons with nothing to do are omitted.
 */
const MEMORY_REMEDIATION_ACTIONS: Readonly<Partial<Record<MemoryProcessingReason, string>>> = {
  // Clearing the flag starts distillation: `PATCH /v2/entries/{id}` with `memory_exclude: false`.
  memory_excluded: "clear_memory_exclude",
  // This deployment does not distill (switch off or no distillation model). The caller can write memories directly with
  // `POST /v2/memories`.
  distill_disabled: "write_memories_directly",
  model_not_configured: "write_memories_directly",
  // Usage limit reached; distillation resumes by itself in the next period.
  distill_paused: "review_usage",
  // The reason shown to callers who cannot see deployment and account state (`forAudience`); they can likewise write
  // memories directly.
  distill_unavailable: "write_memories_directly",
}

/**
 * Reasons that reveal deployment configuration or account usage, shown only to callers who can manage the tenant. In a
 * multi-tenant product built on Mirabase the key of an end user can read processing state; `distill_paused` would
 * reveal that the developer reached a usage limit, and `model_not_configured` and `distill_disabled` reveal how the
 * deployment is configured.
 *
 * What other callers see must be indistinguishable: both deployment reasons for `skipped` become `distill_unavailable`,
 * and a paused `pending` loses its reason so it is identical to an ordinary `pending`. The state itself is unchanged.
 *
 * The same check (`seesDeploymentState`) guards every output that reveals a skip, a pause or deployment configuration:
 * - distillation state `memory` (this function): the conversation batch receipt of `POST /v2/spaces/{s}/ingest`, `GET
 *   /v2/entries/{id}/processing` and `GET /v2/jobs/{id}` for processing jobs;
 * - `d4.skipped` in dream reports (`dreamForAudience` in `dreaming/report.ts`): `GET /v2/memory/dreams`, `GET
 *   /v2/memory/dreams/{id}` and `POST /v2/memory/dreams/{id}/undo`, including idempotent replays;
 * - `d4_available` in Space memory settings (`memory-settings-command.ts`): `GET` and `PATCH
 *   /v2/spaces/{s}/memory/settings`;
 * - the developer `/mcp` tools, which forward to these `/v2` routes.
 *
 * The processing failure `not_configured` (image or audio recognition not connected) is not hidden: it tells callers
 * why their own content was not indexed and that reprocessing will work once it is fixed.
 */
const ADMIN_ONLY_REASONS: Readonly<Partial<Record<MemoryProcessingReason, MemoryProcessingReason | "none">>> = {
  distill_disabled: "distill_unavailable",
  model_not_configured: "distill_unavailable",
  distill_paused: "none",
}

/**
 * Whether the caller may see deployment and account state: `tenant_admin` or `knowledge:manage`, with a credential not
 * narrowed to a Space or tags.
 */
export function seesDeploymentState(auth: AuthContext): boolean {
  return !authContentNarrowed(auth) && (auth.roles.includes(TENANT_ADMIN_ROLE) || hasCapability(auth, "knowledge:manage"))
}

/**
 * Replaces or removes reasons that reveal deployment and account state, according to what the caller may see (see
 * `ADMIN_ONLY_REASONS`).
 */
export function forAudience(memory: MemoryProcessing, auth: AuthContext): MemoryProcessing {
  const generic = memory.reason === undefined || seesDeploymentState(auth) ? undefined : ADMIN_ONLY_REASONS[memory.reason]
  if (generic === undefined) return memory
  if (generic === "none") return { state: memory.state, ...(memory.count === undefined ? {} : { count: memory.count }) }
  return withReason(memory.state, generic)
}

export type MemoryProcessing = {
  readonly state: "pending" | "ready" | "skipped" | "failed"
  readonly count?: number
  readonly reason?: MemoryProcessingReason
  readonly remediation?: Remediation
}

/**
 * Shape of the copy in the write receipt. Idempotent replay parses stored receipts with it, so it must match the type
 * above.
 */
export const MemoryProcessingSchema = z.object({
  state: z.enum(["pending", "ready", "skipped", "failed"]),
  count: z.number().int().nonnegative().optional(),
  reason: z.enum(MEMORY_PROCESSING_REASONS).optional(),
  remediation: z.object({ action: z.string(), doc_url: z.string() }).strict().optional(),
}).strict()

/**
 * Whether this deployment can distill right now: the switch and the distillation model. Read once per request, with the
 * same check as `stage-distill.ts` uses before queueing.
 */
export type DistillAvailability = {
  readonly enabled: boolean
  readonly configured: boolean
  /** Files written through `/v2` are distilled as document memory and report a memory state too. */
  readonly files?: boolean
  /** Texts and web pages written through `/v2` `ingest` are distilled as document memory and report a memory state too. */
  readonly ingested?: boolean
}

export function distillAvailability(engine: Pick<Engine, "env" | "distiller">): DistillAvailability {
  const enabled = autoDistillEnabled(engine.env)
  const configured = isFactExtractorConfigured(engine.distiller)
  // Files report a memory state only where they are distilled: a deployment without the switch or a model promised no
  // file memories, and its file receipts stay as they were (not `skipped`, not `degraded`).
  const files = enabled && configured && documentMemory(engine.env, { source_type: FILE_SOURCE_TYPE })
  const ingested = enabled && configured && documentMemory(engine.env, { source_type: "note" })
  return { enabled, configured, ...(files ? { files: true } : {}), ...(ingested ? { ingested: true } : {}) }
}

/** The source types of texts and web pages written through `/v2` `ingest` (`DEVELOPER_INGEST_SOURCE_TYPES`). */
const INGESTED_SOURCE_TYPES = [...DEVELOPER_INGEST_SOURCE_TYPES]

/** `FILE_SOURCE_TYPE` of `cloud-api/file-write.ts`, the source type of files written by path. */
const FILE_SOURCE_TYPE = "file"

/** The entries that report a memory state: conversation batches, and files when they are document memory. */
function reportsMemorySql(availability: DistillAvailability, sourceTypeParam: string): string {
  const conversation = `(e.source_type = ${sourceTypeParam} AND EXISTS (SELECT 1 FROM captures AS cap
      WHERE cap.version_id = v.id AND cap.provenance ? 'conversationReview'))`
  const parts = [
    conversation,
    ...(availability.files === true ? [`e.source_type = '${FILE_SOURCE_TYPE}'`] : []),
    // Written memories are texts too (`memory_kind` set, `memory_exclude` on): they are not distilled and report none.
    ...(availability.ingested === true
      ? [`(e.source_type IN (${INGESTED_SOURCE_TYPES.map((type) => `'${type}'`).join(", ")}) AND e.memory_kind IS NULL)`]
      : []),
  ]
  return parts.length === 1 ? conversation : `(${parts.join(" OR ")})`
}

/** Whether entries of this source type report a memory state (`readMemoryProcessings` reads only those). */
export function reportsMemoryState(availability: DistillAvailability, sourceType: string): boolean {
  return sourceType === AGENT_CONVERSATION_SOURCE_TYPE || (availability.files === true && sourceType === FILE_SOURCE_TYPE)
    || (availability.ingested === true && DEVELOPER_INGEST_SOURCE_TYPES.has(sourceType))
}

function withReason(state: MemoryProcessing["state"], reason: MemoryProcessingReason): MemoryProcessing {
  const action = MEMORY_REMEDIATION_ACTIONS[reason]
  return { state, reason, ...(action === undefined ? {} : { remediation: { action, doc_url: developerDocUrl() } }) }
}

/**
 * The reason distillation will not happen, decided by deployment and entry alone without looking at versions or jobs.
 * Write receipts and polled state share it.
 */
function blockedReason(availability: DistillAvailability, memoryExclude: boolean): MemoryProcessingReason | undefined {
  if (memoryExclude) return "memory_excluded"
  if (!availability.enabled) return "distill_disabled"
  if (!availability.configured) return "model_not_configured"
  return undefined
}

/**
 * The `memory` field of a write receipt. At write time it can only say that distillation will happen (`pending`) or why
 * it will not; later progress is in the processing state or the job. The caller reads `paused` inside the write
 * transaction (`tenantDistillPaused`).
 */
export function receiptMemoryProcessing(
  availability: DistillAvailability,
  input: { readonly memoryExclude: boolean; readonly paused: boolean },
): MemoryProcessing {
  const blocked = blockedReason(availability, input.memoryExclude)
  if (blocked !== undefined) return withReason("skipped", blocked)
  return input.paused ? withReason("pending", "distill_paused") : { state: "pending" }
}

type Row = {
  readonly version_status: string
  readonly memory_exclude: boolean
  readonly distilled: boolean
  readonly fact_count: number | null
  readonly distill_active: boolean
  readonly distill_last: string | null
  readonly paused: boolean
}

/**
 * Reads several versions in one statement, with the same logic as `readMemoryProcessing` (both use
 * `memoryProcessingOf`). Version ids and entry ids are passed as pairs. The caller has already checked that the
 * versions are visible.
 */
export async function readMemoryProcessings(
  queryable: Queryable,
  availability: DistillAvailability,
  input: { readonly tenant: string; readonly items: readonly { readonly entryId: string; readonly versionId: string }[] },
): Promise<ReadonlyMap<string, MemoryProcessing>> {
  if (input.items.length === 0) return new Map()
  const result = await queryable.query<Row & { readonly version_id: string }>(
    `/* write-status */ SELECT v.id AS version_id,
            v.status AS version_status,
            e.memory_exclude,
            ledger.entry_id IS NOT NULL AS distilled,
            cardinality(ledger.fact_ids) AS fact_count,
            EXISTS (SELECT 1 FROM jobs AS j
                     WHERE j.tenant = e.tenant AND j.entry_id = e.id AND j.stage = 'distill'
                       AND j.status IN ('queued', 'running')) AS distill_active,
            (SELECT j.status FROM jobs AS j
              WHERE j.tenant = e.tenant AND j.entry_id = e.id AND j.stage = 'distill'
              ORDER BY j.updated_at DESC, j.id DESC LIMIT 1) AS distill_last,
            EXISTS (SELECT 1 FROM tenant_distill_settings AS pause
                     WHERE pause.tenant = e.tenant AND pause.paused_until > now()) AS paused
       FROM unnest($2::text[], $3::text[]) AS item(entry_id, version_id)
       JOIN entries AS e ON e.tenant = $1 AND e.id = item.entry_id
       JOIN versions AS v ON v.id = item.version_id AND v.entry_id = e.id
       LEFT JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
      WHERE ${reportsMemorySql(availability, "$4")}`,
    [input.tenant, input.items.map((item) => item.entryId), input.items.map((item) => item.versionId), AGENT_CONVERSATION_SOURCE_TYPE],
  )
  return new Map(result.rows.map((row) => [row.version_id, memoryProcessingOf(row, availability)]))
}

/** The caller has already checked that the entry is visible to the requester. Reads state only, never text. */
export async function readMemoryProcessing(
  queryable: Queryable,
  availability: DistillAvailability,
  input: { readonly tenant: string; readonly entryId: string; readonly versionId: string },
): Promise<MemoryProcessing | undefined> {
  const result = await queryable.query<Row>(
    `SELECT v.status AS version_status,
            e.memory_exclude,
            ledger.entry_id IS NOT NULL AS distilled,
            cardinality(ledger.fact_ids) AS fact_count,
            EXISTS (SELECT 1 FROM jobs AS j
                     WHERE j.tenant = e.tenant AND j.entry_id = e.id AND j.stage = 'distill'
                       AND j.status IN ('queued', 'running')) AS distill_active,
            (SELECT j.status FROM jobs AS j
              WHERE j.tenant = e.tenant AND j.entry_id = e.id AND j.stage = 'distill'
              ORDER BY j.updated_at DESC, j.id DESC LIMIT 1) AS distill_last,
            EXISTS (SELECT 1 FROM tenant_distill_settings AS pause
                     WHERE pause.tenant = e.tenant AND pause.paused_until > now()) AS paused
       FROM entries AS e
       JOIN versions AS v ON v.id = $3 AND v.entry_id = e.id
       LEFT JOIN entry_distillations AS ledger ON ledger.tenant = e.tenant AND ledger.entry_id = e.id
      WHERE e.tenant = $1 AND e.id = $2 AND ${reportsMemorySql(availability, "$4")}`,
    [input.tenant, input.entryId, input.versionId, AGENT_CONVERSATION_SOURCE_TYPE],
  )
  const row = result.rows[0]
  return row === undefined ? undefined : memoryProcessingOf(row, availability)
}

function memoryProcessingOf(row: Row, availability: DistillAvailability): MemoryProcessing {
  // The entry is excluded from distillation, and earlier facts are already retired (`applyMemoryExclude`), so no memory
  // will appear.
  if (row.memory_exclude) return withReason("skipped", "memory_excluded")
  const settled = !isPendingVersionStatus(row.version_status) && !row.distill_active
  // A finished distillation is reported as `ready` even if the deployment has since disabled distillation or removed
  // the model: the memories still exist and `GET /v2/memories` returns them.
  if (settled && row.distilled) return { state: "ready", count: row.fact_count ?? 0 }
  // The deployment does not distill, so no memory will appear; do not make the caller wait for version processing.
  const blocked = blockedReason(availability, false)
  if (blocked !== undefined) return withReason("skipped", blocked)
  if (!settled) return row.paused ? withReason("pending", "distill_paused") : { state: "pending" }
  if (row.distill_last === "failed" || row.distill_last === "dead") return { state: "failed" }
  if (row.version_status === "failed" || row.version_status === "discarded") return withReason("skipped", "processing_failed")
  if (row.version_status === "no_recallable_content") return withReason("skipped", "nothing_to_distill")
  // Distillation ran without a result: the skip rules judged it not worth a model call, or at that moment distillation
  // was off, the model was missing or the entry was deleted. The cause is not stored and guessing from the current
  // switches could be wrong, so `reason` is omitted.
  return { state: "skipped" }
}
