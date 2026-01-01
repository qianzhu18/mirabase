export const CONTENT_ROLES = ["consumed", "inspiration", "authored"] as const
export type ContentRole = (typeof CONTENT_ROLES)[number]

export const USER_RELATIONS = ["personal", "external", "mixed", "unknown"] as const
export type UserRelation = (typeof USER_RELATIONS)[number]

/**
 * Length bounds of automatic topic words; the existing tag vocabulary only supplies names that can be kept as they are.
 */
export const MAX_EVENT_TOPIC_CHARS = 32

/**
 * The model's judgement of whether the item is worth reading over time; absent means older data not yet assessed, and
 * no category bucket stands in for it.
 */
export const READING_SUITABILITIES = ["readable", "not_readable", "uncertain"] as const
export type ReadingSuitability = (typeof READING_SUITABILITIES)[number]

export type EventSourceMetadata = {
  readonly sourceType: string
  readonly captureKind: string
  readonly capturedAt?: string
  readonly canonicalUrl?: string
  readonly title?: string
}

export const CLASSIFICATION_STATES = ["auto", "needs_confirmation"] as const
export type ClassificationState = (typeof CLASSIFICATION_STATES)[number]

/**
 * Below this confidence an item is not filed automatically; the user confirms it instead.
 *
 * The value matches the bands in the classification prompt: 0.6 is the lower edge of the band "the evidence is indirect
 * and has to be inferred from the topic, but still points to one clear category"; below 0.6 is "no recognisable
 * evidence / looks like several categories / only picked the default bucket". The threshold and the prompt are **a
 * pair**: change either one and you must change the other, then bump `CLASSIFIER_PROMPT_VERSION` so stored items are
 * classified again.
 */
export const CLASSIFICATION_CONFIRM_THRESHOLD = 0.6

/**
 * Classification confidence → the **orthogonal axis** "needs confirmation / classified".
 *
 * **Why `classificationStatus` does not get a `needs_confirmation` value**: that adds an enum member, and the frozen
 * surface only promises "response shapes only gain fields, never lose them"; it never promised that a status could gain
 * values. Older clients that receive an unknown value fall into their own default branch. This is the same rule that
 * gave `accepted` a separate `accepted_state`, for the same reason.
 *
 * The three results each have an exact meaning, and there is no fourth:
 * - `undefined`: the axis does not apply. Either the item is not classified yet (`classified === false`), or it is an
 *   old row written before migration 0040 (`confidence` is NULL; it was never measured).
 * - `needs_confirmation`: measured, below the threshold.
 * - `auto`: measured, at or above the threshold.
 *
 * `GET /v1/event-tags` and `GET /v1/sync/changes` both call this instead of each writing its own comparison: the side
 * where two copies of the threshold drift apart is the hole.
 */
export function classificationState(
  classified: boolean,
  confidence: number | null | undefined,
): ClassificationState | undefined {
  if (!classified) return undefined
  if (confidence === null || confidence === undefined) return undefined
  return confidence < CLASSIFICATION_CONFIRM_THRESHOLD ? "needs_confirmation" : "auto"
}

export type EvoEventTag = {
  readonly rawEventId: string
  readonly collection: string
  readonly topics?: readonly string[]
  readonly contentRole: ContentRole
  readonly userRelation: UserRelation
  readonly relationReason: string
  /**
   * The model's own confidence in the classification, in `[0,1]`. Absent means the axis does not apply (an old row,
   * never measured).
   */
  readonly confidence?: number
  readonly classificationState?: ClassificationState
  readonly readingSuitability?: ReadingSuitability
  readonly sourceMetadata: EventSourceMetadata
}

