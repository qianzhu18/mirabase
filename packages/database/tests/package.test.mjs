import { test } from "node:test";
import assert from "node:assert/strict";

test("compiled database entry is public and implementation paths stay private", async () => {
  const api = await import("@mirabase/database");
  assert.deepEqual(Object.keys(api).sort(), [
    "ALL_TENANTS", "TENANT_GUC", "TENANT_TEARDOWN_GUC", "UnsafeTenantError",
    "assertSafeTenant", "bindDbToScope", "createPooledDatabase", "createSessionDatabase",
    "currentTenantScope", "runAcrossAllTenants", "runInTenantScope",
  ]);
  for (const path of ["src/ports/database.ts", "dist/application/transactions.js", "package.json"]) {
    await assert.rejects(import(`@mirabase/database/${path}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
  }
  await api.runInTenantScope("consumer", async () => {
    await Promise.resolve();
    assert.deepEqual(api.currentTenantScope(), { kind: "tenant", tenant: "consumer" });
  });
  assert.equal(api.currentTenantScope(), undefined);
});
