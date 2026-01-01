import { describe, expect, test, vi } from "vitest"

import { extractArticle, extractPageText, withoutLinkBars } from "./extract-article.js"
import { CRAWLER_UA, createSnapshotFetcherFromEnv, type SnapshotFetch } from "./snapshot.js"

// Usability audit,: URL ingest of ordinary public pages failed (a short page, a plain-text RFC in one
// <pre>, a site that refuses browser user agents from data centers), and a page kept its header buttons as text.

const SHORT_PAGE = `<!doctype html><html><head><title>Example Domain</title></head><body><div>
<h1>Example Domain</h1><p>This domain is for use in documentation examples without needing permission.</p>
<p><a href="https://iana.org/domains/example">Learn more</a></p></div></body></html>`

const PRE_PAGE = `<html><head><title>RFC 9999: Key words</title></head><body>
<nav><a href="/">Home</a> <a href="/search">Search</a></nav>
<pre>Network Working Group                                         A. Author
Request for Comments: 9999                                     March 2030

        <span class="h1">Key words for use in Examples</span>

1. MUST   This word means that the definition is an absolute
   requirement of the specification.
</pre><footer>Copyright notice</footer></body></html>`

describe("page text, the last level of parseUrl", () => {
  test("a short page that is not an article keeps its visible text", () => {
    expect(extractArticle(SHORT_PAGE, "https://short.test/")).toBeUndefined()
    const page = extractPageText(SHORT_PAGE, "https://short.test/")
    expect(page?.title).toBe("Example Domain")
    expect(page?.text).toContain("This domain is for use in documentation examples")
  })

  test("a page whose content is one <pre> keeps its lines and columns, without navigation or footer", () => {
    const page = extractPageText(PRE_PAGE, "https://rfc.test/rfc9999.html")
    expect(page?.text).toContain("Request for Comments: 9999                                     March 2030")
    expect(page?.text).toContain("1. MUST   This word means that the definition is an absolute\n   requirement")
    expect(page?.text).not.toContain("Home")
    expect(page?.text).not.toContain("Copyright notice")
  })

  test("a bare <pre> fragment without <html> or <body> is read too", () => {
    const fragment = "<pre>Network Working Group\n\n   This document specifies an Internet Best Current Practices for the\n   Internet Community.</pre>"
    expect(extractPageText(fragment, "https://rfc.test/rfc2119.html")?.text).toContain("   This document specifies an Internet Best Current Practices")
  })

  test("an empty shell yields nothing", () => {
    expect(extractPageText("<html><body><nav><a href='/'>Home</a></nav><div id='root'></div></body></html>", "https://spa.test/")).toBeUndefined()
  })
})

describe("link bars", () => {
  test("a row of buttons is dropped; a line with text or a single link stays", () => {
    const markdown = [
      "Memory for agents.",
      "[Connect to the API](https://x.test/#start)[Docs](https://x.test/developers)[Sign in](https://console.x.test/)",
      "Read the [guide](https://x.test/guide) first.",
      "- [Reference](https://x.test/ref)",
      "[Home](https://x.test/) | [Blog](https://x.test/blog)",
    ].join("\n")
    expect(withoutLinkBars(markdown)).toBe([
      "Memory for agents.",
      "Read the [guide](https://x.test/guide) first.",
      "- [Reference](https://x.test/ref)",
    ].join("\n"))
  })
})

describe("fetching a page", () => {
  const resolveHost = vi.fn(() => Promise.resolve(["93.184.216.34"]))
  const ARTICLE = "<html><body><article><p>Body text of the page.</p></article></body></html>"

  test("a page refused to the browser user agent is fetched once more as a declared crawler", async () => {
    const agents: string[] = []
    const fetch: SnapshotFetch = (_url, init) => {
      const agent = new Headers(init.headers).get("user-agent") ?? ""
      agents.push(agent)
      return Promise.resolve(agent === CRAWLER_UA
        ? new Response(ARTICLE, { headers: { "content-type": "text/html; charset=utf-8" } })
        : new Response("Please set a user-agent and respect our robot policy", { status: 403 }))
    }
    const html = await createSnapshotFetcherFromEnv({}, { fetch, resolveHost }).fetchPageHtml("https://wiki.test/Hash_table")
    expect(html).toContain("Body text of the page.")
    expect(agents).toHaveLength(2)
    expect(agents[1]).toBe(CRAWLER_UA)
  })

  test("a 404 is not retried, and a private address is never fetched by either attempt", async () => {
    const missing = vi.fn<SnapshotFetch>(() => Promise.resolve(new Response("gone", { status: 404 })))
    await expect(createSnapshotFetcherFromEnv({}, { fetch: missing, resolveHost }).fetchPageHtml("https://site.test/x")).rejects.toThrow(/snapshot fetch failed/)
    expect(missing).toHaveBeenCalledTimes(1)
    const privateFetch = vi.fn<SnapshotFetch>(() => Promise.resolve(new Response(ARTICLE)))
    const privateHost = vi.fn(() => Promise.resolve(["10.0.0.5"]))
    await expect(createSnapshotFetcherFromEnv({}, { fetch: privateFetch, resolveHost: privateHost }).fetchPageHtml("https://intranet.test/"))
      .rejects.toThrow(/snapshot fetch failed/)
    expect(privateFetch).not.toHaveBeenCalled()
  })

  test("a text/plain page is returned as one escaped <pre>", async () => {
    const fetch: SnapshotFetch = () => Promise.resolve(new Response("RFC text <not markup> & more", { headers: { "content-type": "text/plain; charset=utf-8" } }))
    const html = await createSnapshotFetcherFromEnv({}, { fetch, resolveHost }).fetchPageHtml("https://rfc.test/rfc9999.txt")
    expect(html).toContain("<pre>RFC text &lt;not markup&gt; &amp; more</pre>")
  })
})
