import { expect, test } from "vitest"

import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../access/auth/model.js"
import { accountMemoryProfileKinds, mayRecallAccountMemory } from "./account-memory-scope.js"

const owner: AuthContext = {
  principal_id: PrincipalIdSchema.parse("owner"), tenant_id: TenantIdSchema.parse("tenant"),
  roles: ["member"], entitlements: [], capabilities: ["knowledge:read", "knowledge:answer"],
}

test("account memory requires an explicit memory profile and the owner's read capability", () => {
  expect(mayRecallAccountMemory(owner, "memory")).toBe(true)
  expect(mayRecallAccountMemory(owner, "knowledge")).toBe(false)
  expect(mayRecallAccountMemory(owner, undefined)).toBe(false)
  expect(mayRecallAccountMemory({ ...owner, capabilities: ["knowledge:answer"] }, "memory")).toBe(false)
})

test("an external agent cannot inherit private account memory through the owner's principal", () => {
  expect(mayRecallAccountMemory({ ...owner, roles: ["member", "agent"] }, "memory")).toBe(false)
  expect(mayRecallAccountMemory({ ...owner, delegation: {
    marker: "v1", grant_id: "grant", grant_version: 1, actions: ["recall"],
    space_ids: ["space"], jti: "jti", client_id: "client",
  } }, "memory")).toBe(false)
})

test.each([
  { query: "我是谁？", kinds: ["role"] },
  { query: "我的身份是什么？", kinds: ["role"] },
  { query: "Who am I?", kinds: ["role"] },
  { query: "What is my role?", kinds: ["role"] },
  { query: "我的偏好有哪些？", kinds: ["preference"] },
  { query: "My preferences", kinds: ["preference"] },
  { query: "What are my preferences?", kinds: ["preference"] },
  { query: "我在做什么项目？", kinds: ["project"] },
  { query: "My projects", kinds: ["project"] },
  { query: "What projects am I working on?", kinds: ["project"] },
  { query: "你记得关于我的什么？", kinds: "all" },
  { query: "What do you remember about me?", kinds: "all" },
])("recognizes explicit owner introspection: $query", ({ query, kinds }) => {
  expect(accountMemoryProfileKinds(query)).toEqual(kinds)
})

test.each([
  "What role does PostgreSQL play in memory?",
  "Find articles about my preferences",
  "How do projects use memory?",
  "你是谁？",
  "我是谁这篇文章在哪里？",
])("does not dump profile memories for an ordinary query: %s", (query) => {
  expect(accountMemoryProfileKinds(query)).toBeUndefined()
})
