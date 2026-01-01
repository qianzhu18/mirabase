import { expect, test } from "vitest"

import { isUrlLikeTitle, readableUrlTitle } from "./title-quality.js"

test("URLs and file-system-mangled URLs count as URL-like titles; real titles do not", () => {
  for (const title of ["https:::arxiv.org:pdf:2602.01313.pdf", "https://mp.weixin.qq.com/s/4lH", " http://x.test ", "www.example.com/a"]) {
    expect(isUrlLikeTitle(title), title).toBe(true)
  }
  for (const title of ["Sparse Memory Routing", "腾讯上线 Knocket", "arxiv.org 上的一篇论文", "HTTP 缓存指南"]) {
    expect(isUrlLikeTitle(title), title).toBe(false)
  }
})

test("readable URL titles drop the scheme and undo the colon mangling", () => {
  expect(readableUrlTitle("https:::arxiv.org:pdf:2602.01313.pdf")).toBe("arxiv.org/pdf/2602.01313.pdf")
  expect(readableUrlTitle("https://mp.weixin.qq.com/s/4lH/")).toBe("mp.weixin.qq.com/s/4lH")
  // The port colon in a normal URL is left alone.
  expect(readableUrlTitle("http://localhost:8080/a")).toBe("localhost:8080/a")
})
