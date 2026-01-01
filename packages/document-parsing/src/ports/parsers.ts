import type { FilePayload, ParsedDocument } from "../domain/document.js"

export interface ParserAdapters {
  parseText(text: string): Promise<ParsedDocument>
  /**
   * html: the rendered page DOM supplied by a web clipper (level 1); without it the engine fetches the page itself
   * (level 2).
   */
  parseUrl(url: string, html?: string): Promise<ParsedDocument>
  parseImage(file: FilePayload): Promise<ParsedDocument>
  parsePdf(file: FilePayload): Promise<ParsedDocument>
  parseAudio(file: FilePayload): Promise<ParsedDocument>
  parseRecord(fields: Record<string, string>): Promise<ParsedDocument>
  parseEvent(name: string, payload: Record<string, string>): Promise<ParsedDocument>
}

