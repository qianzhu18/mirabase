import type { Transaction } from "@mirabase/database"
import { z } from "zod"

import { MessageSchema } from "../conversations/transcript.js"
import { KNOWLEDGE_APPEND_AUTHORIZATION } from "../authority/tier-policy.js"
import { CONTENT_MAX_CHARS } from "../contract.js"
import type { DeveloperApiLimits } from "../developer-api/config.js"
import type { Engine } from "../engine.js"
import { EngineError } from "../engine-error.js"
import { documentReview } from "./document-review.js"
import { createEntryWithAuthority, type ConversationDirectives, type ConversationReview, type ConversationWriter } from "../entries/entry-create.js"
import { discardPreparedVersion, prepareVersion, type CaptureInput, type PreparedVersion } from "../entries/entry-version.js"
import { replaceFreshText, type FreshText } from "../fresh-text/buffer.js"
import { assertPathlessWrite } from "../paths/write-root.js"
import { tenantDistillPaused } from "../ingest/distill-pause.js"
import { canonicalMemoryOutputLanguage, MEMORY_OUTPUT_LANGUAGE_MAX_CHARS } from "../memory-model/memory-output-language.js"
import { hashParts } from "../processing/lineage-hash.js"
import { hasCapability, type AuthContext } from "../access/auth/index.js"
import { cloudInputString } from "../requests/cloud-input-string.js"
import { openEntryWrite, type EntryWrite } from "./entry-commands.js"
import { redactContentSecrets } from "./content-secrets.js"
import { extractConversationAttachments, SKIPPED_ATTACHMENT_REASONS, type ConversationAttachment, type SkippedAttachment } from "./conversation-attachments.js"
import { AGENT_NOTE_SESSION_PREFIX, conversationBatchText } from "./conversation-batch.js"
import { normalizedInstant, OccurredAtSchema, stampNewEntry } from "./entry-attributes.js"
import { METADATA_MAX_VALUES, MetadataSchema, metadataLabels, type EntryMetadata } from "../entries/entry-metadata.js"
import { distillAvailability, forAudience, MemoryProcessingSchema, receiptMemoryProcessing } from "./memory-processing.js"
import { scopedWriteLabels } from "./key-metadata-scope.js"
import { assertWriteRoom, fileBytesDigest, FILE_SOURCE_TYPE } from "./file-write.js"
import { freshTextOf } from "./fresh-text.js"
import { beginOptionalIdempotentCommand, completeOptionalIdempotentCommand } from "../requests/idempotency.js"
import { acceptedEntryReceipt } from "../entries/entry-store.js"
import { spaceWriteTransaction } from "./space-write-transaction.js"
import { engineInTransaction, scopeEngine } from "../access/tenant-scope.js"
import { proposalBoundary } from "./tree-operations.js"
import { assertTenantUsageRoom, chargeSpaceUsage, URL_STORAGE_RESERVATION_BYTES } from "./usage-counters.js"

/**
 * `POST /v2/spaces/{s}/ingest`: sources without a path.
 *
 * Text takes the same route as files: a capture of kind `bytes` whose `meta.size` is the byte count, which purge uses
 * to refund quota. Content is not deduplicated: one ingest creates one entry and a retry is identified by
 * `Idempotency-Key`. `findWriteDuplicate` may return `needs_confirmation`, a confirmation meant for interactive clients
 * that an API caller cannot answer.
 *
 * `conversation` is a batch of messages, one entry per batch, rendered by the same function and with the same
 * `source_type` as the evaluation adapter's path. Identity and review differ: it writes `tier=knowledge`, so the source is an ordinary
 * entry under normal governance. Whether distilled results take effect or become candidates is decided in the write
 * transaction after the Space lock, recorded in the version's `provenance` and carried over when a new version is
 * replayed. Distillation queueing, rate limits and usage are shared with that path.
 *
 * `metadata` is stored on the entry (`entries.labels`), not the version: these are the caller's labels for the source,
 * and retrieval filters by them. `occurred_at` is when the source itself occurred; text and URLs accept it,
 * conversations do not because each message has its own time.
 */
const TitleSchema = cloudInputString(512, "trim", "nonempty")

/** A positive integer below this, read as milliseconds, is before 1973 and almost certainly seconds. */
const SECONDS_LOOKALIKE_BELOW = 100_000_000_000

/**
 * A conversation message. `timestamp` accepts Unix milliseconds or an RFC 3339 string and is normalized to
 * milliseconds. An integer that looks like seconds is a 422: accepted silently, `occurred_at` would land in 1970 and
 * time filters would never match. The constraints on `role` and `content` follow the evaluation adapter's message shape.
 */
/**
 * A part of a `content` given as parts (OpenAI and Anthropic style). Text parts are used; image and file parts that
 * carry their bytes as a base64 `data:` URL become attachments (`conversation-attachments.ts`); other parts are dropped.
 */
const ContentPartSchema = z.object({ type: z.string().max(64).optional(), text: z.string().max(2_000_000).optional() }).loose()

/**
 * Messages from common chat logs are accepted as they are: `content` may be a string, an array of parts or null (a turn
 * with only tool calls); `name`, `tool_calls`, `tool_call_id` and `function_call` are accepted and ignored. Other
 * unknown fields are still a 422, so a misspelled `contents` is not silently dropped. Messages without text are skipped
 * before rendering (`conversationMessages`).
 */
const ConversationMessageSchema = z.object({
  role: MessageSchema.shape.role,
  content: z.union([z.string().max(2_000_000), z.array(ContentPartSchema).max(256), z.null()]).optional(),
  name: z.unknown().optional(),
  tool_calls: z.unknown().optional(),
  tool_call_id: z.unknown().optional(),
  function_call: z.unknown().optional(),
  timestamp: z.union([
    MessageSchema.shape.timestamp.unwrap().refine(
      (value) => value <= 0 || value >= SECONDS_LOOKALIKE_BELOW,
      "timestamp is Unix milliseconds, or an RFC 3339 string; this value looks like seconds",
    ),
    z.iso.datetime({ offset: true }).transform((value) => new Date(value).getTime()),
  ]).optional(),
}).strict()

/**
 * Maximum length of distillation instructions, in Unicode code points. Every distillation window carries a copy, so
 * long instructions crowd out the content.
 */
export const MEMORY_INSTRUCTIONS_MAX_CHARS = 2000

/** Stored and replayed as the canonical tag, so `zh-cn` and `zh-CN` are the same request to the distiller. */
const MemoryOutputLanguageSchema = z.string().max(MEMORY_OUTPUT_LANGUAGE_MAX_CHARS).transform((value, context) => {
  const canonical = canonicalMemoryOutputLanguage(value)
  if (canonical !== undefined) return canonical
  context.addIssue({ code: "custom", message: "memory_output_language must be a language tag such as en, zh-CN or pt-BR" })
  return z.NEVER
})

export const IngestRequestSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("url"), url: z.string().url().max(8192), title: TitleSchema.optional(),
    occurred_at: OccurredAtSchema.optional(), metadata: MetadataSchema.optional(),
    memory_exclude: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal("text"), text: z.string().min(1).max(CONTENT_MAX_CHARS), title: TitleSchema.optional(),
    occurred_at: OccurredAtSchema.optional(), metadata: MetadataSchema.optional(),
    memory_exclude: z.boolean().optional(),
    redact_secrets: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal("conversation"),
    session_id: cloudInputString(256, "trim", "nonempty"),
    messages: z.array(ConversationMessageSchema).min(1).max(1000),
    title: TitleSchema.optional(),
    metadata: MetadataSchema.optional(),
    memory_exclude: z.boolean().optional(),
    redact_secrets: z.boolean().optional(),
    memory_instructions: cloudInputString(MEMORY_INSTRUCTIONS_MAX_CHARS, "trim", "nonempty").optional(),
    memory_output_language: MemoryOutputLanguageSchema.optional(),
  }).strict(),
])

export type IngestRequest = z.infer<typeof IngestRequestSchema>

export const IngestReceiptSchema = z.object({
  entry_id: z.string(),
  version_id: z.string(),
  job_id: z.string(),
  knowledge: z.object({ state: z.enum(["readable", "searchable", "indexed", "failed"]) }).strict(),
  /** Conversation batches only: whether distilled memories take effect or await review. */
  memory_status: z.enum(["candidate", "confirmed"]).optional(),
  /**
   * Conversation batches only: whether distillation will run and, if not, why (`memory-processing.ts`). Later progress
   * is in the processing status or the job's `memory`.
   */
  memory: MemoryProcessingSchema.optional(),
  /**
   * Present only when the request set `redact_secrets: true`: the number of credential-like spans redacted. 0 means
   * none were found.
   */
  secrets_redacted: z.number().int().nonnegative().optional(),
  /** Conversation only: the file Entries created from image and file segments, in message order. */
  attachments: z.array(z.object({
    entry_id: z.string(),
    version_id: z.string(),
    job_id: z.string(),
    kind: z.enum(["image", "file"]),
    message_index: z.number().int().nonnegative(),
    part_index: z.number().int().nonnegative(),
    filename: z.string(),
    media_type: z.string(),
    size_bytes: z.number().int().nonnegative(),
  }).strict()).optional(),
  /** Conversation only: image and file segments that reference bytes held elsewhere and were not stored. */
  attachments_skipped: z.array(z.object({
    message_index: z.number().int().nonnegative(),
    part_index: z.number().int().nonnegative(),
    reason: z.enum(SKIPPED_ATTACHMENT_REASONS),
  }).strict()).optional(),
}).strict()

export type IngestReceipt = Readonly<z.infer<typeof IngestReceiptSchema>>

const TEXT_SOURCE_TYPE = "note"
const URL_SOURCE_TYPE = "web"
const CONVERSATION_SOURCE_TYPE = "agent-conversation"
const TEXT_FILE_NAME = "text.txt"
const DERIVED_TITLE_CHARS = 120

export type IngestPlan = {
  readonly capture: CaptureInput
  readonly sourceType: string
  readonly title: string
  readonly canonicalUrl?: string
  /**
   * The content of a URL is fetched by a worker later, so its size is unknown in the transaction and
   * `URL_STORAGE_RESERVATION_BYTES` is reserved.
   */
  readonly storedBytes: number
  /** Present only when the request body carries text small enough; URLs have none. */
  readonly fresh?: FreshText
  readonly externalId?: string
  readonly occurredAt?: string
  /** Conversation batch: distilled results go through the review rule; see `conversationReview`. */
  readonly conversation?: true
  /**
   * Distillation instructions of a conversation batch, recorded in the version's provenance (`memoryInstructions`) and
   * read at distillation.
   */
  readonly memoryInstructions?: string
  /** Conversation only: the role of each rendered message in order, stored in the version's provenance (`conversationRoles`). */
  readonly conversationRoles?: readonly string[]
  /** Conversation only: the batch is a note the calling agent wrote itself (`AGENT_NOTE_SESSION_PREFIX`). */
  readonly agentAuthored?: boolean
  /** Conversation only: the language memories are written in, stored next to `memoryInstructions`. */
  readonly memoryOutputLanguage?: string
  /** Number of redactions when the request asked for credentials to be redacted (`content-secrets.ts`). */
  readonly secretsRedacted?: number
  /** Conversation only: each becomes its own file Entry in the same transaction as the batch. */
  readonly attachments?: readonly AttachmentPlan[]
  readonly skippedAttachments?: readonly SkippedAttachment[]
  /** Conversation only: recorded in each attachment version's provenance, like `?session_id=` on a file write. */
  readonly sessionId?: string
}

type AttachmentPlan = ConversationAttachment & {
  readonly capture: Extract<CaptureInput, { kind: "bytes" }>
  readonly fresh?: FreshText
}

function attachmentPlan(attachment: ConversationAttachment, env: Engine["env"]): AttachmentPlan {
  const { bytes, filename, mediaType } = attachment
  const fresh = freshTextOf({ bytes, fileName: filename, mediaType, title: filename, env })
  return {
    ...attachment,
    capture: { kind: "bytes", body: bytes, sha256: fileBytesDigest(bytes), fileName: filename, mediaType },
    ...(fresh === undefined ? {} : { fresh }),
  }
}

function urlPlan(input: Extract<IngestRequest, { kind: "url" }>): IngestPlan {
  const url = new URL(input.url)
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new EngineError("validation_error", 422, "url must be an absolute http(s) URL", "url")
  }
  return {
    capture: { kind: "url", url: url.toString() },
    sourceType: URL_SOURCE_TYPE,
    // A URL-shaped title does not override the page title once parsing has found one (`resolveDocumentTitle`).
    title: input.title ?? url.toString(),
    canonicalUrl: url.toString(),
    storedBytes: URL_STORAGE_RESERVATION_BYTES,
    ...occurredAtOf(input.occurred_at),
  }
}

/** Normalizes to UTC so that an instant stores and compares the same in any time zone. */
function occurredAtOf(value: string | undefined): { readonly occurredAt?: string } {
  return value === undefined ? {} : { occurredAt: normalizedInstant(value) }
}

export function textPlan(input: Extract<IngestRequest, { kind: "text" }>, env: Engine["env"]): IngestPlan {
  // When redaction is requested, text and title are redacted before anything is stored: the original, the fresh buffer,
  // the title and distillation all see the redacted copy.
  const body = input.redact_secrets === true ? redactContentSecrets(input.text) : { text: input.text, redacted: 0 }
  const named = input.title === undefined || input.redact_secrets !== true ? { text: input.title, redacted: 0 } : redactContentSecrets(input.title)
  const firstLine = body.text.split("\n").map((line) => line.trim()).find((line) => line !== "")
  if (firstLine === undefined) throw new EngineError("validation_error", 422, "text is blank", "text")
  const bytes = Buffer.from(body.text, "utf8")
  const title = named.text ?? [...firstLine].slice(0, DERIVED_TITLE_CHARS).join("")
  const fresh = freshTextOf({ bytes, fileName: TEXT_FILE_NAME, mediaType: "text/plain", title, env })
  return {
    capture: { kind: "bytes", body: bytes, sha256: fileBytesDigest(bytes), fileName: TEXT_FILE_NAME, mediaType: "text/plain" },
    sourceType: TEXT_SOURCE_TYPE,
    title,
    storedBytes: bytes.byteLength,
    ...(fresh === undefined ? {} : { fresh }),
    ...occurredAtOf(input.occurred_at),
    ...(input.redact_secrets === true ? { secretsRedacted: body.redacted + named.redacted } : {}),
  }
}

/**
 * Two batches of one session are not two versions of one document, so `external_id` includes a digest of the batch:
 * `stage-relate.ts` treats equal `external_id`s as a new version, and a later batch would hide the earlier one. It is
 * not part of idempotency; a retry is still identified by `Idempotency-Key`.
 *
 * Credentials are redacted per message (`conversationBatchText`) and never over the rendered transcript, which would
 * cross message boundaries and swallow the next message's header. So `textPlan` receives the text without
 * `redact_secrets` and the title is redacted here. `secrets_redacted` in the receipt is the sum over the messages and
 * the title.
 */
type ConversationInput = Extract<IngestRequest, { kind: "conversation" }>

function conversationPlan(input: ConversationInput, env: Engine["env"]): IngestPlan {
  const redact = input.redact_secrets === true
  // Attachments leave a placeholder in the message text, so a message that only carries an image still counts as spoken.
  const extracted = extractConversationAttachments(input.messages)
  const batch = conversationBatchText(extracted.messages, redact)
  if (batch === undefined) throw new EngineError("validation_error", 422, "messages has no message with text", "messages")
  if (batch.content.length > CONTENT_MAX_CHARS) throw new EngineError("validation_error", 422, "conversation is too large", "messages")
  const title = input.title ?? `Conversation ${input.session_id}`
  const named = redact ? redactContentSecrets(title) : { text: title, redacted: 0 }
  const plan = textPlan({ kind: "text", text: batch.content, title: named.text }, env)
  return {
    ...plan,
    ...(redact ? { secretsRedacted: batch.redacted + named.redacted } : {}),
    sourceType: CONVERSATION_SOURCE_TYPE,
    externalId: `conversation:${hashParts([input.session_id])}:${hashParts([batch.content])}`,
    conversation: true,
    conversationRoles: batch.roles,
    ...(input.session_id.startsWith(AGENT_NOTE_SESSION_PREFIX) ? { agentAuthored: true } : {}),
    ...(input.memory_instructions === undefined ? {} : { memoryInstructions: input.memory_instructions }),
    ...(input.memory_output_language === undefined ? {} : { memoryOutputLanguage: input.memory_output_language }),
    ...(batch.occurredAt === undefined ? {} : { occurredAt: batch.occurredAt }),
    ...(extracted.attachments.length === 0 ? {} : {
      attachments: extracted.attachments.map((attachment) => attachmentPlan(attachment, env)), sessionId: input.session_id,
    }),
    ...(extracted.skipped.length === 0 ? {} : { skippedAttachments: extracted.skipped }),
  }
}

function ingestPlan(request: IngestRequest, env: Engine["env"]): IngestPlan {
  switch (request.kind) {
    case "url":
      return urlPlan(request)
    case "text":
      return textPlan(request, env)
    case "conversation":
      return conversationPlan(request, env)
  }
}

/**
 * Facts distilled from a conversation are stored at project level, where others can read and recall them. They take
 * effect directly under the same rule as project memories written through `POST /v2/memories`: `memory:confirm` is
 * required and an agent in `proposal` mode does not qualify (`proposalBoundary`). Otherwise they become candidates
 * awaiting review by someone with the capability.
 */
async function conversationReview(write: EntryWrite, auth: AuthContext): Promise<ConversationReview> {
  if (!hasCapability(auth, "memory:confirm")) return "candidate"
  return await proposalBoundary(write.writer, write.policy) === undefined ? "confirmed" : "candidate"
}

/**
 * Whether a request to forget ("forget X", "do not bring up X") distilled from this batch takes effect at once
 * (`apply`) or is only recorded (`report`: stored as a candidate, listed under `GET /v2/memories?status=candidate`,
 * retiring and masking nothing; see `memory/directive-guard.ts` for what confirming it does). Message roles are the
 * caller's word, so this is decided by who wrote the batch, not by what it says:
 *
 * - `apply` needs a batch whose memories take effect directly (`conversationReview` is `confirmed`: `memory:confirm`,
 *   not an agent in proposal mode). A batch of candidates keeps its directive a candidate, as before.
 * - A batch sent through an MCP tool (`mira.conversation.ingest`, a static key or an OAuth connection) is `report`
 *   whatever the key holds: there the messages are composed by the model, which also reads tool results, files and
 *   pages, so a "user" turn need not be what anyone typed (audit S3). The other memories of the batch are unaffected.
 * - A note the agent wrote itself (`agentAuthored`) yields no directive at all (`memory/directive-guard.ts`).
 *
 * The rule asks for no new capability: a REST backend with `memory:confirm` that relays what its users typed keeps
 * working unchanged. Only a key trusted to write memories in effect, outside an agent's tool loop, can forget at once.
 */
function conversationDirectives(review: ConversationReview, viaMcp: boolean): ConversationDirectives {
  return review === "confirmed" && !viaMcp ? "apply" : "report"
}

function conversationWriter(auth: AuthContext, viaMcp: boolean): ConversationWriter {
  return { principal_id: auth.principal_id, ...(auth.api_key === undefined ? {} : { key_id: auth.api_key.key_id }), via: viaMcp ? "mcp" : "rest" }
}

/**
 * Labels of the entry. A conversation batch also records `session_id` under the metadata key `session_id`: batches of
 * one session are separate entries, and the key lets them be listed (`GET /v2/entries?metadata=`) and retrieved
 * (`filter.metadata`) together. A `session_id` given by the caller in `metadata` wins. The key is not added when the
 * value exceeds the 256-byte metadata limit or the metadata already holds 32 values; the write proceeds anyway.
 */
function ingestLabels(request: IngestRequest): string[] {
  return metadataLabels(ingestMetadata(request))
}

function metadataValueCount(metadata: EntryMetadata): number {
  return Object.values(metadata).reduce((total, value) => total + (typeof value === "string" ? 1 : new Set(value).size), 0)
}

function ingestMetadata(request: IngestRequest): EntryMetadata {
  const metadata = request.metadata ?? {}
  if (request.kind !== "conversation" || "session_id" in metadata) return metadata
  if (Buffer.byteLength(request.session_id, "utf8") > 256 || metadataValueCount(metadata) >= METADATA_MAX_VALUES) return metadata
  return { ...metadata, session_id: request.session_id }
}

/** The metadata key that ties an attachment Entry to the conversation Entry it arrived with. */
export const ATTACHMENT_OF_METADATA_KEY = "attachment_of"

/**
 * An attachment carries the batch's metadata (so `session_id` lists it with its conversation) plus `attachment_of`,
 * the conversation's Entry id. Like `session_id`, the key is left out when the caller set it or the metadata is full.
 */
function attachmentLabels(request: IngestRequest, conversationEntryId: string): string[] {
  const metadata = ingestMetadata(request)
  if (ATTACHMENT_OF_METADATA_KEY in metadata || metadataValueCount(metadata) >= METADATA_MAX_VALUES) return metadataLabels(metadata)
  return metadataLabels({ ...metadata, [ATTACHMENT_OF_METADATA_KEY]: conversationEntryId })
}

/**
 * Thrown when the first pass reaches the point of writing: the transaction rolls back and the original is prepared
 * outside it.
 */
const PREPARATION_REQUIRED = Symbol("ingest-preparation")

export type IngestCommand = {
  readonly spaceId: string
  readonly request: IngestRequest
  readonly idempotencyKey: string | undefined
  /**
   * The request is the inner call of an MCP tool (`x-mirabase-transport: mcp`, set by `mcp/developer-bridge.ts`). Only
   * narrows what a conversation batch may do (`conversationDirectives`): a caller that sets the header itself only gives
   * up that its forget requests take effect at once.
   */
  readonly viaMcp?: boolean
}

export async function ingestSource(
  engine: Engine,
  auth: AuthContext,
  limits: DeveloperApiLimits,
  command: IngestCommand,
): Promise<IngestReceipt> {
  const { spaceId, request } = command
  const scoped = scopeEngine(engine, auth)
  const plan = ingestPlan(request, scoped.env)
  // An entry written by a key with a metadata scope is stamped with the scope (`key-metadata-scope.ts`). A different
  // value on a scope key is a 403 and nothing is written.
  const labels = scopedWriteLabels(auth, ingestLabels(request))

  const attachmentPlans = plan.attachments ?? []

  const commit = (prepared: PreparedIngest | undefined): Promise<IngestReceipt> => spaceWriteTransaction(scoped, async (tx) => {
    const write = await openEntryWrite(tx, scoped, auth, { access: "write", spaceId })
    const { policy } = write
    const decision = await beginOptionalIdempotentCommand(tx, {
      auth, key: command.idempotencyKey, operation: "v2:ingest", input: { space_id: spaceId, request },
      responseSchema: IngestReceiptSchema,
    })
    if (decision?.kind === "replay") return decision.body
    // A new entry has no path, so a member with a write root cannot write through here; rejected before the original is
    // prepared.
    assertPathlessWrite(write.writer, null)
    if (prepared === undefined) throw PREPARATION_REQUIRED
    const review = plan.conversation === true ? await conversationReview(write, auth) : undefined
    // An OAuth connection is usable only at `/mcp`, so its request is an MCP tool call whatever the headers say.
    const viaMcp = command.viaMcp === true || auth.api_key?.oauth !== undefined
    // Texts, web pages and the files attached to a batch are document memory (`documentMemory`): whether what is
    // distilled from them takes effect is decided by who wrote them (`cloud-api/document-review.ts`).
    const docReview = await documentReview(auth, write.writer, write.policy, viaMcp)
    const usage = { tenantId: auth.tenant_id, spaceId }
    await chargeSpaceUsage(tx, limits, { ...usage, metric: "writes", amount: 1 })
    await chargeSpaceUsage(tx, limits, { ...usage, metric: "storage_bytes", amount: plan.storedBytes })
    const receipt = await createEntryWithAuthority(engineInTransaction(scoped, tx), {
      request: {
        input: plan.capture,
        source: {
          source_type: plan.sourceType, collection_id: spaceId, tier: "knowledge",
          ...(plan.canonicalUrl === undefined ? {} : { canonical_url: plan.canonicalUrl }),
          ...(plan.externalId === undefined ? {} : { external_id: plan.externalId }),
          ...(plan.occurredAt === undefined ? {} : { occurred_at: plan.occurredAt }),
        },
        options: { dedupe: false },
      },
      metadata: {
        title: plan.title, operation: "create",
        ...(review === undefined ? { documentReview: docReview } : { conversationReview: review }),
        ...(review === undefined || plan.conversationRoles === undefined ? {} : { conversationRoles: plan.conversationRoles }),
        ...(review === undefined || plan.agentAuthored !== true ? {} : { conversationAuthor: "agent" as const }),
        ...(review === undefined ? {} : { conversationDirectives: conversationDirectives(review, viaMcp), conversationWriter: conversationWriter(auth, viaMcp) }),
        ...(plan.memoryInstructions === undefined ? {} : { memoryInstructions: plan.memoryInstructions }),
        ...(plan.memoryOutputLanguage === undefined ? {} : { memoryOutputLanguage: plan.memoryOutputLanguage }),
      },
      actor: policy.actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION, preparedVersion: prepared.main, pathIdentity: true,
    })
    const accepted = await acceptedEntryReceipt(tx, auth, receipt)
    // Metadata and `memory_exclude` are stored in the same transaction (`stampNewEntry`): the projection is
    // materialized after commit and fresh-buffer filtering reads the column directly. Distillation sees
    // `memory_exclude` before it is queued, so nothing is distilled and then withdrawn by a `PATCH`.
    await stampNewEntry(tx, { tenant: auth.tenant_id, entryId: accepted.entry_id, labels, memoryExclude: request.memory_exclude })
    if (plan.capture.kind === "url") {
      // The reservation is recorded on the original and purge refunds exactly that amount. A URL original without it
      // was never charged and is not refunded.
      await tx.query(
        `UPDATE captures SET meta = meta || jsonb_build_object('reserved_bytes', $2::bigint) WHERE version_id = $1 AND kind = 'url'`,
        [accepted.version_id, plan.storedBytes],
      )
    }
    if (plan.fresh !== undefined) {
      await replaceFreshText(tx, {
        tenant: auth.tenant_id, spaceId, entryId: accepted.entry_id, versionId: accepted.version_id, fresh: plan.fresh,
      })
    }
    const body: IngestReceipt = {
      entry_id: accepted.entry_id, version_id: accepted.version_id, job_id: accepted.job_id,
      knowledge: { state: plan.fresh === undefined ? "readable" : "searchable" },
      // A conversation that is not distilled has no effective-or-candidate status.
      ...(review === undefined || request.memory_exclude === true ? {} : { memory_status: review }),
      // Texts and web pages are document memory on the developer API (`documentMemory`) and report a state too.
      ...(plan.conversation !== true && distillAvailability(scoped).ingested !== true ? {} : {
        memory: forAudience(receiptMemoryProcessing(distillAvailability(scoped), {
          memoryExclude: request.memory_exclude === true, paused: await tenantDistillPaused(tx, auth.tenant_id),
        }), auth),
      }),
      ...(plan.secretsRedacted === undefined ? {} : { secrets_redacted: plan.secretsRedacted }),
      ...(attachmentPlans.length === 0 ? {} : {
        attachments: await storeAttachments(tx, {
          scoped, auth, limits, actor: policy.actor, spaceId, request, plans: attachmentPlans, prepared: prepared.attachments,
          conversationEntryId: accepted.entry_id, sessionId: plan.sessionId, documentReview: docReview,
        }),
      }),
      ...(plan.skippedAttachments === undefined ? {} : {
        attachments_skipped: plan.skippedAttachments.map((skipped) => ({
          message_index: skipped.messageIndex, part_index: skipped.partIndex, reason: skipped.reason,
        })),
      }),
    }
    await completeOptionalIdempotentCommand({ tx, decision, status: 202, body })
    return body
  })

  try {
    return await commit(undefined)
  } catch (error) {
    if (error !== PREPARATION_REQUIRED) throw error
  }
  const attachmentBytes = attachmentPlans.reduce((total, attachment) => total + attachment.bytes.byteLength, 0)
  if (attachmentPlans.length > 0) {
    await assertTenantUsageRoom(scoped.db, limits, { tenantId: auth.tenant_id, metric: "writes", amount: 1 + attachmentPlans.length })
  }
  await assertWriteRoom(scoped.db, auth, limits, plan.storedBytes + attachmentBytes)
  const versions: PreparedVersion[] = []
  const discardAll = async (): Promise<void> => {
    for (const version of versions) await discardPreparedVersion(scoped, version)
  }
  let body: IngestReceipt
  try {
    for (const capture of [plan.capture, ...attachmentPlans.map((attachment) => attachment.capture)]) {
      versions.push(await prepareVersion(scoped, capture))
    }
    const [main, ...attachments] = versions
    if (main === undefined) throw new EngineError("internal_error", 500, "ingest prepared no version")
    body = await commit({ main, attachments })
  } catch (error) {
    await discardAll()
    throw error
  }
  // A replay answered from the ledger: none of the versions prepared for this attempt were used.
  if (body.version_id !== versions[0]?.id) await discardAll()
  return body
}

type PreparedIngest = { readonly main: PreparedVersion; readonly attachments: readonly PreparedVersion[] }

type AttachmentReceipt = NonNullable<IngestReceipt["attachments"]>[number]

/**
 * Stores each attachment as a pathless file Entry: the same `bytes` capture, source type, and charges (one write and
 * its bytes) as a file written by path, so it is parsed, indexed, listed, and deleted like any other file. It runs in
 * the conversation's transaction: the batch and its attachments are written together or not at all.
 */
async function storeAttachments(tx: Transaction, input: {
  readonly scoped: Engine
  readonly auth: AuthContext
  readonly limits: DeveloperApiLimits
  readonly actor: EntryWrite["policy"]["actor"]
  readonly spaceId: string
  readonly request: IngestRequest
  readonly plans: readonly AttachmentPlan[]
  readonly prepared: readonly PreparedVersion[]
  readonly conversationEntryId: string
  readonly sessionId: string | undefined
  /** The batch writer's review of documents (`cloud-api/document-review.ts`): attachments are document memory. */
  readonly documentReview: ConversationReview
}): Promise<AttachmentReceipt[]> {
  const { scoped, auth, limits, spaceId } = input
  const labels = scopedWriteLabels(auth, attachmentLabels(input.request, input.conversationEntryId))
  const usage = { tenantId: auth.tenant_id, spaceId }
  const receipts: AttachmentReceipt[] = []
  for (const [index, attachment] of input.plans.entries()) {
    const prepared = input.prepared[index]
    if (prepared === undefined) throw new EngineError("internal_error", 500, "attachment version was not prepared")
    await chargeSpaceUsage(tx, limits, { ...usage, metric: "writes", amount: 1 })
    await chargeSpaceUsage(tx, limits, { ...usage, metric: "storage_bytes", amount: attachment.bytes.byteLength })
    const receipt = await createEntryWithAuthority(engineInTransaction(scoped, tx), {
      request: {
        input: attachment.capture,
        source: { source_type: FILE_SOURCE_TYPE, collection_id: spaceId, tier: "knowledge" },
        options: { dedupe: false },
      },
      metadata: {
        title: attachment.filename, operation: "create", documentReview: input.documentReview,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      },
      actor: input.actor, authorization: KNOWLEDGE_APPEND_AUTHORIZATION, preparedVersion: prepared, pathIdentity: true,
    })
    const accepted = await acceptedEntryReceipt(tx, auth, receipt)
    await stampNewEntry(tx, { tenant: auth.tenant_id, entryId: accepted.entry_id, labels, memoryExclude: input.request.memory_exclude })
    if (attachment.fresh !== undefined) {
      await replaceFreshText(tx, {
        tenant: auth.tenant_id, spaceId, entryId: accepted.entry_id, versionId: accepted.version_id, fresh: attachment.fresh,
      })
    }
    receipts.push({
      entry_id: accepted.entry_id, version_id: accepted.version_id, job_id: accepted.job_id, kind: attachment.kind,
      message_index: attachment.messageIndex, part_index: attachment.partIndex, filename: attachment.filename,
      media_type: attachment.mediaType, size_bytes: attachment.bytes.byteLength,
    })
  }
  return receipts
}
