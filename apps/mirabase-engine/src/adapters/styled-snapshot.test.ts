import { parseHTML } from "linkedom"
import { expect, test } from "vitest"

import { sanitizeStyledSnapshot } from "./styled-snapshot.js"

test("the reading snapshot keeps styles, data content, passive https resources and navigation links", () => {
  const result = sanitizeStyledSnapshot(`<!doctype html><html><head>
    <link rel="stylesheet" href="https://cdn.example.test/site.css">
    <style>@import "https://cdn.example.test/theme.css";
      @font-face {font-family: saved; src: url(https://cdn.example.test/font.woff2)}
      main {background-image:url(data:image/png;base64,AAAA);color:red}</style>
    </head><body><main style="background:url(https://cdn.example.test/bg.png)">
    <img src="data:image/png;base64,AAAA"><img src="https://cdn.example.test/image.png">
    <picture><source srcset="data:image/png;base64,AAAA 1x, https://cdn.example.test/large.png 2x, http://bad.test/img.png 3x">
    <img srcset="http://bad.test/img.png 1x, https://cdn.example.test/ok.png 2x"></picture>
    <a href="http://example.test/next">下一页</a><svg><image href="data:image/png;base64,AAAA"></image></svg>
    </main></body></html>`)
  expect(result).toBeDefined()
  const { document } = parseHTML(result ?? "")
  expect(document.querySelector("link")?.getAttribute("href")).toBe("https://cdn.example.test/site.css")
  expect(document.querySelector("style")?.textContent).toContain('@import "https://cdn.example.test/theme.css"')
  expect(document.querySelector("style")?.textContent).toContain("url(https://cdn.example.test/font.woff2)")
  expect(document.querySelector("style")?.textContent).toContain("data:image/png;base64,AAAA")
  expect(document.querySelector("main")?.getAttribute("style")).toContain("https://cdn.example.test/bg.png")
  expect(document.querySelector("source")?.getAttribute("srcset")).toBe("data:image/png;base64,AAAA 1x, https://cdn.example.test/large.png 2x")
  expect(document.querySelector("img[srcset]")?.getAttribute("srcset")).toBe("https://cdn.example.test/ok.png 2x")
  expect(document.querySelector("a")?.getAttribute("href")).toBe("http://example.test/next")
  expect(document.querySelector("image")?.getAttribute("href")).toBe("data:image/png;base64,AAAA")
  expect(result).not.toContain("bad.test")
})

test("the reading snapshot does not execute, submit, auto-navigate or load non-passive resources", () => {
  const result = sanitizeStyledSnapshot(`<html manifest="https://bad.test/manifest"><head>
    <base href="https://bad.test/"><meta http-equiv="refresh" content="0;url=https://bad.test/">
    <meta http-equiv="Content-Security-Policy" content="default-src *">
    <link rel="preload" as="script" href="https://bad.test/code.js">
    <link rel="icon" href="https://bad.test/icon"><link rel="stylesheet" href="http://bad.test/style.css">
    </head><body onload="evil()"><script>evil()</script><noscript>hidden</noscript>
    <template><img onerror="evil()" src="https://bad.test/template"></template>
    <iframe srcdoc="evil"></iframe><object data="data:text/html,evil"></object><embed src="data:text/html,evil">
    <frameset><frame src="https://bad.test/frame"></frameset>
    <form action="https://bad.test/submit"><p>表单文字保留</p><input type="image" src="https://bad.test/button">
    <button formaction="https://bad.test/submit" onclick="evil()">提交</button></form>
    <img src="http://bad.test/image" onerror="evil()" background="https://bad.test/bg" lowsrc="https://bad.test/lo" dynsrc="https://bad.test/dyn">
    <video src="https://bad.test/video" poster="https://bad.test/poster"><source src="https://bad.test/media"></video>
    <audio src="https://bad.test/audio"></audio><svg onload="evil()"><image href="https://bad.test/svg"></image>
    <use xlink:href="https://bad.test/icon"></use><animate attributeName="href" values="javascript:evil()"/></svg>
    <a href="java&#x73;cript:evil()" ping="https://bad.test/ping">链接</a>
    <div style="background:url(http://bad.test/bg);width:expression(evil());-moz-binding:url(https://bad.test/binding);behavior:url(https://bad.test/behavior)">正文</div>
    </body></html>`)
  expect(result).toBeDefined()
  const { document } = parseHTML(result ?? "")
  expect(document.querySelector("script,noscript,template,iframe,object,embed,frameset,frame,base,form,link,meta[http-equiv],animate")).toBeNull()
  expect(document.body.textContent).toContain("表单文字保留")
  expect(document.querySelector("div")?.getAttribute("style")).toContain('url("about:invalid")')
  expect(result).not.toMatch(/bad\.test|evil\(|onload|onerror|onclick|formaction|javascript:|expression\s*\(|-moz-binding|behavior\s*:/i)
})

test("entities, control characters, CSS escapes and comments cannot bypass sanitization", () => {
  const result = sanitizeStyledSnapshot(String.raw`<html><body>
    <a href="java&#9;script:alert(1)">链接</a>
    <img src="&#104;ttp://bad.test/a"><img src="https://cdn.example.test/a"/onerror="alert(1)">
    <style>@im\70ort "http://bad.test/import";
      p {background:u\72l(http://bad.test/image);width:expre/**/ssion(alert(1));
      -moz-\62inding:url(https://bad.test/binding);beha\76ior:url(https://bad.test/behavior);
      background-image:image-set("http://bad.test/set" 1x, url(https://cdn.example.test/ok) 2x)}</style>
    <p style="background:url(&quot;http://bad.test/inline&quot;)">正文</p></body></html>`)
  expect(result).not.toMatch(/bad\.test|onerror|javascript:|alert\(/i)
  expect(result).toContain("https://cdn.example.test/a")
  expect(result).toContain("https://cdn.example.test/ok")
})

test.each([undefined, null, 123, {}, [], "", " \n ", "\ud800", "<script>evil()</script>", "<template>隐藏内容</template>", "中".repeat(2_000_001)])(
  "an invalid, blank, empty-after-sanitization or oversized reading copy falls back (case %#)", (input) => {
    expect(sanitizeStyledSnapshot(input)).toBeUndefined()
  },
)

test("sanitizing a sanitized snapshot leaves it unchanged", () => {
  const once = sanitizeStyledSnapshot('<html><head><style>p{color:red}</style></head><body><form><p onclick="evil()">正文</p></form></body></html>')
  expect(once).toBeDefined()
  expect(sanitizeStyledSnapshot(once)).toBe(once)
})

test("a srcset data image without a descriptor and its neighboring candidates do not swallow each other", () => {
  const result = sanitizeStyledSnapshot('<picture><source srcset="data:image/png;base64,AAAA, https://cdn.example.test/second.png 2x, http://bad.test/third.png 3x"></picture>')
  const { document } = parseHTML(result ?? "")
  expect(document.querySelector("source")?.getAttribute("srcset")).toBe("data:image/png;base64,AAAA, https://cdn.example.test/second.png 2x")
})

test("@import without a space before the quote still has its protocol checked", () => {
  const result = sanitizeStyledSnapshot('<style>@import"http://bad.test/a.css"; @import"https://cdn.example.test/b.css"; p{color:red}</style>')
  expect(result).not.toContain("bad.test")
  expect(result).toContain("https://cdn.example.test/b.css")
})

test("large inline fonts and images are kept intact, without truncating data content", () => {
  const data = `data:font/woff2;base64,${"A".repeat(300_000)}`
  const result = sanitizeStyledSnapshot(`<style>@font-face{font-family:saved;src:url("${data}")}</style><p>正文</p>`)
  expect(result).toContain(data)
})

test("url and strings in CSS image-set keep only data and https images", () => {
  const result = sanitizeStyledSnapshot(`<style>p{background-image:image-set(
    "http://bad.test/a" 1x, "https://cdn.example.test/b.avif" type("image/avif") 2x,
    url(https://cdn.example.test/c.png) 3x, "data:image/png;base64,AAAA" 4x)}</style><p>正文</p>`)
  expect(result).not.toContain("bad.test")
  expect(result).toContain('"https://cdn.example.test/b.avif" type("image/avif")')
  expect(result).toContain("url(https://cdn.example.test/c.png)")
  expect(result).toContain("data:image/png;base64,AAAA")
})
