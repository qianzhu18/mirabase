import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";

import { type Host, hostFiles } from "../src/index.js";

// A stand-in MCP server on loopback. Each host's generated config is read the way that host documents it (its own
// placeholder syntax resolved from a made-up environment), and the resulting request must be a valid MCP handshake
// with the bearer key on the lean endpoint. Nothing leaves the machine.

const KEY = "mb_test_local_only";
const seen: { path: string; authorization: string | undefined; method: string }[] = [];
let server: Server;
let apiUrl: string;

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += String(chunk);
    });
    request.on("end", () => {
      const message = JSON.parse(body) as { id: number; method: string };
      seen.push({ path: request.url ?? "", authorization: request.headers.authorization, method: message.method });
      if (request.headers.authorization !== `Bearer ${KEY}`) {
        response.writeHead(401).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } }
          : { tools: [{ name: "mira_search", inputSchema: { type: "object" } }] };
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

interface Target {
  readonly url: string;
  readonly authorization: string;
}

const environment: Record<string, string> = { MIRABASE_API_KEY: KEY };
const expand = (value: string, pattern: RegExp) => value.replace(pattern, (_, name: string) => environment[name] ?? "");

/** What each host would connect to, read from its file by that host's documented rules. */
const readers: Record<Host, (files: Record<string, string>) => Target> = {
  "claude-code": (files) => {
    const entry = JSON.parse(files[".mcp.json"] as string).mcpServers.mirabase;
    expect(entry.type).toBe("http");
    return { url: entry.url, authorization: expand(entry.headers.Authorization, /\$\{(\w+)\}/gu) };
  },
  codex: (files) => {
    const toml = files["config.toml"] as string;
    const value = (key: string) => new RegExp(`^${key} = "([^"]*)"$`, "mu").exec(toml)?.[1] ?? "";
    expect(toml.startsWith("[mcp_servers.mirabase]\n")).toBe(true);
    return { url: value("url"), authorization: `Bearer ${environment[value("bearer_token_env_var")] ?? ""}` };
  },
  cursor: (files) => {
    const entry = JSON.parse(files["mcp.json"] as string).mcpServers.mirabase;
    return { url: entry.url, authorization: expand(entry.headers.Authorization, /\$\{env:(\w+)\}/gu) };
  },
  windsurf: (files) => {
    const entry = JSON.parse(files["mcp_config.json"] as string).mcpServers.mirabase;
    return { url: entry.serverUrl, authorization: expand(entry.headers.Authorization, /\$\{env:(\w+)\}/gu) };
  },
  vscode: (files) => {
    const config = JSON.parse(files["mcp.json"] as string);
    const entry = config.servers.mirabase;
    expect(entry.type).toBe("http");
    // VS Code asks once for each declared input and substitutes it.
    const answers = Object.fromEntries(config.inputs.map((input: { id: string; password: boolean }) => [input.id, input.password ? KEY : ""]));
    return { url: entry.url, authorization: entry.headers.Authorization.replace(/\$\{input:([\w-]+)\}/gu, (_: string, id: string) => answers[id] ?? "") };
  },
  "claude-desktop": (files) => {
    const entry = JSON.parse(files["claude_desktop_config.json"] as string).mcpServers.mirabase;
    expect(entry.command).toBe("npx");
    // mcp-remote: the URL is the first argument after the package, and `--header Name:${VAR}` is filled from `env`.
    const [, pack, url] = entry.args as string[];
    expect(pack).toMatch(/^mcp-remote@\d+\.\d+\.\d+$/u);
    expect(entry.args).toContain("--allow-http");
    const header = (entry.args as string[])[(entry.args as string[]).indexOf("--header") + 1] as string;
    const env = { ...entry.env, AUTH_HEADER: (entry.env.AUTH_HEADER as string).replace("<your Mirabase API key>", KEY) };
    const [name, value] = header.replace(/\$\{(\w+)\}/gu, (_, variable: string) => env[variable] ?? "").split(/:(.*)/su);
    expect(name).toBe("Authorization");
    return { url: url as string, authorization: value as string };
  },
};

async function rpc(target: Target, id: number, method: string): Promise<{ result?: Record<string, unknown> }> {
  const response = await fetch(target.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: target.authorization },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { result?: Record<string, unknown> };
}

test.each(Object.keys(readers) as Host[])("%s: the config reaches the lean endpoint with the key", async (host) => {
  seen.length = 0;
  const target = readers[host](hostFiles({ apiUrl })[host]);
  expect((await rpc(target, 1, "initialize")).result?.protocolVersion).toBe("2025-06-18");
  expect((await rpc(target, 2, "tools/list")).result?.tools).toHaveLength(1);
  expect(seen).toEqual([
    { path: "/mcp/lean", authorization: `Bearer ${KEY}`, method: "initialize" },
    { path: "/mcp/lean", authorization: `Bearer ${KEY}`, method: "tools/list" },
  ]);
});

test("tools: full points every host at /mcp", () => {
  for (const host of Object.keys(readers) as Host[]) {
    expect(new URL(readers[host](hostFiles({ apiUrl, tools: "full" })[host]).url).pathname).toBe("/mcp");
  }
});
