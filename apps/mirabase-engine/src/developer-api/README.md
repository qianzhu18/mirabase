# developer-api

Despite the name, not the routes (those are in `cloud-api/`): the deployment configuration of the API and its
integration test suite. Layer: platform.

- **Entry points:** `config.ts` parses `MIRABASE_DEVELOPER_API` and the switches and limits that depend on it;
  `plans.ts` and `model-budget.ts` hold the per-plan limits and the model budget.
- **Tests:** most files here are database-backed tests of the whole API; several reconcile a rule against the live
  route table (for example `write-root-guard.test.ts`, `read-root-guard.test.ts`, `space-write-slot.test.ts`,
  `key-metadata-scope.test.ts`), so a new route must be added to them.
