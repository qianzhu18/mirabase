import { AsyncLocalStorage } from "node:async_hooks"

import type { AuthContext } from "./model.js"

/**
 * Carries an already-authenticated MCP principal into the in-process authoritative REST bridge.
 *
 * Delegated JWTs are public-MCP-only, so the bridge deliberately does not replay them to a REST
 * route. The AsyncLocalStorage value is reachable only from the server's own dispatch call chain;
 * an external REST request cannot manufacture it with a header or body field.
 */
const internalCloudAuth = new AsyncLocalStorage<AuthContext>()

export function runWithInternalCloudAuth<T>(
  auth: AuthContext,
  callback: () => T,
): T {
  return internalCloudAuth.run(auth, callback)
}

export function currentInternalCloudAuth(): AuthContext | undefined {
  return internalCloudAuth.getStore()
}
