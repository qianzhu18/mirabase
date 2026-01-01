import { describe, expect, test } from "vitest"

import { countContextTokensUncached } from "../../adapters/context-tokenizer.js"
import { PrincipalIdSchema, TenantIdSchema, type AuthContext } from "../../access/auth/model.js"
import { developerMcpInstructions } from "./developer-register.js"
import { availableDeveloperMcpTools, DEVELOPER_MCP_TOOLSETS, developerMcpToolsets, type DeveloperMcpToolset } from "./developer-tools.js"
import { availableLeanMcpTools, leanMcpInstructions } from "./lean-tools.js"

// The resident cost of the developer MCP: tool definitions are resent with every tool listing and the instructions on
// every connection, so an agent pays them on every turn. These budgets fail when a change makes them grow; raise one
// only on purpose, with the new number in the commit message; the commit history of this file has the earlier figures.
// Last measured (cl100k): every toolset 8,921 tokens, core 4,480, core+history 7,023, core+memory 5,241, lean 2,147.
// Short tool and parameter descriptions and the `compactInputSchema` rules keep these down. The default `/mcp` list of
// `MIRABASE_MCP_DEFAULT_TOOLSETS=core,memory` plus its instructions is budgeted below.

const AGENT: AuthContext = {
  principal_id: PrincipalIdSchema.parse("prn_budget"), tenant_id: TenantIdSchema.parse("ten_budget"), roles: ["agent"], entitlements: [],
  capabilities: ["knowledge:read", "knowledge:answer", "knowledge:write", "knowledge:manage", "memory:candidate", "memory:confirm"],
  api_key: { key_id: "key_budget" },
}
const LANES = { servesReads: true, servesWrites: true }
const FEATURES = { memoryDreaming: true }
const LATEST = "2025-11-25"

function tokens(value: unknown): number {
  return countContextTokensUncached(typeof value === "string" ? value : JSON.stringify(value))
}

describe("resident token budget of the developer MCP", () => {
  test("every tool description is at most 300 characters, in the full and the lean list", () => {
    for (const tool of [...availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST), ...availableLeanMcpTools(AGENT, LANES, LATEST)]) {
      expect(tool.description.length, tool.name).toBeLessThanOrEqual(300)
    }
  })

  test.each([
    [undefined, 8_950],
    [["core"], 4_530],
    [["core", "history"], 7_050],
    [["core", "memory"], 5_250],
  ] as const)("toolsets %j: tool list within %i tokens", (toolsets, budget) => {
    expect(tokens(availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST, toolsets as readonly DeveloperMcpToolset[] | undefined))).toBeLessThanOrEqual(budget)
  })

  test("the lean list and both sets of instructions stay small", async () => {
    expect(tokens(availableLeanMcpTools(AGENT, LANES, LATEST))).toBeLessThanOrEqual(2_200)
    expect(tokens(leanMcpInstructions(AGENT))).toBeLessThanOrEqual(220)
    expect(tokens(await developerMcpInstructions(LANES, FEATURES)(AGENT))).toBeLessThanOrEqual(600)
  })

  test("a default list that leaves toolsets out names them in the instructions, within the same instruction budget", async () => {
    const text = await developerMcpInstructions(LANES, FEATURES, ["core", "memory"], ["history", "ingest", "answer"])(AGENT)
    expect(text).toContain("Not listed on this connection: history (versions, trash, branches, proposals), ingest (text and web pages), answer (cited answers).")
    expect(text).toContain("/mcp/full")
    expect(tokens(text)).toBeLessThanOrEqual(600)
    expect(await developerMcpInstructions(LANES, FEATURES, ["core", "memory"])(AGENT)).not.toContain("Not listed on this connection")
  })

  test("toolsets cover every tool exactly once", () => {
    const all = availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST).map((tool) => tool.name)
    const byToolset = DEVELOPER_MCP_TOOLSETS.flatMap((toolset) => availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST, [toolset]).map((tool) => tool.name))
    expect(byToolset.toSorted()).toEqual(all.toSorted())
  })
})

// The knowledge toolset: four tools outside `core`, listed
// only with the switch on. Budgets are the measured value plus a small margin (see the commit message); with the switch
// off the budgets above are unchanged.
describe("resident token budget with the knowledge layer on", () => {
  const ON = { memoryDreaming: true, knowledgeMap: true }

  test("full list, knowledge toolset and instructions", async () => {
    const full = tokens(availableDeveloperMcpTools(AGENT, LANES, ON, LATEST))
    const knowledge = tokens(availableDeveloperMcpTools(AGENT, LANES, ON, LATEST, ["knowledge"]))
    const core = tokens(availableDeveloperMcpTools(AGENT, LANES, ON, LATEST, ["core"]))
    const instructions = tokens(await developerMcpInstructions(LANES, ON)(AGENT))
    console.info(`knowledge MCP budget: full ${String(full)}, knowledge ${String(knowledge)}, core ${String(core)}, instructions ${String(instructions)}`)
    expect(full).toBeLessThanOrEqual(KNOWLEDGE_BUDGET.full)
    expect(knowledge).toBeLessThanOrEqual(KNOWLEDGE_BUDGET.knowledge)
    expect(core).toBe(tokens(availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST, ["core"])))
    expect(instructions).toBeLessThanOrEqual(600)
    for (const tool of availableDeveloperMcpTools(AGENT, LANES, ON, LATEST, ["knowledge"])) expect(tool.description.length, tool.name).toBeLessThanOrEqual(300)
  })

  // A client's `?toolsets=` names the toolsets it leaves out too, so every subset is a possible handshake.
  test("instructions for every toolset subset, with the groups left out named, stay within the budget", async () => {
    const all = developerMcpToolsets(ON)
    let largest = 0
    for (let mask = 1; mask < 2 ** all.length; mask += 1) {
      const listed = all.filter((_name, index) => (mask & (1 << index)) !== 0)
      const omitted = all.filter((name) => !listed.includes(name))
      largest = Math.max(largest, tokens(await developerMcpInstructions(LANES, ON, listed, omitted)(AGENT)))
    }
    console.info(`instructions, largest over toolset subsets: ${String(largest)}`)
    expect(largest).toBeLessThanOrEqual(600)
  })

  test("the knowledge toolset is empty and the lists unchanged with the switch off", () => {
    expect(availableDeveloperMcpTools(AGENT, LANES, FEATURES, LATEST, ["knowledge"])).toEqual([])
    const all = availableDeveloperMcpTools(AGENT, LANES, ON, LATEST).map((tool) => tool.name)
    const byToolset = DEVELOPER_MCP_TOOLSETS.flatMap((toolset) => availableDeveloperMcpTools(AGENT, LANES, ON, LATEST, [toolset]).map((tool) => tool.name))
    expect(byToolset.toSorted()).toEqual(all.toSorted())
  })
})

/**
 * Last measured (cl100k), with dreaming and knowledge on: full list 10,001, knowledge toolset 1,139. The commit history
 * of this file has the earlier figures.
 */
const KNOWLEDGE_BUDGET = { full: 10_100, knowledge: 1_175 }
