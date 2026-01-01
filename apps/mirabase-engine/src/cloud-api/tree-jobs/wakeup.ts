/**
 * Wakes executors in the same process: the request that creates a job calls it right after commit instead of waiting
 * for the 2-second round. Other processes rely on the 2-second periodic claim. The notification is only a hint; losing
 * one does not affect correctness.
 */
const listeners = new Set<() => void>()

export function onTreeJobQueued(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function wakeTreeJobRunner(): void {
  for (const listener of listeners) listener()
}
