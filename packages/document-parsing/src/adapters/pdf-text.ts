import { PermanentProcessingError } from '../domain/permanent.js'
import type { PdfTextExtractor } from '../ports/media.js'

/**
 * Bytes the parser cannot read (header only, truncated, not a PDF, encrypted) are a fact of the input and a rerun
 * changes nothing, so the error is permanent. A module load failure is an environment problem and stays retryable.
 */
export function createPdfTextExtractor(): PdfTextExtractor {
  return { async extract(file) {
    const { extractText, getMeta } = await import('unpdf')
    try {
      const extracted = await extractText(new Uint8Array(file.bytes), { mergePages: false })
      const title = await metadataTitle(getMeta, file)
      return title === undefined ? extracted : { ...extracted, title }
    } catch (error) {
      throw new PermanentProcessingError(
        `unsupported file type: ${file.filename} is not a readable PDF (corrupt, incomplete or encrypted): ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  } }
}

/**
 * Title from the document information. A metadata read failure is swallowed and treated as no title: the text is
 * already extracted.
 */
async function metadataTitle(
  getMeta: (data: Uint8Array) => Promise<{ readonly info: Record<string, unknown> }>,
  file: { readonly bytes: Uint8Array | ArrayBuffer },
): Promise<string | undefined> {
  try {
    const { info } = await getMeta(new Uint8Array(file.bytes))
    return typeof info['Title'] === 'string' ? info['Title'] : undefined
  } catch {
    return undefined
  }
}
