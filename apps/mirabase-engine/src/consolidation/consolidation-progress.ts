export type ConsolidationProgress = {
  readonly running: boolean
  readonly stage: "idle" | "indexing" | "classifying" | "understanding"
  readonly totalItems: number
  readonly processedItems: number
  readonly organizedCount: number
  readonly totalDays: number
  readonly processedDays: number
  readonly factCount: number
  readonly lastError?: string
}
