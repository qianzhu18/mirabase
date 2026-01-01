import { LOCATOR_TYPES } from "@mirabase/evidence"
import { z } from "zod"
import { ReadAnchorSchema } from "../../contracts/read-anchor-contract.js"

import { CONTENT_MAX_CHARS } from "../../contract.js"
import { READ_DEFAULT_MAX_CHARS, READ_MAX_CHARS } from "../../contracts/read-window.js"
import { ACCOUNT_MEMORY_KINDS } from "../../memory-store/contract.js"

type JsonSchema = {
  readonly description?: string
  readonly type?: "array" | "boolean" | "integer" | "number" | "null" | "object" | "string"
  readonly const?: string
  readonly enum?: readonly string[]
  readonly format?: string
  readonly minimum?: number
  readonly maximum?: number
  readonly minLength?: number
  readonly maxLength?: number
  readonly minItems?: number
  readonly maxItems?: number
  readonly minProperties?: number
  readonly uniqueItems?: boolean
  readonly pattern?: string
  readonly default?: boolean | number | string
  readonly additionalProperties?: false
  readonly required?: readonly string[]
  readonly properties?: JsonSchemaProperties
  readonly items?: JsonSchema
  readonly oneOf?: readonly JsonSchema[]
  readonly anyOf?: readonly JsonSchema[]
}

type JsonSchemaProperties = { readonly [name: string]: JsonSchema }
type WriteReferenceSchemas = {
  readonly entry_id?: JsonSchema
  readonly base_version_id?: JsonSchema
  readonly reason?: JsonSchema
}
type TrimmedStringSchema = {
  readonly type: "string"
  readonly minLength: 1
  readonly maxLength?: number
  readonly pattern: string
}

const NON_BLANK_PATTERN = ".*\\S.*"
const SPACE_DESCRIPTION = trimmedString(4_096)

function trimmedString(maxLength?: number): TrimmedStringSchema {
  return {
    type: "string",
    minLength: 1,
    pattern: NON_BLANK_PATTERN,
    ...(maxLength === undefined ? {} : { maxLength }),
  }
}

const TRIMMED_NON_EMPTY_STRING = trimmedString()
const ID = trimmedString(256)
const SOURCE_TYPE = trimmedString(128)
const TITLE = trimmedString(512)
const SPACE_NAME = trimmedString(512)
const DISPLAY_NAME = trimmedString(256)
const CONTENT = {
  type: "string",
  minLength: 1,
  maxLength: CONTENT_MAX_CHARS,
} as const satisfies JsonSchema
const REQUEST_IDEMPOTENCY_KEY = trimmedString(512)
const REASON = trimmedString(4_096)
// The published schema describes the tolerated raw input: the server caps the raw length at maxLength, trims, and then
// requires 1 to 512 visible ASCII characters. The pattern must be the tolerant form to equal the set accepted at run
// time; `^[!-~]{1,512}$` would reject keys with surrounding whitespace that the server accepts.
const IDEMPOTENCY_KEY = {
  type: "string",
  minLength: 1,
  maxLength: 512,
  pattern: "^\\s*[!-~]+\\s*$",
} as const satisfies JsonSchema
const RETRIEVAL_LABEL = trimmedString(128)
const WRITE_REQUIRED = [
  "space_id",
  "operation",
  "tier",
  "source_type",
  "title",
  "content",
  "idempotency_key",
] as const
const WRITE_PROPERTIES = {
  sources: { type: "array", maxItems: 128, items: { type: "object", additionalProperties: false,
    required: ["entry_id", "version_id"], properties: { entry_id: { type: "string", minLength: 1, maxLength: 256 }, version_id: { type: "string", minLength: 1, maxLength: 256 } } } },
  space_id: { ...ID, description: "One of the Spaces this connection may use (see the server instructions)." },
  tier: { const: "knowledge" },
  source_type: { ...SOURCE_TYPE, description: "Kind of content, e.g. \"note\" for a note you write, \"web\", \"document\". \"user_note\" and \"document_attachment\" are reserved for the owner's app and cannot be written." },
  title: TITLE,
  content: { ...CONTENT, description: "Full text (Markdown). For append/replace/correct send the complete new text." },
  idempotency_key: { ...REQUEST_IDEMPOTENCY_KEY, description: "New key per new entry; resend the same key only to retry the identical call." },
} as const

// Source fields that create also accepts, matching the create branch of `CreateEntryRequestSchema` field by field, so
// that the advertised schema equals the accepted set.
const CREATE_SOURCE_PROPERTIES = {
  memory_kind: { type: "string", enum: ["preference", "decision", "progress"] },
  memory_scope: { type: "string", minLength: 1, maxLength: 262, pattern: "^(project|agent:.+)$" },
  duplicate_resolution: { oneOf: [
    { type: "object", additionalProperties: false, required: ["action"], properties: { action: { const: "keep_both" } } },
    { type: "object", additionalProperties: false, required: ["action", "entry_id", "base_version_id"], properties: { action: { const: "replace" }, entry_id: ID, base_version_id: ID } },
  ] },
  url: { ...trimmedString(2_048), description: "Source URL of the content, when it came from the web." },
  html: { type: "string", minLength: 1, maxLength: CONTENT_MAX_CHARS, description: "Captured page HTML; send together with url to let Mirabase extract the article." },
  external_id: { ...trimmedString(2_048), description: "Your stable id for this document (for provenance and upserts)." },
  upsert_by: { const: "external_id", description: "With external_id: rewrite the entry that already has this external_id in this Space instead of creating a duplicate." },
} as const satisfies JsonSchemaProperties

function writeVariant(
  operation: "create" | "append" | "replace" | "correct",
  references: WriteReferenceSchemas = {},
  requiredReferences: readonly string[] = [],
): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: [...WRITE_REQUIRED, ...requiredReferences],
    properties: {
      ...WRITE_PROPERTIES,
      operation: { const: operation },
      ...(operation === "create" ? CREATE_SOURCE_PROPERTIES : {}),
      ...references,
    },
  }
}

const SPACE_CREATE = {
  type: "object",
  additionalProperties: false,
  required: ["name"],
  properties: { name: SPACE_NAME, description: SPACE_DESCRIPTION },
} as const
const SPACE_UPDATE = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: {
    name: SPACE_NAME,
    description: { oneOf: [SPACE_DESCRIPTION, { type: "null" }] },
  },
} as const
const SPACE_LIFECYCLE = {
  type: "object",
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["mode", "destination_space_id", "expected_revision"],
      properties: {
        mode: { const: "relocate" },
        destination_space_id: ID,
        expected_revision: { type: "integer", minimum: 1 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["mode", "expected_revision"],
      properties: {
        mode: { const: "purge" },
        expected_revision: { type: "integer", minimum: 1 },
        allow_non_empty_purge: { type: "boolean" },
      },
    },
  ],
} as const
const SOURCE_MAPPING = {
  type: "object",
  additionalProperties: false,
  required: ["space_id"],
  properties: {
    space_id: ID,
  },
} as const
const SOURCE_MUTABLE_FIELDS = {
  display_name: DISPLAY_NAME,
  mapping: SOURCE_MAPPING,
} as const
const SOURCE_CREATE = {
  type: "object",
  additionalProperties: false,
  required: ["provider", "mapping"],
  properties: {
    provider: { type: "string", enum: ["notion", "google_drive", "slack", "crm", "ticket", "custom"] },
    ...SOURCE_MUTABLE_FIELDS,
  },
} as const
const SOURCE_UPDATE = {
  type: "object",
  additionalProperties: false,
  minProperties: 1,
  properties: { display_name: { oneOf: [DISPLAY_NAME, { type: "null" }] }, mapping: SOURCE_MAPPING },
} as const

function manageVariant(
  resourceType: "entry" | "space" | "source",
  action: "create" | "update" | "delete" | "lifecycle",
  payloadSchema?: JsonSchema,
): JsonSchema {
  const needsId = action !== "create"
  return {
    type: "object",
    additionalProperties: false,
    required: [
      "resource_type",
      "action",
      "idempotency_key",
      ...(needsId ? ["resource_id"] : []),
      ...(payloadSchema === undefined ? [] : ["payload"]),
    ],
    properties: {
      resource_type: { const: resourceType },
      action: { const: action },
      idempotency_key: IDEMPOTENCY_KEY,
      ...(needsId ? { resource_id: ID } : {}),
      ...(payloadSchema === undefined ? {} : { payload: payloadSchema }),
    },
  }
}

const CONTEXT_INPUT_PROPERTIES = {
      task: trimmedString(1_000),
      budget_tokens: { type: "integer", minimum: 500, maximum: 16_000, default: 4_000 },
      scope: { type: "object", additionalProperties: false, minProperties: 1, properties: {
        space_ids: { type: "array", minItems: 1, maxItems: 64, items: ID },
        folder_ids: { type: "array", minItems: 1, maxItems: 64, items: ID },
        entry_ids: { type: "array", minItems: 1, maxItems: 64, items: ID },
      } },
      as_of: { type: "string", format: "date-time" },
      pin_versions: { type: "array", minItems: 1, maxItems: 64, description: "One pin per entry; overrides as_of for that entry.", items: {
        type: "object", additionalProperties: false, required: ["entry_id", "version_id"], properties: { entry_id: ID, version_id: ID },
      } },
} as const satisfies JsonSchemaProperties
/**
 * The organize tools: list entries by time, read folders, tags and entry state, and apply reversible changes. They are
 * internal tools of the App gateway, which exposes them to external applications and calls them here. Space and entry
 * authorization is always decided on this side from the delegation (`delegation-policy.ts`).
 */
const TIMESTAMP = { type: "string", format: "date-time", minLength: 1, maxLength: 64 } as const satisfies JsonSchema
export const LIST_LIMIT_MAX = 50
export const LIST_LIMIT_DEFAULT = 20
const TAG_NAME = trimmedString(64)
const TAG_IDS = { type: "array", minItems: 1, maxItems: 20, items: ID } as const satisfies JsonSchema
const FOLDER_SELECTION = {
  entry_id: ID,
  entry_ids: { type: "array", minItems: 1, maxItems: 200, uniqueItems: true, items: ID },
} as const satisfies JsonSchemaProperties
const FOLDER_RETRY = { type: "string", minLength: 1, maxLength: 512, pattern: "^[!-~]+$" } as const

function organizeVariant(action: string, required: readonly string[], properties: JsonSchemaProperties): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    required: ["action", "space_id", ...required],
    properties: { action: { const: action }, space_id: ID, ...properties },
  }
}

export const CLOUD_MCP_TOOL_NAMES = [
  "mira.versions.list",
  "mira.versions.read",
  "mira.memory.propose",
  "mira.memory.recall",
  "mira.memory.remember",
  "mira.whoami",
  "mira.context",
  "mira.confirm_memory_candidate",
  "mira.import",
  "mira.import_status",
  "mira.entry_counts",
  "mira.list_recent",
  "mira.manage",
  "mira.memory_candidate",
  "mira.organization",
  "mira.organize",
  "mira.read",
  "mira.recall",
  "mira.upload",
  "mira.write",
] as const

export type CloudMcpToolName = (typeof CLOUD_MCP_TOOL_NAMES)[number]

const CLOUD_MCP_TOOL_NAME_SET: ReadonlySet<string> = new Set(CLOUD_MCP_TOOL_NAMES)

/** Narrow an untrusted MCP tool name before policy code inspects its action-safe input. */
export function isCloudMcpToolName(value: string): value is CloudMcpToolName {
  return CLOUD_MCP_TOOL_NAME_SET.has(value)
}

export const MCP_TOOL_SCHEMAS = {
  "mira.versions.list": { type: "object", additionalProperties: false, required: ["entry_id"], properties: {
    entry_id: ID, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: { type: "string", maxLength: 256 }, checkpoints_only: { type: "boolean" },
  } },
  "mira.versions.read": { type: "object", additionalProperties: false, required: ["entry_id", "version_id"], properties: {
    entry_id: ID, version_id: ID, max_chars: { type: "integer", minimum: 1, maximum: READ_MAX_CHARS },
    offset: { type: "integer", minimum: 0, maximum: CONTENT_MAX_CHARS },
  } },
  "mira.memory.propose": {
    type: "object", additionalProperties: false, required: ["entry_id", "base_version_id", "title", "content", "idempotency_key"],
    properties: { entry_id: ID, base_version_id: { type: "string", minLength: 1, maxLength: 256 },
      title: { type: "string", minLength: 1, maxLength: 512 }, description: { type: "string", maxLength: 10000 },
      content: { type: "string", minLength: 1, maxLength: 1000000 }, sources: WRITE_PROPERTIES.sources,
      idempotency_key: { type: "string", minLength: 1, maxLength: 512 } },
  },
  "mira.memory.remember": {
    type: "object", additionalProperties: false, required: ["space_id", "memory_kind", "content", "idempotency_key"],
    properties: { space_id: ID, memory_kind: { enum: ["preference", "decision", "progress"] }, title: TITLE,
      content: CONTENT, sources: WRITE_PROPERTIES.sources, idempotency_key: REQUEST_IDEMPOTENCY_KEY },
  },
  "mira.whoami": { type: "object", additionalProperties: false, properties: {} },
  "mira.context": { type: "object", additionalProperties: false, required: ["task"], properties: {
    ...CONTEXT_INPUT_PROPERTIES,
    include: { type: "array", minItems: 1, maxItems: 3, uniqueItems: true, items: { enum: ["passages", "memory", "agent_profile"] },
      description: "Default passages. memory includes own private and project memory; agent_profile includes this grant's profile." },
  } },
  "mira.memory.recall": { type: "object", additionalProperties: false, required: ["task"], properties: CONTEXT_INPUT_PROPERTIES },
  "mira.upload": {
    type: "object",
    oneOf: [
      {
        type: "object", additionalProperties: false,
        required: ["action", "operation", "space_id", "tier", "source_type", "file_name", "media_type", "content_length", "checksum_sha256", "idempotency_key"],
        properties: {
          action: { const: "initiate" }, operation: { const: "create" },
          space_id: ID, tier: { const: "knowledge" }, source_type: SOURCE_TYPE, title: TITLE,
          file_name: trimmedString(512), media_type: trimmedString(255),
          content_length: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          checksum_sha256: { type: "string", pattern: "^[A-Za-z0-9+/]{43}=$" },
          idempotency_key: REQUEST_IDEMPOTENCY_KEY,
        },
      },
      {
        type: "object", additionalProperties: false,
        required: ["action", "upload_id", "idempotency_key"],
        properties: {
          action: { const: "complete" }, upload_id: ID, idempotency_key: REQUEST_IDEMPOTENCY_KEY,
        },
      },
    ],
  },
  "mira.import": {
    oneOf: [
      {
        type: "object", additionalProperties: false,
        required: ["operation", "space_id", "urls", "idempotency_key"],
        properties: {
          operation: { const: "start" }, space_id: ID, idempotency_key: ID,
          urls: { type: "array", minItems: 1, maxItems: 1_000, items: {
            type: "string", minLength: 1, maxLength: 8_192, format: "uri",
            pattern: "^https?://[^\\s/?#@]+(?:[/?#][^\\s]*)?$",
          } },
        },
      },
      {
        type: "object", additionalProperties: false, required: ["operation", "space_id", "manifest_ref"],
        properties: { operation: { const: "start" }, space_id: ID,
          manifest_ref: { type: "string", minLength: 1, maxLength: 256, pattern: "^imf_[a-zA-Z0-9_-]+$" } },
      },
      {
        type: "object", additionalProperties: false, required: ["operation", "space_id", "task_id"],
        properties: { operation: { enum: ["cancel", "retry"] }, space_id: ID, task_id: ID },
      },
    ],
  },
  "mira.import_status": {
    oneOf: [
      {
        type: "object", additionalProperties: false, required: ["operation", "space_id", "task_id"],
        properties: { operation: { const: "status" }, space_id: ID, task_id: ID },
      },
      {
        type: "object", additionalProperties: false, required: ["operation", "space_id", "task_id"],
        properties: { operation: { const: "failures" }, space_id: ID, task_id: ID,
          cursor: { type: "integer", minimum: 0, maximum: 1_000 }, limit: { type: "integer", minimum: 1, maximum: 100 } },
      },
    ],
  },
  "mira.read": {
    type: "object",
    additionalProperties: false,
    required: ["entry_id"],
    properties: {
      anchor: { ...z.toJSONSchema(ReadAnchorSchema), description: "One of page, time_ms, cell with optional sheet, heading or Unicode offset; a context locator is also accepted unchanged. Implies content." } as JsonSchema,
      include: { type: "array", minItems: 1, maxItems: 2, uniqueItems: true, items: { type: "string", enum: ["versions", "notes"] } },
      versions_limit: { type: "integer", minimum: 1, maximum: 100, description: "Version list page size; default 20." },
      versions_cursor: { type: "string", maxLength: 256, description: "Continue versions using versions.next_cursor." },
      entry_id: { ...ID, description: "Cloud entry_id from a recall hit, note_of or Mirabase's Copy Reference action; never a local capture UUID. A plain mirabase://entry/ent_... link without query or fragment is also accepted." },
      version_id: { ...ID, description: "Read this immutable version instead of the current one (for exact citations)." },
      include_content: { type: "boolean", default: false, description: "Return the text. Long text comes in windows (see content_window)." },
      max_chars: { type: "integer", minimum: 1, maximum: READ_MAX_CHARS, default: READ_DEFAULT_MAX_CHARS, description: "Window size in Unicode characters." },
      offset: { type: "integer", minimum: 0, maximum: CONTENT_MAX_CHARS, default: 0, description: "Start of the window in Unicode characters: content_window.next_offset or an outline offset." },
      include_notes: { type: "boolean", default: false, description: "Also return the owner's notes and annotations on this entry." },
      sheet: { oneOf: [{ type: "string", maxLength: 255 }, { type: "integer", minimum: 0 }], description: "Table sheet name or zero-based workbook index." },
      range: { type: "string", maxLength: 32, description: "Inclusive A1 table range, e.g. A1:H200. Use only one of range, row, cell." },
      row: { type: "integer", minimum: 1, description: "Original one-based table row number." },
      cell: { type: "string", maxLength: 16, description: "Single table cell, e.g. B12." },
    },
  },
  "mira.recall": {
    type: "object",
    additionalProperties: false,
    required: ["query"],
    properties: {
      query: { ...TRIMMED_NON_EMPTY_STRING, maxLength: 4_000, description: "Natural-language question or keywords; Chinese, English or mixed." },
      scope: {
        type: "object",
        additionalProperties: false,
        required: ["space_ids"],
        description: "Omit to search every Space this connection may use.",
        properties: {
          space_ids: { type: "array", minItems: 1, maxItems: 64, items: ID },
          entry_ids: { type: "array", minItems: 1, maxItems: 500, items: ID,
            description: "Only these entries, intersected with space_ids. IDs are deduplicated; any missing or out-of-Space entry rejects the request." },
        },
      },
      filters: {
        type: "object",
        additionalProperties: false,
        properties: {
          source_types: { type: "array", minItems: 1, maxItems: 32, items: RETRIEVAL_LABEL, description: "e.g. [\"user_note\"] for the owner's notes only, [\"web\"], [\"document\"], [\"file\"]." },
          languages: { type: "array", minItems: 1, maxItems: 16, items: RETRIEVAL_LABEL, description: "Only content with a detected language matches; today that is audio transcripts, so other content is excluded." },
        },
      },
      top_k: { type: "integer", minimum: 1, maximum: 50, default: 8 },
      deadline_ms: { type: "integer", minimum: 1, maximum: 30_000, default: 5_000 },
      profile: { type: "string", enum: ["knowledge", "memory"], default: "knowledge", description: "Retrieval rules; keep the default for saved content." },
      memory_context: { type: "string", enum: ["prepare", "review"], description: "Include active commitments only when preparing or reviewing." },
      locator_types: {
        type: "array",
        minItems: 1,
        maxItems: LOCATOR_TYPES.length,
        items: { type: "string", enum: [...LOCATOR_TYPES] },
        description: "Locator shapes you can use; must include \"heading\". Default [\"heading\"].",
      },
    },
  },
  "mira.memory_candidate": {
    type: "object",
    additionalProperties: false,
    required: ["title", "content", "idempotency_key"],
    properties: {
      title: TITLE,
      content: CONTENT,
      source_reference: { ...TRIMMED_NON_EMPTY_STRING, maxLength: 2_048 },
      supporting_entry_ids: { type: "array", maxItems: 128, items: ID },
      account_memory: {
        type: "object", additionalProperties: false, required: ["kind"],
        description: "Propose to the owner's account plane, across Spaces. Requires a signed agent grant and supporting entries. Only the owner can activate it.",
        properties: {
          kind: { type: "string", enum: ACCOUNT_MEMORY_KINDS },
          value: { type: "object" },
          confidence: { type: "number", minimum: 0, maximum: 1 },
          valid_from: { type: "string", format: "date-time" },
          valid_to: { oneOf: [{ type: "string", format: "date-time" }, { type: "null" }] },
        },
      },
      idempotency_key: REQUEST_IDEMPOTENCY_KEY,
    },
  },
  "mira.confirm_memory_candidate": {
    type: "object",
    additionalProperties: false,
    required: ["candidate_id", "space_id", "idempotency_key"],
    properties: {
      candidate_id: ID,
      space_id: ID,
      governance_note: REASON,
      idempotency_key: REQUEST_IDEMPOTENCY_KEY,
    },
  },
  "mira.write": {
    type: "object",
    oneOf: [
      writeVariant("create"),
      writeVariant("append", { entry_id: ID, base_version_id: ID }, ["entry_id", "base_version_id"]),
      writeVariant("replace", { entry_id: ID, base_version_id: ID }, ["entry_id", "base_version_id"]),
      writeVariant(
        "correct",
        { entry_id: ID, base_version_id: ID, reason: REASON },
        ["entry_id", "base_version_id", "reason"],
      ),
      {
        type: "object", additionalProperties: false,
        required: ["operation", "space_id", "entry_id", "version_id", "base_version_id", "idempotency_key"],
        properties: { operation: { const: "revert" }, space_id: ID, entry_id: ID, version_id: ID,
          base_version_id: ID, idempotency_key: REQUEST_IDEMPOTENCY_KEY },
      },
    ],
  },
  "mira.entry_counts": {
    type: "object",
    additionalProperties: false,
    properties: {
      space_id: { ...ID, description: "Only this Space; omit for every Space this connection may use." },
    },
  },
  "mira.list_recent": {
    type: "object",
    additionalProperties: false,
    properties: {
      since: { ...TIMESTAMP, description: "Only entries saved at or after this time (ISO 8601)." },
      until: { ...TIMESTAMP, description: "Only entries saved before this time (ISO 8601)." },
      space_id: ID,
      source_types: { type: "array", minItems: 1, maxItems: 16, items: SOURCE_TYPE },
      read_later: { type: "boolean", default: false, description: "Only the read-later queue: unfinished, unarchived web and WeChat articles." },
      trashed: { type: "boolean", default: false, description: "Only entries in the trash, most recently trashed first." },
      limit: { type: "integer", minimum: 1, maximum: LIST_LIMIT_MAX, default: LIST_LIMIT_DEFAULT },
      cursor: { ...trimmedString(512), description: "next_cursor from the previous page; keep the other arguments unchanged." },
    },
  },
  "mira.organization": {
    type: "object",
    additionalProperties: false,
    properties: {
      space_id: ID,
      entry_ids: { type: "array", minItems: 1, maxItems: 100, items: ID },
      include_deleted: { type: "boolean", default: false },
      include_tags: { type: "boolean", default: true },
    },
  },
  "mira.organize": {
    type: "object",
    oneOf: [
      organizeVariant("create_folder", ["name", "idempotency_key"], { name: ID, parent_id: ID, idempotency_key: FOLDER_RETRY }),
      organizeVariant("rename_folder", ["folder_id", "name", "idempotency_key"], { folder_id: ID, name: ID, idempotency_key: FOLDER_RETRY }),
      {
        ...organizeVariant("move_to_folder", ["folder_id", "idempotency_key"], { ...FOLDER_SELECTION, folder_id: ID, idempotency_key: FOLDER_RETRY }),
        oneOf: [{ required: ["entry_id"] }, { required: ["entry_ids"] }],
      },
      {
        ...organizeVariant("remove_from_folder", ["idempotency_key"], { ...FOLDER_SELECTION, idempotency_key: FOLDER_RETRY }),
        oneOf: [{ required: ["entry_id"] }, { required: ["entry_ids"] }],
      },
      organizeVariant("create_tag", ["name"], { name: TAG_NAME }),
      organizeVariant("rename_tag", ["tag_id", "name"], { tag_id: ID, name: TAG_NAME }),
      organizeVariant("delete_tag", ["tag_id"], { tag_id: ID }),
      organizeVariant("change_tags", ["entry_id"], { entry_id: ID, add: TAG_IDS, remove: TAG_IDS }),
      organizeVariant("set_reading", ["entry_id"], {
        entry_id: ID,
        archived: { type: "boolean" },
        progress: { type: "number", minimum: 0, maximum: 1 },
      }),
    ],
  },
  "mira.manage": {
    type: "object",
    oneOf: [
      manageVariant("entry", "delete"),
      manageVariant("space", "create", SPACE_CREATE),
      manageVariant("space", "update", SPACE_UPDATE),
      manageVariant("space", "lifecycle", SPACE_LIFECYCLE),
      manageVariant("source", "create", SOURCE_CREATE),
      manageVariant("source", "update", SOURCE_UPDATE),
      manageVariant("source", "delete"),
    ],
  },
} as const satisfies { readonly [name in CloudMcpToolName]: JsonSchema }
