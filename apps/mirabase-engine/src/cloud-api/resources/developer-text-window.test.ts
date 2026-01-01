import { expect, test } from "vitest"

import { parseViewQuery, windowedTextView } from "./developer-file-routes.js"

function thrownBy(run: () => unknown): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error("expected a throw")
}

test("view=text takes a window: offset and max_chars, in Unicode code points", () => {
  expect(parseViewQuery({ view: ["text"] })).toEqual({ view: "text" })
  expect(parseViewQuery({ view: ["text"], offset: ["16000"] })).toEqual({ view: "text", window: { offset: 16_000, maxChars: 16_000 } })
  expect(parseViewQuery({ view: ["text"], max_chars: ["100000"] })).toEqual({ view: "text", window: { offset: 0, maxChars: 100_000 } })
  for (const [key, value] of [["offset", "-1"], ["offset", "1.5"], ["offset", "x"], ["max_chars", "0"], ["max_chars", "100001"]] as const) {
    expect(thrownBy(() => parseViewQuery({ view: ["text"], [key]: [value] })), `${key}=${value}`).toMatchObject({
      code: "validation_error", status: 422, field: key,
    })
  }
})

test("a window is for view=text only", () => {
  for (const view of [undefined, "raw", "meta", "table", "recognized"]) {
    expect(thrownBy(() => parseViewQuery({ ...(view === undefined ? {} : { view: [view] }), offset: ["0"] })), String(view)).toMatchObject({
      code: "validation_error", status: 422, field: "offset", message: "offset and max_chars are for view=text",
    })
  }
})

test("a window cuts the text by code points, ends on a line break and says where the next one starts", () => {
  // 14 code points: two lines of five characters and a line break each, then an emoji (two UTF-16 units) and one more.
  const body = { entry_id: "e1", version_id: "v1", view: "text", text: "一二三四五\n六七八九十\n😀尾" }
  expect(windowedTextView(body, undefined)).toBe(body)
  expect(windowedTextView(body, { offset: 0, maxChars: 7 })).toEqual({
    ...body, text: "一二三四五\n",
    content_window: { offset: 0, returned_chars: 6, total_chars: 14, truncated: true, next_offset: 6, outline: [] },
  })
  expect(windowedTextView(body, { offset: 12, maxChars: 1 })).toMatchObject({
    text: "😀", content_window: { offset: 12, returned_chars: 1, total_chars: 14, truncated: true, next_offset: 13 },
  })
  const last = windowedTextView(body, { offset: 6, maxChars: 100 })
  expect(last).toMatchObject({ text: "六七八九十\n😀尾", content_window: { offset: 6, returned_chars: 8, total_chars: 14, truncated: false } })
  expect(last).not.toHaveProperty("content_window.next_offset")
  // Past the end: an empty window at the end, not an error, so a reader that overshoots stops cleanly.
  expect(windowedTextView(body, { offset: 99, maxChars: 10 })).toMatchObject({ text: "", content_window: { offset: 14, returned_chars: 0, truncated: false } })
  // A view without text (`table`) is returned as it is.
  const table = { entry_id: "e1", version_id: "v1", view: "table", table: { columns: [], rows: [], row_count: 0 } }
  expect(windowedTextView(table, { offset: 0, maxChars: 10 })).toBe(table)
})
