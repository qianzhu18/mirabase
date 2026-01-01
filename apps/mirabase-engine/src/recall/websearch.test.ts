import { afterEach, expect, test, vi } from "vitest"
import { createWebSearchProviderFromEnv } from "./websearch.js"

afterEach(() => vi.unstubAllGlobals())

test("retired search credentials cannot enable the web search fallback", async () => {
  const upstream = vi.fn()
  vi.stubGlobal("fetch", upstream)
  expect(await createWebSearchProviderFromEnv({ TAVILY_API_KEY: "retired" }).search("query")).toEqual([])
  expect(upstream).not.toHaveBeenCalled()
})

test("a TinyFish failure returns empty results and calls no other provider even when old credentials remain", async () => {
  const upstream = vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 }))
  vi.stubGlobal("fetch", upstream)
  expect(await createWebSearchProviderFromEnv({ TINYFISH_API_KEY: "configured", TAVILY_API_KEY: "retired" })
    .search("query")).toEqual([])
  expect(upstream).toHaveBeenCalledTimes(1)
  expect(new URL(String(upstream.mock.calls[0]?.[0])).origin).toBe("https://api.search.tinyfish.ai")
})
