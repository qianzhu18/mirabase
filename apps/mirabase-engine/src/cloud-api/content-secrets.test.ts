import { describe, expect, test } from "vitest"

import { redactContentSecrets } from "./content-secrets.js"

describe("redacted", () => {
  test.each([
    ["Bearer 令牌", "curl -H 'Authorization: Bearer abcDEF123456ghiJKL7890' https://x", "curl -H 'Authorization: Bearer [redacted]' https://x"],
    ["OpenAI 风格的 Key", "key 是 sk-proj-abcdefghijklmnop1234 别外传", "key 是 [redacted-key] 别外传"],
    ["GitHub 令牌", "用 ghp_abcdefghijklmnopqrstuvwxyz0123 推送", "用 [redacted-key] 推送"],
    ["AWS 访问键", "AKIAABCDEFGHIJKLMNOP 是测试号的", "[redacted-key] 是测试号的"],
    ["本服务的 Key", "MIRABASE_API_KEY 设成 mb_live_abcdefghijkl123456", "MIRABASE_API_KEY 设成 [redacted-key]"],
    ["等号后面的口令", "password=hunter2hunter2 就能登", "password=[redacted] 就能登"],
    ["冒号后面的 api_key", `{"api_key": "abc123def456"}`, `{"api_key": "[redacted]"}`],
    ["JWT", "token 是 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", "token 是 [redacted-jwt]"],
  ])("%s", (_name, input, expected) => {
    const result = redactContentSecrets(input)
    expect(result.text).toBe(expected)
    expect(result.redacted).toBe(1)
  })

  test("a private key block is redacted whole and each secret in a passage counts once", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nIBAAKC\n-----END RSA PRIVATE KEY-----"
    const result = redactContentSecrets(`第一把 ${pem}\n第二个 sk-live-abcdefghijklmnop1234`)
    expect(result.text).toBe("第一把 [redacted-private-key]\n第二个 [redacted-key]")
    expect(result.redacted).toBe(2)
  })

  test("redacting redacted text changes nothing", () => {
    const once = redactContentSecrets("password=hunter2hunter2 和 Bearer abcDEF123456ghiJKL7890")
    expect(redactContentSecrets(once.text)).toEqual({ text: once.text, redacted: 0 })
  })
})

describe("left unchanged", () => {
  test.each([
    "发邮件到 tina@example.com 约时间",
    "提交 9f2c1a7b3e5d4c6f8a0b1c2d3e4f5a6b7c8d9e0f 修了这个问题",
    "密码要求：至少 8 位，含大小写",
    "条目 ent_c69d7f9b2ddd35d1 在 col_080e0f481a02d910 里",
    "蓝鲸项目周五上线，负责人是 Tina",
    "sk 是 shared key 的缩写",
  ])("%s", (text) => {
    expect(redactContentSecrets(text)).toEqual({ text, redacted: 0 })
  })
})
