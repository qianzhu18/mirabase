import { z } from "zod"

import { admitProviderCall, elapsedMs, neverSent, resolveProviderStage, safeRecord, type ProviderCall, type ProviderCallRecorder } from "../observability/provider-calls.js"
import { isSpendRefused } from "../processing-contracts/balance-insufficient.js"
import { providerRegistries } from "../adapters/registry/ports.js"
import { unknownProviderMessage } from "../adapters/registry/registry.js"

// Optional TinyFish web search: supplements local memory evidence when the
// caller sets webSearch=true. Web findings never enter structured citations
// (those are reserved for user memory); they surface as links in the answer.

export type WebSearchResult = {
  readonly title: string
  readonly url: string
  readonly content: string
}

export interface WebSearchProvider {
  readonly search: (query: string) => Promise<readonly WebSearchResult[]>
}

const TinyFishResponseSchema = z.object({
  results: z
    .array(
      z.object({
        title: z.string(),
        url: z.string(),
        snippet: z.string(),
      }),
    )
    .max(20)
    .default([]),
})

type EnvMap = Record<string, string | undefined>

export const disabledWebSearchProvider: WebSearchProvider = {
  async search() {
    return []
  },
}

/**
 * The "model" in the usage ledger: TinyFish search is billed per call and has no model name, so the endpoint name is
 * recorded.
 */
export const TINYFISH_SEARCH_MODEL = "tinyfish-search"

export function createWebSearchProviderFromEnv(
  env: EnvMap = process.env,
  telemetry: { readonly recorder?: ProviderCallRecorder } = {},
): WebSearchProvider {
  // `MIRABASE_WEB_SEARCH`: unset or `tinyfish` searches only when `TINYFISH_API_KEY` is configured; `none` turns it
  // off; any other name is looked up in the plugin table.
  const mode = env["MIRABASE_WEB_SEARCH"]?.trim().toLowerCase() ?? ""
  if (mode === "none") return disabledWebSearchProvider
  if (mode !== "" && mode !== "tinyfish") {
    const plugin = providerRegistries.web_search.create(mode, { env, ...(telemetry.recorder === undefined ? {} : { recorder: telemetry.recorder }) })
    if (plugin === undefined) throw new Error(unknownProviderMessage("MIRABASE_WEB_SEARCH", mode, "web_search", providerRegistries.web_search))
    return plugin
  }
  const apiKey = env["TINYFISH_API_KEY"]?.trim()
  if (apiKey === undefined || apiKey.length === 0) return disabledWebSearchProvider

  return {
    async search(query) {
      // Monthly model quota of the free plan: reserved per call (`developer-api/model-budget.ts`). Web search
      // supplements the answer, so when the quota is exhausted it returns nothing, like a failed search, and the answer
      // does not fail. An error while checking the quota (a database error) is still thrown.
      let admission: Awaited<ReturnType<typeof admitProviderCall>>
      try {
        admission = await admitProviderCall(telemetry.recorder, () => ({
          stage: resolveProviderStage("web_search"), provider: "tinyfish", model: TINYFISH_SEARCH_MODEL, units: 1, unit: "calls",
        }))
      } catch (error) {
        if (isSpendRefused(error)) return []
        throw error
      }
      // Usage ledger: one row per request, counted per call (units = 1).
      let outcome: "ok" | "error" = "error"
      // A failure during connection means no search was sent, so the call is not counted.
      let notSent = false
      const started = performance.now()
      try {
        const url = new URL("https://api.search.tinyfish.ai")
        url.searchParams.set("query", query)
        const response = await fetch(url, {
          method: "GET",
          headers: { "X-API-Key": apiKey, accept: "application/json" },
          signal: AbortSignal.timeout(20_000),
        })
        if (!response.ok) return []
        const parsed = TinyFishResponseSchema.safeParse(await response.json())
        if (!parsed.success) return []
        outcome = "ok"
        return parsed.data.results.slice(0, 5).map((result) => ({
          title: result.title,
          url: result.url,
          content: result.snippet.slice(0, 800),
        }))
      } catch (error) {
        notSent = neverSent(error)
        return []
      } finally {
        const recorded: ProviderCall = {
          stage: resolveProviderStage("web_search"),
          provider: "tinyfish",
          model: TINYFISH_SEARCH_MODEL,
          ...(notSent ? { unbilled: true as const } : { units: 1, unit: "calls" as const }),
          estimated: false,
          outcome,
          latencyMs: elapsedMs(started),
        }
        safeRecord(telemetry.recorder, recorded)
        admission.release([recorded])
      }
    },
  }
}
