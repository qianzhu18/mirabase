#!/usr/bin/env node
/**
 * The single entry point for the generated developer SDK files: `--write` writes them to the repository, `--check`
 * regenerates them in a temporary directory and compares them byte for byte.
 *
 * One specification yields four files: types and low-level requests for TypeScript and for Python. Both languages share
 * one normalised operation list, so stage, idempotency header and path parameters are decided once. The hand-written
 * outer layer is not generated here.
 *
 * Input paths are derived from the script's location.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = resolve(packageDir, "..");
const specPath = join(repoDir, "schema", "tsp-output", "developer", "openapi.yaml");
const overlayPath = join(packageDir, "scripts", "developer-spec-overlay.yaml");
const tsDir = join(packageDir, "src", "developer", "generated");
const pyDir = join(repoDir, "sdk-python", "src", "mirabase", "_generated");

const require = createRequire(import.meta.url);
const generatorManifestPath = require.resolve("openapi-typescript/package.json");
// The parser comes from the pinned generator's own dependencies, so the SDK needs no YAML dependency of its own.
const { parseYaml, stringifyYaml } = await import(
  createRequire(generatorManifestPath).resolve("@redocly/openapi-core")
);

const HTTP_METHODS = ["get", "put", "post", "patch", "delete", "head"];
const HEADER_PARAMS_HIDDEN_FROM_PYTHON = new Set(["X-Request-Id", "Mirabase-Contract-Version"]);
const PY_KEYWORDS = new Set(["and", "from", "class", "def", "global", "import", "in", "is", "not", "or", "pass", "return"]);

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const tail = (ref) => ref.split("/").pop();
const snake = (name) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[-. ]/g, "_")
    .toLowerCase();
const camel = (operationId) => {
  const [resource, action] = operationId.split("_");
  return resource.charAt(0).toLowerCase() + resource.slice(1) + action.charAt(0).toUpperCase() + action.slice(1);
};
const friendly = (schemaName) => schemaName.replace(/^Dev/, "");

/** The specification wins: an overlay entry it already declares is skipped and named on stdout as a reminder to delete it. */
function mergeOverlay(spec, overlay) {
  const superseded = [];
  for (const [path, item] of Object.entries(overlay.paths ?? {})) {
    for (const [method, operation] of Object.entries(item)) {
      const existing = spec.paths[path]?.[method];
      if (existing !== undefined) {
        superseded.push(`${method.toUpperCase()} ${path}`);
        continue;
      }
      spec.paths[path] ??= {};
      spec.paths[path][method] = { ...operation, "x-mirabase-overlay": true };
    }
  }
  for (const [name, schema] of Object.entries(overlay.schemas ?? {})) {
    if (spec.components.schemas[name] !== undefined) {
      superseded.push(`schema ${name}`);
      continue;
    }
    spec.components.schemas[name] = schema;
  }
  return superseded;
}

function resolveParameter(spec, parameter) {
  return parameter.$ref === undefined ? parameter : spec.components.parameters[tail(parameter.$ref)];
}

function responseKind(method, responses) {
  // The answer to HEAD is entirely in the headers and goes to the outer layer unchanged.
  if (method === "head") return "raw";
  const success = Object.entries(responses).filter(([code]) => code.startsWith("2"));
  // `text/event-stream` is another way to call the same operation (`stream: true` on answer): the generated method
  // stays JSON, and the hand-written outer layer reads the stream.
  const types = success.flatMap(([, response]) => Object.keys(response.content ?? {})).filter((type) => type !== "text/event-stream");
  if (types.length === 0) return "none";
  if (types.every((type) => type === "application/json")) return "json";
  if (types.every((type) => type.startsWith("text/") || type === "application/yaml")) return "text";
  return "raw";
}

/**
 * Operator endpoints are for whoever runs the deployment, and console sign-in endpoints for the console itself (session
 * cookie, not API key). Neither belongs in the developer SDK, not even as types: shipping them in the public package
 * would expose an API surface callers must not use.
 */
const NON_SDK_SURFACES = new Map([["operator", "Operator"], ["console", "Console"]]);

function dropNonSdkSurfaces(spec) {
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of HTTP_METHODS) {
      if (NON_SDK_SURFACES.has(item[method]?.["x-mirabase-surface"])) delete item[method];
    }
    if (!HTTP_METHODS.some((method) => item[method] !== undefined)) delete spec.paths[path];
  }
  const prefixes = [...NON_SDK_SURFACES.values()];
  for (const name of Object.keys(spec.components.schemas)) {
    if (prefixes.some((prefix) => name.startsWith(prefix))) delete spec.components.schemas[name];
  }
}

function normalizeOperations(spec) {
  const operations = [];
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (operation === undefined) continue;
      const parameters = (operation.parameters ?? []).map((parameter) => resolveParameter(spec, parameter));
      const content = operation.requestBody?.content ?? {};
      const contentType = Object.keys(content)[0];
      const stage = operation["x-mirabase-stage"];
      if (stage !== "live" && stage !== "planned") {
        throw new Error(`${operation.operationId}: unknown x-mirabase-stage ${stage}`);
      }
      operations.push({
        id: operation.operationId,
        method: method.toUpperCase(),
        path,
        stage,
        overlay: operation["x-mirabase-overlay"] === true,
        description: operation.description ?? operation.summary ?? "",
        parameters,
        pathParams: parameters.filter((parameter) => parameter.in === "path"),
        queryParams: parameters.filter((parameter) => parameter.in === "query"),
        headerParams: parameters.filter((parameter) => parameter.in === "header"),
        bodyKind: contentType === undefined ? "none" : contentType === "application/json" ? "json" : "bytes",
        bodySchema: contentType === undefined ? undefined : content[contentType].schema,
        bodyRequired: operation.requestBody?.required === true,
        responseKind: responseKind(method, operation.responses),
        responses: operation.responses,
        idempotencyKey: parameters.some((parameter) => parameter.name === "Idempotency-Key"),
      });
    }
  }
  return operations.sort((left, right) => left.id.localeCompare(right.id));
}

const notLiveNote = (operation) =>
  operation.stage === "planned"
    ? `Not live yet (x-mirabase-stage: planned): calls fail, and the operation may change before it ships.${operation.overlay ? " Not in the specification yet; generated from the design." : ""}`
    : "";

// ---- TypeScript ----------------------------------------------------------------------------

function renderTsOperations(operations, schemas, digests) {
  const metaEntries = operations.map((operation) => {
    const meta = {
      id: operation.id,
      method: operation.method,
      path: operation.path,
      stage: operation.stage,
      idempotencyKey: operation.idempotencyKey,
      bodyKind: operation.bodyKind,
      responseKind: operation.responseKind,
    };
    return `  ${operation.id}: ${JSON.stringify(meta)},`;
  });

  const methods = operations.map((operation) => {
    const parameter = (location, required) => {
      const type = `NonNullable<Ops[${JSON.stringify(operation.id)}]["parameters"][${JSON.stringify(location)}]>`;
      return { type, required };
    };
    const fields = [];
    if (operation.pathParams.length > 0) fields.push(`pathParams: ${parameter("path").type}`);
    if (operation.queryParams.length > 0) {
      const required = operation.queryParams.some((item) => item.required === true);
      fields.push(`query${required ? "" : "?"}: ${parameter("query").type}`);
    }
    if (operation.headerParams.length > 0) fields.push(`headers?: ${parameter("header").type}`);
    if (operation.bodyKind === "json") {
      // An operation whose body is optional in the specification (an action without parameters, where no body equals
      // `{}`) has `requestBody` unioned with undefined; strip it before taking the type.
      fields.push(
        `body${operation.bodyRequired ? "" : "?"}: NonNullable<Ops[${JSON.stringify(operation.id)}]["requestBody"]> extends { content: { "application/json": infer B } } ? B : never`,
      );
    }
    if (operation.bodyKind === "bytes") fields.push("body: Uint8Array | string; contentType?: string");

    const required = fields.some((field) => !/^\w+\?:/.test(field));
    const input = fields.length === 0 ? "" : `input: { ${fields.join("; ")} }${required ? "" : " = {}"}, `;
    const inputArg = fields.length === 0 ? "{}" : "input";

    let result = "void";
    if (operation.responseKind === "text") result = "string";
    if (operation.responseKind === "raw") result = "RawResponse";
    if (operation.responseKind === "json") {
      result = Object.keys(operation.responses)
        .filter((code) => code.startsWith("2"))
        .map((code) => `Ops[${JSON.stringify(operation.id)}]["responses"][${code}]["content"]["application/json"]`)
        .join(" | ");
    }

    const doc = [notLiveNote(operation), operation.description]
      .filter((line) => line !== "")
      .join("\n\n")
      .replaceAll("*/", "*\\/")
      .split("\n")
      .map((line) => `   * ${line}`.trimEnd())
      .join("\n");
    return [
      "  /**",
      doc,
      `   * \`${operation.method} ${operation.path}\``,
      "   */",
      `  ${camel(operation.id)}(${input}options?: RequestOptions): Promise<${result}> {`,
      `    return this.send(operationMeta.${operation.id}, ${inputArg}, options) as Promise<${result}>;`,
      "  }",
    ].join("\n");
  });

  const aliases = Object.keys(schemas).map(
    (name) => `export type ${friendly(name)} = components["schemas"][${JSON.stringify(name)}];`,
  );

  return `// Generated: do not edit. Regenerate with pnpm -C sdk codegen:developer
// spec sha256 ${digests.spec}
// overlay sha256 ${digests.overlay}
import type { RawResponse, RequestOptions, SendOperation } from "../http.js";
import type { components, operations as Ops } from "./schema.js";

export const operationMeta = {
${metaEntries.join("\n")}
} as const;

export type OperationId = keyof typeof operationMeta;

${aliases.join("\n")}

/** One request per operation of the specification. The resources call these; use \`mb.raw\` to go around them. */
export class DeveloperOperations {
  constructor(private readonly send: SendOperation) {}

${methods.join("\n\n")}
}
`;
}

// ---- Python --------------------------------------------------------------------------------

/** Writes a JSON literal as Python: `true`, `false` and `null` are `True`, `False` and `None`. */
function pyLiteral(value) {
  if (value === true) return "True";
  if (value === false) return "False";
  if (value === null) return "None";
  return JSON.stringify(value);
}

/** References resolve to names in the types module, except generated names such as `DevPageQuery.cursor`. */
function pyType(schema, qualifier = "") {
  if (schema === undefined || schema === null) return "Any";
  if (schema.$ref !== undefined) return `${qualifier}${friendly(tail(schema.$ref))}`;
  if (schema.allOf?.length === 1) return pyType(schema.allOf[0], qualifier);
  const union = schema.anyOf ?? schema.oneOf;
  if (union !== undefined) return [...new Set(union.map((item) => pyType(item, qualifier)))].join(" | ");
  if (schema.const !== undefined) return `Literal[${pyLiteral(schema.const)}]`;
  if (schema.enum !== undefined) return `Literal[${schema.enum.map(pyLiteral).join(", ")}]`;
  if (schema.contentMediaType !== undefined) return "bytes";
  switch (schema.type) {
    case "string":
      return "str";
    case "integer":
      return "int";
    case "number":
      return "float";
    case "boolean":
      return "bool";
    case "null":
      return "None";
    case "array":
      return `list[${pyType(schema.items, qualifier)}]`;
    case "object": {
      const page = schema.properties?.data;
      if (page?.type === "array" && schema.properties.next_cursor !== undefined) {
        return `${qualifier}Page[${pyType(page.items, qualifier)}]`;
      }
      const values = schema.unevaluatedProperties ?? schema.additionalProperties;
      return values === undefined || values === true ? "dict[str, Any]" : `dict[str, ${pyType(values, qualifier)}]`;
    }
    default:
      return "Any";
  }
}

const isIdentifier = (name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !PY_KEYWORDS.has(name);
const pyString = (text) => JSON.stringify(text);

function pyDocstring(text, indent) {
  if (text === "") return [];
  const body = text.replaceAll("\\", "\\\\").replaceAll('"""', "'''");
  return [`${indent}"""${body.split("\n").join(`\n${indent}`)}\n${indent}"""`];
}

function renderPyTypes(schemas, digests) {
  const blocks = [];
  for (const [name, schema] of Object.entries(schemas)) {
    const pyName = friendly(name);
    const isObject = schema.type === "object" && schema.properties !== undefined;
    if (!isObject) {
      // Only a reference to another TypedDict needs quotes; `Id | None` is evaluated at run time, and a string alias
      // does not support `|`.
      const alias = pyType(schema);
      const forward = /\b(?!Any\b|Literal\b)[A-Z]\w*/.test(alias.replace(/Literal\[[^\]]*\]/g, ""));
      blocks.push(`${pyName}: TypeAlias = ${forward ? pyString(alias) : alias}`);
      continue;
    }
    const required = new Set(schema.required ?? []);
    const fields = Object.entries(schema.properties).map(([field, value]) => {
      const type = pyType(value);
      return [field, required.has(field) ? `Required[${type}]` : `NotRequired[${type}]`];
    });
    if (fields.every(([field]) => isIdentifier(field))) {
      const lines = [`class ${pyName}(TypedDict):`, ...pyDocstring(schema.description ?? "", "    ")];
      for (const [field, type] of fields) lines.push(`    ${field}: ${type}`);
      if (fields.length === 0) lines.push("    pass");
      blocks.push(lines.join("\n"));
    } else {
      // `from` and `content-type` are not valid in class syntax.
      const body = fields.map(([field, type]) => `    ${pyString(field)}: ${pyString(type)},`).join("\n");
      blocks.push(`${pyName} = TypedDict(${pyString(pyName)}, {\n${body}\n})`);
    }
  }
  return `# Generated: do not edit. Regenerate with pnpm -C sdk codegen:developer
# spec sha256 ${digests.spec}
# overlay sha256 ${digests.overlay}
from __future__ import annotations

from typing import Any, Generic, Literal, NotRequired, Required, TypeAlias, TypedDict, TypeVar

T = TypeVar("T")


class Page(TypedDict, Generic[T]):
    data: Required[list[T]]
    next_cursor: NotRequired[str]


${blocks.join("\n\n\n")}
`;
}

function pyArgument(parameter) {
  const name = snake(parameter.name);
  return PY_KEYWORDS.has(name) ? `${name}_` : name;
}

function renderPyOperations(operations, digests) {
  const table = operations.map((operation) => {
    const meta = `{"id": ${pyString(operation.id)}, "method": ${pyString(operation.method)}, "path": ${pyString(operation.path)}, "stage": ${pyString(operation.stage)}, "idempotency_key": ${operation.idempotencyKey ? "True" : "False"}, "body_kind": ${pyString(operation.bodyKind)}, "response_kind": ${pyString(operation.responseKind)}}`;
    return `    ${pyString(operation.id)}: ${meta},`;
  });

  const methods = operations.map((operation) => {
    const required = [];
    const optional = [];
    const visible = operation.parameters.filter((parameter) => !HEADER_PARAMS_HIDDEN_FROM_PYTHON.has(parameter.name));
    for (const parameter of visible) {
      const type = pyType(parameter.schema, "types.");
      // The transport generates `Idempotency-Key` and keeps it across retries; even where the specification marks it
      // required (branch merge), the caller does not have to pass it.
      if (parameter.required === true && parameter.name !== "Idempotency-Key") required.push(`${pyArgument(parameter)}: ${type}`);
      else optional.push(`${pyArgument(parameter)}: ${type} | None = None`);
    }
    if (operation.bodyKind === "json") {
      const bodyType = pyType(operation.bodySchema, "types.");
      if (operation.bodyRequired) required.push(`body: ${bodyType}`);
      else optional.push(`body: ${bodyType} | None = None`);
    }
    if (operation.bodyKind === "bytes") {
      required.push("body: bytes");
      optional.push("content_type: str | None = None");
    }
    const signature = ["self", "*", ...required, ...optional, "options: RequestOptions | None = None"].join(", ");

    let result = "None";
    if (operation.responseKind === "text") result = "str";
    if (operation.responseKind === "raw") result = "RawResponse";
    if (operation.responseKind === "json") {
      const types = Object.entries(operation.responses)
        .filter(([code]) => code.startsWith("2"))
        .map(([, response]) => pyType(response.content["application/json"].schema, "types."));
      result = [...new Set(types)].join(" | ");
    }

    const mapping = (parameters) =>
      `{${parameters
        .filter((parameter) => !HEADER_PARAMS_HIDDEN_FROM_PYTHON.has(parameter.name))
        .map((parameter) => `${pyString(parameter.name)}: ${pyArgument(parameter)}`)
        .join(", ")}}`;
    const arguments_ = [
      `OPERATIONS[${pyString(operation.id)}]`,
      `path_params=${mapping(operation.pathParams)}`,
      `query=${mapping(operation.queryParams)}`,
      `headers=${mapping(operation.headerParams)}`,
    ];
    if (operation.bodyKind !== "none") arguments_.push("body=body");
    if (operation.bodyKind === "bytes") arguments_.push("content_type=content_type");
    arguments_.push("options=options");

    const doc = [notLiveNote(operation), operation.description, `\`${operation.method} ${operation.path}\``]
      .filter((line) => line !== "")
      .join("\n\n");
    return [
      `    def ${snake(operation.id)}(${signature}) -> ${result}:`,
      ...pyDocstring(doc, "        "),
      `        return self._send(${arguments_.join(", ")})`,
    ].join("\n");
  });

  return `# Generated: do not edit. Regenerate with pnpm -C sdk codegen:developer
# spec sha256 ${digests.spec}
# overlay sha256 ${digests.overlay}
from __future__ import annotations

from typing import Any, Callable, Literal

from .._http import RawResponse, RequestOptions
from . import types

OPERATIONS: dict[str, dict[str, Any]] = {
${table.join("\n")}
}


class DeveloperOperations:
    """One request per operation of the specification. The resources call these; use \`mb.raw\` to go around them."""

    def __init__(self, send: Callable[..., Any]) -> None:
        self._send = send

${methods.join("\n\n")}
`;
}

/**
 * TypeSpec writes `Record<T>` as OpenAPI 3.1 `unevaluatedProperties`, and openapi-typescript only understands
 * `additionalProperties`. Without the rewrite a field such as `metadata` is generated as `Record<string, never>` and
 * accepts no key. Only the copy handed to the generator is changed.
 */
function withAdditionalProperties(node) {
  if (Array.isArray(node)) return node.map(withAdditionalProperties);
  if (node === null || typeof node !== "object") return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    const name = key === "unevaluatedProperties" && node.additionalProperties === undefined ? "additionalProperties" : key;
    out[name] = withAdditionalProperties(value);
  }
  return out;
}

function renderSchemaTs(spec, digests, workDir) {
  const mergedPath = join(workDir, "merged-openapi.yaml");
  const outputPath = join(workDir, "schema.ts");
  writeFileSync(mergedPath, stringifyYaml(withAdditionalProperties(spec)));
  const manifest = JSON.parse(readFileSync(generatorManifestPath, "utf8"));
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin["openapi-typescript"];
  execFileSync(
    process.execPath,
    [join(dirname(generatorManifestPath), bin), mergedPath, "-o", outputPath, "--default-non-nullable", "false"],
    { cwd: packageDir, stdio: ["ignore", "pipe", "pipe"] },
  );
  const header = `// Generated: do not edit. Regenerate with pnpm -C sdk codegen:developer\n// spec sha256 ${digests.spec}\n// overlay sha256 ${digests.overlay}\n`;
  return header + readFileSync(outputPath, "utf8");
}

function renderAll(workDir) {
  const specText = readFileSync(specPath, "utf8");
  const overlayText = readFileSync(overlayPath, "utf8");
  const digests = { spec: sha256(specText), overlay: sha256(overlayText) };
  const spec = parseYaml(specText);
  const superseded = mergeOverlay(spec, parseYaml(overlayText));
  dropNonSdkSurfaces(spec);
  const operations = normalizeOperations(spec);
  return {
    superseded,
    operations,
    files: [
      [join(tsDir, "schema.ts"), renderSchemaTs(spec, digests, workDir)],
      [join(tsDir, "operations.ts"), renderTsOperations(operations, spec.components.schemas, digests)],
      [join(pyDir, "__init__.py"), ""],
      [join(pyDir, "types.py"), renderPyTypes(spec.components.schemas, digests)],
      [join(pyDir, "operations.py"), renderPyOperations(operations, digests)],
    ],
  };
}

function main(mode) {
  if (mode !== "--write" && mode !== "--check") {
    throw new Error(`usage: node scripts/developer-codegen.mjs --write | --check (got ${mode ?? "no argument"})`);
  }
  const workDir = mkdtempSync(join(tmpdir(), "mirabase-developer-codegen-"));
  try {
    const { files, operations, superseded } = renderAll(workDir);
    for (const item of superseded) {
      process.stdout.write(`the specification now declares ${item}; its overlay entry is superseded and can be deleted\n`);
    }
    const stale = [];
    for (const [path, content] of files) {
      const rel = relative(repoDir, path);
      if (mode === "--write") {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
        process.stdout.write(`output  ${rel}  sha256=${sha256(content)}\n`);
        continue;
      }
      let committed = "";
      try {
        committed = readFileSync(path, "utf8");
      } catch {
        // A missing file counts as stale; the fix is reported once below.
      }
      if (committed !== content) stale.push(rel);
    }
    if (stale.length > 0) {
      throw new Error(`generated files are out of date with the specification:\n  ${stale.join("\n  ")}\nFix: pnpm -C sdk codegen:developer; do not edit them by hand.`);
    }
    const planned = operations.filter((operation) => operation.stage === "planned").length;
    process.stdout.write(`developer codegen OK — ${operations.length} operations, ${planned} planned\n`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

try {
  main(process.argv[2]);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
