/**
 * In-process hint that change events were committed. The webhook worker subscribes so it does not wait for its next
 * poll. A lost hint does not affect correctness: periodic claiming covers other processes.
 */
const listeners = new Set<() => void>()

export function onChangesCommitted(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyChangesCommitted(): void {
  for (const listener of listeners) listener()
}
