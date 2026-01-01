import { expect, test } from "vitest"

import {
  bearerChallenge, capabilitiesForScopes, normalizeScopes, protectedResourceMetadataUrl, scopeForCapability, stepUpScopes,
} from "./oauth-scopes.js"

test("maps scopes to capabilities: manage is never granted, and step-up is the union of held and required scopes in canonical order", () => {
  expect(capabilitiesForScopes(["mcp:write", "mcp:read"])).toEqual(["knowledge:read", "knowledge:write", "memory:candidate"])
  expect(capabilitiesForScopes(["mcp:read", "admin", "knowledge:manage"])).toEqual(["knowledge:read"])
  expect(scopeForCapability("knowledge:manage")).toBeUndefined()
  expect(scopeForCapability("memory:confirm")).toBe("mcp:memory")
  expect(stepUpScopes(["mcp:read"], "mcp:write")).toEqual(["mcp:read", "mcp:write"])
  expect(stepUpScopes(["mcp:answer", "mcp:read"], "mcp:memory")).toEqual(["mcp:read", "mcp:memory", "mcp:answer"])
  expect(normalizeScopes(["mcp:write", "mcp:write", "x"])).toEqual(["mcp:write"])
})

test("inserts the protected resource metadata path before the resource path per RFC 9728, and quotes and escapes challenge values", () => {
  expect(protectedResourceMetadataUrl("https://api.example/mcp/lean")).toBe("https://api.example/.well-known/oauth-protected-resource/mcp/lean")
  expect(protectedResourceMetadataUrl("https://api.example/")).toBe("https://api.example/.well-known/oauth-protected-resource")
  expect(bearerChallenge({ error: "insufficient_scope", scope: "mcp:read mcp:write", note: undefined })).toBe(`Bearer error="insufficient_scope", scope="mcp:read mcp:write"`)
  expect(bearerChallenge({ error_description: `say "hi"\\` })).toBe(`Bearer error_description="say \\"hi\\"\\\\"`)
})
