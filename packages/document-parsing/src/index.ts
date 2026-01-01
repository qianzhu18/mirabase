export { PermanentProcessingError } from "./domain/permanent.js"
export { decodeTextBytes, decodeTextFile, detectBinarySignature, startsWithBytes, type DecodedText } from "./domain/text-encoding.js"
export type { ParsedDocument, FilePayload, FileModality } from "./domain/document.js"
export type { TableCell, TableCellType, TableRow, TableGrid } from "./domain/table.js"
export type { ParserAdapters } from "./ports/parsers.js"
export type { OcrBox, OcrLine, RawAsr } from "./domain/recognition.js"
export { assembleAudio, assembleOcr, audioSegmentsMeta, ocrRegionsMeta, toPagedBlock, MAX_POSITIONAL_META_ENTRIES } from "./domain/recognition-assembly.js"
export type { AudioAssembly, AudioSegment, OcrAssembly, OcrBlock, OcrPageRange, OcrRegionLine } from "./domain/recognition-assembly.js"
export { createRecognitionReader } from "./application/recognition-reader.js"
export type { StructuredOutcome } from "./application/recognition-reader.js"
export type { OutputValidator, RecognitionValidators } from "./ports/recognition-validation.js"
export { createMediaParsers } from './application/media-parsers.js'
export { ParsingNotConfiguredError } from './domain/not-configured.js'
export { firstLineTitle, normalizeDocumentText, type PageRange } from './domain/document-text.js'
export type { RecognitionResult, OcrRecognizer, AudioRecognizer, VisionRecognizer, PdfTextExtractor, MediaParserPorts, MediaParserOptions, PdfOcrSlice } from './ports/media.js'
export { runHostCommand } from './adapters/host-command.js'
export { createPdfTextExtractor } from './adapters/pdf-text.js'
export { noRecallableDocument, emptyFileDocument } from './domain/document-result.js'
export { MAX_OCR_PAGES, MAX_OCR_LINES } from "./domain/spatial-ocr.js"
export type { SpatialOcrInput, SpatialOcrDocument, SpatialOcrOutcome, OcrCapabilityInput, PdfPageInput } from "./domain/spatial-ocr.js"
export type { OcrCapability, SpatialOcrValidators } from "./ports/spatial-ocr.js"
export { createSpatialOcrExtractor } from "./application/spatial-ocr.js"
export { ArgvProcessError } from "./domain/speech.js"
export type { SpeechInput, SpeechDocument, SpeechOutcome, TranslationOutcome, TranslationResponse } from "./domain/speech.js"
export type { ArgvExecutor, AsrCapability, LanguageDetectionCapability, TranslationCapability, SpeechValidators } from "./ports/speech.js"
export { createSpeechProcessor } from "./application/speech.js"
