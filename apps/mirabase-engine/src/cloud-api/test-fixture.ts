import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createHashEmbedder } from "../adapters/embedding.js"
import { createNoopAnswerProvider, type AnswerProvider, type EventClassifier } from "../adapters/llm.js"
import type { ParserAdapters } from "@mirabase/document-parsing"
import { createNoopReranker } from "../adapters/rerank.js"
import { createTestApp } from "../testing/test-app.js"
import { createDeveloperApp } from "../developer-app.js"
import { bindDbToScope } from "@mirabase/database"
import type { CaptureOriginStore, Engine, EngineOverrides } from "../engine.js"
import { createEngine } from "../engine.js"
import type { SearchIndex } from "../search-projection/search-index.js"
import type { EntryCentroidIndex } from "../search-projection/qdrant/centroid-store.js"
import {
  PrincipalIdSchema,
  TenantIdSchema,
  type AuthServices,
  type Capability,
  type VerifiedExternalIdentity,
} from "../access/auth/model.js"
import type { CloudApiOptions } from "./options.js"
import { asExternalObjectStore, createMemoryObjectStore, type ObjectStore } from "../object-store/index.js"

const IDENTITIES = {
  alice: { issuer: "https://auth.example.test", subject: "alice" },
  bob: { issuer: "https://auth.example.test", subject: "bob" },
  carol: { issuer: "https://auth.example.test", subject: "carol" },
  reader: { issuer: "https://auth.example.test", subject: "reader" },
  agent: { issuer: "https://auth.example.test", subject: "agent" },
  candidate: { issuer: "https://auth.example.test", subject: "candidate" },
  answerer: { issuer: "https://auth.example.test", subject: "answerer" },
  editor: { issuer: "https://auth.example.test", subject: "editor" },
} as const satisfies Readonly<Record<string, VerifiedExternalIdentity>>

const ALL_CAPABILITIES = [
  "knowledge:read",
  "knowledge:answer",
  "knowledge:write",
  "knowledge:manage",
  "memory:candidate",
  "memory:confirm",
] as const satisfies readonly Capability[]

const PRINCIPAL_CAPABILITIES = new Map<string, readonly Capability[]>([
  ["alice", ALL_CAPABILITIES],
  ["bob", ALL_CAPABILITIES],
  ["carol", ALL_CAPABILITIES],
  ["reader", ["knowledge:read"]],
  ["agent", ["knowledge:read"]],
  ["candidate", ["memory:candidate"]],
  ["answerer", ["knowledge:answer"]],
  ["editor", ALL_CAPABILITIES],
])

function parsers(): ParserAdapters {
  return {
    parseText: (text) => Promise.resolve({ content: text, format: "text" }),
    parseUrl: (url) => Promise.resolve({ title: "URL", content: url, format: "markdown" }),
    parseImage: () => Promise.resolve({ content: "image", format: "text" }),
    parsePdf: () => Promise.resolve({ content: "pdf", format: "text" }),
    parseAudio: () => Promise.reject(new Error("audio unavailable")),
    parseRecord: (fields) => Promise.resolve({ content: JSON.stringify(fields), format: "text" }),
    parseEvent: (name) => Promise.resolve({ title: name, content: name, format: "text" }),
  }
}

export function createCloudTestAuthServices(): AuthServices {
  return {
    verifier: {
      verifyAccessToken: async (token) => {
        const identity = Object.hasOwn(IDENTITIES, token)
          ? IDENTITIES[token as keyof typeof IDENTITIES]
          : undefined
        return identity === undefined ? { ok: false } : { ok: true, identity }
      },
    },
    directory: {
      findPrincipal: async (identity) => {
        const granted = PRINCIPAL_CAPABILITIES.get(identity.subject)
        if (granted === undefined) return undefined
        return {
          principal_id: PrincipalIdSchema.parse(`principal-${identity.subject}`),
          tenant_id: TenantIdSchema.parse(identity.subject === "bob" ? "tenant-beta" : "tenant-acme"),
          roles: ["member"],
          entitlements: ["plan:test"],
          capabilities: [...granted],
        }
      },
    },
  }
}

export type CloudTestFixture = {
  readonly app: ReturnType<typeof createTestApp>
  readonly engine: Engine
  readonly objectStore: ObjectStore
  /**
   * Mounts the cloud app again on the same engine with another environment. Builds only the route table and does not
   * touch the database.
   *
   * The role-subset guard test needs one route list per `MIRABASE_ROLE` value; a full fixture per list would cost a
   * schema plus all migrations each.
   */
  appWithEnv(
    env: Readonly<Record<string, string | undefined>>,
    options?: Pick<CloudApiOptions, "consolePorts">,
  ): ReturnType<typeof createTestApp>
  /**
   * The open build's developer API on the same engine (`developer-app.ts`: no `/v1` or `/internal` routes, no hosted
   * extension), whatever `createTestApp` is. Builds a route table only, like `appWithEnv`.
   */
  openDeveloperAppWithEnv(env: Readonly<Record<string, string | undefined>>): ReturnType<typeof createDeveloperApp>
  close(): Promise<void>
}

type CloudTestFixtureOptions = {
  readonly appEnv?: Readonly<Record<string, string | undefined>>
  /**
   * Tests that simulate the direct-upload PUT of a browser create a `createMemoryObjectStore()` and pass it in, keeping
   * the concrete type of the `putUpload` seam. Defaults to a new in-memory store.
   */
  readonly objectStore?: ObjectStore
  /**
   * Where small text originals are stored. Defaults to the engine default (`l0`); tests that verify storage in the
   * object store pass `object`.
   */
  readonly captureOriginStore?: CaptureOriginStore
  /** Gives tests the L0 root directory, to assert that nothing was written to disk. */
  readonly onRoot?: (root: string) => void
  /** Injects an observable, cancellable model fake for answer stream tests. */
  readonly answerer?: AnswerProvider
  /**
   * Injects a fake for tests that require a configured classifier, such as reclassification after a cross-Space move.
   */
  readonly classifier?: EventClassifier
  /** publication/fork tests observe target-only projection rebuilds without a Qdrant process. */
  readonly searchIndex?: SearchIndex
  /** Physical-purge tests require the distinct Entry centroid projection store too. */
  readonly entryCentroidIndex?: EntryCentroidIndex
  /** Override authentication for boundary tests while retaining the real Cloud app/PG fixture. */
  readonly cloudAuth?: AuthServices
  /** Test-only hook for instrumenting the concrete engine before routes bind to it. */
  readonly onEngine?: (engine: Engine) => void
  /**
   * Replaces the default stub parsers for tests that need real parsing, such as blank text ending as nothing
   * retrievable.
   */
  readonly parsers?: ParserAdapters
  /**
   * For concurrency tests: two fixtures on the same data (`openSharedSchema` in `testing/concurrency.ts`). The second
   * and later pass `provision: false` so the directory and default Space are seeded once.
   */
  readonly dataDir?: string
  readonly provision?: boolean
  /**
   * The answer QA eval (`evals/answer-qa-v1`) needs real embedding, real rerank and the vector index projection: the
   * engine is assembled from this environment. Empty by default.
   */
  readonly engineEnv?: Readonly<Record<string, string | undefined>>
  /**
   * Used with `engineEnv`: explicitly replaces fixture defaults such as hash embedding and the no-op rerank; later
   * values override the defaults.
   */
  readonly engineOverrides?: EngineOverrides
}

export async function createCloudTestFixture(
  options: CloudTestFixtureOptions = {},
): Promise<CloudTestFixture> {
  const root = mkdtempSync(join(tmpdir(), "mirabase-cloud-api-"))
  // Fixtures sharing data must also share originals: `captures.l0_path` is relative to the L0 root, and with separate
  // temp directories a later engine replaying an original written by an earlier one gets ENOENT. The shared directory
  // lives under dataDir and is removed with the schema.
  const l0Dir = options.dataDir === undefined ? join(root, "l0") : join(options.dataDir, "l0")
  options.onRoot?.(l0Dir)
  // The same adapter instance serves both sides: routes sign URLs and HEAD, workers fetch bytes by object_ref. The
  // in-memory store keeps objects in the instance, so two instances would make the worker look in an empty store.
  const objectStore = options.objectStore ?? createMemoryObjectStore()
  const engine = await createEngine(
    { l0Dir, env: { MIRABASE_ACCOUNT_MEMORY_KEY_SECRET: "cloud-fixture-account-memory-test-key", ...options.engineEnv }, ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }) },
    {
      objects: asExternalObjectStore(objectStore),
      ...(options.captureOriginStore === undefined
        ? {}
        : { captureOriginStore: options.captureOriginStore }),
      parsers: options.parsers ?? parsers(),
      embedder: createHashEmbedder(),
      reranker: createNoopReranker(),
      answerer: options.answerer ?? createNoopAnswerProvider(),
      ...(options.classifier === undefined ? {} : { classifier: options.classifier }),
      ...(options.searchIndex === undefined ? {} : { searchIndex: options.searchIndex }),
      ...(options.entryCentroidIndex === undefined
        ? {}
        : { entryCentroidIndex: options.entryCentroidIndex }),
      snapshotter: {
        fetchPageHtml: () => Promise.resolve("<html></html>"),
        downloadImage: () => Promise.resolve(undefined),
      },
      ...options.engineOverrides,
    },
  )
  options.onEngine?.(engine)
  // A directory principal is not necessarily a Space owner: agents, services and ACL viewers can have no Space. The
  // fixture provisions a default Space only for alice, carol and bob, who create content as users; the others exist
  // only in the directory, which preserves the rule that owners cannot be derived from principals.
  const directoryDb = bindDbToScope(engine.db, { kind: "all", reason: "cloud-test-provisioning" })
  if (options.provision !== false) await directoryDb.transaction(async (tx) => {
    for (const subject of Object.keys(IDENTITIES)) {
      const principalId = `principal-${subject}`
      const tenant = subject === "bob" ? "tenant-beta" : "tenant-acme"
      const capabilities = PRINCIPAL_CAPABILITIES.get(subject)
      if (capabilities === undefined) throw new Error(`missing fixture capabilities for ${subject}`)
      await tx.query(
        `INSERT INTO principals (id, tenant, roles, entitlements, capabilities)
         VALUES ($1, $2, ARRAY['member'], ARRAY['plan:test'], $3::text[])`,
        [principalId, tenant, capabilities],
      )
      if (["alice", "carol", "bob"].includes(subject)) {
        await tx.query(
          `INSERT INTO collections (
             id, tenant, name, owner_principal_id, is_default, state, revision, metadata
           )
           VALUES ($1, $2, 'My Knowledge', $3, TRUE, 'active', 1, '{}'::jsonb)`,
          [`col-default-${subject}`, tenant, principalId],
        )
      }
    }
  })
  const cloudAuth = options.cloudAuth ?? createCloudTestAuthServices()
  const app = createTestApp(engine, options.appEnv ?? {}, { cloudAuth, objectStore })
  // The engine handed to tests has `db` bound across tenants: the fixture inserts rows for tenant-acme and tenant-beta
  // directly, while the tenant of the engine itself is `tenant_local` and RLS would reject them.
  //
  // This does not weaken isolation assertions: requests through `app` are narrowed to the real tenant by the JWT
  // middleware, and in direct calls such as `readCloudJob(fixture.engine, auth)` `scopeEngine` binds the auth tenant as
  // an outer layer, which wins. That a job of another tenant is not found is still decided by the database.
  const seedingEngine: Engine = {
    ...engine,
    db: bindDbToScope(engine.db, { kind: "all", reason: "cloud-test-fixture" }),
  }
  return {
    app,
    engine: seedingEngine,
    objectStore,
    appWithEnv: (env, options) => createTestApp(engine, env, { cloudAuth, objectStore, ...options }),
    openDeveloperAppWithEnv: (env) => createDeveloperApp(engine, env, { cloudAuth, objectStore }),
    close: async () => {
      await engine.db.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

export function cloudHeaders(token: keyof typeof IDENTITIES): Readonly<Record<string, string>> {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  }
}
