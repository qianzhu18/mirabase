/**
 * Mirror derived from the owner's highlights and annotations by the `/v1` compatibility routes. Reserved: agents cannot
 * write it and it is not classified. Without classification labels, only the user's own writing in the mirror counts
 * as the user's material; excerpts are not attributed to the user.
 */
export const OWNER_NOTE_SOURCE_TYPE = "user_note"
/**
 * Attachments inside a document are parsed and indexed as usual but excluded from material search and side-stage
 * generation.
 */
export const DOCUMENT_ATTACHMENT_SOURCE_TYPE = "document_attachment"
/** Account-private memories, read through a separate server-authorized retrieval surface. */
export const ACCOUNT_MEMORY_SOURCE_TYPE = "account_memory"
/**
 * Conversations written by the evaluation adapter. The evaluation retrieval tier of the write path applies only to this source type.
 */
export const AGENT_CONVERSATION_SOURCE_TYPE = "agent-conversation"
