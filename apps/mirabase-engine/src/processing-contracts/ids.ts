import { z } from "zod"

const ProcessingIdValueSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)

export const ProcessingIdSchema = ProcessingIdValueSchema.brand("ProcessingId")
export type ProcessingId = z.infer<typeof ProcessingIdSchema>

export const ProcessingRunIdSchema = ProcessingIdValueSchema.brand("ProcessingRunId")
export type ProcessingRunId = z.infer<typeof ProcessingRunIdSchema>

export const ProcessingArtifactIdSchema = ProcessingIdValueSchema.brand("ProcessingArtifactId")
export type ProcessingArtifactId = z.infer<typeof ProcessingArtifactIdSchema>

export const ProcessingJobIdSchema = ProcessingIdValueSchema.brand("ProcessingJobId")
export type ProcessingJobId = z.infer<typeof ProcessingJobIdSchema>

export function parseProcessingId(value: unknown): ProcessingId {
  return ProcessingIdSchema.parse(value)
}

export function parseProcessingRunId(value: unknown): ProcessingRunId {
  return ProcessingRunIdSchema.parse(value)
}

export function parseProcessingArtifactId(value: unknown): ProcessingArtifactId {
  return ProcessingArtifactIdSchema.parse(value)
}

export function parseProcessingJobId(value: unknown): ProcessingJobId {
  return ProcessingJobIdSchema.parse(value)
}
