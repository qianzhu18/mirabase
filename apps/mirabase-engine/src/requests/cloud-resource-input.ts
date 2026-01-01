import { z } from "zod"

import { EngineError } from "../engine-error.js"
import { unknownQueryParameter } from "./unknown-query.js"
import { cloudInputString } from "./cloud-input-string.js"
import { ProcessingStatusSchema, type ProcessingStatus } from "../contracts/entry-contract.js"
import {
  MemoryCandidateStatusSchema,
  type MemoryCandidateStatus,
} from "../contracts/memory-candidate-contract.js"

const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 100

const CloudResourceIdSchema = cloudInputString(256, "trim", "nonempty").brand("CloudResourceId")
const CloudSourceTypeSchema = cloudInputString(128, "trim", "nonempty").brand("CloudSourceType")
const CloudListLimitSchema = z.coerce.number().refine(
  (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_LIST_LIMIT,
)

const LIST_QUERY_KEYS = {
  entries: [
    "limit",
    "cursor",
    "space_id",
    "processing_status",
    "source_type",
    "updated_since",
    "order",
    "include_deleted",
    "include_system",
  ],
  /** @deprecated Private runtime compatibility adapter; not registered on the public Service. */
  libraries: ["limit", "cursor"],
  "memory-candidates": ["limit", "cursor", "status"],
  publications: ["limit", "cursor"],
  sources: ["limit", "cursor"],
  spaces: ["limit", "cursor"],
} as const satisfies Readonly<Record<CloudListKind, readonly string[]>>

export type CloudResourceId = z.infer<typeof CloudResourceIdSchema>
export type CloudSourceType = z.infer<typeof CloudSourceTypeSchema>
export type CloudResourceIdField =
  | "account_id"
  | "alert_id"
  | "actor_id"
  | "branch"
  | "branch_id"
  | "grant_id"
  | "item_id"
  | "entity_id"
  | "invitation_id"
  | "key_id"
  | "log_id"
  | "pack_id"
  | "task_id"
  | "trace_id"
  | "upload_id"
  | "entry_id"
  | "version_id"
  | "version"
  | "library_id"
  | "source_id"
  | "job_id"
  | "candidate_id"
  | "memory_id"
  | "proposal_id"
  | "request_id"
  | "publication_id"
  | "fork_id"
  | "space_id"
  | "principal_id"
  | "transfer_spaces_to"
  | "folder_id"
  | "tag_id"
  | "list_id"
  | "row_id"
  | "highlight_id"
  | "snapshot"
  | "snapshot_id"
  | "webhook_id"
  | "dream_id"
  | "tenant_id"
  | "cursor"

export type CloudListKind = "entries" | "libraries" | "memory-candidates" | "publications" | "sources" | "spaces"

/**
 * Sort orders of the entry list.
 *
 * `id` is the default. Do not change it: cursors are keysets over it, and a different default would break existing
 * pagination.
 *
 * `updated_at` serves syncing clients that ask what changed since their last run.
 */
export const ENTRY_LIST_ORDERS = ["id", "updated_at"] as const
export type EntryListOrder = (typeof ENTRY_LIST_ORDERS)[number]

export type CloudListQuery = {
  readonly limit: number
  readonly cursor?: CloudResourceId
  readonly spaceId?: CloudResourceId
  readonly sourceType?: CloudSourceType
  readonly processingStatus?: ProcessingStatus
  readonly candidateStatus?: MemoryCandidateStatus
  /** Only entries changed after this time (`entries.updated_at`, ISO 8601). */
  readonly updatedSince?: string
  readonly order?: EntryListOrder
  /** Also lists tombstones. By default only live entries are listed. */
  readonly includeDeleted?: boolean
  readonly includeSystem?: boolean
}

type CloudQueryBag = Readonly<Record<string, readonly string[]>>

function validationError(message: string, field: string): never {
  throw new EngineError("validation_error", 422, message, field)
}

function queryValue(raw: CloudQueryBag, key: string): string | undefined {
  return raw[key]?.[0]
}

export function parseCloudResourceId(raw: string, field: CloudResourceIdField): CloudResourceId {
  const parsed = CloudResourceIdSchema.safeParse(raw)
  if (!parsed.success) {
    return validationError(`${field} must be between 1 and 256 characters`, field)
  }
  return parsed.data
}

export function parseCloudSourceType(raw: string): CloudSourceType {
  const parsed = CloudSourceTypeSchema.safeParse(raw)
  if (!parsed.success) {
    return validationError("source_type must be between 1 and 128 characters", "source_type")
  }
  return parsed.data
}

export function parseCloudListQuery(raw: CloudQueryBag, kind: CloudListKind): CloudListQuery {
  const allowed = LIST_QUERY_KEYS[kind]
  const unknown = Object.keys(raw).find((key) => !allowed.some((candidate) => candidate === key))
  if (unknown !== undefined) throw unknownQueryParameter(unknown, allowed)
  const repeated = Object.entries(raw).find(([, values]) => values.length !== 1)?.[0]
  if (repeated !== undefined) {
    return validationError("query parameter must be specified once", repeated)
  }

  const rawLimit = queryValue(raw, "limit")
  const parsedLimit = CloudListLimitSchema.safeParse(rawLimit ?? DEFAULT_LIST_LIMIT)
  if (!parsedLimit.success) {
    return validationError(
      `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`,
      "limit",
    )
  }

  const rawCursor = queryValue(raw, "cursor")
  const rawSpaceId = queryValue(raw, "space_id")
  const rawSourceType = queryValue(raw, "source_type")
  const rawProcessingStatus = queryValue(raw, "processing_status")
  const parsedProcessingStatus = rawProcessingStatus === undefined
    ? undefined
    : ProcessingStatusSchema.safeParse(rawProcessingStatus)
  if (parsedProcessingStatus !== undefined && !parsedProcessingStatus.success) {
    return validationError("unknown processing_status", "processing_status")
  }
  const rawUpdatedSince = queryValue(raw, "updated_since")
  // Invalid values are rejected, not ignored: ignoring a malformed timestamp would return everything, and a syncing
  // client would treat all of it as changed.
  if (rawUpdatedSince !== undefined && Number.isNaN(Date.parse(rawUpdatedSince))) {
    return validationError("updated_since must be an ISO 8601 timestamp", "updated_since")
  }
  const rawOrder = queryValue(raw, "order")
  const parsedOrder = rawOrder === undefined
    ? undefined
    : ENTRY_LIST_ORDERS.find((candidate) => candidate === rawOrder)
  if (rawOrder !== undefined && parsedOrder === undefined) {
    return validationError(`order must be one of ${ENTRY_LIST_ORDERS.join(" / ")}`, "order")
  }
  const rawIncludeSystem = queryValue(raw, "include_system")
  if (rawIncludeSystem !== undefined && rawIncludeSystem !== "true" && rawIncludeSystem !== "false") return validationError("include_system must be true or false", "include_system")
  const rawIncludeDeleted = queryValue(raw, "include_deleted")
  if (rawIncludeDeleted !== undefined && rawIncludeDeleted !== "true" && rawIncludeDeleted !== "false") {
    return validationError("include_deleted must be true or false", "include_deleted")
  }
  const rawCandidateStatus = queryValue(raw, "status")
  const parsedCandidateStatus = rawCandidateStatus === undefined
    ? undefined
    : MemoryCandidateStatusSchema.safeParse(rawCandidateStatus)
  if (parsedCandidateStatus !== undefined && !parsedCandidateStatus.success) {
    return validationError("unknown status", "status")
  }

  return {
    limit: parsedLimit.data,
    ...(rawIncludeSystem === undefined ? {} : { includeSystem: rawIncludeSystem === "true" }),
    ...(rawCursor === undefined ? {} : { cursor: parseCloudResourceId(rawCursor, "cursor") }),
    ...(rawSpaceId === undefined ? {} : { spaceId: parseCloudResourceId(rawSpaceId, "space_id") }),
    ...(rawSourceType === undefined ? {} : { sourceType: parseCloudSourceType(rawSourceType) }),
    ...(parsedProcessingStatus === undefined ? {} : { processingStatus: parsedProcessingStatus.data }),
    ...(parsedCandidateStatus === undefined ? {} : { candidateStatus: parsedCandidateStatus.data }),
    ...(rawUpdatedSince === undefined ? {} : { updatedSince: new Date(rawUpdatedSince).toISOString() }),
    ...(parsedOrder === undefined ? {} : { order: parsedOrder }),
    ...(rawIncludeDeleted === undefined ? {} : { includeDeleted: rawIncludeDeleted === "true" }),
  }
}
