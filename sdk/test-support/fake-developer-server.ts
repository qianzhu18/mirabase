import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: IncomingMessage["headers"];
  readonly body: Buffer;
}

export interface Scripted {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly json?: unknown;
  readonly text?: string;
  /** Cuts the connection instead of answering. */
  readonly drop?: boolean;
  /** Written one by one after the headers, each flushed on its own, as a streamed response arrives. */
  readonly chunks?: readonly (string | Uint8Array)[];
  /** With `chunks`: leave the response open after the last one, until the client goes away. */
  readonly keepOpen?: boolean;
}

type Reply = Scripted | ((request: RecordedRequest) => Scripted);

/** One stand-in for the API and the object store, on a real socket so the transport is exercised. */
export class FakeDeveloperServer {
  readonly requests: RecordedRequest[] = [];
  /** How many streamed responses the client closed before the server ended them. */
  clientClosed = 0;
  private readonly once: { method: string; path: string; reply: Reply }[] = [];
  private readonly routes: { method: string; path: string; reply: Reply }[] = [];
  private server: Server | undefined;

  get url(): string {
    const address = this.server?.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  /** Answers every matching request until a `queue` entry takes precedence. */
  route(method: string, path: string, reply: Reply): this {
    this.routes.push({ method, path, reply });
    return this;
  }

  /** Answers the next matching request only, in the order queued. */
  queue(method: string, path: string, reply: Reply): this {
    this.once.push({ method, path, reply });
    return this;
  }

  /** One default Space: `GET /v2/spaces/default` (how the SDK finds it) and `GET /v2/spaces`. */
  withDefaultSpace(id = "spc_default"): this {
    const space = { id, name: "Default", is_default: true, access_role: "owner" };
    return this.route("GET", "/v2/spaces/default", { json: space }).route("GET", "/v2/spaces", { json: { data: [space] } });
  }

  to(method: string, path: string): RecordedRequest[] {
    return this.requests.filter((request) => request.method === method && request.path === path);
  }

  async start(): Promise<this> {
    this.server = createServer((request, response) => void this.handle(request, response));
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise((resolve) => this.server?.close(resolve));
  }

  private async handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const url = new URL(incoming.url ?? "/", "http://fake");
    const request: RecordedRequest = {
      method: incoming.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: incoming.headers,
      body: Buffer.concat(chunks),
    };
    this.requests.push(request);

    const matches = (item: { method: string; path: string }) =>
      item.method === request.method && item.path === request.path;
    const queued = this.once.findIndex(matches);
    const entry = queued >= 0 ? this.once.splice(queued, 1)[0] : this.routes.find(matches);
    if (entry === undefined) {
      response.writeHead(404, { "content-type": "application/json", "x-request-id": "req_fake" });
      response.end(
        JSON.stringify({
          error: { code: "not_found", status: 404, message: "no route", request_id: "req_fake", retryable: false },
        }),
      );
      return;
    }
    const reply = typeof entry.reply === "function" ? entry.reply(request) : entry.reply;
    if (reply.drop === true) {
      incoming.socket.destroy();
      return;
    }
    const headers: Record<string, string> = { ...reply.headers };
    if (reply.json !== undefined) headers["content-type"] ??= "application/json";
    response.writeHead(reply.status ?? 200, headers);
    if (reply.chunks !== undefined) {
      response.on("close", () => {
        if (!response.writableFinished) this.clientClosed += 1;
      });
      response.flushHeaders();
      for (const chunk of reply.chunks) {
        if (response.destroyed) return;
        response.write(chunk);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      if (reply.keepOpen !== true) response.end();
      return;
    }
    response.end(reply.json === undefined ? reply.text : JSON.stringify(reply.json));
  }
}

export function apiError(
  status: number,
  code: string,
  extra: { action?: string; retryable?: boolean; [key: string]: unknown } = {},
): Scripted {
  const { action, retryable, ...rest } = extra;
  return {
    status,
    json: {
      error: {
        code,
        status,
        message: `${code} happened`,
        request_id: "req_123",
        retryable: retryable ?? (status === 429 || status >= 500),
        ...rest,
        ...(action === undefined ? {} : { remediation: { action, doc_url: "https://api.mirabase.io/llms.txt" } }),
      },
    },
  };
}

export const sha256Base64 = (data: Uint8Array): string => createHash("sha256").update(data).digest("base64");
