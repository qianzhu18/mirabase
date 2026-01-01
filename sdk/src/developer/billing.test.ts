import { createHmac } from "node:crypto";

import { afterEach, beforeEach, expect, test } from "vitest";
import { FakeDeveloperServer } from "../../test-support/fake-developer-server.js";
import { Mirabase, parseBillingAlert, verifyStandardWebhook } from "./index.js";

let server: FakeDeveloperServer;

beforeEach(async () => {
  server = await new FakeDeveloperServer().start();
});

afterEach(async () => {
  await server.stop();
});

function client(): Mirabase {
  return new Mirabase({ apiKey: "mb_live_test", baseUrl: server.url, sleep: async () => undefined });
}

test("usage control: controls, alerts, usage and the public price sheet map to their routes", async () => {
  server.route("GET", "/v2/billing/controls", { json: { monthly_budget_tokens: 100 } });
  server.route("GET", "/v2/billing/alerts", { json: { data: [{ id: "bal_1" }], unacknowledged: 1 } });
  server.route("POST", "/v2/billing/alerts/bal_1/acknowledge", { json: { acknowledged: 1 } });
  server.route("GET", "/v2/billing/usage", { json: { data: [{ day: "2026-11-21", tokens: 5, charges: 1 }], group_by: ["day"], from: "a", to: "b" } });
  server.route("GET", "/v2/billing/prices", { json: { version: "v" } });
  const mirabase = client();
  expect(await mirabase.billing.controls()).toEqual({ monthly_budget_tokens: 100 });
  // Changes to usage control are console-only (they bind every key): the SDK has no methods for them.
  expect("setTokenLimit" in mirabase.keys).toBe(false);
  expect("updateControls" in mirabase.billing || "setAlertWebhook" in mirabase.billing || "testAlertWebhook" in mirabase.billing).toBe(false);
  const alerts = [];
  for await (const alert of mirabase.billing.alerts({ unacknowledged: true })) alerts.push(alert);
  expect(alerts).toEqual([{ id: "bal_1" }]);
  expect(await mirabase.billing.acknowledgeAlerts("bal_1")).toEqual({ acknowledged: 1 });
  const rows = [];
  for await (const row of mirabase.billing.usage({ groupBy: ["day", "api_key"], from: "2026-11-01", apiKeyId: "key_1" })) rows.push(row);
  expect(rows).toHaveLength(1);
  const usageQuery = server.to("GET", "/v2/billing/usage")[0]?.query;
  expect(usageQuery?.get("group_by")).toBe("day,api_key");
  expect(usageQuery?.get("api_key_id")).toBe("key_1");
  expect(await mirabase.billing.prices()).toEqual({ version: "v" });
});

test("billing alerts verify with Standard Webhooks; a changed body, another secret or a stale time fail", async () => {
  const keyBytes = Buffer.alloc(32, 3);
  const secret = `whsec_${keyBytes.toString("base64")}`;
  const body = JSON.stringify({ type: "billing.alert", account_id: "t", alert: { id: "bal_1", kind: "debt", created_at: "x", data: {} }, title: "a", message: "b" });
  const timestamp = "1700000000";
  const signature = createHmac("sha256", keyBytes).update(`bal_1.${timestamp}.${body}`).digest("base64");
  const headers = { "Webhook-Id": "bal_1", "webhook-timestamp": timestamp, "webhook-signature": `v1,AAAA v1,${signature}` };
  const base = { secret, headers, body, nowSeconds: 1_700_000_100 };
  expect(await verifyStandardWebhook(base)).toBe(true);
  expect(await verifyStandardWebhook({ ...base, body: `${body} ` })).toBe(false);
  expect(await verifyStandardWebhook({ ...base, secret: `whsec_${Buffer.alloc(32, 4).toString("base64")}` })).toBe(false);
  expect(await verifyStandardWebhook({ ...base, nowSeconds: 1_700_000_301 })).toBe(false);
  expect((await parseBillingAlert(base)).alert.kind).toBe("debt");
});
