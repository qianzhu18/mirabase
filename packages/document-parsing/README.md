# @mirabase/document-parsing

Parser contracts and use cases for documents and media: byte decoding with charset detection, PDF text extraction, image OCR and audio transcription through ports, and positional assembly of recognized text.

- The application layer has no environment reads, subprocesses, HTTP calls or vendor libraries; adapters provide host-command execution and PDF text extraction (`unpdf`).
- Recognition has three outcomes that stay distinct: recognized, ran and found nothing, and did not run (a retryable failure).
- OCR lines and audio segments keep UTF-8 byte ranges into the assembled text; positional metadata is bounded, with truncation or merging recorded.
- Host commands get a temporary file path with a fixed safe name; user file names are never interpolated into a command.
- Checks: `pnpm --filter @mirabase/document-parsing build`, then `test` and `typecheck`.
