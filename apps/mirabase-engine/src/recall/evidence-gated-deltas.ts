/**
 * Gates model deltas on evidence verification.
 *
 * Generation takes seconds, and during it an entry can be deleted or access to a Space revoked. Deltas are buffered and
 * released only after a verification that started after they were produced passes; only the part buffered before that
 * verification started is sent. On failure the buffer is dropped, the model is stopped and nothing more is sent.
 * Verification runs when the first delta arrives and then at most once every `intervalMs`.
 *
 * If verification throws, nothing is released and no further verification runs; the buffer is kept for the caller's
 * final verification after generation ends.
 */
export type EvidenceGatedDeltas = {
  /** Delta callback for the model: buffers the text, never sends it directly. */
  push(text: string): void
  /** True once the evidence was deleted or revoked during generation; no further delta is sent. */
  readonly revoked: boolean
  /**
   * Call when generation ends: stops periodic verification and waits for the one in flight. After it returns, `revoked`
   * is final. The remaining buffer is not sent; the caller runs the final verification and then calls `flush()` or
   * discards it.
   */
  settle(): Promise<void>
  /** Sends the remaining buffer after the final verification passes. */
  flush(): void
}

export const EVIDENCE_GATE_INTERVAL_MS = 1_000

export function createEvidenceGatedDeltas(options: {
  readonly emit: (text: string) => void
  /** Resolves to true while the evidence is still valid. */
  readonly verify: () => Promise<boolean>
  /** Called when verification finds the evidence changed, so the caller can stop the model. */
  readonly onRevoked: () => void
  readonly intervalMs?: number
  readonly now?: () => number
}): EvidenceGatedDeltas {
  const intervalMs = options.intervalMs ?? EVIDENCE_GATE_INTERVAL_MS
  const now = options.now ?? Date.now
  let buffer: string[] = []
  let revoked = false
  let halted = false
  let settling = false
  let inFlight: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastCheckStartedAt: number | undefined

  const emitAll = (items: readonly string[]): void => {
    for (const item of items) options.emit(item)
  }

  const startCheck = (): void => {
    lastCheckStartedAt = now()
    // Release only what was buffered before the verification started: later deltas may have been produced after the
    // verification read the database.
    const covered = buffer.length
    inFlight = options.verify().then(
      (current) => {
        if (revoked || halted) return
        if (!current) {
          revoked = true
          buffer = []
          options.onRevoked()
          return
        }
        emitAll(buffer.slice(0, covered))
        buffer = buffer.slice(covered)
      },
      () => {
        // A failed verification releases nothing and stops further verification; the final verification decides the
        // outcome.
        halted = true
      },
    ).finally(() => {
      inFlight = undefined
      schedule()
    })
  }

  const schedule = (): void => {
    if (revoked || halted || settling || inFlight !== undefined || timer !== undefined || buffer.length === 0) return
    const wait = lastCheckStartedAt === undefined ? 0 : Math.max(0, lastCheckStartedAt + intervalMs - now())
    if (wait === 0) {
      startCheck()
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      schedule()
    }, wait)
  }

  return {
    push(text) {
      if (revoked || text === "") return
      buffer.push(text)
      schedule()
    },
    get revoked() {
      return revoked
    },
    async settle() {
      settling = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      while (inFlight !== undefined) await inFlight
    },
    flush() {
      if (revoked) return
      const rest = buffer
      buffer = []
      emitAll(rest)
    },
  }
}
