/**
 * Tenant scope middleware for cloud requests.
 *
 * Why a middleware: the tenant of a cloud request is known only after verifying the JWT and reading the directory, so
 * `app.ts` can only start with the process tenant. Narrowing must wrap all remaining handler code in a callback, which
 * cannot be done inside the handler: calling `AsyncLocalStorage.enterWith` in an awaited function is not visible to the
 * caller, because the context of the continuation is bound at the await. It also means cloud routes need not each
 * remember to wrap themselves; a route that forgot would query the data of a real tenant with the process tenant, RLS
 * would return no rows, and everything would be a 404.
 *
 * Why failures are not reported here: this layer handles scope only, not authentication. A missing Bearer, an expired
 * token or an unknown principal passes through, and the `authenticateCloudRequest` call of the route produces the
 * 401/403 and error envelope. Error semantics must be decided in one place: answering 401 here would change the
 * existing order in which some routes check forbidden body fields before the token.
 *
 * Passing through is safe: a request without a tenant scope stays under the process tenant from `app.ts`, which sees no
 * cloud tenant data. The failure direction is finding nothing, never finding the data of another tenant.
 */

import type { MiddlewareHandler } from "hono"

import { runInTenantScope } from "@mirabase/database"
import { runWithFields } from "../observability/context.js"

import type { AuthContext, AuthServices } from "../access/auth/index.js"
import { isAccountDenial, resolveAuthContext } from "../access/auth/index.js"
import { currentInternalCloudAuth } from "../access/auth/internal-request-context.js"
import { noteCloudAttribution, type CloudHonoEnv } from "./http.js"

/**
 * Resolves the identity early; returns undefined when it cannot (never throws, see the file header).
 *
 * The body is not passed: this layer cannot and should not read the request body. Forbidden body fields are still
 * checked by the call in the route, in the same order.
 *
 * Tokens are not pre-filtered by JWT shape: the token format belongs to the verifier, and a regex here would duplicate
 * that decision (the test verifier accepts `Bearer alice`). The production verifier parses the compact form locally
 * first and returns undefined on mismatch without network cost (`parseCompactJwt` in `supabase-verifier.ts`), so an evo
 * legacy key costs only a local string check here.
 */
async function tryResolve(
  authorization: string | undefined,
  query: Record<string, string[]>,
  services: AuthServices,
  raiseAccountDenial: boolean,
): Promise<AuthContext | undefined> {
  if (authorization === undefined) return undefined
  try {
    return await resolveAuthContext({ authorization, query }, services)
  } catch (error) {
    if (raiseAccountDenial && isAccountDenial(error)) throw error
    // No resolvable identity means no identity. The real error comes from the call in the route; swallowing it here is
    // deliberate.
    return undefined
  }
}

/**
 * `raiseAccountDenial`: passed by the developer API so that a pending or rejected account gets 403 here. It is not left
 * to the call in the route: some routes read the body first, and a bad body would show a pending key 400/422, while
 * every call from such an account must get the same answer. The App does not pass it.
 */
export function cloudTenantScope(
  services: AuthServices,
  raiseAccountDenial: (path: string) => boolean = () => false,
): MiddlewareHandler<CloudHonoEnv> {
  return async (context, next) => {
    // In-process MCP resource dispatch carries the already-verified principal without replaying a
    // delegated JWT onto the public REST surface. It still must re-enter the tenant scope here:
    // app-level middleware starts every nested request at the process tenant before this layer.
    const internal = currentInternalCloudAuth()
    const auth = internal
      ?? await tryResolve(context.req.header("authorization"), context.req.queries(), services, raiseAccountDenial(context.req.path))
    if (auth === undefined) {
      await next()
      return
    }
    // Attach the result to the request so `authenticateCloudRequest` in the route reuses it; otherwise every cloud
    // request would verify the signature and read the directory twice.
    context.set("cloudAuth", auth)
    // The in-process hop from an MCP tool to `/v2` is not metered again: the outer `/mcp` request already was.
    // Attribution is still recorded, against the more specific route.
    noteCloudAttribution(context, auth, { metered: internal === undefined })
    // Database authorization and log attribution are two deliberately separate AsyncLocalStorage instances, and both
    // must wrap downstream once the tenant is narrowed. The `run` callback boundary restores the outer tenant when the
    // request ends, so interleaved requests cannot overwrite each other.
    await runWithFields({ tenant: auth.tenant_id }, () => runInTenantScope(auth.tenant_id, next))
  }
}
