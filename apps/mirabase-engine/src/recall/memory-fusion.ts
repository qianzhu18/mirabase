import { countContextTokens } from "../adapters/context-tokenizer.js"
import { sensitiveAccountMemoryCategory } from "../memory-store/sensitivity.js"
import type { MemoryContextRequest, MemoryContextResponse, MemoryContextSection } from "../contracts/memory-context-contract.js"

export type MemoryFusionItem = MemoryContextSection & {
  readonly status: "active" | "candidate" | "rejected"
  readonly pinned: boolean
  readonly sensitive: boolean
  readonly superseded: boolean
}

const SOURCE_PRIORITY = {
  assistant: ["account", "project", "agent", "usage"],
  agent_start: ["agent", "project", "account", "usage"],
  answer: ["project", "account", "agent", "usage"],
  companion: ["account", "project", "agent", "usage"],
} as const
const KIND_PRIORITY = {
  assistant: ["role", "project", "preference", "fact", "interview_answer", "episode_summary", "person"],
  agent_start: ["preference", "decision", "progress", "role", "project", "fact"],
  answer: ["fact", "decision", "project", "preference", "role", "progress"],
  companion: ["role", "project", "commitment", "preference", "episode_summary", "interview_answer", "person", "fact"],
} as const

function rank(values: readonly string[], value: string): number {
  const index = values.indexOf(value)
  return index < 0 ? values.length : index
}

/**
 * Keeps whole high-priority statements first. A statement over budget is skipped entirely so that a negation, condition
 * or validity period is never cut off.
 */
export function fuseMemoryContext(input: MemoryContextRequest, items: readonly MemoryFusionItem[], now = Date.now()): MemoryContextResponse {
  const sections: MemoryContextSection[] = []
  const omitted: MemoryContextResponse["omitted"] = []
  const limit = input.budget_tokens ?? 800
  const omit = (reason: MemoryContextResponse["omitted"][number]["reason"]) => {
    const found = omitted.find(item => item.reason === reason)
    if (found === undefined) omitted.push({ reason, count: 1 })
    else found.count++
  }
  const ordered = [...items].sort((a, b) => Number(b.pinned) - Number(a.pinned)
    || rank(SOURCE_PRIORITY[input.purpose], a.source) - rank(SOURCE_PRIORITY[input.purpose], b.source)
    || rank(KIND_PRIORITY[input.purpose], a.kind) - rank(KIND_PRIORITY[input.purpose], b.kind)
    || b.source_ref.recorded_at.localeCompare(a.source_ref.recorded_at)
    || JSON.stringify(a.source_ref).localeCompare(JSON.stringify(b.source_ref)))
  for (const { status, sensitive, pinned: _pinned, superseded, ...section } of ordered) {
    if (sensitive || sensitiveAccountMemoryCategory(section.text) !== null) { omit("sensitive"); continue }
    if (superseded) { omit("superseded"); continue }
    if (Date.parse(section.source_ref.valid_from) > now) { omit("not_yet_valid"); continue }
    if (section.source === "usage") {
      const expires = Date.parse(section.source_ref.recorded_at) + 7 * 86_400_000
      section.valid_until = new Date(Math.min(expires, section.valid_until === undefined ? expires : Date.parse(section.valid_until))).toISOString()
    }
    if (section.valid_until !== undefined && Date.parse(section.valid_until) <= now) { omit("expired"); continue }
    if (status !== (section.source === "usage" ? "candidate" : "active")) { omit("not_confirmed"); continue }
    if (["ask_less", "first_screen_pin"].includes(section.kind)
      || (section.kind === "commitment" && input.purpose !== "companion")
      || (section.source === "usage" && !["assistant", "companion"].includes(input.purpose))) {
      omit("purpose_policy"); continue
    }
    if (section.text.trim().length === 0) { omit("empty"); continue }
    if (section.source === "usage") {
      const line = Array.from(section.text.trim().split(/\r?\n/u)[0] ?? "")
      const summary = line.slice(0, 160).join("") + (line.length > 160 ? "…" : "")
      section.text = `${input.locale?.toLowerCase().startsWith("zh") ? "待确认的最近信号：" : "Unconfirmed recent signal: "}${summary}`
    }
    if (countContextTokens(JSON.stringify([...sections, section])) > limit) {
      omit("budget")
    } else sections.push(section)
  }
  return { sections, omitted, budget: { used: countContextTokens(JSON.stringify(sections)), limit } }
}
