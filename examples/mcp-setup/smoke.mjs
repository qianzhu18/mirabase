// Checks that the MCP server the configs point at works with your key, the way a client uses it: initialize,
// list the tools, write a file, read it back (same version as REST), and ask a question that cites it.
const base = (process.env.MIRABASE_API_URL ?? "https://api.mirabase.io").replace(/\/$/u, "");
const key = process.env.MIRABASE_API_KEY;
if (!key) throw new Error("Set MIRABASE_API_KEY (see .env.example).");
const started = Date.now();
const step = (label) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${label}`);
let id = 0;

/** One JSON-RPC call over Streamable HTTP; the reply may come as JSON or as a server-sent event. */
async function rpc(method, params) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status} ${text.slice(0, 200)}`);
  const json = response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("")
    : text;
  const message = JSON.parse(json);
  if (message.error) throw new Error(`${method}: ${JSON.stringify(message.error)}`);
  return message.result;
}

const tool = async (name, args) => {
  const result = await rpc("tools/call", { name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${JSON.stringify(result.content)}`);
  return result.structuredContent ?? JSON.parse(result.content?.find((part) => part.type === "text")?.text ?? "{}");
};

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mirabase-mcp-smoke", version: "0" } });
step(`initialize: ${init.serverInfo?.name} ${init.serverInfo?.version}, protocol ${init.protocolVersion}`);
const { tools } = await rpc("tools/list", {});
step(`tools/list: ${tools.length} tools (${tools.map((t) => t.name).filter((n) => /files|answer|search/u.test(n)).join(", ")})`);
for (const name of ["mira.files.write", "mira.files.read", "mira.answer", "mira.search"]) {
  if (!tools.some((t) => t.name === name)) throw new Error(`missing tool ${name}`);
}
const path = "/mcp-smoke/decision.md";
const written = await tool("mira.files.write", {
  path,
  content: "# Decision\n\nThe MCP smoke test decided that the team standup moves to 9:30.\n",
  media_type: "text/markdown",
});
step(`mira.files.write ${path}: ${JSON.stringify(written).slice(0, 160)}`);
const read = await tool("mira.files.read", { path });
step(`mira.files.read: ${JSON.stringify(read).slice(0, 160)}`);
const rest = await fetch(`${base}/v2/spaces/default/files?path=${encodeURIComponent(path)}`, { method: "HEAD", headers: { authorization: `Bearer ${key}` } });
const restVersion = rest.headers.get("mirabase-version-id");
if (!JSON.stringify(read).includes(restVersion)) throw new Error(`MCP and REST disagree on the version (${restVersion})`);
step(`REST HEAD sees the same version ${restVersion}`);
const answer = await tool("mira.answer", { question: "When is the team standup?" });
step(`mira.answer: ${JSON.stringify(answer).slice(0, 240)}`);
if (!JSON.stringify(answer).includes(path)) throw new Error("the answer does not cite the file");
step("smoke passed");
