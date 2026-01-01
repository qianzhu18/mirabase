import { z } from "zod"

import { ProcessingArtifactIdSchema } from "./ids.js"

const NonEmptyIdSchema = z.string().trim().min(1).max(256)
const OffsetSchema = z.number().int().finite().min(0)
const CoordinateSchema = z.number().finite().min(0).max(1)
const RegionSchema = z
  .object({
    x: CoordinateSchema,
    y: CoordinateSchema,
    width: CoordinateSchema,
    height: CoordinateSchema,
  })
  .strict()
  .refine((region) => region.width > 0 && region.height > 0, { message: "anchor region must have area" })
  .refine((region) => region.x + region.width <= 1 && region.y + region.height <= 1, {
    message: "anchor region must stay inside normalized bounds",
  })

const EntryAnchorSchema = z
  .object({ kind: z.literal("entry"), entry_id: NonEmptyIdSchema, version_id: NonEmptyIdSchema })
  .strict()
const ChunkAnchorSchema = z
  .object({
    kind: z.literal("chunk"),
    entry_id: NonEmptyIdSchema,
    version_id: NonEmptyIdSchema,
    chunk_id: NonEmptyIdSchema,
    start: OffsetSchema,
    end: OffsetSchema,
  })
  .strict()
  .refine((anchor) => anchor.end > anchor.start, { message: "chunk end must be greater than start" })
const ArtifactAnchorSchema = z
  .object({ kind: z.literal("artifact"), artifact_id: ProcessingArtifactIdSchema })
  .strict()
const SourceSpanAnchorSchema = z
  .object({ kind: z.literal("source-span"), source_id: NonEmptyIdSchema, start: OffsetSchema, end: OffsetSchema })
  .strict()
  .refine((anchor) => anchor.end > anchor.start, { message: "source span end must be greater than start" })
const WebLinkAnchorSchema = z
  .object({
    kind: z.literal("web-link"),
    url: z.string().url(),
    snapshot_hash: z.string().trim().min(1).max(256).optional(),
    selector: z.string().trim().min(1).max(512).optional(),
  })
  .strict()
const PdfPageAnchorSchema = z
  .object({ kind: z.literal("pdf-page"), artifact_id: ProcessingArtifactIdSchema, page: z.number().int().min(1), box: RegionSchema })
  .strict()
const ImageRegionAnchorSchema = z
  .object({ kind: z.literal("image-region"), artifact_id: ProcessingArtifactIdSchema })
  .merge(RegionSchema)
  .strict()
const AudioTimeRangeAnchorSchema = z
  .object({
    kind: z.literal("audio-time-range"),
    artifact_id: ProcessingArtifactIdSchema,
    start_ms: z.number().finite().min(0),
    end_ms: z.number().finite().min(0),
  })
  .strict()
  .refine((anchor) => anchor.end_ms > anchor.start_ms, { message: "audio end must be greater than start" })
const DomLocatorAnchorSchema = z
  .object({
    kind: z.literal("dom-locator"),
    artifact_id: ProcessingArtifactIdSchema,
    snapshot_hash: z.string().trim().min(1).max(256),
    selector: z.string().trim().min(1).max(512),
  })
  .strict()

export const ProcessingCitationAnchorSchema = z.discriminatedUnion("kind", [
  EntryAnchorSchema,
  ChunkAnchorSchema,
  ArtifactAnchorSchema,
  SourceSpanAnchorSchema,
  WebLinkAnchorSchema,
  PdfPageAnchorSchema,
  ImageRegionAnchorSchema,
  AudioTimeRangeAnchorSchema,
  DomLocatorAnchorSchema,
])
export type ProcessingCitationAnchor = z.infer<typeof ProcessingCitationAnchorSchema>

export function parseProcessingCitationAnchor(value: unknown): ProcessingCitationAnchor {
  return ProcessingCitationAnchorSchema.parse(value)
}
