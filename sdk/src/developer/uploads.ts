import type { ClientContext } from "./context.js";
import { defined } from "./context.js";
import { MirabaseError } from "./errors.js";
import type { BranchFileWrite, FileWrite, Metadata } from "./generated/operations.js";
import type { RequestOptions } from "./http.js";

/** `PUT files` takes at most this much; anything larger goes through uploads. */
export const MAX_PUT_BYTES = 16 * 1024 * 1024;
/** The service takes 128 per request, but URLs last five minutes, so ask for what can be used. */
const PARTS_PER_REQUEST = 32;
const PART_CONCURRENCY = 4;

export interface ByteSource {
  readonly size: number;
  slice(start: number, end: number): Promise<Uint8Array>;
}

export function byteSourceOf(content: Uint8Array | Blob): ByteSource {
  if (content instanceof Uint8Array) {
    return { size: content.byteLength, slice: async (start, end) => content.subarray(start, end) };
  }
  return {
    size: content.size,
    slice: async (start, end) => new Uint8Array(await content.slice(start, end).arrayBuffer()),
  };
}

interface IncrementalHash {
  update(data: Uint8Array): void;
  digest(encoding: "base64"): string;
}

/** Hashes in pieces where the runtime can, so a file larger than memory still uploads. */
async function checksum(source: ByteSource, chunkSize: number): Promise<string> {
  const moduleName = "node:crypto";
  let hash: IncrementalHash | undefined;
  try {
    const nodeCrypto = (await import(/* @vite-ignore */ moduleName)) as {
      createHash(name: string): IncrementalHash;
    };
    hash = nodeCrypto.createHash("sha256");
  } catch {
    hash = undefined;
  }
  if (hash === undefined) {
    const digest = await crypto.subtle.digest("SHA-256", (await source.slice(0, source.size)) as BufferSource);
    return btoa(String.fromCharCode(...new Uint8Array(digest)));
  }
  for (let start = 0; start < source.size; start += chunkSize) {
    hash.update(await source.slice(start, Math.min(source.size, start + chunkSize)));
  }
  return hash.digest("base64");
}

export interface UploadOptions extends RequestOptions {
  readonly contentType?: string | undefined;
  readonly ifMatch?: string | undefined;
  readonly ifNoneMatch?: string | undefined;
  readonly branch?: string | undefined;
  readonly mode?: "644" | "755" | undefined;
  /** Recorded on the version the upload creates. Main only. */
  readonly sessionId?: string | undefined;
  /** Recorded on the file's Entry when the upload completes. Main only. */
  readonly occurredAt?: string | undefined;
  readonly metadata?: Metadata | undefined;
  readonly memoryExclude?: boolean | undefined;
}

export async function uploadLargeFile(
  context: ClientContext,
  spaceId: string,
  path: string,
  source: ByteSource,
  options: UploadOptions,
): Promise<FileWrite | BranchFileWrite> {
  const { contentType, ifMatch, ifNoneMatch, branch, mode, sessionId, occurredAt, metadata, memoryExclude, ...request } = options;
  const upload = await context.ops.uploadsCreate(
    {
      pathParams: { space_id: spaceId },
      query: defined({ branch, mode }),
      body: {
        path,
        size: source.size,
        media_type: contentType ?? "application/octet-stream",
        checksum_sha256: await checksum(source, 8 * 1024 * 1024),
      },
    },
    request,
  );
  const signalOnly = request.signal === undefined ? {} : { signal: request.signal };
  const pathParams = { upload_id: upload.id };
  try {
    const total = Math.ceil(source.size / upload.part_size);
    const etags = new Map<number, string>();
    for (let first = 1; first <= total; first += PARTS_PER_REQUEST) {
      const numbers = Array.from(
        { length: Math.min(PARTS_PER_REQUEST, total - first + 1) },
        (_, index) => first + index,
      );
      const targets = await context.ops.uploadsParts(
        { pathParams, body: { part_numbers: numbers } },
        { ...signalOnly, repeatable: true },
      );
      const queue = [...targets.data];
      const worker = async () => {
        for (let target = queue.shift(); target !== undefined; target = queue.shift()) {
          const start = (target.part_number - 1) * upload.part_size;
          const end = Math.min(source.size, start + upload.part_size);
          const body = await source.slice(start, end);
          const headers = { ...targets.required_headers };
          etags.set(
            target.part_number,
            await context.http.putPart(target.url, body, headers, request.signal).catch(async (error: unknown) => {
              // URLs last five minutes, and a slow link can outlive them while waiting its turn.
              if (!(error instanceof MirabaseError) || error.status !== 403) throw error;
              const fresh = await context.ops.uploadsParts(
                { pathParams, body: { part_numbers: [target.part_number] } },
                { ...signalOnly, repeatable: true },
              );
              const url = fresh.data[0]?.url;
              if (url === undefined) throw error;
              return context.http.putPart(url, body, headers, request.signal);
            }),
          );
        }
      };
      await Promise.all(Array.from({ length: PART_CONCURRENCY }, worker));
    }
    const missing = Array.from({ length: total }, (_, index) => index + 1).filter((part) => !etags.has(part));
    if (missing.length > 0) {
      throw new MirabaseError({
        status: 0,
        code: "upload_incomplete",
        message: `The service did not offer parts ${missing.join(", ")}.`,
        action: "start_new_upload",
        retryable: false,
      });
    }
    // A completion is a `ProposalReceipt` only under `Prefer: handling=proposal`, and this call sends no
    // `Prefer`: the caller's headers stop at `signalOnly`.
    return (await context.ops.uploadsComplete(
      {
        pathParams,
        headers: defined({ "If-Match": ifMatch, "If-None-Match": ifNoneMatch }),
        body: {
          parts: [...etags].sort(([a], [b]) => a - b).map(([part_number, etag]) => ({ part_number, etag })),
          ...defined({ session_id: sessionId, occurred_at: occurredAt, metadata, memory_exclude: memoryExclude }),
        },
      },
      { ...signalOnly, repeatable: true },
    )) as FileWrite | BranchFileWrite;
  } catch (error) {
    // Leaving the session open only costs storage until it expires, so a failed abort is not the news.
    await context.ops.uploadsAbort({ pathParams }, { repeatable: true }).catch(() => undefined);
    throw error;
  }
}
