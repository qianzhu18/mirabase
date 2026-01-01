import type {
  CreateImportRunRequest,
  ImportItem,
  ImportTier,
} from "../contract.js"

export type { ErrorImportItem, ImportTier, ReadyImportItem } from "../contract.js"

export type ImportAdapterItem = ImportItem
export type ImportAdapterBatch = CreateImportRunRequest

export type ReadableArchiveEntry = {
  readonly path: string
  readonly bytes: Uint8Array
}

export type ReadableAttachmentInput = ReadableArchiveEntry

export type ReadableBlobMetadata = {
  readonly filename: string
  readonly mime: string
  readonly byte_size: number
  readonly sha256: string
}

export interface ReadableBlobStore {
  store(bytes: Uint8Array, metadata: ReadableBlobMetadata): Promise<string>
}

export type AdapterTierOptions = {
  readonly tier: ImportTier
}
