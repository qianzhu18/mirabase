/**
 * A Space's files, served by the shared fake API: enough of `/v2` for the store (write, read, list, delete, search).
 * Names compare case-insensitively, as Mirabase compares them, so an encoding that let two keys collide would show.
 */
import { type FakeDeveloperServer, type RecordedRequest, SPACE } from "../../../testing/fake.js";

const BASE = `/v2/spaces/${SPACE}`;
const notFound = { status: 404, json: { error: { code: "not_found", status: 404, message: "Not found.", retryable: false } } };

export class FakeFiles {
  readonly files = new Map<string, { path: string; data: string; clock: number }>();
  readonly writes: URLSearchParams[] = [];
  private clock = 0;

  constructor(server: FakeDeveloperServer) {
    server
      .route("PUT", `${BASE}/files`, (request) => this.write(request))
      .route("GET", `${BASE}/files`, (request) => this.read(request))
      .route("GET", `${BASE}/tree`, (request) => this.tree(request))
      .route("POST", `${BASE}/tree/operations`, (request) => this.operations(request))
      .route("POST", "/v2/retrieval/search", (request) => this.search(request));
  }

  private write(request: RecordedRequest) {
    this.writes.push(request.query);
    const path = request.query.get("path") ?? "";
    this.clock += 1;
    this.files.set(path.toLowerCase(), { path, data: request.body.toString("utf8"), clock: this.clock });
    return { json: { entry_id: "ent_x", version_id: `ver_${this.clock}`, etag: `"ver_${this.clock}"` } };
  }

  private read(request: RecordedRequest) {
    const found = this.files.get((request.query.get("path") ?? "").toLowerCase());
    if (found === undefined) return notFound;
    return {
      text: found.data,
      headers: { etag: `"ver_${found.clock}"`, "mirabase-version-id": `ver_${found.clock}`, "mirabase-entry-id": "e" },
    };
  }

  private under(directory: string) {
    const prefix = `${directory.toLowerCase().replace(/\/$/u, "")}/`;
    return [...this.files.entries()].filter(([key]) => key.startsWith(prefix)).map(([, value]) => value);
  }

  private tree(request: RecordedRequest) {
    const found = this.under(request.query.get("path") ?? "/");
    if (found.length === 0) return notFound;
    const at = (clock: number) => `2026-11-22T00:00:${String(clock).padStart(2, "0")}Z`;
    const data = found.map(({ path, clock }) => ({
      path,
      name: path.split("/").at(-1),
      kind: "file",
      modified_at: at(clock),
      updated_at: at(clock),
    }));
    return { json: { data, changes_cursor: "cur" } };
  }

  private operations(request: RecordedRequest) {
    const { operations } = JSON.parse(request.body.toString("utf8")) as { operations: { op: string; path: string }[] };
    for (const operation of operations) {
      if (operation.op !== "delete" || !this.files.delete(operation.path.toLowerCase())) return notFound;
    }
    return { json: { results: [] } };
  }

  private search(request: RecordedRequest) {
    const sent = JSON.parse(request.body.toString("utf8")) as { query: string; path?: string; limit?: number };
    const words = new Set(sent.query.toLowerCase().match(/\w+/gu) ?? []);
    const hits = this.under(sent.path ?? "/")
      .map(({ path, data }) => {
        const overlap = (data.toLowerCase().match(/\w+/gu) ?? []).filter((word, index, all) => words.has(word) && all.indexOf(word) === index).length;
        return { path, data, score: overlap / Math.max(1, words.size) };
      })
      .filter((hit) => hit.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, sent.limit ?? 20);
    return {
      json: {
        data: hits.map((hit, index) => ({
          entry_id: `ent_${index}`,
          version_id: `ver_${index}`,
          title: hit.path.split("/").at(-1),
          text: hit.data.slice(0, 80),
          score: hit.score,
          citation_id: `c${index + 1}`,
          source_type: "file",
          path: hit.path,
        })),
      },
    };
  }
}
