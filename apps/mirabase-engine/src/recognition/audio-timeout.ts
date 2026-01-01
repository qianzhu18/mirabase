/** Shared host budget; diarization must leave room for the existing sync fallback. */
export function scaledAudioTimeoutMs(durationMs: number | undefined): number {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return 600_000
  return Math.min(6 * 60 * 60_000, Math.max(600_000, Math.round(5 * 60_000 + durationMs)))
}
