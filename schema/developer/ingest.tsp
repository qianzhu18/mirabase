import "@typespec/http";
import "@typespec/openapi";
import "@typespec/openapi3";
import "./common.tsp";
import "./entries.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /**
   * The page is fetched and parsed after the response, so a bad URL shows up as a failed job: `url_fetch_failed`
   * when the page could not be fetched, `url_no_readable_content` when it has no article text.
   */
  model DevIngestUrl {
    /** Always `url`. */
    kind: "url";
    /** The page to fetch, `http` or `https`, at most 8192 characters. */
    @maxLength(8192)
    url: url;

    /** A title for the Entry, 1 to 512 characters. */
    @minLength(1)
    @maxLength(512)
    title?: string;

    /** When the page's content happened, if you know it. Retrieval's `occurred_from` / `occurred_to` go by it. */
    occurred_at?: utcDateTime;

    metadata?: DevMetadata;

    /**
     * True keeps this Entry out of memory distillation from the start: it is stored, indexed, and searchable, and
     * nothing is distilled from it. The same switch as `memory_exclude` on `PATCH /v2/entries/{id}`, which can turn it
     * back.
     */
    memory_exclude?: boolean;
  }

  model DevIngestText {
    /** Always `text`. */
    kind: "text";

    /** The text to store, 1 to 2,000,000 characters. */
    @minLength(1)
    @maxLength(2000000)
    text: string;

    /** Defaults to the first line. */
    @minLength(1)
    @maxLength(512)
    title?: string;

    /**
     * When the text's content happened, such as the date of a meeting or an email. Defaults to
     * unknown; retrieval's `occurred_from` / `occurred_to` then go by when it was written.
     */
    occurred_at?: utcDateTime;

    metadata?: DevMetadata;

    /**
     * True keeps this Entry out of memory distillation from the start: it is stored, indexed, and searchable, and
     * nothing is distilled from it. The same switch as `memory_exclude` on `PATCH /v2/entries/{id}`, which can turn it
     * back.
     */
    memory_exclude?: boolean;

    /**
     * True replaces what looks like a credential in the text (and in `title`) before anything is stored: private key
     * blocks, JWTs, `Bearer` tokens, well-known API key formats, and the value after `password=`, `api_key:`, and the
     * like. Search, reads, and distilled memories then only ever see the redacted text, and the receipt's
     * `secrets_redacted` says how many places were replaced. Unusual key formats may not be detected.
     */
    redact_secrets?: boolean;
  }

  /** The image of an `image_url` segment. */
  model DevConversationImageUrl {
    /**
     * A base64 `data:` URL such as `data:image/png;base64,…`: `image/png`, `image/jpeg`, `image/webp` or
     * `image/gif`, at most 10 MiB decoded. An `http(s)` URL is accepted and not fetched: the segment is skipped and
     * listed in the receipt's `attachments_skipped`.
     */
    url: string;
    ...Record<unknown>;
  }

  /** The file of a `file` segment. */
  model DevConversationFile {
    /** The file's name, which becomes the Entry's title. Defaults to `file-<n>.<ext>`. */
    filename?: string;

    /**
     * A base64 `data:` URL such as `data:application/pdf;base64,…`, at most 10 MiB decoded. Accepted types: PDF,
     * `text/plain`, `text/markdown`, `text/csv`, `text/html`, `application/json`, Word, Excel and PowerPoint
     * (`.docx`, `.xlsx`, `.pptx`), and the four image types.
     */
    file_data?: string;

    /** A file held by a chat provider. Accepted and not fetched: the segment is listed in `attachments_skipped`. */
    file_id?: string;
    ...Record<unknown>;
  }

  /**
   * One segment of a message whose `content` is a list. Text segments are kept. An `image_url` or `file` segment
   * that carries its bytes becomes an attachment: its own file Entry, with a placeholder such as
   * `[image: image-1.png]` left in the message text. Other segments, such as audio, are skipped.
   */
  model DevConversationContentPart {
    /** The segment's type the way chat APIs write it: `text`, `image_url`, `file`, or another type, which is skipped. */
    type?: string;
    /** The segment's text. */
    text?: string;
    /** On an `image_url` segment. */
    image_url?: DevConversationImageUrl;
    /** On a `file` segment. */
    file?: DevConversationFile;
    ...Record<unknown>;
  }

  /**
   * A chat message the way chat APIs write it, so a transcript goes in without cleaning. A message with no text, such
   * as an assistant turn that only calls a tool, is skipped; a batch where no message has text or an attachment
   * returns 422.
   */
  model DevConversationMessage {
    /** Free text such as `user` or `assistant`, without line breaks. */
    @minLength(1)
    @maxLength(128)
    role: string;

    /** The text, or a list of segments of which the text ones are joined. `null` or absent on a message without text. */
    content?: string | DevConversationContentPart[] | null;

    /** Accepted and ignored. */
    name?: unknown;

    /** Accepted and ignored. */
    tool_calls?: unknown;

    /** Accepted and ignored. */
    tool_call_id?: unknown;

    /** Accepted and ignored. */
    function_call?: unknown;

    /**
     * When the message was sent: an RFC 3339 string like every other time in this API, or Unix milliseconds. An integer
     * that reads as seconds returns 422, because it would silently date the message to 1970.
     */
    timestamp?: utcDateTime | int64;
  }

  /**
   * One batch, one Entry, however many turns it has. Facts distilled from it are `confirmed` if you hold
   * `memory:confirm` when you send it, otherwise `candidate` until someone reviews them. The rendered
   * conversation is at most 2,000,000 characters.
   *
   * Images and files inside messages are stored as attachments: each is its own file Entry without a path, created
   * together with the conversation (all or nothing), parsed and indexed like any file, counted as one write plus its
   * bytes, and read, listed and deleted through `/v2/entries`. An attachment carries the batch's metadata and
   * `attachment_of` (the conversation's Entry id), so `GET /v2/entries?metadata={"attachment_of":"…"}` lists a
   * conversation's attachments; deleting the conversation leaves them. A batch carries at most 16 attachments and
   * 20 MiB of them in total. A larger attachment returns 413 `payload_too_large`; an unsupported type, bytes that are
   * not the declared type, or data that is not a base64 `data:` URL returns 422, and nothing is stored.
   * `redact_secrets` covers the message text, not the bytes of attachments.
   */
  @example(#{
    kind: "conversation",
    session_id: "chat-2026-11-17-ada",
    messages: #[
      #{ role: "user", content: "From now on, write release notes in British English." },
      #{ role: "assistant", content: "Understood. I will use British English for release notes." }
    ],
    redact_secrets: true,
  })
  model DevIngestConversation {
    /** Always `conversation`. */
    kind: "conversation";

    /**
     * Your id for the conversation, 1 to 256 characters. Send one batch per stretch of the conversation with the same
     * `session_id`: each batch is its own Entry, and the id is also stored as the metadata key `session_id` (unless
     * your `metadata` already has that key), so the batches of one conversation can be listed with
     * `GET /v2/entries?metadata={"session_id":"…"}` and searched together with `filter.metadata`. It names the Entry
     * when `title` is omitted.
     */
    @minLength(1)
    @maxLength(256)
    session_id: string;

    /** The messages of this batch, in the order they were said: 1 to 1000. */
    @minItems(1)
    @maxItems(1000)
    messages: DevConversationMessage[];

    /** Defaults to `Conversation <session_id>`. */
    @minLength(1)
    @maxLength(512)
    title?: string;

    /** On the Entry, like any other source. A conversation's time comes from its messages' `timestamp`. */
    metadata?: DevMetadata;

    /**
     * True keeps this Entry out of memory distillation from the start: it is stored, indexed, and searchable, and
     * nothing is distilled from it. The same switch as `memory_exclude` on `PATCH /v2/entries/{id}`, which can turn it
     * back.
     */
    memory_exclude?: boolean;

    /**
     * True replaces what looks like a credential in the text (and in `title`) before anything is stored: private key
     * blocks, JWTs, `Bearer` tokens, well-known API key formats, and the value after `password=`, `api_key:`, and the
     * like. Search, reads, and distilled memories then only ever see the redacted text, and the receipt's
     * `secrets_redacted` says how many places were replaced. Unusual key formats may not be detected.
     */
    redact_secrets?: boolean;

    /**
     * Your guidance for what to remember from this conversation, 1 to 2,000 characters: what matters in your app,
     * what to ignore, how much detail to keep (for example "Remember dietary restrictions and allergies; ignore small
     * talk about the weather"). It is passed to the model that distills the conversation, alongside the messages. It
     * cannot change the rules: every memory still has to be backed by a quote from the messages, and nothing is
     * invented. It is stored with this version, so reprocessing uses it again; to change it, ingest the batch again.
     */
    @minLength(1)
    @maxLength(2000)
    memory_instructions?: string;

    /**
     * The language memories distilled from this conversation are written in, whatever language the messages are in:
     * a language tag with an optional script and region, such as `en`, `zh-CN`, `zh-Hant-TW` or `pt-BR`. Case does
     * not matter. Anything else, including a well-formed tag for no known language, returns 422. Omit it and memories
     * follow the conversation's own language, as before. Quotes that back a memory stay in the original wording. It
     * is stored with this version, like `memory_instructions`, so reprocessing uses it again.
     */
    @minLength(2)
    @maxLength(12)
    memory_output_language?: string;
  }

  @oneOf
  @discriminated(#{ envelope: "none", discriminatorPropertyName: "kind" })
  union DevIngestRequest {
    url: DevIngestUrl,
    text: DevIngestText,
    conversation: DevIngestConversation,
  }

  /** A file Entry created from an image or file segment of a conversation. */
  model DevIngestAttachment {
    /** The attachment's Entry. */
    entry_id: DevId;

    /** Its first version. */
    version_id: DevId;

    /** The job that parses and indexes it. */
    job_id: DevId;

    /** `image` for the four image types, otherwise `file`. */
    kind: "image" | "file";

    /** Which message it was in, counting from 0. */
    message_index: int32;

    /** Which segment of that message's `content`, counting from 0. */
    part_index: int32;

    /** The name in the message's placeholder and the Entry's title. */
    filename: string;

    media_type: string;

    size_bytes: int64;
  }

  /** An image or file segment that was not stored. */
  model DevIngestSkippedAttachment {
    message_index: int32;

    part_index: int32;

    /** `remote_url`: the segment points at an `http(s)` URL. `file_id`: it names a file held by a chat provider. */
    reason: "remote_url" | "file_id";
  }

  /**
   * What `ingest` answers with: the Entry and version it created, the job that processes them, and how far the Entry
   * is searchable already.
   */
  @example(#{
    entry_id: "ent_01JD2M9B2D",
    version_id: "ver_01JD2M9B2E",
    job_id: "job_01JD2M9B2F",
    knowledge: #{ state: "readable" },
    memory_status: "confirmed",
    memory: #{ state: "pending" },
    secrets_redacted: 0,
  })
  model DevIngestReceipt {
    /** The Entry that was created. */
    entry_id: DevId;

    /** Its first version. */
    version_id: DevId;

    /**
     * The processing job. `GET /v2/jobs/{job_id}` is `succeeded` once this version is indexed; the same
     * progress is at `GET /v2/entries/{entry_id}/processing`. A conversation is distilled after that: both
     * report it as `memory.state`.
     */
    job_id: DevId;

    /** Usually `searchable` for text of up to 64 KiB, otherwise `readable` until processing finishes. */
    knowledge: DevEntryKnowledge;

    /** Only on a conversation: whether what is distilled from it takes effect or waits for review. */
    memory_status?: "candidate" | "confirmed";

    /**
     * On a conversation, and on a text or URL where the deployment distills them as document memory: `pending` when it
     * will be distilled once indexed, or `skipped` with the `reason` it will not be. Poll `GET /v2/entries/{entry_id}/processing` for what follows.
     */
    memory?: DevMemoryProcessing;

    /**
     * Only when the request sent `Prefer: wait=N; for=memories` and distillation finished within the wait (`memory.state`
     * is `ready`): what this batch changed in memory. Empty when nothing was worth remembering.
     */
    memory_changes?: DevMemoryChange[];

    /** Only when the request set `redact_secrets`: how many places were replaced. 0 means nothing looked like a credential. */
    secrets_redacted?: int32;

    /** Only on a conversation with attachments: the file Entries created from them, in message order. */
    attachments?: DevIngestAttachment[];

    /**
     * Only on a conversation: image and file segments that reference bytes held elsewhere. They are not fetched;
     * ingest the URL with `kind: "url"` or send the bytes as a `data:` URL.
     */
    attachments_skipped?: DevIngestSkippedAttachment[];

    /** The processing status of `version_id`, read when this response was built. */
    status?: DevWriteStatus;
  }

  @tag("Ingest")
  interface Ingest {
    @post
    @route("/v2/spaces/{space_id}/ingest")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "knowledge:write")
    @doc("Add a source that has no path: each call creates one Entry. Ingesting the same content twice creates two Entries; use `Idempotency-Key` for retries. To get a conversation's memories in the same call, send `Prefer: wait=N; for=memories` (N at most 30): the response is held until the batch is distilled and carries `memory_changes`. If that takes longer, the response is the usual receipt with `memory.state: \"pending\"`; poll `GET /v2/entries/{entry_id}/processing?include=memory_changes`. A batch that will not be distilled answers at once; on `url` and `text` the preference waits as plain `wait` does, up to 10 seconds. Needs `knowledge:write`.")
    @summary("Ingest a URL, text or conversation")
    @opExample(
      #{ parameters: #{ space_id: "default", body: #{ kind: "url", url: "https://www.rfc-editor.org/rfc/rfc2119.html" } } },
      #{ title: "Ingest a web page" }
    )
    @opExample(
      #{
        parameters: #{
          space_id: "default",
          body: #{
            kind: "conversation",
            session_id: "chat-2026-12-04",
            messages: #[
              #{ role: "user", content: "I switched my editor from Helix to Zed." },
              #{ role: "assistant", content: "Noted: you use Zed now." }
            ],
          },
        },
      },
      #{ title: "Ingest a conversation" }
    )
    ingest(@path space_id: DevSpaceRef, @body body: DevIngestRequest, ...DevWriteHeaders, ...DevPreferWaitHeader):
      { @statusCode _: 202; ...DevRateLimitHeaders; ...DevPreferenceAppliedHeader; ...DevJobLocationHeader; @body body: DevIngestReceipt; } | DevWriteErrors;
  }
}
