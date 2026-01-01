import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import { Mirabase } from "./index.js";

const CARD = {
  entry_id: "ent_1", version_id: "ver_1", space_id: "spc_1", title: "design.md", path: "/docs/design.md",
  media_type: "text/markdown", summary: "Cache TTL.", outline: [{ level: 1, title: "Design", anchor: { char_start: 0 } }],
  key_facts: [], table: null, related: [],
  state: { knowledge: "indexed", memory: "none", summary: "ready", outline: "recorded", card_complete: true },
};

let server: FakeDeveloperServer;

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
});

afterEach(async () => {
  await server.stop();
});

test("files.card reads the card by path in a Space, entries.card by id", async () => {
  server.route("GET", "/v2/spaces/spc_1/files/card", { json: CARD });
  server.route("GET", "/v2/entries/ent_1/card", { json: CARD });
  const mb = new Mirabase({ apiKey: "mb_live_test", baseUrl: server.url, sleep: async () => {} });
  expect(await mb.files.card("/docs/design.md", { space: "spc_1" })).toEqual(CARD);
  expect(server.to("GET", "/v2/spaces/spc_1/files/card")[0]?.query.get("path")).toBe("/docs/design.md");
  expect((await mb.entries.card("ent_1")).outline?.[0]?.anchor.char_start).toBe(0);
});
