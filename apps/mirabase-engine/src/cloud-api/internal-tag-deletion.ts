import { AsyncLocalStorage } from "node:async_hooks"

// A server-only restriction on the REST bridge, never accepted from public headers or input.
// Keep the App's historical delete behavior while MCP can only undo an unused tag creation.
const unusedTagDeletion = new AsyncLocalStorage<true>()

export function runWithUnusedTagDeletion<T>(callback: () => T): T {
  return unusedTagDeletion.run(true, callback)
}

export function requiresUnusedTagDeletion(): boolean {
  return unusedTagDeletion.getStore() === true
}
