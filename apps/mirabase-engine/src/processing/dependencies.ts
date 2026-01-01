import {
  FINGERPRINT_COMPONENTS,
  type FingerprintComponent,
  type FingerprintComponentHashes,
} from "./fingerprint.js"

export const REPROCESS_ROOT_STAGES = ["parse", "index"] as const
export type ReprocessRootStage = (typeof REPROCESS_ROOT_STAGES)[number]

const NORMALIZE_DEPENDENCIES = new Set<FingerprintComponent>([
  "source_bytes",
  "source_artifact",
  "normalize_prompt",
  "normalize_schema",
  "normalize_provider",
  "normalize_model",
  "normalize_config",
  "correction",
  "timezone",
])

const INDEX_DEPENDENCIES = new Set<FingerprintComponent>([
  "index_prompt",
  "index_schema",
  "index_provider",
  "index_model",
  "index_config",
])

export function changedFingerprintComponents(
  previous: FingerprintComponentHashes | undefined,
  current: FingerprintComponentHashes,
): readonly FingerprintComponent[] {
  if (previous === undefined) return FINGERPRINT_COMPONENTS
  return FINGERPRINT_COMPONENTS.filter((component) => previous[component] !== current[component])
}

export function affectedRootStages(
  previous: FingerprintComponentHashes | undefined,
  current: FingerprintComponentHashes,
): readonly ReprocessRootStage[] {
  const changed = changedFingerprintComponents(previous, current)
  if (changed.length === 0) return []
  if (changed.some((component) => NORMALIZE_DEPENDENCIES.has(component))) return ["parse"]
  if (changed.some((component) => INDEX_DEPENDENCIES.has(component))) return ["index"]
  return []
}

export function componentsForStage(stage: ReprocessRootStage): readonly FingerprintComponent[] {
  switch (stage) {
    case "parse":
      return FINGERPRINT_COMPONENTS.filter((component) => NORMALIZE_DEPENDENCIES.has(component))
    case "index":
      return FINGERPRINT_COMPONENTS.filter((component) => INDEX_DEPENDENCIES.has(component))
  }
}
