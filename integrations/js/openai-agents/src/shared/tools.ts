/**
 * The Mirabase tools, framework-neutral: a name, a description for the model, a JSON Schema for the input and a
 * function that runs it with the SDK. Each integration wraps these in its framework's tool type, so every framework
 * offers the same tools under the same names.
 *
 * The schemas are written for strict function calling (OpenAI `strict: true`): every property is required and an
 * optional one is nullable. `null` means "not given".
 *
 * Copied from `integrations/js/_shared/` by `node integrations/scripts/sync-shared.mjs`; edit it there.
 */
import { type Mirabase, MirabaseError, type SearchHit } from "@mirabase/sdk/developer";

import { fit, REQUEST_LIMITS } from "./limits.js";

export type ToolName =
  | "mirabase_search"
  | "mirabase_answer"
  | "mirabase_read_file"
  | "mirabase_write_file"
  | "mirabase_list_files";

export interface JsonObjectSchema {
  readonly type: "object";
  readonly properties: Record<string, unknown>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}

export interface ToolSpec {
  readonly name: ToolName;
  readonly description: string;
  readonly inputSchema: JsonObjectSchema;
  /** Writes something. Left out by `readOnly: true`. */
  readonly writes: boolean;
  run(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}

export interface ToolOptions {
  /** The Mirabase client. Pin it to a Space (`mb.space(id)`) to give the agent one Space only. */
  readonly client: Mirabase;
  /** Search and answer read these Spaces instead of the client's own; `"all"` reads every Space the key can read. */
  readonly spaces?: string[] | "all" | undefined;
  /** File tools read and write this branch instead of main, so a person can review the diff and merge. */
  readonly branch?: string | undefined;
  /** Leave out the tools that write. Default false. */
  readonly readOnly?: boolean | undefined;
  /** Only these tools. Default: all of them (less the writing ones when `readOnly`). */
  readonly include?: readonly ToolName[] | undefined;
  /** A file read returns at most this many characters, then says it was cut. Default 20000. */
  readonly maxReadChars?: number | undefined;
  /** Upper bound for `limit` on search. Default 10. */
  readonly maxResults?: number | undefined;
}

const nullable = (type: string, description: string, extra: Record<string, unknown> = {}) => ({
  type: [type, "null"],
  description,
  ...extra,
});

const object = (properties: Record<string, unknown>): JsonObjectSchema => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Why a file has no text to give, for a tool or a loader to report, or `undefined` for any other failure. */
export function unreadableFile(error: unknown): { readonly error: "no_text_view" | "processing"; readonly message: string } | undefined {
  if (!(error instanceof MirabaseError)) return undefined;
  if (error.code === "view_not_available") {
    return { error: "no_text_view", message: "This file has no text to read: it is an image, an archive or another binary format." };
  }
  if (error.code === "content_not_ready") {
    return { error: "processing", message: "This file is still being processed; read it again in a moment." };
  }
  return undefined;
}

/** A search hit as the model and your app see it: where it came from, and the passage. */
export interface CitedPassage {
  readonly citation_id: string;
  readonly title: string;
  readonly text: string;
  readonly path?: string;
  readonly url?: string;
  readonly score?: number;
  readonly entry_id: string;
  readonly version_id: string;
  readonly space_id?: string;
}

export function passageOf(hit: SearchHit): CitedPassage {
  return {
    citation_id: hit.citation_id,
    title: hit.title,
    text: hit.text,
    ...(hit.path === undefined ? {} : { path: hit.path }),
    ...(hit.url === undefined ? {} : { url: hit.url }),
    score: hit.score,
    entry_id: hit.entry_id,
    version_id: hit.version_id,
    ...(hit.space_id === undefined ? {} : { space_id: hit.space_id }),
  };
}

export function mirabaseToolSpecs(options: ToolOptions): ToolSpec[] {
  const { client, branch } = options;
  const maxResults = options.maxResults ?? 10;
  const maxReadChars = options.maxReadChars ?? 20_000;
  const spaces = options.spaces === undefined ? {} : { spaces: options.spaces };
  const onBranch = branch === undefined ? {} : { branch };

  const specs: ToolSpec[] = [
    {
      name: "mirabase_search",
      description:
        "Search the user's Mirabase files and knowledge by meaning. Returns passages, best first, each with a " +
        "citation_id, the file path and the version it came from. Use it to find facts before answering.",
      inputSchema: object({
        query: { type: "string", description: "What to look for, in natural language." },
        limit: nullable("integer", `How many passages, 1 to ${maxResults}.`, { minimum: 1, maximum: maxResults }),
        path: nullable("string", "Only search under this folder, such as /notes."),
      }),
      writes: false,
      async run(input, signal) {
        const limit = Number.isInteger(input.limit) ? Math.min(Math.max(1, input.limit as number), maxResults) : maxResults;
        const path = optionalString(input.path);
        // A query longer than the service takes is cut to its end, not refused (`shared/limits.ts`).
        const hits = await client.search(fit(String(input.query ?? ""), REQUEST_LIMITS.searchQueryChars), {
          limit,
          ...spaces,
          ...(path === undefined ? {} : { path }),
          ...(signal === undefined ? {} : { signal }),
        });
        return {
          partial: hits.partial,
          hits: hits.map(passageOf),
          // Files still being processed may be missing from the hits: the model should know the search is not final.
          ...(hits.pendingProcessing === undefined ? {} : { pending_processing: hits.pendingProcessing }),
        };
      },
    },
    {
      name: "mirabase_answer",
      description:
        "Answer a question from the user's Mirabase files, with citations. The answer cites sources as [c1]; " +
        "status is 'abstained' when the files do not say. Prefer it for questions about the user's own material.",
      inputSchema: object({
        question: { type: "string", description: "The question, in natural language." },
      }),
      writes: false,
      async run(input, signal) {
        const answer = await client.answer(fit(String(input.question ?? ""), REQUEST_LIMITS.answerQuestionChars), {
          ...spaces,
          ...(signal === undefined ? {} : { signal }),
        });
        return {
          status: answer.status,
          answer: answer.answer,
          ...(answer.reason === undefined ? {} : { reason: answer.reason }),
          citations: answer.citations.map((citation) => ({
            citation_id: citation.citation_id,
            title: citation.title,
            ...(citation.path === undefined ? {} : { path: citation.path }),
            ...(citation.url === undefined ? {} : { url: citation.url }),
            entry_id: citation.entry_id,
            version_id: citation.version_id,
          })),
        };
      },
    },
    {
      name: "mirabase_read_file",
      description:
        "Read a file in Mirabase by path, such as /notes/plan.md. Returns its text (for a PDF or document, the " +
        "extracted text) and version_id; pass the version_id as if_match when you write the file back, so you " +
        "never overwrite someone else's change.",
      inputSchema: object({
        path: { type: "string", description: "The file's path, starting with /." },
        version: nullable("string", "A version id to read an older version. Null for the latest."),
      }),
      writes: false,
      // The text view, never the raw bytes: a PDF or a Word file reads as its extracted text, and nothing is downloaded
      // whole and decoded as UTF-8. On a branch, the text of a path the branch changed carries no
      // version; its ETag comes from `stat`, read first, so a write based on this text can fail but never overwrite a
      // newer change.
      async run(input, signal) {
        const path = String(input.path ?? "");
        const version = optionalString(input.version);
        const at = { ...(version === undefined ? {} : { version }), ...(signal === undefined ? {} : { signal }) };
        const stat =
          branch !== undefined && version === undefined
            ? await client.files.stat(path, { branch, ...(signal === undefined ? {} : { signal }) })
            : undefined;
        let content: { readonly text?: string; readonly version_id?: string };
        try {
          content =
            branch === undefined
              ? await client.files.read(path, { ...at, view: "text" })
              : await client.files.read(path, { ...at, branch, view: "text" });
        } catch (error) {
          const unreadable = unreadableFile(error);
          if (unreadable === undefined) throw error;
          return { path, ...unreadable };
        }
        const text = content.text ?? "";
        const versionId = content.version_id ?? (stat?.versionId || undefined);
        const etag = stat?.etag || (versionId === undefined ? undefined : `"${versionId}"`);
        const truncated = text.length > maxReadChars;
        return {
          path,
          ...(versionId === undefined ? {} : { version_id: versionId }),
          ...(etag === undefined ? {} : { etag }),
          text: truncated ? text.slice(0, maxReadChars) : text,
          truncated,
        };
      },
    },
    {
      name: "mirabase_write_file",
      description:
        "Create or replace a text file in Mirabase by path. Every write is a new version, so it can be compared " +
        "and reverted. Pass if_match (the version_id or etag from your last read) to fail instead of overwriting " +
        "a newer change." +
        (branch === undefined ? "" : " Writes go to a branch that a person reviews before merging."),
      inputSchema: object({
        path: { type: "string", description: "The file's path, starting with /, such as /notes/summary.md." },
        content: { type: "string", description: "The whole new content of the file." },
        if_match: nullable("string", "The version_id or etag you read. Null to write regardless."),
      }),
      writes: true,
      async run(input, signal) {
        const path = String(input.path ?? "");
        const ifMatch = optionalString(input.if_match);
        const etag = ifMatch === undefined ? undefined : ifMatch.startsWith('"') ? ifMatch : `"${ifMatch}"`;
        const contentType = /\.(md|markdown)$/iu.test(path) ? "text/markdown" : "text/plain";
        const written = await client.files.write(path, String(input.content ?? ""), {
          contentType,
          ...onBranch,
          ...(etag === undefined ? {} : { ifMatch: etag }),
          ...(signal === undefined ? {} : { signal }),
        });
        return { path, version_id: written.version_id, ...(branch === undefined ? {} : { branch }) };
      },
    },
    {
      name: "mirabase_list_files",
      description: "List the files and folders under a folder in Mirabase, such as / or /notes.",
      inputSchema: object({
        path: nullable("string", "The folder. Null for the root."),
        recursive: nullable("boolean", "Also list everything below the subfolders."),
      }),
      writes: false,
      async run(input, signal) {
        const path = optionalString(input.path) ?? "/";
        // `size_bytes`, the API's own name for it, as the Python tools return it.
        const nodes: { path: string; kind: string; size_bytes?: number }[] = [];
        let truncated = false;
        for await (const node of client.tree(path, {
          recursive: input.recursive === true,
          ...onBranch,
          ...(signal === undefined ? {} : { signal }),
        })) {
          if (nodes.length >= 500) {
            truncated = true;
            break;
          }
          nodes.push({ path: node.path, kind: node.kind, ...(node.size_bytes === undefined ? {} : { size_bytes: node.size_bytes }) });
        }
        return { path, nodes, truncated };
      },
    },
  ];
  return specs.filter(
    (spec) => (options.include === undefined || options.include.includes(spec.name)) && !(options.readOnly === true && spec.writes),
  );
}
