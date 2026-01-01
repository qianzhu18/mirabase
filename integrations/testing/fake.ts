/**
 * The local stand-in for the Mirabase API that every TypeScript integration is tested against: the SDK's own test
 * server (`sdk/test-support/fake-developer-server.ts`, a real HTTP socket, scripted per route), plus canned replies
 * for the routes the integrations call. No network beyond 127.0.0.1, no model calls.
 */
import { Mirabase } from "@mirabase/sdk/developer";

import { FakeDeveloperServer, type RecordedRequest } from "../../sdk/test-support/fake-developer-server.js";

export { FakeDeveloperServer, type RecordedRequest };

export const SPACE = "spc_default";

export const hit = (id: number, text: string, path = `/notes/${id}.md`) => ({
  entry_id: `ent_${id}`,
  version_id: `ver_${id}`,
  space_id: SPACE,
  title: path.split("/").at(-1) ?? path,
  text,
  score: 1 - id / 10,
  citation_id: `c${id}`,
  source_type: "file",
  path,
});

export const contextPack = (items: ReturnType<typeof hit>[]) => ({
  pack_id: "trc_pack",
  items: items.map(({ score: _score, source_type: _type, ...item }) => ({ ...item, source: "knowledge" })),
  route: { purpose: "task", tier: "standard", rules_fired: [], sources: [], unused_tokens: 0 },
  tokens_used: 10,
  budget_tokens: 4000,
  tokenizer: "cl100k_base",
  omitted: { count: 0 },
  scope_used: { space_ids: [SPACE] },
  partial: false,
  rendered: {
    text: items.length === 0 ? "Nothing found." : `Reference material.\n${items.map((item) => `[${item.citation_id}] ${item.path}\n${item.text}`).join("\n")}`,
    tokens: 10,
  },
});

export const answer = (text: string, cited: ReturnType<typeof hit>[]) => ({
  status: cited.length === 0 ? "abstained" : "answered",
  answer: text,
  ...(cited.length === 0 ? { reason: "insufficient_evidence" } : {}),
  citations: cited.map(({ score: _score, source_type: _type, ...item }) => ({ ...item, source: "knowledge" })),
  evidence_count: cited.length,
  pack_id: "trc_pack",
  partial: false,
  route: { purpose: "task", tier: "standard", rules_fired: [], sources: [], unused_tokens: 0 },
});

export const receipt = { entry_id: "ent_conv", version_id: "ver_conv", job_id: "job_1", knowledge: { state: "searchable" } };

export const entry = (id: string, createdAt: string, sessionId: string, metadata: Record<string, string | string[]> = {}) => ({
  id,
  space_id: SPACE,
  title: `Conversation ${sessionId}`,
  latest_version_id: `ver_${id}`,
  metadata: { session_id: sessionId, ...metadata },
  source_type: "agent-conversation",
  created_at: createdAt,
  updated_at: createdAt,
  file: null,
  knowledge: { state: "indexed" },
  memory: null,
  memory_exclude: false,
  access: { role: "owner", capabilities: [] },
});

/** A started fake with a default Space, and a client pointed at it. */
export async function startFake(): Promise<{ server: FakeDeveloperServer; client: Mirabase }> {
  const server = await new FakeDeveloperServer().withDefaultSpace(SPACE).start();
  const client = new Mirabase({ apiKey: "mb_test_key", baseUrl: server.url, maxRetries: 0 });
  return { server, client };
}

export const json = (request: RecordedRequest): Record<string, unknown> =>
  JSON.parse(request.body.toString("utf8")) as Record<string, unknown>;

/** Waits until `check` passes or `timeoutMs` runs out. */
export async function eventually(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
