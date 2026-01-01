export class ParsingNotConfiguredError extends Error {
  override readonly name = 'ParsingNotConfiguredError'
  constructor(readonly slot: 'asr' | 'ocr') { super(`parsing capability ${slot} is not configured`) }
}
