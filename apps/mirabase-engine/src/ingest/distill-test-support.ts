import type { ParserAdapters } from "@mirabase/document-parsing"
import type { EventClassifier, ExtractionResult, FactExtractor } from "../adapters/llm.js"
import { createParserAdaptersFromEnv } from "../adapters/parsers.js"

// Fake model shared by the `distill` stage tests. The reply shape follows the consolidation distillation contract
// (`FACT_EXTRACTION_SYSTEM_PROMPT`): memoryFacts carry verbatim quotes and episodeRelations reuse endpoint evidence.

export type DistillMode = "ok" | "fail" | "rate_limited" | "malformed"

/** Text goes through the real text parser; other media use offline stubs. */
export function textParsers(): ParserAdapters {
  return {
    parseText: createParserAdaptersFromEnv({}).parseText,
    parseUrl: (url) => Promise.resolve({ title: "URL", content: url, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "image", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "pdf", format: "text" }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: (fields) => Promise.resolve({ content: JSON.stringify(fields), format: "text" }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" }),
  }
}

export type PromptEvent = {
  readonly id: string
  readonly text: string
  readonly attribution?: { readonly userRelation?: string }
}

/** Returns the raw event line of a distillation prompt (the JSON from `dayPromptEventLine`). */
export function promptEvent(prompt: string): PromptEvent {
  const line = prompt.split("\n").find((candidate) => candidate.startsWith("{\"id\""))
  if (line === undefined) throw new Error(`no raw event in prompt: ${prompt}`)
  return JSON.parse(line) as PromptEvent
}

/**
 * Replies with one fact for each of the first two sentences of the text (the id embeds the sentence, so it changes with
 * the text) and one relation linking them.
 */
export function distillationReply(prompt: string): string {
  const event = promptEvent(prompt)
  const sentences = event.text.split(/[。\n]/u).map((part) => part.trim()).filter((part) => part !== "")
  const first = sentences[0] ?? event.text
  const second = sentences[1] ?? first
  return JSON.stringify({
    memoryFacts: [
      { id: `fact_a_${first}`, kind: "experience", statement: `做过：${first}`, sources: [{ rawEventId: event.id, quote: first }] },
      { id: `fact_b_${second}`, kind: "task", statement: `要做：${second}`, sources: [{ rawEventId: event.id, quote: second }] },
    ],
    episodeRelations: [{
      subjectFactId: `fact_a_${first}`, predicate: "引出", objectFactId: `fact_b_${second}`,
      sources: [{ rawEventId: event.id, quote: first }],
    }],
  })
}

export type Recording<T> = T & { readonly prompts: string[] }

export function scriptedDistiller(
  script: readonly DistillMode[],
  onCall?: (prompt: string) => Promise<void>,
): Recording<FactExtractor> {
  const prompts: string[] = []
  return {
    prompts,
    configured: true,
    extractFacts: async (prompt: string): Promise<ExtractionResult> => {
      prompts.push(prompt)
      await onCall?.(prompt)
      const mode = script[Math.min(prompts.length - 1, script.length - 1)] ?? "ok"
      if (mode === "fail") return { kind: "failed", reason: "llm status 503" }
      if (mode === "rate_limited") return { kind: "failed", reason: "llm status 429" }
      if (mode === "malformed") return { kind: "generated", json: "{\"memoryFacts\": [ {\"id\": " }
      return { kind: "generated", json: distillationReply(prompt) }
    },
  }
}

/** Classifier stub: authored by the user (personal / authored) or external material (external / consumed). */
export function scriptedClassifier(relation: "personal" | "external" = "personal"): Recording<EventClassifier> {
  const prompts: string[] = []
  return {
    prompts,
    configured: true,
    classifyEvents: (prompt: string): Promise<ExtractionResult> => {
      prompts.push(prompt)
      const ids = [...prompt.matchAll(/"id":"([^"]+)"/gu)].flatMap((match) => match[1] === undefined ? [] : [match[1]])
      return Promise.resolve({
        kind: "generated",
        json: JSON.stringify({ tags: ids.map((rawEventId) => ({
          rawEventId, collection: "notes", topics: [], confidence: 0.9,
          contentRole: relation === "personal" ? "authored" : "consumed",
          userRelation: relation, relationReason: "测试",
        })) }),
      })
    },
  }
}
