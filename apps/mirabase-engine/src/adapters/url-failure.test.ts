import { describe, expect, test } from "vitest"
import { readUrlFailure, URL_FETCH_FAILED_REASON, URL_NO_ARTICLE_REASON, urlFailureMessage } from "./url-failure.js"

describe("readUrlFailure", () => {
  test("reads the messages it builds", () => {
    expect(readUrlFailure(urlFailureMessage("example.com", [`${URL_FETCH_FAILED_REASON}: blocked`]))).toEqual({ host: "example.com", kind: "fetch" })
    expect(readUrlFailure(urlFailureMessage("example.com", [`${URL_NO_ARTICLE_REASON} from the clipped DOM`]))).toEqual({ host: "example.com", kind: "content" })
    expect(readUrlFailure(urlFailureMessage("example.com", ["engine fetch is not enabled (no fetchHtml injected)"]))).toEqual({ host: "example.com", kind: "other" })
  })

  test("a fetch failure wins over an empty clipped DOM", () => {
    const message = urlFailureMessage("example.com", [`${URL_NO_ARTICLE_REASON} from the clipped DOM`, `${URL_FETCH_FAILED_REASON}: blocked`])
    expect(message).toBe("url parsing failed for example.com: no article text extracted from the clipped DOM; engine fetch failed: blocked")
    expect(readUrlFailure(message)?.kind).toBe("fetch")
  })

  test("still reads the Chinese reasons stored by older versions", () => {
    expect(readUrlFailure("url parsing failed for example.com: 引擎自抓失败: snapshot fetch failed for example.com")).toEqual({ host: "example.com", kind: "fetch" })
    expect(readUrlFailure("url parsing failed for example.com: 剪藏 DOM 未抽出正文(为空或未过质量闸门)；引擎自抓的 HTML 未抽出正文(为空或未过质量闸门)")).toEqual({ host: "example.com", kind: "content" })
    expect(readUrlFailure("url parsing failed for example.com: 引擎自抓未启用(未注入 fetchHtml)")).toEqual({ host: "example.com", kind: "other" })
  })

  test("ignores other messages", () => {
    expect(readUrlFailure("unsupported file type: a.doc")).toBeUndefined()
  })
})
