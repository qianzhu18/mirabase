import "@typespec/http";
import "@typespec/openapi";
import "./common.tsp";
import "./mcp-tools.generated.tsp";

using TypeSpec.Http;
using TypeSpec.OpenAPI;

namespace MirabaseDev {
  /** Every tool is one `/v2` request: same key, same limits, same error envelope. */
  union DevMcpToolName {
    "mira.whoami",
    "mira.files.list",
    "mira.files.read",
    "mira.files.card",
    "mira.files.write",
    "mira.files.edit",
    "mira.files.delete",
    "mira.search",
    "mira.context",
    "mira.context.feedback",
    "mira.activity",
    "mira.memory.list",
    "mira.memory.remember",
    "mira.memory.forget",
    "mira.conversation.ingest",
    "mira.text.ingest",
    "mira.url.ingest",
    "mira.entries.read",
    "mira.answer",
    "mira.memory.correct",
    "mira.memory.review",
    "mira.memory.restore",
    "mira.trash.list",
    "mira.trash.restore",
    "mira.entries.delete",
    "mira.files.history",
    "mira.files.diff",
    "mira.files.revert",
    "mira.files.move",
    "mira.branches",
    "mira.branches.change",
    "mira.proposals",
    "mira.proposals.review",

    /** Only on deployments with memory dreaming enabled. */
    "mira.memory.get",

    /** Only on deployments with memory linking enabled. */
    "mira.memory.related",

    /** Only on deployments with memory profiles enabled. */
    "mira.profile.get",

    /** Only on deployments with the knowledge layer enabled. */
    "mira.knowledge.map",

    /** Only on deployments with the knowledge layer enabled. */
    "mira.knowledge.search",

    /** Only on deployments with the knowledge layer enabled. */
    "mira.knowledge.get",

    /** Only on deployments with the knowledge layer enabled. */
    "mira.knowledge.aggregate",
  }

  /**
   * The lean toolset (`/mcp/lean`, and `/mcp` for an MCP connection signed in with OAuth). Five tools with names that
   * every function-calling client accepts.
   */
  union DevLeanMcpToolName {
    "mira_search",
    "mira_read",
    "mira_save",
    "mira_forget",
    "mira_list_spaces",
    "mira_history",
  }

  model DevMcpTool {
    name: DevMcpToolName;
    /** What the tool does, as it is shown to the model. */
    description: string;

    /** The tool's input as JSON Schema. */
    inputSchema: Record<unknown>;
  }

  /** `tools` lists what this key can call on this deployment. */
  model DevMcpHandshake {
    /** The MCP server's name. */
    name: string;
    /** The service version. */
    version: string;
    /** The MCP protocol version the server speaks. */
    protocol: string;
    /** Always `streamable-http`. */
    transport: "streamable-http";
    /** The tools this key can call on this deployment. */
    tools: DevMcpTool[];
  }

  /**
   * A JSON-RPC 2.0 request, or a batch of up to 32. Methods are defined by MCP; `tools/call` takes a tool from
   * `x-mirabase-mcp-tools` and `arguments` that match its `inputSchema`.
   */
  scalar DevMcpRequest;

  /**
   * A JSON-RPC 2.0 response, or a batch of them. A tool that fails returns a result with `isError: true`: its `content`
   * text gives the error code, whether a retry can help, and the next step, and `_meta["dev.mirabase/error"]` holds the
   * full error envelope. A failed result never carries `structuredContent`.
   */
  scalar DevMcpResponse;

  /** Chooses which toolsets of the full list are listed. */
  model DevMcpToolsetsQuery {
    /**
     * Comma-separated toolsets to list: `core` (files by path, search, context, memory list and remember, conversation
     * ingest, Entries by id), `history` (versions, diff, revert, directory operations, trash, branches, proposals),
     * `memory` (forget, correct, review, read one memory), `ingest` (text and web pages), `answer`, `knowledge` (the
     * knowledge map, items, evidence and table aggregates; a toolset only on deployments that enable the knowledge
     * layer, elsewhere an unknown name).
     * Omit it to list every toolset, unless the deployment narrows the default list of `/mcp`
     * (`MIRABASE_MCP_DEFAULT_TOOLSETS`; `/llms.txt` then says which toolsets, and the `initialize` instructions name the
     * ones left out). `/mcp/full` without it always lists every toolset. A tool that is not listed can still be called.
     * An unknown name returns 422 `validation_error`.
     */
    @query toolsets?: string;
  }

  @tag("MCP")
  interface Mcp {
    @get
    @route("/mcp")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("MCP handshake over Streamable HTTP. `Accept: text/event-stream` alone returns 405: this service does not push. Needs no capability of its own: `tools` lists only the tools the key's capabilities allow.")
    @summary("MCP handshake")
    handshake(...DevMcpToolsetsQuery, ...DevRequestHeaders):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @body body: DevMcpHandshake; }
      | { @statusCode _: 405; @header("Mcp-Protocol-Version") protocolVersion: string; @header allow: "POST"; }
      | DevReadErrors;

    @post
    @route("/mcp")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-mcp-tools", DevMcpToolCatalogue)
    @doc("""
      The MCP JSON-RPC endpoint. A request is rate limited as a read, and each tool call is then
      limited as the `/v2` request it makes, so one tool call uses two tokens.
      Needs no capability of its own: each tool checks the capability it needs, and `tools/list` lists only the
      tools the key's capabilities allow.

      `x-mirabase-mcp-tools` on this operation lists every tool as `tools/list` returns it: `name`, `title`,
      `description`, `annotations`, `inputSchema`, and, for the read-only tools with a stable result, `outputSchema`.
      A tool with `feature` exists only on deployments that enable that feature.

      Supported protocol versions are `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05`. `initialize` uses the
      version the client asks for when it is supported, otherwise `2025-11-25`. Later requests follow the
      `MCP-Protocol-Version` header: without it a request is treated as `2025-03-26`, and an unsupported version
      returns 400 with JSON-RPC error `-32000`. From `2025-06-18`, `tools/list` includes `outputSchema` and a
      successful call of such a tool also returns `structuredContent`. Arguments that do not match `inputSchema` return
      JSON-RPC error `-32602` before `2025-11-25`, and from `2025-11-25` a tool result with `isError: true` and code
      `validation_error`.
      """)
    @summary("Call MCP")
    rpc(@body body: DevMcpRequest, ...DevMcpToolsetsQuery, ...DevRequestHeaders):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @body body: DevMcpResponse; }
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @header contentType: "text/event-stream; charset=utf-8"; @body body: string; }
      | { @statusCode _: 202; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; }
      | DevReadErrors;
  }

  /**
   * The same MCP transport with a fixed toolset. `/mcp` keeps the full toolset for API keys; `/mcp/lean` serves the six
   * tools of `x-mirabase-mcp-lean-tools`, and `/mcp/full` the full toolset. Each path is its own protected resource for
   * MCP OAuth: an access token is accepted only at the path it was issued for. `/mcp/lean` and `/mcp/full` exist only where
   * the deployment enables the MCP toolsets (on by default); elsewhere they answer 404 and `/llms.txt` does not list them.
   */
  @tag("MCP")
  interface McpToolsets {
    @get
    @route("/mcp/lean")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("MCP handshake of the lean toolset. Same rules as `GET /mcp`. Exists only where the deployment enables the MCP toolsets (they are on by default); elsewhere the path answers 404 and `/llms.txt` does not list it.")
    @summary("MCP handshake (lean)")
    leanHandshake(...DevRequestHeaders):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @body body: DevMcpHandshake; }
      | { @statusCode _: 405; @header("Mcp-Protocol-Version") protocolVersion: string; @header allow: "POST"; }
      | DevReadErrors;

    @post
    @route("/mcp/lean")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @extension("x-mirabase-mcp-lean-tools", DevLeanMcpToolCatalogue)
    @doc("""
      The MCP JSON-RPC endpoint with the lean toolset: `mira_search`, `mira_read`, `mira_save`, `mira_forget`,
      `mira_list_spaces` and `mira_history`, listed in `x-mirabase-mcp-lean-tools`. Protocol negotiation, rate limits, and error results are
      those of `POST /mcp`. Every lean tool declares `outputSchema`, so from `2025-06-18` a successful call also returns
      `structuredContent`. `mira_save` requires `kind`. Needs no capability of its own: each tool checks the capability it
      needs. Exists only where the deployment enables the MCP toolsets (they are on by default); elsewhere the path answers 404 and `/llms.txt` does not list it.
      """)
    @summary("Call MCP (lean)")
    leanRpc(@body body: DevMcpRequest, ...DevRequestHeaders):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @body body: DevMcpResponse; }
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @header contentType: "text/event-stream; charset=utf-8"; @body body: string; }
      | { @statusCode _: 202; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; }
      | DevReadErrors;

    @get
    @route("/mcp/full")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("MCP handshake of the full toolset. Same as `GET /mcp` for an API key. Exists only where the deployment enables the MCP toolsets (they are on by default); elsewhere the path answers 404 and `/llms.txt` does not list it.")
    @summary("MCP handshake (full)")
    fullHandshake(...DevMcpToolsetsQuery, ...DevRequestHeaders):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @body body: DevMcpHandshake; }
      | { @statusCode _: 405; @header("Mcp-Protocol-Version") protocolVersion: string; @header allow: "POST"; }
      | DevReadErrors;

    @post
    @route("/mcp/full")
    @extension("x-mirabase-stage", "live")
    @extension("x-mirabase-capability", "none")
    @doc("The MCP JSON-RPC endpoint with the full toolset of `x-mirabase-mcp-tools` on `POST /mcp`. Same rules as `POST /mcp`. Exists only where the deployment enables the MCP toolsets (they are on by default); elsewhere the path answers 404 and `/llms.txt` does not list it.")
    @summary("Call MCP (full)")
    fullRpc(@body body: DevMcpRequest, ...DevMcpToolsetsQuery, ...DevRequestHeaders):
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @body body: DevMcpResponse; }
      | { @statusCode _: 200; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; @header contentType: "text/event-stream; charset=utf-8"; @body body: string; }
      | { @statusCode _: 202; ...DevRateLimitHeaders; @header("Mcp-Protocol-Version") protocolVersion: string; }
      | DevReadErrors;
  }
}
