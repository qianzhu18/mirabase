import { CLASSIFIER_PROMPT_VERSION } from "../adapters/llm.js"
import type { Engine } from "../engine.js"
import {
  markLatestPublishedVersions,
  type VersionMarkerResult,
  type VersionMarkerTarget,
} from "./version-marker.js"

/**
 * Key prefix of the classified marker, including the prompt version.
 *
 * When the version changes, old markers (`classified:v1:xxx`) no longer match and every entry is classified again. This
 * is the only way a prompt change takes effect, since a classified entry is otherwise never sent to the model again.
 * Meta rows of older versions are left in place; no query reads them.
 *
 * Every place that builds this key must use this constant, not a literal.
 */
export const CLASSIFICATION_KEY_PREFIX = `classified:v${CLASSIFIER_PROMPT_VERSION}:`

export function markEntriesClassified(
  engine: Engine,
  targets: readonly VersionMarkerTarget[],
): Promise<VersionMarkerResult> {
  return markLatestPublishedVersions(engine, CLASSIFICATION_KEY_PREFIX, targets)
}
