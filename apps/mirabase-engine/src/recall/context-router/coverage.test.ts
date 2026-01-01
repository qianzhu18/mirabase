import { expect, test } from "vitest"

import { needTerms, uncoveredNeeds } from "./coverage.js"

const item = (entry: string, text: string, title = "", path?: string) => ({ entry_id: entry, version_id: `${entry}-v`, title, text, ...(path === undefined ? {} : { path }) })

test("content terms: English without stopwords, Chinese as bigrams after removing question characters", () => {
  expect(needTerms("How do we configure the auth session?")).toEqual(["configure", "auth", "session"])
  expect(needTerms("登录的认证配置")).toEqual(["登录", "录认", "认证", "证配", "配置"])
})

test("a need is supported when a hit selected by its own retrieval is in the pack, regardless of wording", () => {
  const needs = [{ query: "zzz qqq", hitVersions: new Set(["e1\0e1-v"]) }]
  expect(uncoveredNeeds(needs, [item("e1", "unrelated")])).toEqual([])
})

test("a need is also supported when most of its content terms occur in one item, and unsupported needs are reported", () => {
  const needs = [
    { query: "auth session config", hitVersions: new Set<string>() },
    { query: "deploy runbook rollback", hitVersions: new Set<string>() },
    { query: "会话 超时 配置", hitVersions: new Set<string>() },
  ]
  const items = [item("e1", "session: { ttl: 30m }", "Auth config", "/config/auth.yaml")]
  expect(uncoveredNeeds(needs, items)).toEqual([1, 2])
  expect(uncoveredNeeds(needs, [...items, item("e2", "会话超时的配置在网关里")])).toEqual([1])
})

test("every need is unsupported in an empty pack", () => {
  expect(uncoveredNeeds([{ query: "a b", hitVersions: new Set() }, { query: "c d", hitVersions: new Set() }], [])).toEqual([0, 1])
})
