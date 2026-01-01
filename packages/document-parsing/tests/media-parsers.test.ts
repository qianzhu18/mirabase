import { expect, test, vi } from 'vitest'
import {
  createMediaParsers,
  ParsingNotConfiguredError,
  PermanentProcessingError,
  type MediaParserPorts,
  type OcrLine,
  type RawAsr,
} from '../src/index.js'
const file = { filename: 'input.png', mime: 'image/png', bytes: new TextEncoder().encode('input') }
const line: OcrLine = { text: '中文😀', order: 0, rotation_degrees: 0, box: { x: 0, y: 0, width: 1, height: 1 } }
const raw: RawAsr = { segments: [{ id: '1', start_ms: 0, end_ms: 10, text: '声音', words: [] }] }
function fixture(overrides: Partial<MediaParserPorts> = {}) {
  const ports: MediaParserPorts = {
    vision: { model: 'fixture', describe: vi.fn(async () => '') },
    pdf: { extract: vi.fn(async () => ({ text: [], totalPages: 2 })) },
    validators: {
      ocr: { safeParse: () => ({ success: true, data: { lines: [line] } }) },
      asr: { safeParse: () => ({ success: true, data: raw }) },
    },
    isVideo: () => false,
    ...overrides,
  }
  return { ports, parser: createMediaParsers(ports, { ocrPagesPerSlice: 1, ocrMaxTotalPages: 10 }) }
}
const ok = (stdout: string) => ({ stdout, stderr: '', status: 0 })
test('OCR wins over vision and preserves byte regions', async () => {
  const { ports, parser } = fixture({ ocr: { recognize: vi.fn(async () => ok('{}')) } })
  const result = await parser.parseImage(file)
  expect(result.content).toBe('中文😀')
  expect(result.meta).toMatchObject({ extractor: 'native-ocr', ocr_regions: { lines: [{ start: 0, end: 10 }] } })
  expect(ports.vision.describe).not.toHaveBeenCalled()
})
test('missing OCR falls through to injected vision without knowing the provider', async () => {
  const { parser } = fixture({ vision: { model: 'replacement', describe: async () => '图像描述' } })
  expect(await parser.parseImage(file)).toMatchObject({ content: '图像描述', meta: { extractor: 'vision', vision_model: 'replacement' } })
})
test('empty OCR and unavailable vision retain no-recallable-content outcome', async () => {
  const { parser } = fixture({ ocr: { recognize: async () => ok('') }, vision: { model: 'x', describe: async () => { throw new Error('offline') } } })
  const result = await parser.parseImage(file)
  expect(result.content).toBe('')
  expect(result.noRecallableContent).toContain('offline')
})
const PAGE_ONE = '第一页的正文足够长，不是扫描页也不是水印，只是一段普通的文字内容。'
const PAGE_THREE = '第三页的正文同样是一段完整的文字，文本层里就有，不需要再识别一遍。'
test('PDF text layer skips OCR and keeps page ranges', async () => {
  const ocr = { recognize: vi.fn(async () => ok('{}')) }
  const { parser } = fixture({ ocr, pdf: { extract: async () => ({ text: [PAGE_ONE, PAGE_THREE], totalPages: 2 }) } })
  const result = await parser.parsePdf(file)
  expect(result.content).toBe(`${PAGE_ONE}\n\n${PAGE_THREE}`)
  expect(result.meta?.page_ranges).toEqual([
    { page: 1, start: 0, end: PAGE_ONE.length },
    { page: 2, start: PAGE_ONE.length + 2, end: PAGE_ONE.length + 2 + PAGE_THREE.length },
  ])
  expect(ocr.recognize).not.toHaveBeenCalled()
})
test('mixed PDF sends only the pages without a text layer to OCR and merges them in page order', async () => {
  const recognize = vi.fn(async (_file: unknown, slice?: { from: number; to: number }) => ok(`扫描页${slice?.from}-${slice?.to}的识别文字`))
  const { parser } = fixture({
    ocr: { recognize },
    pdf: { extract: async () => ({ text: [PAGE_ONE, '', PAGE_THREE], totalPages: 3 }) },
  })
  const result = await parser.parsePdf(file)
  expect(recognize).toHaveBeenCalledTimes(1)
  expect(recognize.mock.calls[0]?.[1]).toEqual({ from: 2, to: 2 })
  expect(result.content).toBe(`${PAGE_ONE}\n\n扫描页2-2的识别文字\n\n${PAGE_THREE}`)
  expect(result.meta?.extractor).toBe('pdf-text+native-ocr')
  // Text-layer pages have page ranges; plain-text recognition slices report no per-line pages and get none.
  const pageThreeStart = PAGE_ONE.length + 2 + '扫描页2-2的识别文字'.length + 2
  expect(result.meta?.page_ranges).toEqual([
    { page: 1, start: 0, end: PAGE_ONE.length },
    { page: 3, start: pageThreeStart, end: result.content.length },
  ])
  expect(result.meta?.downgrades).toEqual(expect.arrayContaining([expect.stringContaining('pages 2: text layer is empty')]))
})
test('mixed PDF without OCR configured publishes the text layer and records the skipped pages', async () => {
  const { parser } = fixture({ pdf: { extract: async () => ({ text: [PAGE_ONE, '', PAGE_THREE], totalPages: 3 }) } })
  const result = await parser.parsePdf(file)
  expect(result.content).toBe(`${PAGE_ONE}\n\n${PAGE_THREE}`)
  expect(result.noRecallableContent).toBeUndefined()
  expect(result.meta?.downgrades).toEqual([
    expect.stringContaining('pages 2: text layer is empty'),
    expect.stringContaining('MIRABASE_OCR_CMD is not configured'),
  ])
})
test('a watermark-only text layer on every page counts as scanned', async () => {
  const recognize = vi.fn(async (_file: unknown, slice?: { from: number; to: number }) => ok(`第${slice?.from}页扫描出来的正文`))
  const { parser } = fixture({
    ocr: { recognize },
    pdf: { extract: async () => ({ text: ['Scanned by CamScanner', 'Scanned by CamScanner', 'Scanned by CamScanner'], totalPages: 3 }) },
  })
  const result = await parser.parsePdf(file)
  expect(recognize).toHaveBeenCalledTimes(3)
  expect(result.content).toBe('第1页扫描出来的正文\n\n第2页扫描出来的正文\n\n第3页扫描出来的正文')
  expect(result.content).not.toContain('CamScanner')
})
test('a page header repeated on every text page does not make real pages look scanned', async () => {
  const recognize = vi.fn(async () => ok('不该被调用'))
  const header = '公司内部资料 请勿外传'
  const { parser } = fixture({
    ocr: { recognize },
    pdf: { extract: async () => ({ text: [`${header}\n${PAGE_ONE}`, `${header}\n${PAGE_THREE}`], totalPages: 2 }) },
  })
  const result = await parser.parsePdf(file)
  expect(recognize).not.toHaveBeenCalled()
  expect(result.content).toContain(header)
})
test('a slice that still fails after the in-place retry makes the PDF retryable, and the retry reuses finished slices', async () => {
  const calls = new Map<number, number>()
  let pageTwoHealthy = false
  const { parser } = fixture({
    contentKey: (bytes) => Array.from(bytes).join(','),
    ocr: {
      recognize: async (_file, slice) => {
        const from = slice?.from ?? 0
        calls.set(from, (calls.get(from) ?? 0) + 1)
        if (from === 2 && !pageTwoHealthy) return { stdout: '', stderr: 'upstream 503', status: 1 }
        return ok(`第${from}页`)
      },
    },
  })
  const error = await parser.parsePdf(file).then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(PermanentProcessingError)
  expect((error as Error).message).toContain('pages 2-2')
  expect(calls.get(2)).toBe(2)

  pageTwoHealthy = true
  const result = await parser.parsePdf(file)
  expect(result.content).toBe('第1页\n\n第2页')
  expect(calls.get(1)).toBe(1)
  expect(result.meta?.missing_page_ranges).toBeUndefined()
})
test('size limits are permanent input failures with a machine prefix', async () => {
  const { parser } = fixture()
  const bigPdf = { ...file, bytes: new Uint8Array(64 * 1024 * 1024 + 1) }
  const bigImage = { ...file, bytes: new Uint8Array(16 * 1024 * 1024 + 1) }
  await expect(parser.parsePdf(bigPdf)).rejects.toBeInstanceOf(PermanentProcessingError)
  await expect(parser.parsePdf(bigPdf)).rejects.toThrow(/^document_too_large:/)
  await expect(parser.parseImage(bigImage)).rejects.toBeInstanceOf(PermanentProcessingError)
})
test('all failed slices remain retryable, empty completed slices become NRC', async () => {
  const failed = fixture({ ocr: { recognize: async () => ({ stdout: '', stderr: 'failed', status: 2 }) } }).parser
  await expect(failed.parsePdf(file)).rejects.toThrow('failed on all')
  const empty = fixture({ ocr: { recognize: async () => ok('') } }).parser
  expect((await empty.parsePdf(file)).noRecallableContent).toBeTruthy()
})
test('oversized scan is a permanent input failure and never calls OCR', async () => {
  const ocr = { recognize: vi.fn(async () => ok('{}')) }
  const { parser } = fixture({ ocr, pdf: { extract: async () => ({ text: [], totalPages: 11 }) } })
  await expect(parser.parsePdf(file)).rejects.toBeInstanceOf(PermanentProcessingError)
  expect(ocr.recognize).not.toHaveBeenCalled()
})
test('missing ASR is a distinct configuration outcome; zero-byte input stays NRC', async () => {
  const { parser } = fixture()
  await expect(parser.parseAudio(file)).rejects.toBeInstanceOf(ParsingNotConfiguredError)
  expect((await parser.parseAudio({ ...file, bytes: new Uint8Array() })).noRecallableContent).toBeTruthy()
})
test('ASR retains video modality, timestamps and error propagation', async () => {
  const { parser } = fixture({ asr: { transcribe: async () => ok('{}') }, isVideo: () => true })
  expect(await parser.parseAudio(file)).toMatchObject({ content: '声音', meta: { modality: 'video', audio_segments: { segments: [{ start_ms: 0, end_ms: 10 }] } } })
  const failed = fixture({ asr: { transcribe: async () => ({ stdout: '', stderr: 'offline', status: 1 }) } }).parser
  await expect(failed.parseAudio(file)).rejects.toThrow('whisper failed')
})
test('invalid slice configuration is rejected before starting a workflow', () => {
  const { ports } = fixture()
  expect(() => createMediaParsers(ports, { ocrPagesPerSlice: 0, ocrMaxTotalPages: 10 })).toThrow(RangeError)
})
test('OCR command failure with no other text source is retryable, not no-recallable-content', async () => {
  const { parser } = fixture({
    ocr: { recognize: async () => ({ stdout: '', stderr: 'Error: DashScope request failed (503)', status: 1 }) },
    vision: { model: 'x', describe: async () => { throw new Error('fetch failed (ECONNREFUSED 127.0.0.1:11434)') } },
  })
  const error = await parser.parseImage(file).then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(PermanentProcessingError)
  expect((error as Error).message).toContain('exit code 1')
  expect((error as Error).message).toContain('DashScope request failed (503)')
})
test('OCR command failure still yields vision text when the vision fallback answers', async () => {
  const { parser } = fixture({
    ocr: { recognize: async () => ({ stdout: '', stderr: 'boom', status: 1 }) },
    vision: { model: 'x', describe: async () => '画面描述' },
  })
  expect(await parser.parseImage(file)).toMatchObject({ content: '画面描述', meta: { extractor: 'vision' } })
})
test('an OCR run that completes without text stays no-recallable-content', async () => {
  const { parser } = fixture({ ocr: { recognize: async () => ok('') }, vision: { model: 'x', describe: async () => '' } })
  expect((await parser.parseImage(file)).noRecallableContent).toContain('found no text in the image')
})
test('no OCR command and a failing configured vision call is retryable, not no-recallable-content', async () => {
  const { parser } = fixture({ vision: { model: 'x', describe: async () => { throw new Error('vision provider failed (503): busy') } } })
  const error = await parser.parseImage(file).then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(PermanentProcessingError)
  expect(error).not.toBeInstanceOf(ParsingNotConfiguredError)
  expect((error as Error).message).toContain('vision provider failed (503): busy')
})
test('no OCR command and vision not configured at all is the not-configured outcome when its call fails', async () => {
  const { parser } = fixture({
    vision: { model: 'x', configured: false, describe: async () => { throw new Error('fetch failed (ECONNREFUSED 127.0.0.1:11434)') } },
  })
  const error = await parser.parseImage(file).then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ParsingNotConfiguredError)
  expect((error as ParsingNotConfiguredError).slot).toBe('ocr')
})
test('an unconfigured default vision endpoint that does answer still yields vision text', async () => {
  const { parser } = fixture({ vision: { model: 'x', configured: false, describe: async () => '本机默认模型的描述' } })
  expect(await parser.parseImage(file)).toMatchObject({ content: '本机默认模型的描述', meta: { extractor: 'vision' } })
})
test('no OCR command and vision answering with empty text stays no-recallable-content', async () => {
  const { parser } = fixture({ vision: { model: 'x', describe: async () => '' } })
  expect((await parser.parseImage(file)).noRecallableContent).toContain('the vision model returned empty content')
})
test('scanned PDF retries a failed page range before publishing without it', async () => {
  let secondSliceCalls = 0
  const { parser } = fixture({
    ocr: {
      recognize: async (_file, slice) => {
        if (slice?.from === 1) return ok('第一页')
        secondSliceCalls += 1
        return secondSliceCalls === 1 ? { stdout: '', stderr: 'transient', status: 1 } : ok('第二页')
      },
    },
  })
  const result = await parser.parsePdf(file)
  expect(secondSliceCalls).toBe(2)
  expect(result.content).toBe('第一页\n\n第二页')
  expect(result.meta?.missing_page_ranges).toBeUndefined()
})
test('a fully scanned PDF without OCR configured is a configuration outcome, not NRC', async () => {
  const { parser } = fixture({ pdf: { extract: async () => ({ text: ['', ''], totalPages: 2 }) } })
  const error = await parser.parsePdf(file).then(() => undefined, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ParsingNotConfiguredError)
  expect((error as ParsingNotConfiguredError).slot).toBe('ocr')
})
// The engine log keeps only the part of an error message before the first colon, so user file names go after it.
test('recognition failures keep the user file name after the first colon', async () => {
  const sensitive = { ...file, filename: '张三_病理报告_2026.png' }
  const head = (error: unknown) => (error as Error).message.split(/[:：\n]/u, 1)[0] ?? ''
  const failures: unknown[] = []
  const ocrDown = fixture({
    ocr: { recognize: async () => ({ stdout: '', stderr: 'Error: DashScope request failed (503)', status: 1 }) },
    vision: { model: 'x', describe: async () => { throw new Error('offline') } },
  }).parser
  failures.push(await ocrDown.parseImage(sensitive).then(() => undefined, (caught: unknown) => caught))
  const visionDown = fixture({ vision: { model: 'x', describe: async () => { throw new Error('vision provider failed (503): busy') } } }).parser
  failures.push(await visionDown.parseImage(sensitive).then(() => undefined, (caught: unknown) => caught))
  const slicesDown = fixture({
    ocr: { recognize: async () => ({ stdout: '', stderr: 'boom', status: 1 }) },
    pdf: { extract: async () => ({ text: ['', ''], totalPages: 2 }) },
  }).parser
  failures.push(await slicesDown.parsePdf(sensitive).then(() => undefined, (caught: unknown) => caught))
  const tooManyPages = createMediaParsers(
    { ...fixture().ports, ocr: { recognize: async () => ok('') }, pdf: { extract: async () => ({ text: ['', '', ''], totalPages: 3 }) } },
    { ocrPagesPerSlice: 1, ocrMaxTotalPages: 2 },
  )
  failures.push(await tooManyPages.parsePdf(sensitive).then(() => undefined, (caught: unknown) => caught))
  for (const error of failures) {
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(sensitive.filename)
    expect(head(error)).not.toContain('张三')
  }
})
const TEXT_ONLY = JSON.stringify({ protocol: 'mirabase.ocr-text.v1', text: '第一行\n第二行', reason: 'missing_or_invalid_coordinates' })
test('an image whose OCR coordinates are unusable keeps all text without regions', async () => {
  const { ports, parser } = fixture({ ocr: { recognize: async () => ok(TEXT_ONLY) } })
  const result = await parser.parseImage(file)
  expect(result.content).toBe('第一行\n第二行')
  expect(result.meta).toMatchObject({ extractor: 'native-ocr', downgrades: [expect.stringContaining('missing_or_invalid_coordinates')] })
  expect(result.meta).not.toHaveProperty('ocr_regions')
  expect(ports.vision.describe).not.toHaveBeenCalled()
})
test('a scanned PDF slice without usable coordinates keeps its text beside positional slices', async () => {
  const recognize = vi.fn(async (_file: unknown, slice?: { from: number; to: number }) =>
    ok(slice?.from === 1 ? JSON.stringify({ lines: [{ ...line, page: 1 }] }) : TEXT_ONLY))
  const { parser } = fixture({
    ocr: { recognize },
    pdf: { extract: async () => ({ text: ['', ''], totalPages: 2 }) },
    validators: {
      ocr: { safeParse: (value: unknown) => typeof value === 'object' && value !== null && 'lines' in value
        ? { success: true, data: value as { lines: OcrLine[] } }
        : { success: false, error: { issues: [{ message: 'not spatial' }] } } },
      asr: { safeParse: () => ({ success: true, data: raw }) },
    },
  })
  const result = await parser.parsePdf(file)
  expect(result.content).toBe('中文😀\n\n第一行\n第二行')
  expect(result.meta?.ocr_regions).toMatchObject({ lines: [{ page: 1 }] })
  expect(result.meta?.downgrades).toEqual(expect.arrayContaining([expect.stringMatching(/^pages 2-2: .*missing_or_invalid_coordinates/)]))
})
test('a malformed OCR text envelope is a failure, never published as body JSON', async () => {
  const bad = JSON.stringify({ protocol: 'mirabase.ocr-text.v1', text: '', reason: 'missing_or_invalid_coordinates' })
  const { parser } = fixture({ ocr: { recognize: async () => ok(bad) } })
  await expect(parser.parseImage(file)).rejects.toThrow(/OCR/)
})

test('a PDF metadata title wins over the first-line guess and is marked as such', async () => {
  const { parser } = fixture({
    pdf: { extract: async () => ({ text: [`arXiv:2602.01313v1 [cs.CL]\n${PAGE_ONE}`], totalPages: 1, title: '  Sparse Memory Routing for Long-Context Retrieval ' }) },
  })
  const result = await parser.parsePdf(file)
  expect(result.title).toBe('Sparse Memory Routing for Long-Context Retrieval')
  expect(result.meta?.title_source).toBe('metadata')
})

test.each(['', '   ', 'https://arxiv.org/pdf/2602.01313.pdf', 'Microsoft Word - draft.docx', 'untitled.pdf'])(
  'an unusable metadata title (%j) falls back to the first line',
  async (title) => {
    const { parser } = fixture({ pdf: { extract: async () => ({ text: [`Real Title Line\n${PAGE_ONE}`], totalPages: 1, title }) } })
    const result = await parser.parsePdf(file)
    expect(result.title).toBe('Real Title Line')
    expect(result.meta?.title_source).toBeUndefined()
  },
)

const PARTIAL_ASR = {
  protocol: 'mirabase.asr-partial.v1', asr: raw,
  failed_chunks: [{ start_ms: 10, end_ms: 20 }],
}
test('partial ASR preserves transcription and records timed gaps outside RawAsr segments', async () => {
  const { parser } = fixture({ asr: { transcribe: async () => ok(JSON.stringify(PARTIAL_ASR)) } })
  expect(await parser.parseAudio(file)).toMatchObject({
    content: '声音',
    meta: { asr_partial: true, downgrades: ['asr_chunk_failed'], asr_failed_chunks: [{ start_ms: 10, end_ms: 20 }] },
  })
})
test.each([
  [], [{ start_ms: -1, end_ms: 20 }], [{ start_ms: 10, end_ms: 10 }],
  [{ start_ms: 10, end_ms: null }], [{ start_ms: 10, end_ms: 20, extra: true }],
  [{ start_ms: 20, end_ms: 30 }, { start_ms: 10, end_ms: 20 }],
  [{ start_ms: 10, end_ms: 20 }, { start_ms: 19, end_ms: 30 }],
].map((failed_chunks) => ({ failed_chunks })))('partial ASR rejects malformed ranges %# without publishing envelope JSON', async ({ failed_chunks }) => {
  const { parser } = fixture({ asr: { transcribe: async () => ok(JSON.stringify({ ...PARTIAL_ASR, failed_chunks })) } })
  await expect(parser.parseAudio(file)).rejects.toThrow('ASR')
})
test('partial ASR rejects a failed range overlapping transcribed speech', async () => {
  const { parser } = fixture({ asr: { transcribe: async () => ok(JSON.stringify({ ...PARTIAL_ASR, failed_chunks: [{ start_ms: 5, end_ms: 20 }] })) } })
  await expect(parser.parseAudio(file)).rejects.toThrow('overlaps')
})
test('partial ASR refuses invalid inner RawAsr instead of falling back to text', async () => {
  const { ports } = fixture()
  const parser = fixture({
    asr: { transcribe: async () => ok(JSON.stringify(PARTIAL_ASR)) },
    validators: { ...ports.validators, asr: { safeParse: () => ({ success: false, error: { issues: [{ message: 'invalid' }] } }) } },
  }).parser
  await expect(parser.parseAudio(file)).rejects.toThrow('timeline violates the contract')
})

const incompleteOcr = (text: string) => JSON.stringify({ protocol: 'mirabase.ocr-text.v1', text, reason: 'incomplete_result' })
test('incomplete image OCR with vision unavailable keeps the recognized part', async () => {
  const text = '已识别的部分文字'
  const { parser } = fixture({
    ocr: { recognize: async () => ok(incompleteOcr(text)) },
    vision: { model: 'unconfigured', configured: false, describe: async () => { throw new ParsingNotConfiguredError('ocr') } },
  })
  const result = await parser.parseImage(file)
  expect(result.content).toBe(text)
  expect(result.meta?.ocr_regions).toBeUndefined()
  expect(result.meta?.downgrades).toEqual(expect.arrayContaining([expect.stringContaining('incomplete_result')]))
  expect(result.noRecallableContent).toBeUndefined()
})

test.each(['empty', 'unavailable'])('an empty incomplete OCR with vision %s is retried, not stored as no-recallable-content', async (vision) => {
  const { parser } = fixture({
    ocr: { recognize: async () => ok(incompleteOcr('')) },
    vision: { model: 'fixture', describe: async () => {
      if (vision === 'unavailable') throw new Error('offline')
      return ''
    } },
  })
  await expect(parser.parseImage(file)).rejects.toThrow('image text recognition failed')
})

test('only an empty OCR with an explicit content_filter may end as no-recallable-content after vision fails', async () => {
  const { parser } = fixture({
    ocr: { recognize: async () => ok(JSON.stringify({ protocol: 'mirabase.ocr-text.v1', text: '', reason: 'content_filter' })) },
    vision: { model: 'fixture', describe: async () => { throw new Error('offline') } },
  })
  const result = await parser.parseImage(file)
  expect(result.noRecallableContent).toBeDefined()
  expect(result.meta?.downgrades).toContainEqual(expect.stringContaining('content_filter'))
})

test('incomplete OCR prefers an available vision result and keeps the downgrade reason', async () => {
  const { parser } = fixture({
    ocr: { recognize: async () => ok(incompleteOcr('部分')) },
    vision: { model: 'available', configured: true, describe: async () => '完整识别结果' },
  })
  expect(await parser.parseImage(file)).toMatchObject({
    content: '完整识别结果', meta: { extractor: 'vision', downgrades: [expect.stringContaining('incomplete_result')] },
  })
})

test('a PDF does not publish an image\'s partial OCR envelope as a complete page', async () => {
  const { parser } = fixture({ ocr: { recognize: async () => ok(incompleteOcr('缺页内文字')) } })
  await expect(parser.parsePdf(file)).rejects.toThrow('result is incomplete')
})
