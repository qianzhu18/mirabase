import type { Engine } from "../engine.js"
import {
  markLatestPublishedVersions,
  type VersionMarkerResult,
  type VersionMarkerTarget,
} from "./version-marker.js"

export const UNDERSTANDING_KEY_PREFIX = "understood:"

/**
 * Records that the latest version of each entry completed the understanding
 * stage. Storing the version id makes any later edit automatically pending
 * again without a cleanup pass.
 */
export async function markEntriesUnderstood(
  engine: Engine,
  targets: readonly VersionMarkerTarget[],
): Promise<VersionMarkerResult> {
  return markLatestPublishedVersions(engine, UNDERSTANDING_KEY_PREFIX, targets)
}
