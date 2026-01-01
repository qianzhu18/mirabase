import { z } from "zod"
import { EvidenceLocatorSchema } from "@mirabase/evidence"
import { cloudInputString } from "../requests/cloud-input-string.js"

const Id = cloudInputString(256, "trim", "nonempty")
const Ids = z.array(Id).min(1).max(64)
export const ContextRequestSchema = z.object({
  task: cloudInputString(1_000, "trim", "nonempty"),
  budget_tokens: z.number().int().min(500).max(16_000).optional(),
  scope: z.object({ space_ids: Ids.optional(), folder_ids: Ids.optional(), entry_ids: Ids.optional() }).strict()
    .refine((scope) => Object.keys(scope).length > 0, { message: "scope must narrow the request" }).optional(),
  include: z.array(z.enum(["passages", "memory", "agent_profile"])).min(1).max(3)
    .refine((values) => new Set(values).size === values.length, { message: "include members must be unique" }).optional(),
  as_of: z.iso.datetime({ offset: true }).optional(),
  pin_versions: z.array(z.object({ entry_id: Id, version_id: Id }).strict()).min(1).max(64)
    .refine((pins) => new Set(pins.map((pin) => pin.entry_id)).size === pins.length, { message: "pin each entry only once" }).optional(),
}).strict()
export type ContextRequest = z.infer<typeof ContextRequestSchema>

export const ContextFlagSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("stale") }).strict(),
  z.object({ type: z.literal("superseded") }).strict(),
  z.object({ type: z.literal("conflict"), citation_id: z.string().regex(/^c[1-9][0-9]*$/u) }).strict(),
  z.object({ type: z.literal("agent_written"), grant_id: Id }).strict(),
])
export type ContextFlag = z.infer<typeof ContextFlagSchema>
/**
 * Other entries in the same Space, readable by the caller, whose current content is byte-for-byte identical to this one
 * (`recall/entry-duplicates.ts`).
 */
/** Every item carries one (several passages of one file in a pack each carry one), so only the first few are listed. */
export const MAX_DUPLICATE_OF = 3
export const DuplicateFlagSchema = z.object({ type: z.literal("duplicate"), duplicate_of: z.array(Id).min(1).max(MAX_DUPLICATE_OF) }).strict()
/**
 * Flags of a developer API context pack: the four `/v1` flags plus `duplicate`. The `/v1` `ContextFlagSchema` is
 * unchanged and its response validation still rejects `duplicate`; only the `/v2` routing layer
 * (`recall/context-router/assemble.ts`) writes it.
 */
export const RoutedContextFlagSchema = z.discriminatedUnion("type", [...ContextFlagSchema.options, DuplicateFlagSchema])
export type RoutedContextFlag = z.infer<typeof RoutedContextFlagSchema>
export const ContextItemSchema = z.object({
  note_of: z.object({ entry_id: Id }).strict().optional(),
  entry_id: Id, version_id: Id, is_current_version: z.boolean(), title: z.string(), text: z.string().min(1),
  citation_id: z.string().regex(/^c[1-9][0-9]*$/u),
  locator: EvidenceLocatorSchema, locators: z.array(EvidenceLocatorSchema).min(1),
  flags: z.array(ContextFlagSchema),
}).strict()
export type ContextItem = z.infer<typeof ContextItemSchema>
export const ContextRelatedSchema = z.object({
  entry_id: Id, version_id: Id, title: z.string(), one_line: z.string().min(1),
  why: z.enum(["same_folder", "links_to", "linked_from", "cites", "cited_by", "version_of", "duplicate_of", "same_source"]),
  for_citation_id: z.string().regex(/^c[1-9][0-9]*$/u).nullable(),
  locator: EvidenceLocatorSchema.optional(), locators: z.array(EvidenceLocatorSchema).min(1).optional(),
  note_of: z.object({ entry_id: Id }).strict().optional(),
}).strict()
export type ContextRelated = z.infer<typeof ContextRelatedSchema>
export const ContextResponseSchema = z.object({
  items: z.array(ContextItemSchema),
  related: z.array(ContextRelatedSchema).optional(),
  memory: z.array(ContextItemSchema.extend({ kind: z.enum(["preference", "decision", "progress"]),
    memory_kind: z.enum(["preference", "decision", "progress"]), memory_scope: z.string(),
    why: z.enum(["matches_task", "pinned", "recent_decision"]),
    scope: z.string(), sources: z.array(z.object({ entry_id: Id, version_id: Id }).strict()) })).optional(),
  agent_profile: z.array(ContextItemSchema.extend({ grant_id: z.string(), name: z.string() })).optional(),
  tokens_used: z.number().int().nonnegative(), budget_tokens: z.number().int().min(500).max(16_000),
  tokenizer: z.literal("cl100k_base"),
  omitted: z.object({ count: z.number().int().nonnegative(), max_score: z.number().nullable() }).strict(),
  scope_used: z.object({ space_ids: z.array(Id), folder_ids: z.array(Id) }).strict(),
  partial: z.boolean(),
}).strict()
export type ContextResponse = z.infer<typeof ContextResponseSchema>
