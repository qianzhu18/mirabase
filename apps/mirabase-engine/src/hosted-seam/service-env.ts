/**
 * Variables that only the hosted, multi-tenant service sets: the console, prepaid tokens and the MCP authorization
 * server. Two start-up checks read this one list:
 *
 * - the open build refuses to start with any of them on (`assertNoHostedConfiguration` in `app-shell.ts`), instead of
 *   silently ignoring a feature it does not have;
 * - a process with any of them on refuses to load provider plugins (`adapters/registry/plugins.ts`): it serves tenants
 *   that do not know each other, and a plugin runs with the engine's privileges across all of them.
 */
export const HOSTED_SERVICE_ENV = ["MIRABASE_CONSOLE_ORIGIN", "MIRABASE_DEVELOPER_BILLING", "MIRABASE_MCP_OAUTH"] as const

/** Unset, empty and `off` are "not configured". */
export function hostedServiceVariablesOn(env: Readonly<Record<string, string | undefined>>): string[] {
  return HOSTED_SERVICE_ENV.filter((name) => {
    const value = env[name]?.trim()
    return value !== undefined && value !== "" && value !== "off"
  })
}
