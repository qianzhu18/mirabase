/**
 * Wakes the runner in the same process: a manual trigger notifies it right after the request commits instead of waiting
 * for the next round. Other processes rely on periodic claiming; the notification is only a hint and losing it does not
 * affect correctness.
 */
const listeners = new Set<() => void>()

export function onDreamQueued(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function wakeDreamRunner(): void {
  for (const listener of listeners) listener()
}
