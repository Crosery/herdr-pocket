/**
 * Static source coupling, not runtime load order: type imports and literal lazy
 * imports also couple modules. One unit of debt = one distinct directed edge.
 * Never use the number of files/imports as a denominator: adding unrelated code
 * must not improve a score. Compare integer debt before rounding for display.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix } from "node:path";
import { REPO_ROOT } from "../lib.mjs";

const workspaceRequire = createRequire(new URL("../../../packages/protocol/package.json", import.meta.url));
const SKIP = new Set(["test", "tests", "__tests__", "dist", "build", "target", "node_modules", "_template"]);
const MODULE = /\.[cm]?[jt]sx?$/i;
const NON_PRODUCTION = /\.(?:test|spec|d)\.[cm]?[jt]sx?$/i;
const ASSET = /\.(?:css|json|svg|png|jpe?g|webp|gif|woff2?|otf|ttf|mp[34]|webm|wasm|html|md|txt)$/i;
const CLIENT_LIB = /^apps\/(desktop|mobile)\/src\/lib\//;
const CLIENT_UI = /^apps\/(desktop|mobile)\/src\/(?:(?:components|views|app|mobile|shell)\/|(?:App|main)\.)/;

function owner(file) {
  return file.startsWith("plugins/") ? "plugins" : file.split("/").slice(0, 2).join("/");
}

function matchesAlias(name, pattern) {
  const [prefix, suffix] = pattern.split("*");
  return suffix === undefined ? name === pattern : name.startsWith(prefix) && name.endsWith(suffix);
}

function sourceFiles(rootDir) {
  const paths = [];
  function visit(dir) {
    for (const child of readdirSync(join(rootDir, dir), { withFileTypes: true })) {
      const file = posix.join(dir, child.name);
      if (child.isDirectory() && !SKIP.has(child.name)) visit(file);
      if (child.isFile() && MODULE.test(file) && !NON_PRODUCTION.test(file)) paths.push(file);
    }
  }
  for (const group of ["apps", "packages"]) {
    if (!existsSync(join(rootDir, group))) continue;
    for (const pkg of readdirSync(join(rootDir, group), { withFileTypes: true })) {
      if (!pkg.isDirectory() || SKIP.has(pkg.name)) continue;
      // In addition to src/, Expo's native bridge is a source module.
      for (const sub of ["src", "modules"]) {
        const dir = posix.join(group, pkg.name, sub);
        if (existsSync(join(rootDir, dir))) visit(dir);
      }
    }
  }
  if (existsSync(join(rootDir, "plugins"))) visit("plugins");
  return new Set(paths.sort());
}

/** Resolve against ONLY the measured source tree, never hoisted dependencies or build outputs. */
function sourceResolver(ts, rootDir, files) {
  const paths = Object.create(null);
  const options = new Map();
  const entries = new Set(["plugins/registry.ts", "plugins/sdkRegistry.ts"]);
  const host = { fileExists: (name) => files.has(name), readFile: () => undefined };
  const compiler = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, baseUrl: "." };
  function resolve(specifier, from, config = compiler) {
    return ts.resolveModuleName(specifier, from, config, host).resolvedModule?.resolvedFileName;
  }
  const owners = new Set([...files].map(owner));
  for (const pkg of owners) {
    const manifest = join(rootDir, pkg, "package.json");
    const meta = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : {};
    const name = meta.name ?? `@herdr-pocket/${posix.basename(pkg)}`;
    // Keep unexported deep imports visible in the graph, then charge them below.
    paths[`${name}/*`] = [`${pkg}/*`, `${pkg}/src/*`];
    const exports = typeof meta.exports === "string" ? { ".": meta.exports }
      : meta.exports ?? { ".": meta.main ?? "src/index" };
    for (const [key, target] of Object.entries(exports)) {
      if (typeof target !== "string" || !key.startsWith(".") || key.includes("*")) {
        throw new Error(`Unsupported source exports: ${pkg}/package.json (${key})`);
      }
      const publicPath = posix.join(pkg, target);
      paths[name + key.slice(1)] = [publicPath];
      const entry = resolve(`./${publicPath}`, "index.ts");
      if (entry) entries.add(entry);
    }
  }
  for (const pkg of owners) {
    const tsconfig = join(rootDir, pkg, "tsconfig.json");
    const aliases = { ...paths };
    if (existsSync(tsconfig)) {
      const parsed = ts.readConfigFile(tsconfig, (file) => readFileSync(file, "utf8"));
      if (parsed.error) throw new Error(`${pkg}/tsconfig.json: TS${parsed.error.code}`);
      const settings = parsed.config.compilerOptions ?? {};
      for (const [pattern, targets] of Object.entries(settings.paths ?? {})) {
        aliases[pattern] = targets.map((path) => posix.join(pkg, settings.baseUrl ?? ".", path));
      }
    }
    options.set(pkg, { ...compiler, paths: aliases });
  }
  function localModule(specifier, from) {
    const config = options.get(owner(from));
    // Keep leading '#' package aliases; strip bundler query suffixes.
    const name = specifier.split("?")[0];
    if (ASSET.test(name)) return null;
    const local = name.startsWith(".") || name.startsWith("@herdr-pocket/") ||
      Object.keys(config.paths).some((pattern) => matchesAlias(name, pattern));
    if (!local) return null; // npm packages and node built-ins aren't project vertices.
    return resolve(name, from, config);
  }
  return { entries, localModule };
}

function literalModule(ts, node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === "require"))) return node.arguments[0];
}

/** Tarjan SCCs: an edge participates in a cycle iff both ends belong to the same SCC (including self-loops). */
function componentRoots(graph) {
  const index = new Map(), low = new Map(), root = new Map();
  const stack = [], active = new Set();
  function visit(file) {
    index.set(file, index.size);
    low.set(file, index.get(file));
    stack.push(file);
    active.add(file);
    for (const to of graph.get(file)) {
      if (!index.has(to)) {
        visit(to);
        low.set(file, Math.min(low.get(file), low.get(to)));
      } else if (active.has(to)) {
        low.set(file, Math.min(low.get(file), index.get(to)));
      }
    }
    if (low.get(file) !== index.get(file)) return;
    let member;
    do {
      member = stack.pop();
      active.delete(member);
      root.set(member, file);
    } while (member !== file);
  }
  for (const file of graph.keys()) if (!index.has(file)) visit(file);
  return root;
}

export function measureArchitecture(rootDir = REPO_ROOT, { includeLinks = false } = {}) {
  const graph = new Map(), errors = [];
  const boundaries = [], cycles = [], layering = [];
  let edges = 0;
  try {
    const ts = workspaceRequire("typescript");
    const files = sourceFiles(rootDir);
    const { entries, localModule } = sourceResolver(ts, rootDir, files);
    let nonEmpty = false;
    for (const file of files) {
      const tree = ts.createSourceFile(file, readFileSync(join(rootDir, file), "utf8"), ts.ScriptTarget.Latest);
      const targets = new Set();
      graph.set(file, targets);
      function at(node) {
        return `${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}`;
      }
      if (tree.parseDiagnostics.length) {
        const first = tree.parseDiagnostics[0];
        errors.push(`${file}:${tree.getLineAndCharacterOfPosition(first.start).line + 1}: TS${first.code}`);
        continue;
      }
      if (tree.statements.length) nonEmpty = true;
      function inspect(node) {
        const specifier = literalModule(ts, node);
        if (specifier && ts.isStringLiteralLike(specifier)) {
          const to = localModule(specifier.text, file);
          if (to === undefined) errors.push(`${at(specifier)}: unresolved local module ${specifier.text}`);
          else if (to !== null) targets.add(to);
        }
        ts.forEachChild(node, inspect);
      }
      inspect(tree);
    }
    if (!nonEmpty) errors.push("No parsed production source modules under apps, packages or plugins");
    const roots = componentRoots(graph);
    for (const [from, targets] of graph) {
      for (const to of targets) {
        edges++;
        const edge = `${from} -> ${to}`;
        const source = owner(from), target = owner(to);
        const fromApp = source.startsWith("apps/"), toApp = target.startsWith("apps/");
        if (source !== target) {
          // A lower layer importing an app is an inversion, not an app-to-app violation.
          if ((fromApp && toApp) || (!toApp && !entries.has(to))) boundaries.push(edge);
          if ((!fromApp && toApp) || source === "packages/protocol") layering.push(edge);
        } else if (CLIENT_LIB.test(from) && CLIENT_UI.test(to)) {
          layering.push(edge);
        }
        if (roots.get(from) === roots.get(to)) cycles.push(edge);
      }
    }
  } catch (error) {
    errors.push(error.message);
  }
  const ok = errors.length === 0;
  function dimension(id, title, rule, evidence) {
    const debt = evidence.length;
    // One 100-point scale as a fixed reference, with no saturation at 100 bad edges.
    const score = ok ? 100 * 100 / (100 + debt) : 0;
    return { id, title, rule, debt, score, evidence: evidence.sort() };
  }
  return {
    ok, errors, modules: graph.size, edges,
    ...(includeLinks ? { links: Object.fromEntries([...graph].map(([path, imports]) => [path, [...imports].sort()])) } : {}),
    dimensions: [
      dimension("package-boundaries", "包边界", "应用互引或跨包引用非公开入口（含插件注册表之外的实现）", boundaries),
      dimension("dependency-cycles", "循环耦合", "强连通分量内的有向依赖边，包括自环、类型依赖和字面量延迟加载", cycles),
      dimension("layering", "依赖方向", "共享包或插件反向引用应用、协议依赖其他包、客户端 lib 引用界面或壳层", layering),
    ],
  };
}

/** A resolved violation is not credit for adding a different one, even in the same SCC. */
export function compareEdges(before, after) {
  if (!before.ok || !after.ok) throw new Error("Cannot compare incomplete dependency graphs");
  return before.dimensions.map(prev => {
    const next = after.dimensions.find(d => d.id === prev.id);
    if (!next || prev.evidence.length !== prev.debt || next.evidence.length !== next.debt) {
      throw new Error("Missing evidence for " + prev.id);
    }
    const oldEdges = new Set(prev.evidence), newEdges = new Set(next.evidence);
    return {
      id: prev.id, before: prev.debt, after: next.debt,
      added: next.evidence.filter(edge => !oldEdges.has(edge)),
      removed: prev.evidence.filter(edge => !newEdges.has(edge)),
    };
  });
}
