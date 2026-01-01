import { expect, test } from "vitest"

import { mcpClientName } from "../cloud-api/mcp/client-identity.js"
import { noteRequestClient, runWithRequestAttribution, writeAttributionColumns } from "../observability/provider-calls.js"
import { detectClient, mcpSessionClient, mcpSessionId } from "./client.js"
import { traceQueryRetentionDays } from "./trace-retention.js"

const RANDOM = "0123456789abcdef01234567"

test("an MCP session id carries the client's own name and version and reads back; anything else is ignored", () => {
  const id = mcpSessionId(RANDOM, mcpClientName("Claude Code"), "2.0.31")
  expect(id).toBe(`ms1_${RANDOM}_claude-code_2.0.31`)
  expect(mcpSessionClient(id)).toEqual({ name: "claude-code", version: "2.0.31" })
  expect(detectClient("node", "mcp", id)).toEqual({ client: "mcp", name: "claude-code", version: "2.0.31" })
  // A version with characters outside the stored set is cleaned, not refused.
  expect(mcpSessionClient(mcpSessionId(RANDOM, "cursor", " v1.2 (beta)"))).toEqual({ name: "cursor", version: "v1.2beta" })
  expect(mcpSessionClient(mcpSessionId(RANDOM, "cursor", undefined))).toEqual({ name: "cursor" })
  // No usable name: the session carries none, and the User-Agent product token is the fallback.
  expect(mcpSessionClient(mcpSessionId(RANDOM, mcpClientName(42), "1.0"))).toBeUndefined()
  for (const forged of [undefined, null, "", "abc", `ms1_${RANDOM}_Claude`, `ms1_short_cursor`, `ms1_${RANDOM}_${"a".repeat(41)}`, `ms1_${RANDOM}_x_${"9".repeat(200)}`]) {
    expect(mcpSessionClient(forged)).toBeUndefined()
  }
  expect(detectClient("claude-code/2.0.1 (cli)", "mcp", "not-ours")).toEqual({ client: "mcp", version: "claude-code/2.0.1" })
  // The session id is only read for MCP requests.
  expect(detectClient("curl/8.7.1", undefined, id)).toEqual({ client: "curl", version: "8.7.1" })
  expect(detectClient("curl/8.7.1", "console", id)).toEqual({ client: "console" })
})

test("the request slot keeps only well-formed client values, and the four columns are NULL outside a slot", () => {
  expect(writeAttributionColumns()).toEqual([null, null, null, null])
  const slot = { apiKeyId: "key_1" }
  runWithRequestAttribution(slot, () => {
    noteRequestClient({ client: "mcp", name: "claude-code", version: "2.0.31" })
    expect(writeAttributionColumns()).toEqual(["key_1", "mcp", "claude-code", "2.0.31"])
    // A later call replaces the earlier one; malformed parts are dropped, a malformed kind is ignored entirely.
    noteRequestClient({ client: "curl", name: "Bad Name", version: "8.7.1" })
    expect(writeAttributionColumns()).toEqual(["key_1", "curl", null, "8.7.1"])
    noteRequestClient({ client: "<script>" })
    expect(writeAttributionColumns()).toEqual(["key_1", "curl", null, "8.7.1"])
  })
})

test("query text retention: the request log's retention by default, its own value when set, a bad value fails", () => {
  expect(traceQueryRetentionDays({})).toBe(14)
  expect(traceQueryRetentionDays({ MIRABASE_DEVELOPER_REQUEST_LOG_RETENTION_DAYS: "30" })).toBe(30)
  expect(traceQueryRetentionDays({ MIRABASE_DEVELOPER_TRACE_QUERY_RETENTION_DAYS: "3" })).toBe(3)
  for (const bad of ["0", "91", "1.5", "seven"]) {
    expect(() => traceQueryRetentionDays({ MIRABASE_DEVELOPER_TRACE_QUERY_RETENTION_DAYS: bad })).toThrow(/between 1 and 90/u)
  }
})
