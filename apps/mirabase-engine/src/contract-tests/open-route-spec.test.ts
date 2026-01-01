import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { afterAll, beforeAll, expect, test } from "vitest"

import { ENGINE_ROLES } from "../bootstrap/runtime-role.js"
import { createCloudTestFixture, type CloudTestFixture } from "../cloud-api/test-fixture.js"

// Route-to-spec reconciliation for the open build (`createDeveloperApp`, no hosted extension).
//
// `route-surface-contract.test.ts` and `bootstrap/route-surface.test.ts` reconcile the hosted build's route table with
// the TypeSpec output, but they build the full app and read the `/v1` contract artifacts, so the open-source carve
// drops them. This file reads only what the open build ships: the developer app and the public developer document
// (`schema/tsp-output/developer/openapi.public.yaml`, the bytes `GET /v2/openapi.yaml` serves). It keeps the carve's
// rules on purpose: no import of the `/v1` routes, no path of a `/v1` contract artifact.
//
// Both sides are derived: the runtime side is every route the open app registers under every role combination and
// every optional feature the open build can switch on; the declared side is every operation in the public document.
//   1. every registered route, apart from the process endpoints below, is in the public document;
//   2. every public operation is registered, except those of a hosted-only feature (and those must not be).

const SCHEMA_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../schema")
const PUBLIC_DEVELOPER_SPEC = resolve(SCHEMA_ROOT, "tsp-output/developer/openapi.public.yaml")

/** Served by every deployment and described in `/.well-known/mirabase`, not in the developer document. */
const PROCESS_ENDPOINTS: ReadonlySet<string> = new Set(["GET /health", "GET /ready", "GET /metrics", "GET /.well-known/mirabase"])

/** Features only the hosted service has (`hosted-seam/ports.ts`); the open build refuses to start with them configured. */
const HOSTED_ONLY_FEATURES: ReadonlySet<string> = new Set(["billing", "mcp-oauth"])

/**
 * The open-source repository ships `schema/open-build.json`, and its public document is generated without the features
 * that file drops (`schema/scripts/developer-public-spec.mjs`). This repository has no such file and its document lists
 * them.
 */
const OPEN_BUILD = resolve(SCHEMA_ROOT, "open-build.json")
const DROPPED_FEATURES: ReadonlySet<string> = new Set(existsSync(OPEN_BUILD) ? (JSON.parse(readFileSync(OPEN_BUILD, "utf8")) as { dropFeatures: string[] }).dropFeatures : [])

/** Optional features the open build can switch on, with their switch. */
const OPEN_FEATURE_SWITCHES: Readonly<Record<string, string>> = {
  "memory-dreaming": "MIRABASE_MEMORY_DREAMING",
  "memory-linking": "MIRABASE_MEMORY_LINKING",
  "memory-profile": "MIRABASE_MEMORY_PROFILE",
  "knowledge-map": "MIRABASE_KNOWLEDGE_MAP",
  experience: "MIRABASE_EXPERIENCE",
}

const DEVELOPER_ENV = { MIRABASE_DEVELOPER_API: "on", MIRABASE_API_KEY: "test-operator-key" } as const

const HTTP_METHODS: ReadonlySet<string> = new Set(["get", "put", "post", "delete", "patch", "head", "options", "trace"])

function routeKey(method: string, path: string): string {
  const normalized = path
    .split("/")
    .map((segment) => (segment.startsWith(":") || (segment.startsWith("{") && segment.endsWith("}")) ? "{}" : segment))
    .join("/")
  return `${method.toUpperCase()} ${normalized}`
}

type PublicOperation = { readonly stage?: string; readonly feature?: string }

/**
 * The operations of the public document with their stage and feature markers. A line scanner over the generator's
 * fixed indentation (paths at 2, methods at 4, operation keys at 6), so the open build needs no YAML dependency here;
 * an unknown key at the method level fails rather than being skipped.
 */
function readPublicOperations(source: string): ReadonlyMap<string, PublicOperation> {
  const operations = new Map<string, { stage?: string; feature?: string }>()
  let inPaths = false
  let path: string | undefined
  let operation: { stage?: string; feature?: string } | undefined
  let blockIndent: number | undefined
  for (const line of source.split("\n")) {
    const trimmed = line.trimStart()
    if (trimmed === "" || trimmed.startsWith("#")) continue
    const depth = line.length - trimmed.length
    if (blockIndent !== undefined) {
      if (depth > blockIndent) continue
      blockIndent = undefined
    }
    const mapping = /^(.+?):(?=\s|$)(.*)$/u.exec(trimmed)
    if (mapping?.[1] === undefined) continue
    const key = mapping[1]
    const value = (mapping[2] ?? "").trim()
    if (/^[|>][-+]?\d*$/u.test(value)) blockIndent = depth
    if (depth === 0) {
      inPaths = key === "paths"
      path = undefined
      operation = undefined
      continue
    }
    if (!inPaths) continue
    if (depth === 2) {
      path = key
      operation = undefined
    } else if (depth === 4 && path !== undefined) {
      if (HTTP_METHODS.has(key)) {
        operation = {}
        operations.set(routeKey(key, path), operation)
      } else if (!["parameters", "description", "summary", "servers"].includes(key)) {
        throw new Error(`openapi.public.yaml: unknown key ${key} on path item ${path}`)
      } else {
        operation = undefined
      }
    } else if (depth === 6 && operation !== undefined) {
      if (key === "x-mirabase-stage") operation.stage = value
      if (key === "x-mirabase-feature") operation.feature = value
    }
  }
  return operations
}

function roleEnvironments(): readonly Readonly<Record<string, string>>[] {
  const combinations: Record<string, string>[] = [{}, { MIRABASE_ROLE: "all" }]
  for (let mask = 1; mask < 1 << ENGINE_ROLES.length; mask += 1) {
    combinations.push({ MIRABASE_ROLE: ENGINE_ROLES.filter((_role, index) => (mask & (1 << index)) !== 0).join(",") })
  }
  return combinations
}

let fixture: CloudTestFixture
let declared: ReadonlyMap<string, PublicOperation>

beforeAll(async () => {
  fixture = await createCloudTestFixture()
  declared = readPublicOperations(readFileSync(PUBLIC_DEVELOPER_SPEC, "utf8"))
}, 120_000)

afterAll(async () => {
  await fixture.close()
})

function openSurface(extra: Readonly<Record<string, string>> = {}): ReadonlySet<string> {
  const union = new Set<string>()
  for (const roles of roleEnvironments()) {
    const app = fixture.openDeveloperAppWithEnv({ ...DEVELOPER_ENV, ...roles, ...extra })
    for (const route of app.routes) if (route.method !== "ALL") union.add(routeKey(route.method, route.path))
  }
  return union
}

function everyOpenFeatureSurface(): ReadonlySet<string> {
  const union = new Set(openSurface())
  for (const name of Object.values(OPEN_FEATURE_SWITCHES)) for (const route of openSurface({ [name]: "on" })) union.add(route)
  return union
}

test("the public developer document is read: a non-empty operation set with a stage on each", () => {
  expect(declared.size).toBeGreaterThan(100)
  expect([...declared].filter(([, operation]) => operation.stage !== "live").map(([key]) => key)).toEqual([])
  const features = new Set([...declared.values()].map((operation) => operation.feature).filter((feature) => feature !== undefined))
  // A new feature marker must be sorted into hosted-only or open here before this file can pass.
  expect([...features].filter((feature) => !HOSTED_ONLY_FEATURES.has(feature) && OPEN_FEATURE_SWITCHES[feature] === undefined)).toEqual([])
})

test("every route the open build registers is in the public developer document", () => {
  const undeclared = [...everyOpenFeatureSurface()].filter((route) => !PROCESS_ENDPOINTS.has(route) && !declared.has(route)).sort()
  expect(undeclared).toEqual([])
  // The process endpoints are all served, so the exemption above cannot hide a typo.
  expect([...PROCESS_ENDPOINTS].filter((route) => !openSurface().has(route))).toEqual([])
})

test("every public operation outside the hosted-only features is served by the open build", () => {
  const runtime = everyOpenFeatureSurface()
  const unserved = [...declared]
    .filter(([key, operation]) => !HOSTED_ONLY_FEATURES.has(operation.feature ?? "") && !runtime.has(key))
    .map(([key]) => key)
    .sort()
  expect(unserved).toEqual([])
})

test("operations of a hosted-only feature are not registered by the open build", () => {
  const runtime = everyOpenFeatureSurface()
  const hosted = [...declared].filter(([, operation]) => HOSTED_ONLY_FEATURES.has(operation.feature ?? "")).map(([key]) => key)
  if (DROPPED_FEATURES.size > 0) {
    // The open-source document leaves every hosted-only feature out, so none of its operations can be registered
    // without failing "every route the open build registers is in the public developer document" above.
    expect([...HOSTED_ONLY_FEATURES].filter((feature) => !DROPPED_FEATURES.has(feature))).toEqual([])
    expect(hosted).toEqual([])
  } else {
    // Here the document lists them, so the check below is not empty.
    expect(hosted.length).toBeGreaterThan(0)
  }
  expect(hosted.filter((key) => runtime.has(key))).toEqual([])
})

test("an optional open feature adds exactly its own operations", () => {
  const base = openSurface()
  for (const [feature, name] of Object.entries(OPEN_FEATURE_SWITCHES)) {
    const opened = openSurface({ [name]: "on" })
    const own = [...declared].filter(([, operation]) => operation.feature === feature).map(([key]) => key).sort()
    expect([...opened].filter((route) => !base.has(route)).sort(), feature).toEqual(own)
    expect([...base].filter((route) => !opened.has(route)), feature).toEqual([])
  }
})
