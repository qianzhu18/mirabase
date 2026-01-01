import { z } from "zod"

import { cloudInputString } from "../../requests/cloud-input-string.js"

export const SpaceNameSchema = cloudInputString(512, "trim", "nonempty")
export const SpaceDescriptionSchema = cloudInputString(4_096, "trim", "nonempty")

export const CreateSpaceRequestSchema = z.object({
  name: SpaceNameSchema,
  description: SpaceDescriptionSchema.optional(),
}).strict()

export const UpdateSpaceRequestSchema = z.object({
  name: SpaceNameSchema.optional(),
  description: SpaceDescriptionSchema.nullable().optional(),
}).strict().refine(
  (input) => Object.hasOwn(input, "name") || Object.hasOwn(input, "description"),
  { message: "At least one update field is required" },
)

export const SpaceSchema = z.object({
  space_id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  is_default: z.boolean(),
  access_role: z.enum(["owner", "editor", "viewer"]),
  state: z.enum(["active", "deleted"]),
  revision: z.number().int().positive(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
}).strict()

export type CreateSpaceRequest = Readonly<z.infer<typeof CreateSpaceRequestSchema>>
export type UpdateSpaceRequest = Readonly<z.infer<typeof UpdateSpaceRequestSchema>>
export type Space = Readonly<z.infer<typeof SpaceSchema>>

export const SpaceLifecycleRequestSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("relocate"),
    destination_space_id: z.string().trim().min(1).max(256),
    expected_revision: z.number().int().positive(),
  }).strict(),
  z.object({
    mode: z.literal("purge"),
    expected_revision: z.number().int().positive(),
    allow_non_empty_purge: z.boolean().optional(),
  }).strict(),
])

export type SpaceLifecycleRequest = Readonly<z.infer<typeof SpaceLifecycleRequestSchema>>

const SpaceLifecycleCountsSchema = z.object({
  entries: z.number().int().nonnegative(),
  sources: z.number().int().nonnegative(),
  blobs: z.number().int().nonnegative(),
  folders: z.number().int().nonnegative(),
  tags: z.number().int().nonnegative(),
  lists: z.number().int().nonnegative(),
  entry_folder_bindings: z.number().int().nonnegative(),
  entry_tag_bindings: z.number().int().nonnegative(),
  list_rows: z.number().int().nonnegative(),
}).strict()

const SpaceLifecycleReceiptBase = {
  receipt_id: z.string().min(1),
  source_space_id: z.string().min(1),
  source_revision: z.number().int().positive(),
  completed_at: z.string().datetime(),
  counts: SpaceLifecycleCountsSchema,
} as const

export const SpaceLifecycleReceiptSchema = z.discriminatedUnion("kind", [
  z.object({
    ...SpaceLifecycleReceiptBase,
    kind: z.literal("relocated"),
    destination_space_id: z.string().min(1),
  }).strict(),
  z.object({
    ...SpaceLifecycleReceiptBase,
    kind: z.literal("purged"),
  }).strict(),
])

export type SpaceLifecycleReceipt = Readonly<z.infer<typeof SpaceLifecycleReceiptSchema>>

export const SetSpaceMembershipRequestSchema = z.object({
  role: z.enum(["editor", "viewer"]),
}).strict()

export const SpaceMembershipSchema = z.object({
  space_id: z.string(),
  principal_id: z.string(),
  role: z.enum(["owner", "editor", "viewer"]),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
}).strict()

export type SpaceMembership = Readonly<z.infer<typeof SpaceMembershipSchema>>

export const SpaceMembershipDeleteReceiptSchema = z.object({
  space_id: z.string(),
  principal_id: z.string(),
  deletion_status: z.literal("deleted"),
  completed_at: z.string().datetime(),
}).strict()
