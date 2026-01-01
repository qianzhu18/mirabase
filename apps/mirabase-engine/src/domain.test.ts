import { describe, expect, it } from "vitest"

import {
  ActorContextSchema,
  MemoryStateTransitionSchema,
  PublicMemoryRequestSchema,
  SubjectSelectorSchema,
  TaskContextResultSchema,
  VersionRelationSchema,
} from "./contract.js"

describe("parallel domain contracts", () => {
  it("accepts only public subject selectors and reports raw identity or kind violations at stable paths", () => {
    for (const subject of ["self", "current-agent", "current-relationship"] as const) {
      expect(SubjectSelectorSchema.parse(subject)).toBe(subject)
      expect(
        PublicMemoryRequestSchema.parse({
          subject,
          kind: "preference",
          statement: "请使用简洁的中文回答",
        }).subject,
      ).toBe(subject)
    }

    const rawOwner = PublicMemoryRequestSchema.safeParse({
      subject: "self",
      kind: "preference",
      statement: "private preference",
      owner_id: "principal_other_user",
    })
    expect(rawOwner.success).toBe(false)
    if (!rawOwner.success) expect(rawOwner.error.issues[0]?.path).toStrictEqual(["owner_id"])

    const rawSubject = PublicMemoryRequestSchema.safeParse({
      subject: "current-agent",
      kind: "profile",
      statement: "private profile",
      subject_id: "principal_other_agent",
    })
    expect(rawSubject.success).toBe(false)
    if (!rawSubject.success) expect(rawSubject.error.issues[0]?.path).toStrictEqual(["subject_id"])

    const relationshipKind = PublicMemoryRequestSchema.safeParse({
      subject: "current-relationship",
      kind: "relationship",
      statement: "relationship is a subject, never a memory kind",
    })
    expect(relationshipKind.success).toBe(false)
    if (!relationshipKind.success) {
      expect(relationshipKind.error.issues[0]?.path).toStrictEqual(["kind"])
    }
  })

  it("keeps trusted actor identity in server context and out of public requests", () => {
    const actor = ActorContextSchema.parse({
      user: { principalId: "principal_user_001" },
      agent: { principalId: "principal_agent_001" },
      application: { principalId: "principal_app_001" },
      relationship: { relationshipId: "relationship_001" },
      session: { sessionId: "session_001" },
      credential: { credentialId: "credential_001", kind: "agent-runtime" },
    })
    expect(actor.agent?.principalId).toBe("principal_agent_001")

    expect(
      PublicMemoryRequestSchema.safeParse({
        subject: "current-agent",
        kind: "procedure",
        statement: "use the verified workflow",
        actor,
      }).success,
    ).toBe(false)
  })

  it("distinguishes same-entry revisions from cross-entry supersession and rejects invalid state transitions", () => {
    expect(
      VersionRelationSchema.parse({
        mode: "revision",
        entryId: "entry_001",
        expectedVersionId: "version_001",
      }).mode,
    ).toBe("revision")
    expect(
      VersionRelationSchema.parse({
        mode: "supersession",
        entryId: "entry_002",
        supersedesEntryId: "entry_001",
      }).mode,
    ).toBe("supersession")

    const selfSupersession = VersionRelationSchema.safeParse({
      mode: "supersession",
      entryId: "entry_001",
      supersedesEntryId: "entry_001",
    })
    expect(selfSupersession.success).toBe(false)
    if (!selfSupersession.success) {
      expect(selfSupersession.error.issues[0]?.path).toStrictEqual(["supersedesEntryId"])
    }

    expect(MemoryStateTransitionSchema.parse({ from: "candidate", to: "active" })).toEqual({
      from: "candidate",
      to: "active",
    })
    const invalidTransition = MemoryStateTransitionSchema.safeParse({
      from: "active",
      to: "candidate",
    })
    expect(invalidTransition.success).toBe(false)
    if (!invalidTransition.success) {
      expect(invalidTransition.error.issues[0]?.path).toStrictEqual(["to"])
    }
  })

  it("returns knowledge, memory, and working as separately labelled context buckets", () => {
    const result = TaskContextResultSchema.parse({
      knowledge: [
        {
          entryId: "entry_knowledge",
          versionId: "version_knowledge",
          text: "项目采用 TypeScript",
          citation: { sourceId: "source_001", anchor: "line:10" },
        },
      ],
      memory: [
        {
          entryId: "entry_memory",
          versionId: "version_memory",
          text: "用户偏好简洁中文",
          usageReason: "match communication preference",
          evidenceRefs: ["raw_001"],
        },
      ],
      working: [
        {
          entryId: "entry_working",
          versionId: "version_working",
          text: "当前正在实现 Todo 2",
          expiresAt: "2026-07-27T10:00:00Z",
        },
      ],
      compiledContext: "<knowledge>...</knowledge><memory>...</memory><working>...</working>",
      explanation: {
        policyVersion: "policy_v1",
        degradedDomains: [],
      },
      audit: {
        receiptId: "audit_001",
        selectedVersionIds: ["version_knowledge", "version_memory", "version_working"],
      },
    })

    expect(result.knowledge).toHaveLength(1)
    expect(result.memory).toHaveLength(1)
    expect(result.working).toHaveLength(1)
    expect(result.memory[0]).not.toHaveProperty("citation")
  })
})
