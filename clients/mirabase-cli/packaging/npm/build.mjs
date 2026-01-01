#!/usr/bin/env node
// Builds the npm distribution of the mirabase CLI: one root package `@mirabase/cli` (a launcher, bin `mirabase`) and
// one package per platform carrying the native binary, the esbuild/Biome layout. Local only: it packs tarballs and
// uploads nothing. Publishing is the owner's step (packaging/README.md, "npm").
//
//   node packaging/npm/build.mjs [--version 0.11.0] [--out packaging/npm/dist] [--from-dist <goreleaser dist/>]
//                                [--only <os-arch,...>] [--strict]
//
// The version is DEFAULT_VERSION below unless --version is given; it is the only place to change it. Binaries are
// cross-compiled here with `go build` (CGO_ENABLED=0, -trimpath, -buildvcs=false, -s -w, -X main.version), the same
// flags as .goreleaser.yaml, or taken from a goreleaser `dist/` with --from-dist so the npm and archive binaries are
// the same bytes. npm pack fixes file times, so the same source and toolchain give the same tarballs.
//
// Checks before it reports success: each tarball holds only the files listed in FILES (no Go sources, maps or
// tests), the binary prints `mirabase <version>` when it can run on this machine, and the binary is scanned for
// local paths of the build machine. The Go module path (go.mod) is embedded in every binary; while it is not under a
// public prefix (PUBLIC_MODULE_PREFIXES), --strict fails and the default only warns: change go.mod before any public
// release.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_VERSION = "0.11.0";
export const PLATFORMS = [
  { os: "darwin", arch: "arm64", goos: "darwin", goarch: "arm64" },
  { os: "darwin", arch: "x64", goos: "darwin", goarch: "amd64" },
  { os: "linux", arch: "arm64", goos: "linux", goarch: "arm64" },
  { os: "linux", arch: "x64", goos: "linux", goarch: "amd64" },
];
// The open repository (github.com/mirabase/mirabase). npm provenance needs `repository.url` to match the
// repository that runs the publishing workflow.
const REPOSITORY = { type: "git", url: "git+https://github.com/mirabase/mirabase.git", directory: "clients/mirabase-cli" };
// Module paths that may appear in a public binary. Anything else is a private host and must not ship.
const PUBLIC_MODULE_PREFIXES = ["github.com/mirabase/", "mirabase.io/"];

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(here, "../..");
const NOTICES = ["LICENSE", "NOTICE", "THIRD_PARTY_LICENSES"];

function parseArgs(argv) {
  const args = { version: DEFAULT_VERSION, out: join(here, "dist"), fromDist: undefined, only: undefined, strict: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--strict") args.strict = true;
    else if (flag === "--version") args.version = argv[++index];
    else if (flag === "--out") args.out = resolve(argv[++index]);
    else if (flag === "--from-dist") args.fromDist = resolve(argv[++index]);
    else if (flag === "--only") args.only = argv[++index].split(",");
    else throw new Error(`unknown argument ${flag}`);
  }
  // npm semver, the same shape the SDK packages accept: X.Y.Z or X.Y.Z-rc.N.
  if (!/^\d+\.\d+\.\d+(-rc\.\d+)?$/u.test(args.version ?? "")) throw new Error(`bad --version ${args.version}`);
  return args;
}

const packageName = (platform) => `@mirabase/cli-${platform.os}-${platform.arch}`;

const common = (version) => ({
  version,
  license: "Apache-2.0",
  author: "Mirabase",
  homepage: "https://mirabase.io/developers",
  repository: REPOSITORY,
  // Provenance is added by `npm publish --provenance` in CI (.github/workflows/release.yml, job cli-npm), not here: a local publish with
  // `provenance: true` fails outside a supported CI.
  publishConfig: { access: "public" },
});

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function goBinary(platform, version, target) {
  execFileSync(
    "go",
    ["build", "-trimpath", "-buildvcs=false", "-ldflags", `-s -w -X main.version=${version}`, "-o", target, "./cmd/mirabase"],
    {
      cwd: cliRoot,
      stdio: "inherit",
      env: { ...process.env, CGO_ENABLED: "0", GOOS: platform.goos, GOARCH: platform.goarch, GOFLAGS: "-mod=readonly" },
    },
  );
}

/** goreleaser v2 writes dist/<build id>_<goos>_<goarch>[_<variant>]/mirabase. */
function fromGoreleaser(dist, platform) {
  const prefix = `mirabase_${platform.goos}_${platform.goarch}`;
  const directory = readdirSync(dist).find((name) => name === prefix || name.startsWith(`${prefix}_`));
  if (directory === undefined) throw new Error(`${dist} has no build for ${platform.goos}/${platform.goarch}`);
  return join(dist, directory, "mirabase");
}

function pack(directory, out) {
  const [result] = JSON.parse(
    execFileSync("npm", ["pack", "--json", "--pack-destination", out], { cwd: directory, encoding: "utf8" }),
  );
  return result;
}

function checkFiles(result, allowed) {
  const shipped = result.files.map((file) => file.path).sort();
  const unexpected = shipped.filter((path) => !allowed.includes(path));
  const missing = allowed.filter((path) => !shipped.includes(path));
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(`${result.name}: unexpected [${unexpected.join(", ")}], missing [${missing.join(", ")}]`);
  }
}

function modulePath() {
  const line = readFileSync(join(cliRoot, "go.mod"), "utf8").match(/^module\s+(\S+)/mu);
  if (line === null) throw new Error("go.mod has no module line");
  return line[1];
}

function scanBinary(path, strict) {
  const text = readFileSync(path).toString("latin1");
  const local = ["/Users/", "/home/", "\\Users\\"].filter((needle) => text.includes(needle));
  if (local.length > 0) throw new Error(`${path} contains build-machine paths (${local.join(", ")}): build with -trimpath`);
  const module = modulePath();
  if (text.includes(module) && !PUBLIC_MODULE_PREFIXES.some((prefix) => module.startsWith(prefix))) {
    const message = `the binaries embed the Go module path ${module} (go.mod), which is not public; change it before a public release`;
    if (strict) throw new Error(message);
    return message;
  }
  return undefined;
}

export function build(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const platforms = args.only === undefined ? PLATFORMS : PLATFORMS.filter((p) => args.only.includes(`${p.os}-${p.arch}`));
  if (platforms.length === 0) throw new Error(`--only matched no platform`);
  for (const file of NOTICES) if (!existsSync(join(cliRoot, file))) throw new Error(`missing ${file}`);

  rmSync(args.out, { recursive: true, force: true });
  const stage = join(args.out, "stage");
  mkdirSync(stage, { recursive: true });
  const results = [];
  const warnings = new Set();
  const host = `${process.platform}-${process.arch}`;

  for (const platform of platforms) {
    const name = packageName(platform);
    const directory = join(stage, `cli-${platform.os}-${platform.arch}`);
    mkdirSync(join(directory, "bin"), { recursive: true });
    const binary = join(directory, "bin", "mirabase");
    if (args.fromDist === undefined) goBinary(platform, args.version, binary);
    else copyFileSync(fromGoreleaser(args.fromDist, platform), binary);
    chmodSync(binary, 0o755);
    const warning = scanBinary(binary, args.strict);
    if (warning !== undefined) warnings.add(warning);
    if (`${platform.os}-${platform.arch}` === host) {
      const printed = execFileSync(binary, ["version"], { encoding: "utf8" }).trim();
      if (printed !== `mirabase ${args.version}`) throw new Error(`${binary} printed "${printed}"`);
    }
    for (const file of NOTICES) copyFileSync(join(cliRoot, file), join(directory, file));
    writeJson(join(directory, "package.json"), {
      name,
      ...common(args.version),
      description: `The mirabase CLI binary for ${platform.os} ${platform.arch}. Install @mirabase/cli instead.`,
      os: [platform.os],
      cpu: [platform.arch],
      files: ["bin/mirabase", ...NOTICES],
      preferUnplugged: true,
    });
    const result = pack(directory, args.out);
    checkFiles(result, ["bin/mirabase", ...NOTICES, "package.json"].sort());
    results.push(result);
  }

  const root = join(stage, "cli");
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync(join(here, "root/bin/mirabase.js"), join(root, "bin/mirabase.js"));
  chmodSync(join(root, "bin/mirabase.js"), 0o755);
  copyFileSync(join(here, "root/README.md"), join(root, "README.md"));
  for (const file of ["LICENSE", "NOTICE"]) copyFileSync(join(cliRoot, file), join(root, file));
  writeJson(join(root, "package.json"), {
    name: "@mirabase/cli",
    ...common(args.version),
    description: "The mirabase command line: mount, sync, branch and save git repositories in Mirabase Spaces",
    keywords: ["mirabase", "cli", "ai-agents", "agent-memory", "agent", "memory", "knowledge", "files", "sync", "fuse"],
    bin: { mirabase: "bin/mirabase.js" },
    files: ["bin/mirabase.js", "README.md", "LICENSE", "NOTICE"],
    engines: { node: ">=18" },
    os: ["darwin", "linux"],
    // Every platform, always: npm picks the one that matches `os` and `cpu` and skips the rest.
    optionalDependencies: Object.fromEntries(PLATFORMS.map((platform) => [packageName(platform), args.version])),
  });
  const rootResult = pack(root, args.out);
  checkFiles(rootResult, ["LICENSE", "NOTICE", "README.md", "bin/mirabase.js", "package.json"]);
  results.push(rootResult);

  rmSync(stage, { recursive: true });
  writeFileSync(
    join(args.out, "SHA256SUMS"),
    results
      .map((result) => {
        const digest = execFileSync("shasum", ["-a", "256", join(args.out, result.filename)], { encoding: "utf8" });
        return `${digest.split(" ")[0]}  ${result.filename}\n`;
      })
      .join(""),
  );
  for (const warning of warnings) console.warn(`warning: ${warning}`);
  for (const result of results) {
    console.log(`${join(args.out, result.filename)}  ${result.size} bytes packed, ${result.unpackedSize} unpacked`);
  }
  return { out: args.out, version: args.version, results };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) build();
