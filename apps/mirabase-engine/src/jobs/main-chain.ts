import type { JobStage } from "./types.js"

/**
 * Only these three stages advance a content version. Side stages, delete and projection are not part of the main chain.
 */
export const MAIN_CHAIN_STAGES = ["parse", "index", "publish"] as const satisfies readonly JobStage[]
export type MainChainStage = (typeof MAIN_CHAIN_STAGES)[number]

/**
 * Version status before each stage is enqueued. A retry resumes at the failed stage and does not repeat finished work.
 */
export const STAGE_ENTRY_STATUS = {
  parse: "accepted",
  index: "processing",
  publish: "indexed",
} as const satisfies Readonly<Record<MainChainStage, string>>

export function isMainChainStage(stage: string): stage is MainChainStage {
  return MAIN_CHAIN_STAGES.some((candidate) => candidate === stage)
}
