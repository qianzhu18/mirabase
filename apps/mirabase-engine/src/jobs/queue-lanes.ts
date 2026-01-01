import { JOB_CLASS_NAMES, jobClassOf, type JobClass } from "./job-class.js"
import { JOB_STAGES, type JobStage } from "./types.js"

/**
 * The three queue lanes are the job classes (`jobs/job-class.ts`, `fair_class` from migration 0126) under their public
 * names: `fast` (text parsing, embedding, publish, projection, snapshot, delete), `media` (parsing of images, audio and
 * video) and `enrich` (model jobs after publish, and relate). Metrics and the operator view group by lane, which shows
 * whether the two slow lanes occupy all workers and hold back publish and projection.
 *
 * There is one classification: `fair_class` on the row, written by the enqueue trigger, and `jobClassOf` in TypeScript.
 * The same `parse` stage falls into `fast` or `media` depending on the original.
 */
export const QUEUE_LANES = [JOB_CLASS_NAMES[0], JOB_CLASS_NAMES[2], JOB_CLASS_NAMES[1]] as const
export type QueueLane = (typeof JOB_CLASS_NAMES)[JobClass]

/**
 * Returns the lane of a stored class number. An unknown number counts as the fast lane, like the trigger's `ELSE 0`.
 */
export function laneOfClass(fairClass: number): QueueLane {
  return fairClass === 1 || fairClass === 2 ? JOB_CLASS_NAMES[fairClass] : JOB_CLASS_NAMES[0]
}

/**
 * Returns the lane when only the stage name is known (process statistics have no original). `parse` counts as fast,
 * like the trigger without an original.
 */
export function laneOfStage(stage: string): QueueLane {
  return JOB_CLASS_NAMES[jobClassOf(stage)]
}

/**
 * Returns the stage if it is known. Any other name in the database (a stage queued by newer code during a rolling
 * upgrade) is reported as `other`, which keeps metric labels bounded.
 */
export function knownStage(stage: string): JobStage | "other" {
  return (JOB_STAGES as readonly string[]).includes(stage) ? (stage as JobStage) : "other"
}
