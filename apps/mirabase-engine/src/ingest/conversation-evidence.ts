import { memoryEvidenceEnabled } from "../developer-api/config.js"
import { AGENT_CONVERSATION_SOURCE_TYPE } from "../entries/source-types.js"

type EnvMap = Readonly<Record<string, string | undefined>>

/**
 * Returns whether a `/v2` conversation batch is distilled in evidence mode: per window, with typed fields and
 * registered entities. Only conversations written through `POST /v2/spaces/{s}/ingest` have `conversation_review`; entries
 * of other deployment modes have null, so the switch never affects them.
 *
 * Attribute revision edges follow the same test, but the timeline is ordered only within the one memory cell of the
 * entry's Space (`versionLinks` in `stage-distill.ts`, `AttributePartition` in `consolidation/attribute-revision.ts`).
 */
export function conversationEvidenceExtraction(
  env: EnvMap,
  target: { readonly source_type: string; readonly conversation_review: string | null },
): boolean {
  if (target.source_type !== AGENT_CONVERSATION_SOURCE_TYPE || target.conversation_review === null) return false
  return memoryEvidenceEnabled(env)
}
