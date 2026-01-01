import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const ts = require('typescript');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const inside = (parent, child) => {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

function sources(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (['node_modules', 'dist', '.git'].includes(entry.name)) return [];
    const path = resolve(dir, entry.name);
    return entry.isDirectory() ? sources(path) : /\.[cm]?[jt]sx?$/.test(path) ? [path] : [];
  });
}

export function imports(text, path) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found = [];
  function add(node, value) {
    found.push({ value, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
  }
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      add(node, node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node, node.moduleReference.expression?.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node, node.argument.literal.text);
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const value = node.arguments[0];
      add(node, value && (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) ? value.text : undefined);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

const TEST_FILE = /(?:\.test\.|\.spec\.|[\\/]testing[\\/]|-fixture\.|-test-support\.)/;

/**
 * View of one module's internal feature directories (`<sourceRoot>/<feature>/`;
 * files directly under the root count as `(root)`). A non-strict module such as the engine
 * can opt into a reverse-edge budget without enforcing all internal layering:
 * - `cycles`: groups of features that import each other (strongly connected components);
 * - `reverse`: an inner feature importing one of the declared `outer` (delivery/composition)
 *   features, with the first import site as evidence;
 * - `edges`: every feature-to-feature edge, with the first import site.
 * `compositionFiles` names files directly under the source root that wire the process together (entry points, app
 * shells); they form the outer pseudo-feature `(composition)`, so their imports are not reverse edges.
 * `rootGroups` maps a pseudo-feature name to other files directly under the root (for example `(engine)` for the
 * engine's dependency container), so that they are not lumped together with the shared types in `(root)`.
 */
export function featureDependencyReport(moduleDir, { sourceRoot = 'src', outer = [], compositionFiles = [], rootGroups = {} } = {}) {
  const base = resolve(moduleDir, sourceRoot);
  const groupOf = new Map(Object.entries(rootGroups).flatMap(([group, files]) => files.map(file => [file, group])));
  // An import names the emitted file (`../app.js`); the file under the root is `app.ts`.
  const sourceName = name => name.replace(/\.([cm]?)js$/, '.$1ts');
  const featureOf = path => {
    const parts = relative(base, path).split(sep);
    if (parts.length === 1) {
      const name = sourceName(parts[0]);
      if (compositionFiles.includes(name)) return '(composition)';
      return groupOf.get(name) ?? '(root)';
    }
    return parts[0];
  };
  const edges = new Map();
  const features = new Set();
  for (const path of sources(base)) {
    if (TEST_FILE.test(path)) continue;
    const from = featureOf(path);
    features.add(from);
    for (const imported of imports(readFileSync(path, 'utf8'), path)) {
      if (!imported.value?.startsWith('.')) continue;
      const target = resolve(dirname(path), imported.value);
      if (!inside(base, target)) continue;
      const to = featureOf(target);
      if (from === to) continue;
      if (!edges.has(from)) edges.set(from, new Map());
      if (!edges.get(from).has(to)) edges.get(from).set(to, `${relative(moduleDir, path)}:${imported.line}`);
    }
  }
  // Tarjan's strongly connected components over the feature graph.
  const order = new Map();
  const low = new Map();
  const stack = [];
  const cycles = [];
  const connect = feature => {
    order.set(feature, order.size);
    low.set(feature, order.get(feature));
    stack.push(feature);
    for (const next of edges.get(feature)?.keys() ?? []) {
      if (!order.has(next)) {
        connect(next);
        low.set(feature, Math.min(low.get(feature), low.get(next)));
      } else if (stack.includes(next)) {
        low.set(feature, Math.min(low.get(feature), order.get(next)));
      }
    }
    if (low.get(feature) !== order.get(feature)) return;
    const component = [];
    let member;
    do { member = stack.pop(); component.push(member); } while (member !== feature);
    if (component.length > 1) cycles.push(component.sort());
  };
  for (const feature of [...edges.keys()].sort()) if (!order.has(feature)) connect(feature);
  const outerSet = new Set([...outer, ...(compositionFiles.length > 0 ? ['(composition)'] : [])]);
  const reverse = [...edges].flatMap(([from, targets]) => outerSet.has(from) ? [] :
    [...targets].filter(([to]) => outerSet.has(to)).map(([to, at]) => ({ from, to, at })))
    .sort((a, b) => `${a.from}>${a.to}`.localeCompare(`${b.from}>${b.to}`));
  const edgeList = [...edges].flatMap(([from, targets]) => [...targets].map(([to, at]) => ({ from, to, at })))
    .sort((a, b) => `${a.from}>${a.to}`.localeCompare(`${b.from}>${b.to}`));
  return { cycles: cycles.sort((a, b) => a[0].localeCompare(b[0])), reverse, edges: edgeList, features: [...features].sort() };
}

export const edgeKey = edge => `${edge.from} -> ${edge.to}`;

/**
 * Layer view of a feature report. `layers` lists the module's features from the innermost layer (shared types) to the
 * outermost (composition); a feature may import its own layer and the layers inside it. An import of an outer layer is
 * an upward edge. Upward edges that already exist are listed in the baseline file (`upwardEdges`); the gate fails on
 * one that is not listed, so the list can only shrink:
 * - `unassigned`: features with source files that no layer lists (every new directory must be placed);
 * - `duplicates`: features listed in more than one layer;
 * - `upward`: every upward edge, with both layers and the first import site;
 * - `added`: upward edges missing from the baseline; `stale`: baseline entries that are no longer upward edges.
 * Features a layer lists but the tree does not have are ignored, so one declaration can describe a build that leaves
 * some directories out.
 */
export function layerReport(report, layers, baseline = []) {
  const layerOf = new Map();
  const duplicates = [];
  layers.forEach((layer, index) => {
    for (const feature of layer.features) {
      if (layerOf.has(feature)) duplicates.push(feature);
      else layerOf.set(feature, index);
    }
  });
  const unassigned = report.features.filter(feature => !layerOf.has(feature));
  const upward = report.edges
    .filter(edge => layerOf.has(edge.from) && layerOf.has(edge.to) && layerOf.get(edge.to) > layerOf.get(edge.from))
    .map(edge => ({ ...edge, fromLayer: layers[layerOf.get(edge.from)].name, toLayer: layers[layerOf.get(edge.to)].name }));
  const current = new Set(upward.map(edgeKey));
  const allowed = new Set(baseline);
  return {
    unassigned, duplicates: [...new Set(duplicates)].sort(), upward,
    added: upward.filter(edge => !allowed.has(edgeKey(edge))),
    stale: [...allowed].filter(key => !current.has(key)).sort(),
  };
}

function readBaseline(repoRoot, path) {
  const file = resolve(repoRoot, path);
  if (!existsSync(file)) return undefined;
  const value = readJson(file);
  return Array.isArray(value?.edges) && value.edges.every(edge => typeof edge === 'string') ? value.edges : undefined;
}

function checkLayers(repoRoot, module, name, errors) {
  const { layers, upwardEdges, staleUpwardEdges = 'error' } = module.featureReport;
  if (!Array.isArray(layers) || layers.length === 0 || !layers.every(layer => typeof layer?.name === 'string' && Array.isArray(layer.features))) {
    errors.push(`${name}: layers must be a non-empty list of { name, features }`);
    return;
  }
  const baseline = upwardEdges === undefined ? [] : readBaseline(repoRoot, upwardEdges);
  if (baseline === undefined) {
    errors.push(`${name}: upwardEdges must name a JSON file with an "edges" list of strings: ${upwardEdges}`);
    return;
  }
  const report = layerReport(featureDependencyReport(module.dir, module.featureReport), layers, baseline);
  for (const feature of report.unassigned) {
    errors.push(`${name}: feature ${feature} is not in any layer; add it to featureReport.layers in architecture.modules.json`);
  }
  for (const feature of report.duplicates) errors.push(`${name}: feature ${feature} is in more than one layer`);
  for (const edge of report.added) {
    errors.push(`${name}: new upward dependency ${edgeKey(edge)} (${edge.fromLayer} -> ${edge.toLayer}) at ${edge.at}: ` +
      'an inner layer must not import an outer one; move the shared code inward or pass it in (docs/architecture.md, "Layers")');
  }
  if (staleUpwardEdges === 'error') {
    for (const key of report.stale) errors.push(`${name}: ${key} is no longer an upward dependency; remove it from ${upwardEdges}`);
  }
}

export function checkModules(repoRoot, configuration) {
  const errors = [];
  const modules = configuration.modules.map(module => ({ ...module,
    dir: resolve(repoRoot, module.path), manifest: readJson(resolve(repoRoot, module.path, 'package.json')),
  }));
  const byName = new Map(modules.map(module => [module.manifest.name, module]));
  if (byName.size !== modules.length) errors.push('duplicate module name');
  for (const directory of configuration.packageDirectories) {
    const path = resolve(repoRoot, directory);
    if (!existsSync(path)) continue;
    for (const entry of readdirSync(path)) {
      const dir = resolve(path, entry);
      const standalone = configuration.standalonePackages?.includes(`${directory}/${entry}`) === true;
      if (!standalone && existsSync(resolve(dir, 'package.json')) && !modules.some(module => module.dir === dir)) {
        errors.push(`undeclared module: ${relative(repoRoot, dir)}`);
      }
    }
  }
  for (const module of modules) {
    const name = module.manifest.name;
    if (module.featureReport && Object.hasOwn(module.featureReport, 'allowedReverseEdges')) {
      const limit = module.featureReport.allowedReverseEdges;
      if (!Number.isInteger(limit) || limit < 0) {
        errors.push(`${name}: allowedReverseEdges must be a non-negative integer`);
      } else {
        const report = featureDependencyReport(module.dir, module.featureReport);
        if (report.reverse.length > limit) {
          errors.push(`${name}: reverse dependency budget exceeded: ${report.reverse.length} > ${limit}`);
        }
      }
    }
    if (module.featureReport && Object.hasOwn(module.featureReport, 'layers')) checkLayers(repoRoot, module, name, errors);
    const dependencies = module.manifest.dependencies ?? {};
    const expected = [...module.allowedWorkspaceDependencies].sort();
    const actual = Object.keys(dependencies).filter(dep => byName.has(dep)).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) errors.push(`${name}: workspace dependency declaration drift`);
    for (const dep of actual) {
      if (dependencies[dep] !== 'workspace:*') errors.push(`${name}: ${dep} must use workspace:*`);
    }
    const exported = Object.keys(module.manifest.exports ?? {}).sort();
    if (JSON.stringify(exported) !== JSON.stringify([...module.exports].sort())) errors.push(`${name}: public exports drift`);
    if (module.strict && !existsSync(resolve(module.dir, 'README.md'))) errors.push(`${name}: missing README.md`);
    for (const path of sources(resolve(module.dir, 'src'))) {
      const testFile = TEST_FILE.test(path);
      for (const imported of imports(readFileSync(path, 'utf8'), path)) {
        const specifier = imported.value;
        const report = message => errors.push(`${relative(repoRoot, path)}:${imported.line}: ${message}`);
        if (!specifier) {
          if (module.strict && !testFile) report('non-literal module loading is not allowed in a core package');
          continue;
        }
        if (specifier.startsWith('.')) {
          const target = resolve(dirname(path), specifier);
          if (!inside(module.dir, target)) report(`relative import crosses module boundary: ${specifier}`);
          if (module.strict && /[\\/](domain|application|ports)[\\/]/.test(path) &&
              /[\\/](adapters|routes)[\\/]/.test(target)) report('core depends on an outer layer');
          if (module.strict && /[\\/](domain|ports)[\\/]/.test(path) &&
              /[\\/]application[\\/]/.test(target)) report('inner layer depends on application');
          continue;
        }
        const dependency = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
        const target = byName.get(dependency);
        if (target) {
          if (module.strict && !target.strict && dependency !== name) report(`core package depends on an outer module: ${dependency}`);
          const subpath = specifier === dependency ? '.' : `.${specifier.slice(dependency.length)}`;
          if (!target.exports.includes(subpath)) report(`private module import: ${specifier}`);
          if (dependency !== name && !Object.hasOwn(dependencies, dependency)) report(`undeclared workspace dependency: ${dependency}`);
        } else if (module.strict && !testFile) {
          const nodeAdapter = isBuiltin(specifier) && /[\\/](adapters)[\\/]/.test(path);
          if (!nodeAdapter && !Object.hasOwn(dependencies, dependency)) report(`undeclared runtime dependency: ${dependency}`);
          if (/[\\/](domain|application|ports)[\\/]/.test(path)) report(`external dependency in core: ${specifier}`);
        }
      }
    }
  }
  const done = new Set();
  function visit(name, trail) {
    if (trail.includes(name)) { errors.push(`dependency cycle: ${[...trail, name].join(' -> ')}`); return; }
    if (done.has(name)) return;
    const module = byName.get(name);
    if (!module) { errors.push(`unknown workspace dependency: ${name}`); return; }
    for (const dep of module.allowedWorkspaceDependencies) visit(dep, [...trail, name]);
    done.add(name);
  }
  for (const name of byName.keys()) visit(name, []);
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const configuration = readJson(resolve(root, 'architecture.modules.json'));
  if (process.argv.includes('--update-upward-edges')) {
    // Rewrites each baseline to the upward edges the tree has now. Review the diff: an added line is a new upward
    // dependency, which the gate exists to stop.
    for (const module of configuration.modules.filter(candidate => candidate.featureReport?.upwardEdges)) {
      const report = layerReport(featureDependencyReport(resolve(root, module.path), module.featureReport), module.featureReport.layers);
      const file = resolve(root, module.featureReport.upwardEdges);
      const previous = existsSync(file) ? readJson(file) : {};
      writeFileSync(file, `${JSON.stringify({ ...previous, edges: [...new Set(report.upward.map(edgeKey))].sort() }, null, 2)}\n`);
      console.log(`${relative(root, file)}: ${report.upward.length} upward edge(s)`);
    }
  }
  const errors = checkModules(root, configuration);
  // Cycles remain report-only; the configured reverse-edge budget and the layer baseline affect the exit code.
  for (const module of configuration.modules.filter(candidate => candidate.featureReport)) {
    const report = featureDependencyReport(resolve(root, module.path), module.featureReport);
    const limit = module.featureReport.allowedReverseEdges;
    const mode = limit === undefined ? 'report-only' : `reverse-edge budget ${limit}`;
    console.log(`[${mode}] ${module.path}: ${report.features.length} feature(s), ${report.edges.length} feature edge(s), ` +
      `${report.cycles.length} feature cycle group(s), ${report.reverse.length} reverse dependency edge(s)`);
    for (const cycle of report.cycles) console.log(`  cycle (${cycle.length}): ${cycle.join(' <-> ')}`);
    for (const edge of report.reverse) console.log(`  reverse: ${edge.from} -> ${edge.to} (${edge.at})`);
    if (Array.isArray(module.featureReport.layers)) {
      const layers = layerReport(report, module.featureReport.layers);
      const pairs = new Map();
      for (const edge of layers.upward) pairs.set(`${edge.fromLayer} -> ${edge.toLayer}`, (pairs.get(`${edge.fromLayer} -> ${edge.toLayer}`) ?? 0) + 1);
      console.log(`  layers (${module.featureReport.layers.map(layer => layer.name).join(' < ')}): ` +
        `${layers.upward.length} upward edge(s), each listed in ${module.featureReport.upwardEdges ?? '(no baseline)'}`);
      for (const [pair, count] of [...pairs].sort()) console.log(`    ${pair}: ${count}`);
    }
  }
  if (errors.length) { console.error(errors.join('\n')); process.exitCode = 1; }
  else console.log('Module boundaries OK');
}
