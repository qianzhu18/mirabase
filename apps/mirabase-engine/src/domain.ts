import { z } from "zod"

// The engine cannot depend on @personal-memory/shared until the workspace
// dependency owner runs in Todo 3. Keep these wire-compatible definitions
// local for now, but brand distinct identifiers so they cannot be mixed in
// engine code accidentally.
const ContractIdSchema = z.string().trim().min(1)
export const PrincipalIdSchema = ContractIdSchema.brand<"PrincipalId">()
export const RelationshipIdSchema = ContractIdSchema.brand<"RelationshipId">()
export const SessionIdSchema = ContractIdSchema.brand<"SessionId">()
export const CredentialIdSchema = ContractIdSchema.brand<"CredentialId">()
export const EntryIdSchema = ContractIdSchema.brand<"EntryId">()
export const VersionIdSchema = ContractIdSchema.brand<"VersionId">()
export const SourceIdSchema = ContractIdSchema.brand<"SourceId">()
export const EvidenceRefIdSchema = ContractIdSchema.brand<"EvidenceRefId">()
export const PolicyVersionIdSchema = ContractIdSchema.brand<"PolicyVersionId">()
export const AuditReceiptIdSchema = ContractIdSchema.brand<"AuditReceiptId">()

export const CONTENT_DOMAINS = ["knowledge", "memory", "working"] as const
export const MEMORY_KINDS = [
  "profile",
  "preference",
  "episode",
  "instruction",
  "procedure",
] as const

export const ContentDomainSchema = z.enum(CONTENT_DOMAINS)
export const MemoryKindSchema = z.enum(MEMORY_KINDS)
export const SubjectSelectorSchema = z.enum([
  "self",
  "current-agent",
  "current-relationship",
])

const PrincipalRefSchema = z.object({ principalId: PrincipalIdSchema }).strict()

export const ActorContextSchema = z
  .object({
    user: PrincipalRefSchema,
    agent: PrincipalRefSchema.optional(),
    application: PrincipalRefSchema,
    relationship: z
      .object({ relationshipId: RelationshipIdSchema })
      .strict()
      .optional(),
    session: z
      .object({ sessionId: SessionIdSchema })
      .strict()
      .optional(),
    credential: z
      .object({
        credentialId: CredentialIdSchema,
        kind: z.enum(["owner-console", "owner-companion", "agent-runtime"]),
      })
      .strict(),
  })
  .strict()

export const PublicMemoryRequestSchema = z
  .object({
    subject: SubjectSelectorSchema,
    kind: MemoryKindSchema,
    statement: z.string().trim().min(1),
    owner_id: z.never().optional(),
    subject_id: z.never().optional(),
    user_id: z.never().optional(),
    agent_id: z.never().optional(),
    relationship_id: z.never().optional(),
  })
  .strict()

export const MemoryStatusSchema = z.enum([
  "candidate",
  "active",
  "superseded",
  "rejected",
  "deleted",
])

const ALLOWED_MEMORY_TRANSITIONS = new Set([
  "candidate:active",
  "candidate:rejected",
  "candidate:deleted",
  "active:superseded",
  "active:deleted",
  "superseded:deleted",
  "rejected:deleted",
])

export const MemoryStateTransitionSchema = z
  .object({ from: MemoryStatusSchema, to: MemoryStatusSchema })
  .strict()
  .superRefine((transition, context) => {
    if (!ALLOWED_MEMORY_TRANSITIONS.has(`${transition.from}:${transition.to}`)) {
      context.addIssue({
        code: "custom",
        path: ["to"],
        message: `invalid memory state transition: ${transition.from} -> ${transition.to}`,
      })
    }
  })

export const VersionRelationSchema = z
  .discriminatedUnion("mode", [
    z
      .object({
        mode: z.literal("revision"),
        entryId: EntryIdSchema,
        expectedVersionId: VersionIdSchema,
      })
      .strict(),
    z
      .object({
        mode: z.literal("supersession"),
        entryId: EntryIdSchema,
        supersedesEntryId: EntryIdSchema,
      })
      .strict(),
  ])
  .superRefine((relation, context) => {
    if (
      relation.mode === "supersession" &&
      relation.entryId === relation.supersedesEntryId
    ) {
      context.addIssue({
        code: "custom",
        path: ["supersedesEntryId"],
        message: "cross-entry supersession cannot target the current entry",
      })
    }
  })

const IsoDateTimeSchema = z.string().datetime({ offset: true })

export const KnowledgeContextItemSchema = z
  .object({
    entryId: EntryIdSchema,
    versionId: VersionIdSchema,
    text: z.string().trim().min(1),
    citation: z
      .object({
        sourceId: SourceIdSchema,
        anchor: z.string().trim().min(1),
      })
      .strict(),
  })
  .strict()

export const MemoryContextItemSchema = z
  .object({
    entryId: EntryIdSchema,
    versionId: VersionIdSchema,
    text: z.string().trim().min(1),
    usageReason: z.string().trim().min(1),
    evidenceRefs: z.array(EvidenceRefIdSchema),
  })
  .strict()

export const WorkingContextItemSchema = z
  .object({
    entryId: EntryIdSchema,
    versionId: VersionIdSchema,
    text: z.string().trim().min(1),
    expiresAt: IsoDateTimeSchema,
  })
  .strict()

export const TaskContextResultSchema = z
  .object({
    knowledge: z.array(KnowledgeContextItemSchema),
    memory: z.array(MemoryContextItemSchema),
    working: z.array(WorkingContextItemSchema),
    compiledContext: z.string(),
    explanation: z
      .object({
        policyVersion: PolicyVersionIdSchema,
        degradedDomains: z.array(ContentDomainSchema),
      })
      .strict(),
    audit: z
      .object({
        receiptId: AuditReceiptIdSchema,
        selectedVersionIds: z.array(VersionIdSchema),
      })
      .strict(),
  })
  .strict()

export type ContentDomain = z.infer<typeof ContentDomainSchema>
export type MemoryKind = z.infer<typeof MemoryKindSchema>
export type SubjectSelector = z.infer<typeof SubjectSelectorSchema>
export type ActorContext = z.infer<typeof ActorContextSchema>
export type PublicMemoryRequest = z.infer<typeof PublicMemoryRequestSchema>
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>
export type MemoryStateTransition = z.infer<typeof MemoryStateTransitionSchema>
export type VersionRelation = z.infer<typeof VersionRelationSchema>
export type KnowledgeContextItem = z.infer<typeof KnowledgeContextItemSchema>
export type MemoryContextItem = z.infer<typeof MemoryContextItemSchema>
export type WorkingContextItem = z.infer<typeof WorkingContextItemSchema>
export type TaskContextResult = z.infer<typeof TaskContextResultSchema>
export type PrincipalId = z.infer<typeof PrincipalIdSchema>
export type RelationshipId = z.infer<typeof RelationshipIdSchema>
export type SessionId = z.infer<typeof SessionIdSchema>
export type CredentialId = z.infer<typeof CredentialIdSchema>
export type EntryId = z.infer<typeof EntryIdSchema>
export type VersionId = z.infer<typeof VersionIdSchema>
export type SourceId = z.infer<typeof SourceIdSchema>
export type EvidenceRefId = z.infer<typeof EvidenceRefIdSchema>
export type PolicyVersionId = z.infer<typeof PolicyVersionIdSchema>
export type AuditReceiptId = z.infer<typeof AuditReceiptIdSchema>
