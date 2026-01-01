# access

Who may read and write what: authentication (`auth/`), the Space access predicates and access events. Layer: domain.

- **Entry points:** `auth/` (API keys in `auth/api-key.ts`, OIDC tokens, capabilities), `space-access.ts` (the SQL
  predicates every Entry read uses: Space membership, directory limits, key tag limits), `access-events.ts` (audit).
- **Invariants:** identity, tenant and capabilities come from the server-side directory, never from a request body.
  A narrowing of a key or member is applied in SQL here, so every read that uses these predicates gets it.
