import type { OcrLine, RawAsr } from '../domain/recognition.js'

/** Provider output must be validated before it reaches assembly. Implementations
 * preserve the existing schemas; the core never imports their library types. */
export interface OutputValidator<T> {
  safeParse(value: unknown):
    | { success: true; data: T }
    | { success: false; error: { issues: readonly { message: string }[] } }
}
export type RecognitionValidators = {
  ocr: OutputValidator<{ lines: OcrLine[] }>
  asr: OutputValidator<RawAsr>
}
