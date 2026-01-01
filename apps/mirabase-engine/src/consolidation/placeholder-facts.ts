import type { DurableExtractionBatch } from "./consolidation-extraction.js"

/**
 * Placeholder facts: statements in which the model says that a value exists but was left out of memory ("The Globex
 * renewal code is recorded in globex.md; the value is not stored in this memory.", "值班文档记录了值班轮换口令，具体内容未存入
 * 记忆。"). Evaluating the distillation chain with a real model found them on every project: the model treated ordinary
 * identifiers (renewal codes, rotation codes, switch numbers) as credentials, dropped the value and wrote this sentence
 * instead. Such a statement answers nothing, hides the fact a question in scope needs, and reads as a memory.
 *
 * Which values are secret is not the model's decision. One definition holds for the whole developer API: a credential
 * is what `cloud-api/content-secrets.ts` matches, and it is masked where text leaves the process
 * (`MIRABASE_ANSWER_MASK_SECRETS`, `cloud-api/evidence-masking.ts`). The extraction prompt says so and asks for codes and
 * identifiers verbatim; this filter drops what the model writes anyway.
 *
 * Only sentences that say the value was withheld *from memory* or *for security/privacy* are matched: "The payment was
 * not recorded in the ledger" or "具体日期未确定" are facts of the document and stay.
 */
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  // "… is not stored in this memory", "… not reproduced here", "… not included in the memory".
  /\b(?:not|never)\s+(?:been\s+)?(?:stored|recorded|retained|kept|saved|included|reproduced|captured|copied|repeated|disclosed|shown)\s+(?:here\b|in\s+(?:(?:this|the|these|long-term|agent)\s+)?(?:memory|memories|fact|statement)\b)/iu,
  // "the value is not stored", "the code was not recorded".
  /\b(?:its|the|this|that)\s+(?:actual\s+|exact\s+|specific\s+)?(?:value|code|password|passphrase|passcode|secret|token|pin)\s+(?:itself\s+)?(?:is|was|has\s+been)\s+(?:not|never)\s+(?:stored|recorded|reproduced|included|shown|disclosed|kept)\b/iu,
  // "withheld for security reasons", "omitted due to privacy".
  /\b(?:withheld|redacted|omitted|masked|not\s+disclosed)\s+(?:here\s+)?(?:for|due\s+to|because\s+of)\s+(?:security|privacy|confidentiality|sensitivity)\b/iu,
  // "未存入记忆", "没有保存在长期记忆中", "不记录到本条记忆".
  /(?:未|没有|不)(?:被)?(?:存入|存储|保存|记录|收录|写入|纳入|放入|保留)(?:到|在|于|进)?(?:此|本|这条|该|长期)?(?:条)?记忆/u,
  // "出于安全考虑未记录具体口令", "因保密原因不列出".
  /(?:出于|基于|因|由于)(?:安全|隐私|保密)(?:考虑|原因|要求)?[，,]?\s*(?:未|不|没有)(?:被)?(?:记录|保存|存储|写出|列出|展示|透露|存入)/u,
]

/** Whether a distilled statement only says that a value was left out of memory. */
export function isPlaceholderStatement(statement: string): boolean {
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(statement))
}

/**
 * Drops placeholder facts from a distilled batch, with the relations that touch them (a relation to a missing endpoint
 * would fail the batch). Returns the batch unchanged when there is none.
 */
export function withoutPlaceholderFacts(batch: DurableExtractionBatch): { readonly batch: DurableExtractionBatch; readonly dropped: number } {
  const dropped = new Set(batch.facts.filter((fact) => isPlaceholderStatement(fact.statement)).map((fact) => fact.id))
  if (dropped.size === 0) return { batch, dropped: 0 }
  return {
    batch: {
      facts: batch.facts.filter((fact) => !dropped.has(fact.id)),
      relations: batch.relations.filter((relation) => !dropped.has(relation.subjectFactId) && !dropped.has(relation.objectFactId)),
    },
    dropped: dropped.size,
  }
}
