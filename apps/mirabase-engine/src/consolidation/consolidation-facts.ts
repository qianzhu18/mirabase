import { z } from "zod"

import type { ExtractionResult } from "../adapters/llm.js"
import { eventText, type RawEventLike } from "./content-attribution.js"
import type { EvoEventTag } from "../memory-model/event-tags.js"
import {
  episodeRelationEvidenceKey,
  parseEpisodeRelationCandidate,
  type EpisodeRelationCandidate,
} from "./episode-relations.js"
import {
  ClaimExplicitnessSchema,
  ClaimModalitySchema,
  ClaimPolaritySchema,
  ClaimPredicateCardinalitySchema,
  MemoryFactLifecycleStatusSchema,
  MemoryFactValidFromSchema,
  type MemoryFactInput,
} from "../memory-model/facts.js"

// Parse leniently. Do not add `.strict()` anywhere: the prompt asks the model for `sources: [{ rawEventId, quote }]`,
// and the model may also add keys such as `entities` or `relationships`. A strict schema would reject the whole batch
// as malformed, the day would get no fingerprint, and the next run would fail the same way. The default object
// behavior, which drops unknown keys, is the intended semantics.
const FactSchema = z
  .object({
    id: z.string().min(1),
    kind: z.string().min(1),
    statement: z.string().min(1),
    // Models use null for "absent"; it is treated the same as a missing key.
    status: MemoryFactLifecycleStatusSchema.nullish(),
    reviewState: z.string().nullish(),
    validFrom: MemoryFactValidFromSchema.nullish(),
    // Claim type dimension. `.catch(undefined)` is deliberate: a value outside the vocabulary downgrades this fact to
    // untyped and must not make the whole batch malformed.
    predicate: z
      .object({
        name: z.string().min(1),
        subject: z.string().min(1).nullish(),
        object: z.string().min(1).nullish(),
        category: z.string().min(1).nullish().catch(undefined),
        cardinality: ClaimPredicateCardinalitySchema.nullish().catch(undefined),
      })
      .nullish()
      .catch(undefined),
    polarity: ClaimPolaritySchema.nullish().catch(undefined),
    modality: ClaimModalitySchema.nullish().catch(undefined),
    explicitness: ClaimExplicitnessSchema.nullish().catch(undefined),
    sources: z.array(z.object({
      rawEventId: z.string().nullish(),
      quote: z.string().nullish(),
    })).nullish(),
  })
  .transform(
    (value): MemoryFactInput => ({
      id: value.id,
      kind: value.kind,
      statement: value.statement,
      ...(value.status == null ? {} : { status: value.status }),
      ...(value.reviewState == null ? {} : { reviewState: value.reviewState }),
      ...(value.validFrom == null ? {} : { validFrom: value.validFrom }),
      ...(value.predicate == null
        ? {}
        : {
            predicate: {
              name: value.predicate.name,
              ...(value.predicate.subject == null ? {} : { subject: value.predicate.subject }),
              ...(value.predicate.object == null ? {} : { object: value.predicate.object }),
              ...(value.predicate.category == null ? {} : { category: value.predicate.category }),
              ...(value.predicate.cardinality == null ? {} : { cardinality: value.predicate.cardinality }),
            },
          }),
      ...(value.polarity == null ? {} : { polarity: value.polarity }),
      ...(value.modality == null ? {} : { modality: value.modality }),
      ...(value.explicitness == null ? {} : { explicitness: value.explicitness }),
      ...(value.sources == null
        ? {}
        : {
            sources: value.sources.map((source) =>
              ({
                ...(source.rawEventId == null ? {} : { rawEventId: source.rawEventId }),
                ...(source.quote == null ? {} : { quote: source.quote }),
              }),
            ),
          }),
    }),
  )

function withoutTypedDetails(fact: MemoryFactInput): MemoryFactInput {
  if (fact.predicate === undefined) return fact
  const { category: _category, cardinality: _cardinality, ...predicate } = fact.predicate
  return { ...fact, predicate }
}

const FactBatchSchema = z.object({
  memoryFacts: z.array(z.unknown()),
  episodeRelations: z.array(z.unknown()).optional().default([]),
})

export type DayPromptEntry = {
  readonly event: RawEventLike
  readonly attribution: EvoEventTag | undefined
  readonly memoryConfirmed?: boolean
  // Text limit; defaults to that of `eventText`.
  readonly textLimit?: number
}

// The line one event takes in the prompt. Packing by character budget measures exactly the line that is sent.
export function dayPromptEventLine(entry: DayPromptEntry): string {
  const { event, attribution, memoryConfirmed, textLimit } = entry
  return JSON.stringify({
    id: event.id,
    capturedAt: event.capturedAt,
    kind: event.content["kind"],
    text: eventText(event, textLimit),
    attribution,
    memoryConfirmed: memoryConfirmed ?? false,
  })
}

// Builds the prompt for one day's events: text entries use the original text, pages and files use the title plus the
// fetched text. `eventText` truncates each event so a long page cannot overflow one distillation context.
// `correction` is the caller's note correcting the previous distillation. With an empty correction the output is
// byte-identical to a prompt without one: the leaf cache fingerprint hashes this text, so existing caches keep
// matching.
export function dayPrompt(
  date: string,
  timezone: string,
  entries: readonly DayPromptEntry[],
  correction = "",
): string {
  const trimmedCorrection = correction.trim()
  const lines = [
    `Date: ${date}`,
    `Timezone: ${timezone}`,
    ...(trimmedCorrection === "" ? [] : [`Correction: ${trimmedCorrection}`]),
    `Raw events (${entries.length}):`,
    "",
  ]
  for (const entry of entries) lines.push(dayPromptEventLine(entry))
  return lines.join("\n")
}

// Length of the raw output excerpts attached to a malformed result, so the cause (an unstripped fence, truncation, an
// unknown field) can be told apart.
const RAW_EXCERPT = 400

function excerpt(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").trim()
  return flat.length > RAW_EXCERPT ? `${flat.slice(0, RAW_EXCERPT)}…` : flat
}

// Parses the model output; a Markdown `json` code fence is stripped first.
//
// An invalid fact is dropped alone and does not fail the batch: a failed batch leaves the day without a fingerprint,
// and one fact that never parses would keep the day from ever completing. As long as the `memoryFacts` array is
// structurally valid, field-level errors are isolated; even when every fact is dropped, the stored raw evidence is not
// overwritten.
//
// `keepTypedDetails` is passed only by the `typed_extraction` tier, whose prompt asks for `predicate.category` and
// `cardinality`. The default path drops them; otherwise `claims.predicate` and the claim content hash would vary with
// whether the model adds these keys, and the same fact would count as changed.
export function parseFacts(raw: string, options: { readonly keepTypedDetails?: boolean } = {}):
  | {
      readonly kind: "success"
      readonly facts: readonly MemoryFactInput[]
      readonly relations: readonly EpisodeRelationCandidate[]
      readonly droppedCount: number
      readonly droppedRelationCount: number
    }
  | { readonly kind: "malformed"; readonly reason: string } {
  const unfenced = raw.replace(/^```(?:json)?\s*/i, "").replace(/(?<!\s)\s*```\s*$/, "")
  const start = unfenced.indexOf("{")
  const end = unfenced.lastIndexOf("}")
  if (start < 0 || end <= start) {
    return { kind: "malformed", reason: `no complete JSON object in the reply: ${excerpt(raw)}` }
  }
  let decoded: unknown
  try {
    decoded = JSON.parse(unfenced.slice(start, end + 1))
  } catch (error) {
    if (error instanceof SyntaxError) {
      // The most common case: the output is truncated by `max_tokens` and the final `}` belongs to an incomplete
      // object.
      return { kind: "malformed", reason: `JSON syntax error (possibly truncated): ${excerpt(raw)}` }
    }
    throw error
  }
  const batch = FactBatchSchema.safeParse(decoded)
  if (!batch.success) {
    return { kind: "malformed", reason: `no memoryFacts array: ${excerpt(raw)}` }
  }
  const facts: MemoryFactInput[] = []
  let droppedCount = 0
  for (const candidate of batch.data.memoryFacts) {
    const parsed = FactSchema.safeParse(candidate)
    if (parsed.success) facts.push(options.keepTypedDetails === true ? parsed.data : withoutTypedDetails(parsed.data))
    else droppedCount += 1
  }
  const factsById = new Map(facts.map((fact) => [fact.id, fact]))
  const relations: EpisodeRelationCandidate[] = []
  let droppedRelationCount = 0
  for (const candidate of batch.data.episodeRelations) {
    const relation = parseEpisodeRelationCandidate(candidate)
    const subject = relation == null ? undefined : factsById.get(relation.subjectFactId)
    const object = relation == null ? undefined : factsById.get(relation.objectFactId)
    const endpointEvidence = new Set([
      ...(subject?.sources ?? []).flatMap((source) =>
        source.rawEventId == null || source.quote == null
          ? []
          : [episodeRelationEvidenceKey(source.rawEventId, source.quote)]
      ),
      ...(object?.sources ?? []).flatMap((source) =>
        source.rawEventId == null || source.quote == null
          ? []
          : [episodeRelationEvidenceKey(source.rawEventId, source.quote)]
      ),
    ])
    if (
      relation == null
      || subject == null
      || object == null
      || relation.subjectFactId === relation.objectFactId
      || relation.sources.some((source) =>
        !endpointEvidence.has(episodeRelationEvidenceKey(source.rawEventId, source.quote))
      )
    ) {
      droppedRelationCount += 1
      continue
    }
    relations.push(relation)
  }
  return { kind: "success", facts, relations, droppedCount, droppedRelationCount }
}

export function failedExtraction(error: unknown): ExtractionResult {
  return {
    kind: "failed",
    reason: error instanceof Error ? error.message : String(error),
  }
}
