// A small stand-in for the Mirabase API, enough for this example to run offline: Spaces by external id, files with
// versions, pinned memories, conversations, and a keyword-matching `context` and `answer`. It is not Mirabase's
// retrieval; it checks that the example sends the right requests and reads the answers the way the API gives them.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

interface StoredFile {
  readonly entryId: string;
  versions: { id: string; text: string }[];
}

const now = "2026-11-22T00:00:00Z";
const words = (text: string) => new Set(text.toLowerCase().match(/[a-z]{4,}/gu) ?? []);
const overlap = (a: Set<string>, b: Set<string>) => [...a].filter((word) => b.has(word)).length;

export class MockApi {
  readonly seen: Seen[] = [];
  /** Space id → path → file. */
  readonly files = new Map<string, Map<string, StoredFile>>();
  readonly memories: { id: string; space: string; text: string }[] = [];
  readonly sessions: { space: string; sessionId: string; redact: boolean }[] = [];
  /** Paths whose first create-only write fails as if another agent had written it a moment earlier. */
  readonly raceOnce = new Set<string>();
  /** Paths whose next write fails with 409 job_in_flight, a conflict that has nothing to do with the path being taken. */
  readonly busyOnce = new Set<string>();
  private readonly spaces = new Map<string, string>();
  private counter = 0;
  private server: Server | undefined;

  get url(): string {
    return `http://127.0.0.1:${(this.server?.address() as AddressInfo).port}`;
  }

  async start(): Promise<this> {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => this.handle(request, Buffer.concat(chunks).toString("utf8"), response));
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private id(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${String(this.counter).padStart(6, "0")}`;
  }

  private handle(request: IncomingMessage, body: string, response: ServerResponse): void {
    const url = new URL(request.url ?? "/", "http://mock");
    const path = decodeURIComponent(url.pathname);
    this.seen.push({ method: request.method ?? "", path, headers: request.headers, body });
    const send = (status: number, json: unknown, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "content-type": "application/json", "x-request-id": this.id("req"), ...headers });
      response.end(JSON.stringify(json));
    };
    const error = (status: number, code: string) =>
      send(status, { error: { code, status, message: `${code} (mock)`, request_id: "req_mock", retryable: false } });
    if (request.headers.authorization !== "Bearer mb_test_key") return error(401, "invalid_api_key");

    let match: RegExpExecArray | null;
    if (request.method === "PUT" && (match = /^\/v2\/spaces\/ext:(.+)$/u.exec(path))) {
      const external = match[1] ?? "";
      const known = this.spaces.get(external);
      const id = known ?? this.id("spc");
      this.spaces.set(external, id);
      const name = (JSON.parse(body || "{}") as { name?: string }).name ?? external;
      return send(known === undefined ? 201 : 200, {
        id, name, external_id: external, is_default: false, access_role: "owner", created_at: now, updated_at: now,
      });
    }
    if (request.method === "GET" && (match = /^\/v2\/spaces\/([^/]+)\/tree$/u.exec(path))) {
      const prefix = `${url.searchParams.get("path") ?? ""}/`;
      const files = [...(this.files.get(match[1] ?? "")?.entries() ?? [])].filter(([name]) => name.startsWith(prefix));
      if (files.length === 0) return error(404, "not_found");
      return send(200, {
        data: files.map(([name, file]) => ({
          path: name, name: name.slice(prefix.length), kind: "file", entry_id: file.entryId,
          version_id: file.versions.at(-1)?.id, updated_at: now,
        })),
        changes_cursor: "cur_mock",
      });
    }
    if (request.method === "PUT" && (match = /^\/v2\/spaces\/([^/]+)\/files$/u.exec(path))) {
      const space = match[1] ?? "";
      const filePath = url.searchParams.get("path") ?? "";
      const files = this.files.get(space) ?? new Map<string, StoredFile>();
      this.files.set(space, files);
      if (this.busyOnce.delete(filePath)) return error(409, "job_in_flight");
      const createOnly = request.headers["if-none-match"] === "*";
      if (createOnly && this.raceOnce.delete(filePath)) {
        files.set(filePath, { entryId: this.id("ent"), versions: [{ id: this.id("ver"), text: "# Written by another agent\n" }] });
      }
      const existing = files.get(filePath);
      if (createOnly && existing !== undefined) return error(412, "precondition_failed");
      const file = existing ?? { entryId: this.id("ent"), versions: [] };
      files.set(filePath, file);
      const previous = file.versions.at(-1)?.id;
      const version = { id: this.id("ver"), text: body };
      file.versions.push(version);
      return send(existing === undefined ? 201 : 200, {
        entry: {
          id: file.entryId, space_id: space, title: filePath.split("/").at(-1), latest_version_id: version.id,
          metadata: {}, created_at: now, updated_at: now, file: null, knowledge: { state: "indexed" }, memory: null,
          memory_exclude: false, access: {},
        },
        version_id: version.id,
        ...(previous === undefined ? {} : { previous_version_id: previous }),
        version_created: true,
      });
    }
    if (request.method === "POST" && path === "/v2/memories") {
      const input = JSON.parse(body) as { space_id: string; text: string; kind: string; scope: string; pinned?: boolean };
      const memory = { id: this.id("mem"), space: input.space_id, text: input.text };
      this.memories.push(memory);
      return send(201, {
        id: memory.id, space_id: memory.space, scope: input.scope, kind: input.kind, status: "confirmed", text: input.text,
        pinned: input.pinned === true, created_at: now, updated_at: now,
      });
    }
    if (request.method === "POST" && (match = /^\/v2\/spaces\/([^/]+)\/ingest$/u.exec(path))) {
      const input = JSON.parse(body) as { session_id: string; redact_secrets?: boolean };
      this.sessions.push({ space: match[1] ?? "", sessionId: input.session_id, redact: input.redact_secrets === true });
      return send(202, { entry_id: this.id("ent"), version_id: this.id("ver"), job_id: this.id("job"), knowledge: { state: "readable" } });
    }
    if (request.method === "POST" && (path === "/v2/retrieval/context" || path === "/v2/retrieval/answer")) {
      const input = JSON.parse(body) as { task?: string; question?: string; space_ids?: string[] };
      const space = input.space_ids?.[0] ?? "";
      const asked = words(input.task ?? input.question ?? "");
      const ranked = [...(this.files.get(space)?.entries() ?? [])]
        .map(([filePath, file]) => ({ filePath, file, version: file.versions.at(-1), score: 0 }))
        .map((hit) => ({ ...hit, score: overlap(asked, words(hit.version?.text ?? "")) }))
        .filter((hit) => hit.score > 0)
        .sort((a, b) => b.score - a.score);
      const items = ranked.map((hit, index) => ({
        entry_id: hit.file.entryId, version_id: hit.version?.id ?? "", title: hit.filePath.split("/").at(-1) ?? "",
        text: hit.version?.text ?? "", citation_id: `c${index + 1}`, source: "files", path: hit.filePath,
      }));
      const route = { purpose: "coding", tier: "standard", rules_fired: [], sources: [], unused_tokens: 0 };
      const usage = { tokens_charged: 42, tokens_reserved: 0, tokens_remaining: 99_958 };
      if (path === "/v2/retrieval/context") {
        const pinned = this.memories.filter((memory) => memory.space === space).map((memory) => `- ${memory.text}`);
        const text = [`Preferences:\n${pinned.join("\n")}`, ...items.map((item) => `[${item.citation_id}] ${item.text}`)].join("\n\n");
        return send(200, {
          pack_id: this.id("pck"), items, route, tokens_used: Math.ceil(text.length / 4), budget_tokens: 1500,
          tokenizer: "cl100k_base", omitted: { count: 0, max_score: null }, scope_used: { space_ids: [space] },
          partial: false, rendered: { text, tokens: Math.ceil(text.length / 4) }, usage,
        });
      }
      // What a deployment that sells tokens adds to a charged response.
      const metered = {
        "ratelimit-limit": "120", "ratelimit-remaining": "117", "ratelimit-reset": "2",
        "mirabase-tokens-charged": "42", "mirabase-tokens-reserved": "0", "mirabase-tokens-remaining": "99958",
      };
      const best = items[0];
      const decision = /## Decision\n\n([^\n]+)/u.exec(best?.text ?? "")?.[1];
      return send(200, {
        status: best === undefined ? "abstained" : "answered",
        answer: best === undefined ? "Nothing in this project's records answers that." : `${decision} [${best.citation_id}]`,
        citations: best === undefined ? [] : [best],
        evidence_count: items.length, pack_id: this.id("pck"), partial: false, route, usage,
      }, metered);
    }
    return error(404, "not_found");
  }
}
