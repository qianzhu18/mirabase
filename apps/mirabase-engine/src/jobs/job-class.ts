import type { JobStage } from "./types.js"

/**
 * Job class (`fair_class`, migration 0126). 0 is the fast class: text parsing, embedding, publish, projection, snapshot
 * and delete, the work that makes content searchable or removes it. 1 is enrich: model jobs after publish, and relate.
 * 2 is media: parsing of images, audio and video.
 *
 * The database decides the class in the trigger `assign_job_fair_rank` at enqueue and stores it on the row (core
 * migration 3 added `cue` to class 1). This is the
 * same rule in TypeScript, used to group metrics, the operator view and processing progress; `job-class.test.ts`
 * reconciles the two. A change must be made on both sides, with a migration that rewrites the trigger and backfills
 * queued rows. The public names and values are stable.
 */
export type JobClass = 0 | 1 | 2

export const JOB_CLASS_NAMES = { 0: "fast", 1: "enrich", 2: "media" } as const satisfies Record<JobClass, string>

export const ENRICH_JOB_STAGES = ["relate", "classify", "summarize", "distill", "cue"] as const satisfies readonly JobStage[]

/**
 * File extensions treated as audio, video or image (the regular expression of the trigger). SVG is parsed as text and
 * is not included.
 */
const MEDIA_FILENAME = /[.](png|jpe?g|gif|webp|heic|heif|tiff?|bmp|mp3|m4a|wav|aac|ogg|oga|flac|opus|amr|mp4|m4v|mov|mkv|webm|avi)$/u

/** The mime type and file name of the version's original (`captures.meta`). Omitted for jobs without an original. */
export type JobClassCapture = { readonly mime?: string | null; readonly filename?: string | null }

export function isMediaCapture(capture: JobClassCapture): boolean {
  const mime = (capture.mime ?? "").toLowerCase()
  const filename = (capture.filename ?? "").toLowerCase()
  return /^(audio|video)\//u.test(mime) || (/^image\//u.test(mime) && !/^image\/svg/u.test(mime)) || MEDIA_FILENAME.test(filename)
}

/** Returns the class of a job. An unknown stage counts as the fast class, like the trigger (`CASE … ELSE 0`). */
export function jobClassOf(stage: string, capture?: JobClassCapture): JobClass {
  if ((ENRICH_JOB_STAGES as readonly string[]).includes(stage)) return 1
  if (stage === "parse" && capture !== undefined && isMediaCapture(capture)) return 2
  return 0
}
