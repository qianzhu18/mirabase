#!/usr/bin/env node
/**
 * The public developer specification, `tsp-output/developer/openapi.public.yaml`, served by `GET /v2/openapi.yaml`.
 *
 * The compiled `openapi.yaml` is complete: it includes operations not yet live (`x-mirabase-stage: planned`) and, in
 * the hosted service's repository, console sign-in and team operations (`x-mirabase-surface: console`) and operator
 * operations (`operator`). Route reconciliation, SDK generation and contract tests read the complete document. The
 * public one holds only operations a developer can call with an API key, so this script filters by those two markers
 * and then drops the schemas and tags nothing references any more.
 *
 * `--write` writes the file (the second step of the schema package's compile script); `--check` regenerates it and
 * compares byte for byte. The complete document is not modified, except by an edition with `dropSurfaces` (below).
 *
 * The open-source repository has `schema/open-build.json`; the hosted service's repository has none, so its documents
 * are the compiler's output. The file lists the features only the hosted service registers (`dropFeatures`, matched
 * against `x-mirabase-feature`) and the `servers` the document names. A self-hosted server then serves a document
 * without operations it answers with 404, pointing at the server it was fetched from, and a contributor who recompiles
 * the schema in the open repository gets the same bytes.
 *
 * It also lists `dropSurfaces` (matched against `x-mirabase-surface`): the open repository's `openapi.yaml` is the
 * complete document without those operations and their schemas, so no document there lists the console's or the
 * operator's operations. `--write` rewrites `openapi.yaml` that way before deriving the public document, and `--check`
 * fails on an `openapi.yaml` that still has them. The open repository's TypeSpec has no such operation, so there the
 * rewrite only drops the two unused tags and settles the YAML layout; the export from the hosted repository applies
 * the same rewrite to the hosted document and arrives at the same bytes.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";

const schemaDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const FULL_SPEC_PATH = join(schemaDir, "tsp-output", "developer", "openapi.yaml");
export const PUBLIC_SPEC_PATH = join(schemaDir, "tsp-output", "developer", "openapi.public.yaml");
export const OPEN_BUILD_PATH = join(schemaDir, "open-build.json");

/** The edition settings: `open-build.json` in the open-source repository, none in the hosted service's. */
export function loadEdition(path = OPEN_BUILD_PATH) {
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  return { dropFeatures: parsed.dropFeatures ?? [], dropSurfaces: parsed.dropSurfaces ?? [], servers: parsed.servers };
}

const HTTP_METHODS = ["get", "put", "post", "patch", "delete", "head", "options", "trace"];
/** Surfaces that are not for developers: the same set as `NON_SDK_SURFACES` in `sdk/scripts/developer-codegen.mjs`. */
export const NON_PUBLIC_SURFACES = new Set(["console", "operator"]);

export function isPublicOperation(operation, edition = {}) {
  return operation["x-mirabase-stage"] === "live" && !NON_PUBLIC_SURFACES.has(operation["x-mirabase-surface"])
    && !(edition.dropFeatures ?? []).includes(operation["x-mirabase-feature"]);
}

/** Collects every `#/components/<kind>/<name>` reference in a value. */
function collectRefs(value, into) {
  if (Array.isArray(value)) {
    for (const item of value) collectRefs(item, into);
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "$ref" && typeof item === "string" && item.startsWith("#/components/")) into.add(item);
      else collectRefs(item, into);
    }
  }
}

/** Security schemes are used by name (`security: [{ApiKeyAuth: []}]`), not by `$ref`: those of the operations and of the document. */
function schemesUsedBy(spec) {
  const used = new Set();
  const use = (security) => {
    for (const requirement of security ?? []) for (const name of Object.keys(requirement)) used.add(name);
  };
  use(spec.security);
  for (const item of Object.values(spec.paths)) {
    for (const method of HTTP_METHODS) use(item[method]?.security);
  }
  return used;
}

/**
 * The complete document of an edition: the compiled one without the operations of `edition.dropSurfaces`, the schemas
 * named after those surfaces (`ConsoleTeam`, `OperatorCostReport`: the rule `dropNonSdkSurfaces` of
 * `sdk/scripts/developer-codegen.mjs` uses, so the SDK generated from either document is the same), and the tags and
 * security schemes nothing uses any more. Planned operations and every feature stay. Throws when something that is
 * kept still refers to a dropped schema.
 */
export function completeSpecOf(full, edition = {}) {
  const surfaces = new Set(edition.dropSurfaces ?? []);
  if (surfaces.size === 0) return full;
  const spec = structuredClone(full);
  const tagsUsed = new Set();
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of HTTP_METHODS) {
      if (item[method] === undefined) continue;
      if (surfaces.has(item[method]["x-mirabase-surface"])) delete item[method];
      else for (const tag of item[method].tags ?? []) tagsUsed.add(tag);
    }
    if (!HTTP_METHODS.some((method) => item[method] !== undefined)) delete spec.paths[path];
  }
  const prefixes = [...surfaces].map((surface) => surface.charAt(0).toUpperCase() + surface.slice(1));
  for (const name of Object.keys(spec.components?.schemas ?? {})) {
    if (prefixes.some((prefix) => name.startsWith(prefix))) delete spec.components.schemas[name];
  }
  const schemesUsed = schemesUsedBy(spec);
  for (const name of Object.keys(spec.components?.securitySchemes ?? {})) {
    if (!schemesUsed.has(name)) delete spec.components.securitySchemes[name];
  }
  if (Array.isArray(spec.tags)) spec.tags = spec.tags.filter((tag) => tagsUsed.has(tag.name));
  const refs = new Set();
  collectRefs(spec, refs);
  const dangling = [...refs].filter((ref) => {
    const [, , kind, name] = ref.split("/");
    return spec.components?.[kind]?.[name] === undefined;
  });
  if (dangling.length > 0) throw new Error(`dropping ${[...surfaces].join(", ")} leaves references to ${dangling.toSorted().join(", ")}`);
  return spec;
}

export function publicSpecOf(full, edition = {}) {
  const spec = structuredClone(full);
  if (edition.servers !== undefined) spec.servers = edition.servers;
  const tagsUsed = new Set();
  const named = new Set();
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (operation === undefined) continue;
      if (!isPublicOperation(operation, edition)) {
        delete item[method];
        continue;
      }
      for (const tag of operation.tags ?? []) tagsUsed.add(tag);
      // Stream event schemas are referenced by name only (`x-mirabase-sse-events`), not by `$ref`; keep them too.
      for (const schema of Object.values(operation["x-mirabase-sse-events"] ?? {})) named.add(`#/components/schemas/${schema}`);
    }
    if (!HTTP_METHODS.some((method) => item[method] !== undefined)) delete spec.paths[path];
  }
  // Follow references from the remaining operations to the end; unreachable components are dropped.
  const reachable = new Set(named);
  collectRefs(spec.paths, reachable);
  const queue = [...reachable];
  while (queue.length > 0) {
    const [, , kind, name] = queue.pop().split("/");
    const found = new Set();
    collectRefs(spec.components?.[kind]?.[name], found);
    for (const ref of found) {
      if (!reachable.has(ref)) {
        reachable.add(ref);
        queue.push(ref);
      }
    }
  }
  // Keep the security schemes used by the remaining operations and at document level.
  const schemesUsed = schemesUsedBy(spec);
  for (const [kind, entries] of Object.entries(spec.components ?? {})) {
    for (const name of Object.keys(entries)) {
      const kept = kind === "securitySchemes" ? schemesUsed.has(name) : reachable.has(`#/components/${kind}/${name}`);
      if (!kept) delete entries[name];
    }
  }
  if (Array.isArray(spec.tags)) spec.tags = spec.tags.filter((tag) => tagsUsed.has(tag.name));
  return spec;
}

/** The edition's complete document as text; the compiled text itself, byte for byte, when the edition drops no surface. */
export function renderCompleteSpec(fullYaml, edition = loadEdition()) {
  if ((edition.dropSurfaces ?? []).length === 0) return fullYaml;
  return stringify(completeSpecOf(parse(fullYaml), edition), { lineWidth: 0 });
}

export function renderPublicSpec(fullYaml, edition = loadEdition()) {
  return stringify(publicSpecOf(parse(fullYaml), edition), { lineWidth: 0 });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  // `--schema-dir <dir>`: another tree's schema directory (the open-source carve runs this copy on its stage, where the
  // YAML package is not installed).
  const dirFlag = process.argv.indexOf("--schema-dir");
  const dir = dirFlag === -1 ? schemaDir : resolve(process.argv[dirFlag + 1] ?? "");
  const fullPath = join(dir, "tsp-output", "developer", "openapi.yaml");
  const publicPath = join(dir, "tsp-output", "developer", "openapi.public.yaml");
  const edition = loadEdition(join(dir, "open-build.json"));
  const compiled = readFileSync(fullPath, "utf8");
  const complete = renderCompleteSpec(compiled, edition);
  const rendered = renderPublicSpec(complete, edition);
  if (mode === "--write") {
    if (complete !== compiled) writeFileSync(fullPath, complete);
    writeFileSync(publicPath, rendered);
    process.stdout.write(`developer public spec written: ${Object.keys(parse(rendered).paths).length} paths\n`);
  } else if (mode === "--check") {
    let committed;
    try {
      committed = readFileSync(publicPath, "utf8");
    } catch {
      committed = undefined;
    }
    if (complete !== compiled) {
      process.stderr.write("tsp-output/developer/openapi.yaml still has the surfaces this edition drops: run `npm --prefix schema run compile`\n");
      process.exit(1);
    }
    if (committed !== rendered) {
      process.stderr.write("tsp-output/developer/openapi.public.yaml is stale: run `npm --prefix schema run compile:developer`\n");
      process.exit(1);
    }
    process.stdout.write("developer public spec OK\n");
  } else {
    process.stderr.write("usage: developer-public-spec.mjs --write | --check [--schema-dir <dir>]\n");
    process.exit(2);
  }
}
