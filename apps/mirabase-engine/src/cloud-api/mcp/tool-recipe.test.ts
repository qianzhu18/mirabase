import { describe, expect, test } from "vitest"
import { z } from "zod"

import { developerToolSuccess } from "./developer-bridge.js"
import {
  DEVELOPER_KNOWLEDGE_MCP_TOOLS, DEVELOPER_MCP_TOOLS, DEVELOPER_MCP_TOOLSETS, developerTool, READS, type DeveloperToolContext,
} from "./developer-tools.js"

// The "add an MCP tool" recipe of docs/architecture.md. `developerTool` turns one definition into what `tools/list`
// shows and what `tools/call` runs; a real tool's `run` forwards one `/v2` request (`forward(context, ...)`), so
// authorization, rate limits and audit are those of the REST route. Here `run` answers directly, which keeps the test
// free of a database while it checks the shape every tool shares.

// docs:mcp-tool:start
const echo = developerTool({
  name: "mira.example.echo",
  title: "Echo text",
  behavior: READS,
  group: "core",
  description: "Returns the text it was given. An example for contributors; not part of any tool list.",
  requiredCapability: "knowledge:read",
  lane: "read",
  input: z.object({ text: z.string().min(1).max(200).describe("Text to return.") }).strict(),
  output: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  run: async (context, input) => developerToolSuccess(context.id, { text: input.text }),
})
// docs:mcp-tool:end

const context = { id: 7 } as unknown as DeveloperToolContext

describe("MCP tool recipe", () => {
  test("the definition becomes the listed tool: annotations from the behaviour, JSON Schema from zod", () => {
    expect(echo.annotations).toEqual({
      title: "Echo text", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    })
    expect(echo.inputSchema).toMatchObject({
      type: "object", properties: { text: { type: "string", description: "Text to return." } }, required: ["text"],
    })
    expect(echo.inputSchema).not.toHaveProperty("$schema")
  })

  test("arguments are validated before run; the protocol version decides how an error is returned", async () => {
    const old = await echo.call(context, { text: "" })
    expect(old).toMatchObject({ id: 7, error: { code: -32_602 } })
    const current = await echo.call(context, { text: "" }, { structuredOutput: true, inputErrorsAsToolResults: true })
    expect(current).toMatchObject({ id: 7, result: { isError: true } })
  })

  test("a read-only tool with an output schema gets structuredContent from protocol 2025-06-18 on", async () => {
    const plain = await echo.call(context, { text: "hi" })
    expect(plain).toEqual({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "{\"text\":\"hi\"}" }], isError: false } })
    const structured = await echo.call(context, { text: "hi" }, { structuredOutput: true, inputErrorsAsToolResults: true })
    expect(structured).toMatchObject({ result: { structuredContent: { text: "hi" }, isError: false } })
  })

  test("every tool of the real list is in a toolset and has a unique name (what a new tool must satisfy)", () => {
    const names = DEVELOPER_MCP_TOOLS.map((tool) => tool.name)
    expect(new Set(names).size).toBe(names.length)
    for (const tool of DEVELOPER_MCP_TOOLS) expect(DEVELOPER_MCP_TOOLSETS, tool.name).toContain(tool.group)
    // The knowledge tools (listed only with MIRABASE_KNOWLEDGE_MAP on) are the `knowledge` toolset, and only they are.
    for (const tool of DEVELOPER_KNOWLEDGE_MCP_TOOLS) expect(tool.group, tool.name).toBe("knowledge")
    expect(DEVELOPER_MCP_TOOLS.filter((tool) => tool.group === "knowledge")).toEqual([])
  })
})
