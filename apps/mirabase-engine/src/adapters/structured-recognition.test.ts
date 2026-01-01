import { expect, test, describe } from "vitest"

import { createParserAdaptersFromEnv } from "./parsers.js"

// Structured output channel of host commands. The assertions are on external behavior: for a real host command, what
// text is produced, what position structure lands in meta, and what the downgrade chain reports. The commands run in a
// real /bin/sh without injection points.

// A structurally valid minimal PDF whose page content streams contain no text operator: this is what a scanned or
// image-only PDF looks like to unpdf.
function buildTextlessPdf(pageCount = 1): Uint8Array {
  const pageIds = Array.from({ length: pageCount }, (_, index) => 3 + index)
  const contentIds = Array.from({ length: pageCount }, (_, index) => 3 + pageCount + index)
  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>\nendobj\n`,
  ]
  for (let index = 0; index < pageCount; index += 1) {
    objects.push(
      `${pageIds[index]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] `
        + `/Contents ${contentIds[index]} 0 R /Resources << >> >>\nendobj\n`,
    )
  }
  for (let index = 0; index < pageCount; index += 1) {
    objects.push(
      `${contentIds[index]} 0 obj\n<< /Length 45 >>\nstream\n0 0 0 rg\n10 10 100 100 re\nf\nendstream\nendobj\n`,
    )
  }
  let body = "%PDF-1.4\n"
  const offsets: number[] = []
  for (const object of objects) {
    offsets.push(body.length)
    body += object
  }
  const xrefPos = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Uint8Array.from(body, (char) => char.charCodeAt(0))
}

const SCREENSHOT = { filename: "发票.png", mime: "image/png", bytes: new TextEncoder().encode("x") }
const AUDIO = { filename: "会议.mp3", mime: "audio/mpeg", bytes: new TextEncoder().encode("x") }
const VIDEO = {
  filename: "会议.mp4",
  mime: "video/mp4",
  bytes: Uint8Array.from([
    0x00, 0x00, 0x00, 0x18,
    ...[..."ftyp"].map((char) => char.charCodeAt(0)),
    ...[..."isom"].map((char) => char.charCodeAt(0)),
  ]),
}

/**
 * Makes a host command print a literal unchanged.
 *
 * The prefix `: "{input}"` is a no-op that only consumes the `{input}` placeholder: without a placeholder
 * `runHostCommand` appends the temporary file path to the command, where `printf` would take it as an extra argument.
 * The JSON contains no single quotes, so wrapping it in shell single quotes is safe.
 */
function emits(payload: string): string {
  return `: "{input}"\nprintf '%s' '${payload}'`
}

const IMAGE_LINES = JSON.stringify({
  lines: [
    { text: "发票金额", order: 0, confidence: 0.98, box: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 } },
    { text: "128 元", order: 1, confidence: 0.95, box: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 } },
  ],
})

describe("OCR structured output", () => {
  test("the engine requests structured output explicitly: the command sees MIRABASE_OUTPUT_FORMAT=json", async () => {
    const parsers = createParserAdaptersFromEnv({
      MIRABASE_OCR_CMD: ': "{input}"\nprintf "%s" "$MIRABASE_OUTPUT_FORMAT"',
    })

    const parsed = await parsers.parseImage(SCREENSHOT)

    expect(parsed.content).toBe("json")
  })

  test("image: structured output becomes line regions whose coordinates match byte ranges in the text", async () => {
    const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: emits(IMAGE_LINES) })

    const parsed = await parsers.parseImage(SCREENSHOT)

    expect(parsed.content).toBe("发票金额\n128 元")
    const regions = parsed.meta?.["ocr_regions"] as { lines: readonly Record<string, unknown>[] }
    expect(regions.lines).toHaveLength(2)
    // "发票金额" is four three-byte characters; the separator "\n" takes 1 byte and belongs to no line.
    expect(regions.lines[0]).toMatchObject({
      page: 1,
      order: 0,
      start: 0,
      end: 12,
      confidence: 0.98,
      rotation_degrees: 0,
      box: { x: 0.1, y: 0.1, width: 0.3, height: 0.05 },
    })
    expect(regions.lines[1]).toMatchObject({ page: 1, order: 1, start: 13, end: 20 })
    expect(Buffer.byteLength(parsed.content, "utf8")).toBe(20)
    // A structured success has no downgrade.
    expect(parsed.meta?.["downgrades"]).toBeUndefined()
  })

  test("image: real regions are kept when the command omits confidence, and meta gets no made-up value", async () => {
    const unknownConfidence = JSON.stringify({
      lines: [{ text: "置信度未知", order: 0, rotation_degrees: 270, box: { x: 0.2, y: 0.3, width: 0.4, height: 0.1 } }],
    })
    const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: emits(unknownConfidence) })

    const parsed = await parsers.parseImage(SCREENSHOT)

    expect(parsed.content).toBe("置信度未知")
    const regions = parsed.meta?.["ocr_regions"] as { lines: readonly Record<string, unknown>[] }
    expect(regions.lines).toEqual([{
      page: 1,
      order: 0,
      start: 0,
      end: 15,
      box: { x: 0.2, y: 0.3, width: 0.4, height: 0.1 },
      rotation_degrees: 270,
    }])
    expect(regions.lines[0]).not.toHaveProperty("confidence")
    expect(parsed.meta?.["downgrades"]).toBeUndefined()
  })

  test("a plain-text reply is still stored, with one downgrade recorded and no region coordinates", async () => {
    const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: emits("发票金额 128 元") })

    const parsed = await parsers.parseImage(SCREENSHOT)

    expect(parsed.content).toBe("发票金额 128 元")
    expect(parsed.meta?.["ocr_regions"]).toBeUndefined()
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("; ")).toContain("MIRABASE_OUTPUT_FORMAT")
  })

  // Negative control 1: starts with `{` but is not valid JSON. It is handled as plain text without an error.
  test("output that looks structured but does not parse is handled as plain text, with the reason in the downgrade chain", async () => {
    const broken = '{"lines":[{"text":"发票'
    const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: emits(broken) })

    const parsed = await parsers.parseImage(SCREENSHOT)

    expect(parsed.content).toBe(broken)
    expect(parsed.meta?.["ocr_regions"]).toBeUndefined()
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("; ")).toContain("does not parse")
  })

  // Negative control 2: valid JSON with a box out of bounds (x + width > 1). The schema in ocr-spatial.ts enforces the
  // normalized bounds, and no out-of-bounds box may reach meta.
  test("an out-of-bounds box voids the whole structured output and falls back to plain text, storing no coordinates", async () => {
    const outOfBounds = JSON.stringify({
      lines: [{ text: "越界", order: 0, confidence: 1, box: { x: 0.9, y: 0, width: 0.5, height: 0.1 } }],
    })
    const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: emits(outOfBounds) })

    const parsed = await parsers.parseImage(SCREENSHOT)

    // The line texts are stored, not the JSON.
    expect(parsed.content).toBe("越界")
    expect(parsed.meta?.["ocr_regions"]).toBeUndefined()
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("; ")).toContain("structured output violates the contract")
  })

  test("scanned PDF: regions per page and each page's range in the text are stored", async () => {
    // The stub command emits one line per page of the slice from OCR_PAGE_FROM/OCR_PAGE_TO, reporting the page number
    // itself.
    const body = [
      'printf "%s" "{\\"lines\\":["',
      'sep=""',
      'for p in $(seq "$OCR_PAGE_FROM" "$OCR_PAGE_TO"); do',
      '  printf "%s{\\"text\\":\\"第 %s 页\\",\\"page\\":%s,\\"order\\":0,\\"confidence\\":0.9,'
        + '\\"box\\":{\\"x\\":0,\\"y\\":0.1,\\"width\\":0.5,\\"height\\":0.2}}" "$sep" "$p" "$p"',
      '  sep=","',
      "done",
      'printf "%s" "]}"',
    ].join("\n")
    const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: `: "{input}"\n${body}` })

    const parsed = await parsers.parsePdf({
      filename: "扫描-3页.pdf",
      bytes: buildTextlessPdf(3),
      mime: "application/pdf",
    })

    expect(parsed.content).toBe("第 1 页\n第 2 页\n第 3 页")
    const regions = parsed.meta?.["ocr_regions"] as { lines: readonly { page: number }[] }
    expect(regions.lines.map((line) => line.page)).toEqual([1, 2, 3])
    // page_ranges are UTF-16 indexes (consumed by the index stage, see ingest/chunk-locators.ts). "第 1 页" is 5 UTF-16
    // units; the "\n" between pages belongs to no page.
    expect(parsed.meta?.["page_ranges"]).toEqual([
      { page: 1, start: 0, end: 5 },
      { page: 2, start: 6, end: 11 },
      { page: 3, start: 12, end: 17 },
    ])
  })

  // Every line of a PDF must report its own page. Substituting the slice's first page is a guess, and a wrong page is
  // worse than none: `locatorFor` would emit a pdf-region and the client would silently jump to the wrong page.
  test("scanned PDF output without page numbers keeps the text but gets no position structure for the slice", async () => {
    const noPage = JSON.stringify({
      lines: [{ text: "没有页码的行", order: 0, confidence: 0.9, box: { x: 0, y: 0, width: 1, height: 0.1 } }],
    })
    const parsers = createParserAdaptersFromEnv({ MIRABASE_OCR_CMD: emits(noPage) })

    const parsed = await parsers.parsePdf({
      filename: "扫描-1页.pdf",
      bytes: buildTextlessPdf(1),
      mime: "application/pdf",
    })

    // The recognition is not wasted: the text is stored and only the untrusted position structure is dropped.
    expect(parsed.content).toBe("没有页码的行")
    expect(parsed.meta?.["ocr_regions"]).toBeUndefined()
    expect(parsed.meta?.["page_ranges"]).toBeUndefined()
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("; ")).toContain("has no page number")
  })
})

const TRANSCRIPT = JSON.stringify({
  language: "zh-CN",
  segments: [
    { id: "s1", start_ms: 0, end_ms: 1500, text: "开会了", words: [] },
    { id: "s2", start_ms: 1500, end_ms: 4200, text: "先看第一项", words: [], speaker: "甲" },
  ],
})

describe("ASR structured output", () => {
  test("sentence segments with start_ms/end_ms are stored in meta, and segment byte ranges match the text", async () => {
    const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: emits(TRANSCRIPT) })

    const parsed = await parsers.parseAudio(AUDIO)

    expect(parsed.content).toBe("开会了\n先看第一项")
    const audio = parsed.meta?.["audio_segments"] as {
      language?: string
      segments: readonly Record<string, unknown>[]
    }
    expect(audio.language).toBe("zh-CN")
    expect(audio.segments).toEqual([
      { id: "s1", start: 0, end: 9, start_ms: 0, end_ms: 1500 },
      { id: "s2", start: 10, end: 25, start_ms: 1500, end_ms: 4200, speaker: "甲" },
    ])
    expect(parsed.meta?.["downgrades"]).toBeUndefined()
  })

  test("a plain-text reply is still stored as a transcript, with one downgrade recorded and no timeline", async () => {
    const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: emits("开会了 先看第一项") })

    const parsed = await parsers.parseAudio(AUDIO)

    expect(parsed.content).toBe("开会了 先看第一项")
    expect(parsed.meta?.["audio_segments"]).toBeUndefined()
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("; ")).toContain("MIRABASE_OUTPUT_FORMAT")
  })

  // Negative control: non-monotonic timestamps (the second segment overlaps the first). RawAsrSchema enforces this.
  test("non-monotonic timestamps void the whole structured output and fall back to plain text, storing no timeline", async () => {
    const overlapping = JSON.stringify({
      segments: [
        { id: "s1", start_ms: 0, end_ms: 3000, text: "前一句", words: [] },
        { id: "s2", start_ms: 1000, end_ms: 4000, text: "后一句", words: [] },
      ],
    })
    const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: emits(overlapping) })

    const parsed = await parsers.parseAudio(AUDIO)

    // The segment texts are stored, not the JSON.
    expect(parsed.content).toBe("前一句\n后一句")
    expect(parsed.meta?.["audio_segments"]).toBeUndefined()
    expect((parsed.meta?.["downgrades"] as readonly string[]).join("; ")).toContain("structured output violates the contract")
  })

  test("the timeline is kept without a language: language stays empty", async () => {
    const noLanguage = JSON.stringify({
      segments: [{ id: "s1", start_ms: 0, end_ms: 1200, text: "只有时间轴", words: [] }],
    })
    const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: emits(noLanguage) })

    const parsed = await parsers.parseAudio(AUDIO)

    const audio = parsed.meta?.["audio_segments"] as { language?: string; segments: readonly unknown[] }
    expect(audio.language).toBeUndefined()
    expect(audio.segments).toHaveLength(1)
  })

  test("video reuses the same ASR command, and the audio transcript keeps the video modality and real timeline", async () => {
    const parsers = createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: emits(TRANSCRIPT) })

    const parsed = await parsers.parseAudio(VIDEO)

    expect(parsed.content).toBe("开会了\n先看第一项")
    expect(parsed.meta?.["modality"]).toBe("video")
    expect(parsed.meta?.["audio_segments"]).toEqual({
      language: "zh-CN",
      segments: [
        { id: "s1", start: 0, end: 9, start_ms: 0, end_ms: 1500 },
        { id: "s2", start: 10, end: 25, start_ms: 1500, end_ms: 4200, speaker: "甲" },
      ],
    })
    expect(parsed.noRecallableContent).toBeUndefined()
  })

  test("a video with no audio track or an empty transcript ends as NRC, without made-up text or timeline", async () => {
    const parsed = await createParserAdaptersFromEnv({ MIRABASE_WHISPER_CMD: "true" }).parseAudio(VIDEO)

    expect(parsed.content).toBe("")
    expect(parsed.meta?.["modality"]).toBe("video")
    expect(parsed.meta?.["outcome"]).toBe("no_recallable_content")
    expect(parsed.meta?.["audio_segments"]).toBeUndefined()
    expect(parsed.noRecallableContent).toMatch(/no audio track|no transcribable speech/)
  })
})
