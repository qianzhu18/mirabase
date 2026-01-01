import { describe, expect, test } from "vitest"

import { isReservedPath, isTaskRecordLayout, nameKey, parentPath, parsePath, pathDigest, ROOT_PATH } from "./normalize.js"

// Golden vectors. `name_key` is stored: a changed value here means existing paths can no longer be found.
const GOLDEN: readonly (readonly [string, string, string])[] = [
  ["ASCII 大小写", "README.md", "readme.md"],
  ["全角折成半角", "Ｒｅａｄｍｅ", "readme"],
  ["德语 ß 全量折叠", "Straße", "strasse"],
  ["大写 ẞ", "STRAẞE", "strasse"],
  ["希腊语词尾 ς", "ΣΑΣ", "σασ"],
  ["小写 ς 与 σ 相同", "ςασ", "σασ"],
  ["土耳其 İ 按全量折叠，不看 locale", "İ", "i̇"],
  ["无点 ı 没有折叠映射，不并进 i", "ı", "ı"],
  ["Kelvin 符号", "K", "k"],
  ["Ångström 符号", "Å", "å"],
  ["连字 ﬁ", "ﬁle", "file"],
  ["合成与分解是同一个名字", "café", "café"],
  ["韩文字母合成", "한", "한"],
  ["半角片假名", "ﾃｽﾄ", "テスト"],
  ["兼容汉字", "豈", "豈"],
  ["带圈数字", "①", "1"],
  ["中文不变", "项目文档", "项目文档"],
  ["emoji 不变", "📁", "📁"],
  ["变体选择符看不见，不算差别", "❤️", "❤"],
  ["ZWJ 看不见，不算差别", "a‍b", "ab"],
  ["零宽空格", "a​b", "ab"],
  ["软连字符", "a­b", "ab"],
  ["内部空格保留", "a b", "a b"],
  ["开头的点保留", ".env", ".env"],
]

test.each(GOLDEN)("nameKey: %s", (_name, input, key) => {
  expect(nameKey(input)).toBe(key)
})

test("normalization is idempotent: key(key(x)) = key(x) for every code point", () => {
  for (let codePoint = 0; codePoint <= 0x10FFFF; codePoint += 1) {
    if (codePoint >= 0xD800 && codePoint <= 0xDFFF) continue
    const key = nameKey(String.fromCodePoint(codePoint))
    if (nameKey(key) !== key) throw new Error(`U+${codePoint.toString(16)} is not stable`)
  }
})

describe("parsePath", () => {
  test("keeps the display names and normalizes the comparison key per segment", () => {
    expect(parsePath("/Docs/Ｒｅａｄｍｅ.MD")).toEqual({
      display: "/Docs/Ｒｅａｄｍｅ.MD", names: ["Docs", "Ｒｅａｄｍｅ.MD"], keys: ["docs", "readme.md"],
    })
    expect(parsePath("/")).toBe(ROOT_PATH)
    expect(pathDigest(parsePath("/DOCS/a.md"))).toBe(pathDigest(parsePath("/docs/A.MD")))
    expect(pathDigest(parsePath("/a/b"))).not.toBe(pathDigest(parsePath("/a-b")))
    expect(parentPath(parsePath("/a/b/c")).display).toBe("/a/b")
    expect(parentPath(parsePath("/a")).keys).toEqual([])
  })

  test.each([
    ["没有开头的 /", "a/b"],
    ["空路径", ""],
    ["连续的 /", "/a//b"],
    ["结尾的 /", "/a/"],
    ["点", "/a/./b"],
    ["点点", "/a/../b"],
    ["全角句点规范化成点", "/．"],
    ["一点引导符规范化成点", "/․"],
    ["两点引导符规范化成点点", "/‥"],
    ["规范化之后里面有 /", "/℀"],
    ["全角斜杠规范化成 /", "/a／b"],
    ["全角反斜杠规范化成反斜杠", "/a＼b"],
    ["反斜杠", "/a\\b"],
    ["NUL", "/a\u0000b"],
    ["换行", "/a\nb"],
    ["DEL", "/a\u007Fb"],
    ["行分隔符", "/a b"],
    ["双向覆盖", "/a‮b"],
    ["孤立代理项", "/a\uD800b"],
    ["开头的空格", "/ a"],
    ["结尾的空格", "/a "],
    ["全角空格规范化成空格", "/a　"],
    ["不换行空格", "/ a"],
    ["只有零宽字符", "/​"],
  ])("rejects %s", (_name, raw) => {
    expect(() => parsePath(raw)).toThrowError(expect.objectContaining({ code: "invalid_path", status: 422, field: "path" }))
  })

  test("the error names the caller's field and its message contains no path", () => {
    const parse = () => parsePath("/秘密/../x", "operations[3].to")
    expect(parse).toThrowError(expect.objectContaining({ field: "operations[3].to" }))
    expect(parse).not.toThrowError(/秘密/)
  })

  test("limits: 255 bytes per name, 4096 bytes per path, 64 levels", () => {
    expect(parsePath(`/${"a".repeat(255)}`).keys[0]).toHaveLength(255)
    expect(() => parsePath(`/${"a".repeat(256)}`)).toThrowError(expect.objectContaining({ code: "path_too_long" }))
    expect(() => parsePath(`/${"中".repeat(86)}`)).toThrowError(expect.objectContaining({ code: "path_too_long" }))
    expect(parsePath(`/${"a/".repeat(63)}a`).keys).toHaveLength(64)
    expect(() => parsePath(`/${"a/".repeat(64)}a`)).toThrowError(expect.objectContaining({ code: "path_too_long" }))
    const segment = "a".repeat(100)
    const longest = `/${Array.from({ length: 40 }, () => segment).join("/")}/${"b".repeat(55)}`
    expect(Buffer.byteLength(longest)).toBe(4096)
    expect(parsePath(longest).keys).toHaveLength(41)
    expect(() => parsePath(`${longest}b`)).toThrowError(expect.objectContaining({ code: "path_too_long" }))
  })

  test("rejects a name whose NFKC expansion makes name_key too long for the btree", () => {
    const expanded = "ﷺ".repeat(85)
    expect(Buffer.byteLength(expanded)).toBe(255)
    expect(() => parsePath(`/${expanded}`)).toThrowError(expect.objectContaining({ code: "path_too_long" }))
  })

  test.each(["/.mirabase", "/.mirabase/memory/MEMORY.md", "/.MIRABASE/x", "/．ｍｉｒａｂａｓｅ/x", "/.mira​base/x"])(
    "the system prefix cannot be bypassed: %s", (raw) => {
      expect(isReservedPath(parsePath(raw))).toBe(true)
    },
  )

  test.each(["/", "/mirabase", "/.mirabase-notes", "/a/.mirabase"])("user paths: %s", (raw) => {
    expect(isReservedPath(parsePath(raw))).toBe(false)
  })

  test.each(["/.mirabase/skills/report", "/.mirabase/skills/report/SKILL.md", "/.MIRABASE/Skills/report/ref.md"])(
    "skill paths belong to the user: %s", (raw) => {
      expect(isReservedPath(parsePath(raw))).toBe(false)
    },
  )

  test.each(["/.mirabase/skills", "/.mirabase/skillsx/a/b", "/.mirabase/memory/skills/a"])("not skill paths: %s", (raw) => {
    expect(isReservedPath(parsePath(raw))).toBe(true)
  })
})

describe("isTaskRecordLayout", () => {
  const keys = (path: string): readonly string[] => parsePath(path).keys
  const ID = "task_0123456789abcdef01234567"

  test("`.mirabase/tasks/<yyyy-mm>/task_<24 hex>.md`, at the Space root or under a directory", () => {
    expect(isTaskRecordLayout(keys(`/.mirabase/tasks/2026-12/${ID}.md`))).toBe(true)
    expect(isTaskRecordLayout(keys(`/team/.mirabase/tasks/2026-12/${ID}.md`))).toBe(true)
    expect(isTaskRecordLayout(keys(`/team/sub/.MIRABASE/Tasks/2026-01/${ID.toUpperCase().replace("TASK_", "task_")}.MD`))).toBe(true)
  })

  test("anything else below a task directory is an ordinary file", () => {
    expect(isTaskRecordLayout(keys("/team/sub/.mirabase/tasks/note.md"))).toBe(false)
    expect(isTaskRecordLayout(keys("/team/.mirabase/tasks/2026-12/notes.md"))).toBe(false)
    expect(isTaskRecordLayout(keys(`/team/.mirabase/tasks/2026-13/${ID}.md`))).toBe(false)
    expect(isTaskRecordLayout(keys(`/team/.mirabase/tasks/old/${ID}.md`))).toBe(false)
    expect(isTaskRecordLayout(keys(`/team/.mirabase/tasks/2026-12/deeper/${ID}.md`))).toBe(false)
    expect(isTaskRecordLayout(keys("/team/.mirabase/tasks/2026-12/task_x.md"))).toBe(false)
    expect(isTaskRecordLayout(keys(`/team/tasks/2026-12/${ID}.md`))).toBe(false)
    expect(isTaskRecordLayout(keys(`/team/.mirabase/x/tasks/2026-12/${ID}.md`))).toBe(false)
    expect(isTaskRecordLayout([])).toBe(false)
    // An ancestor that could not be read matches nothing.
    expect(isTaskRecordLayout([null, "tasks", "2026-12", `${ID}.md`])).toBe(false)
  })
})
