/**
 * Read and write lanes of the cloud API.
 *
 * A leaf module on its own, not part of `cloud-api/index.ts`: that file imports `mcp/register.ts`, and the MCP tool
 * registry needs this type too, which would form an import cycle.
 */
export type CloudApiLanes = {
  /** Mounts read routes and read MCP tools (`MIRABASE_ROLE` includes `retriever`). */
  readonly servesReads: boolean
  /** Mounts write routes and write MCP tools (`MIRABASE_ROLE` includes `ingest`). */
  readonly servesWrites: boolean
}
