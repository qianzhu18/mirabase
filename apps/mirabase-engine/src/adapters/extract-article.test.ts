import { describe, expect, test } from "vitest"

import { extractArticle } from "./extract-article.js"

const paragraph = "这是一段足够长的正文内容,用来验证本地抽取器能把文章主体完整取出来。".repeat(8)

const wechatLikeHtml = `<!DOCTYPE html>
<html>
<head><title>页面壳标题</title><meta property="og:title" content="好记性不如一条划线"></head>
<body>
  <div id="js_article">
    <h1 class="rich_media_title">好记性不如一条划线</h1>
    <div id="js_content" style="visibility:hidden;">
      <p>${paragraph}</p>
      <p>第二段:${paragraph}</p>
      <p>结尾段落,含<a href="/relative">相对链接</a>与<img src="/img.png" alt="示意图">。</p>
    </div>
  </div>
  <div class="rich_media_tool">分享 收藏 点赞 在看</div>
</body>
</html>`

describe("extractArticle", () => {
  test("WeChat sample: hidden content is extracted and the title is the article title, not the page shell", () => {
    const result = extractArticle(wechatLikeHtml, "https://mp.weixin.qq.com/s/abc")
    expect(result).toBeDefined()
    expect(result?.markdown).toContain("这是一段足够长的正文内容")
    expect(result?.markdown).toContain("第二段")
    expect(result?.title).toBe("好记性不如一条划线")
  })

  test("very short content (a navigation shell) is rejected and returns undefined for the fallback chain", () => {
    const shell = "<html><body><nav>首页 关于 登录</nav><p>短。</p></body></html>"
    expect(extractArticle(shell, "https://example.com")).toBeUndefined()
  })

  test("empty HTML and invalid input do not throw", () => {
    expect(extractArticle("", "https://example.com")).toBeUndefined()
    expect(extractArticle("<<<<not html", "https://example.com")).toBeUndefined()
  })

  test("a WeChat data-src image in uploaded HTML still becomes the cover", () => {
    const html = `<!doctype html><html><head><title>测试文章</title></head><body>
      <article><h1>测试文章</h1><p>${paragraph}</p>
      <img data-src="https://mmbiz.qpic.cn/mmbiz_jpg/lazy/640?wx_fmt=jpeg"></article>
    </body></html>`
    const result = extractArticle(html, "https://mp.weixin.qq.com/s/lazy")
    expect(result?.markdown).toContain("https://mmbiz.qpic.cn/mmbiz_jpg/lazy/640?wx_fmt=jpeg")
  })

  test("the og:image cover is kept when the content has no image", () => {
    const coverUrl = "https://mmbiz.qpic.cn/mmbiz_jpg/declared/640?wx_fmt=jpeg"
    const html = `<!doctype html><html><head>
      <meta property="og:title" content="手机保存的文章">
      <meta property="og:image" content="${coverUrl}">
      </head><body><article><h1>手机保存的文章</h1><p>${paragraph}</p></article></body></html>`
    const result = extractArticle(html, "https://mp.weixin.qq.com/s/declared")
    expect(result?.markdown).toContain(`![](${coverUrl})`)
    expect(result?.coverUrl).toBe(coverUrl)
  })
})
