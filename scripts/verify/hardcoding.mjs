#!/usr/bin/env node
/** ESLint inventory + per-occurrence Git ratchet. See docs/testing/hardcoding.md. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { TextDecoder, parseArgs } from "node:util";
import { REPO_ROOT, isDirectRun, normalizeCliArgs, runGit } from "./lib.mjs";

const MAGIC = "@typescript-eslint/no-magic-numbers";
const RESTRICTED = "no-restricted-syntax";
const BLOCKERS = ["literal-delay", "machine-path", "fixed-test-port", "inline-disable"];
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const GENERATED = /(?:^|\/)(?:node_modules|dist|build|target|coverage|\.expo|\.next|\.cache|\.generated|generated|oh_modules)\//;
const TEST_FILE = /(?:^|\/)(?:__tests__|tests?|__fixtures__|fixtures|e2e|specs?|benchmarks?|scripts)(?:\/|$)|\.(?:spec|test|bench)\.[cm]?[jt]sx?$/i;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export function isHardcodingSource(file) {
  return SOURCE.test(file) && !GENERATED.test(file) && !/\.(?:min|generated)\.[cm]?[jt]sx?$/i.test(file);
}

// Never include source, ESLint diagnostics, Git stderr or the caller's environment in reports.
class AuditError extends Error {
  constructor(code, file, line, column) {
    super(code);
    this.detail = { code, file, line, column };
  }
}

function readGit(root, args) {
  const result = runGit(args, { cwd: root, encoding: "buffer" });
  if (!result.ok) throw new AuditError("git-" + args[0]);
  try {
    return utf8.decode(result.stdout);
  } catch {
    throw new AuditError("invalid-git-encoding");
  }
}

function nulList(value) {
  if (!value) return [];
  if (!value.endsWith("\0")) throw new AuditError("invalid-git-list");
  return value.slice(0, -1).split("\0");
}

function inventory(root, base, full) {
  if (!base || base.startsWith("-") || readGit(root, ["rev-parse", "--show-prefix"]).trim()) {
    throw new AuditError("expected-repo-root-and-base");
  }
  const commit = readGit(root, ["rev-parse", "--verify", "--end-of-options", base + "^{commit}"]).trim();
  if (!/^[a-f0-9]{40,64}$/.test(commit)) throw new AuditError("invalid-base");
  const tracked = new Set();
  for (const entry of nulList(readGit(root, ["ls-files", "-v", "-z", "--cached"]))) {
    const file = entry.slice(2);
    if (!isHardcodingSource(file)) continue;
    // Unmerged, sparse or assume-unchanged entries cannot safely use a Git diff as evidence.
    if (!entry.startsWith("H ")) throw new AuditError("unsupported-index-state", file);
    tracked.add(file);
  }
  const untracked = new Set(nulList(readGit(root, ["ls-files", "-z", "--others", "--exclude-standard"])).filter(isHardcodingSource));
  const changes = nulList(readGit(root, [
    "diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--name-status", "-z", commit, "--",
  ]));
  const changed = new Set(untracked);
  for (let i = 0; i < changes.length; i += 2) {
    const status = changes[i], file = changes[i + 1];
    if (!file || !/^[AMDT]$/.test(status)) throw new AuditError("unsupported-diff");
    if (!isHardcodingSource(file)) continue;
    changed.add(file);
    if (status === "D") tracked.delete(file);
  }
  const previous = new Map();
  for (const entry of nulList(readGit(root, ["ls-tree", "-rz", commit]))) {
    const tab = entry.indexOf("\t");
    if (tab < 0) throw new AuditError("invalid-git-tree");
    const file = entry.slice(tab + 1);
    if (!isHardcodingSource(file)) continue;
    const [mode, type, object] = entry.slice(0, tab).split(" ");
    if (type !== "blob" || mode === "120000") throw new AuditError("unsupported-base-file", file);
    previous.set(file, object);
  }
  const current = new Set([...tracked, ...untracked]);
  const files = full ? new Set([...current, ...previous.keys()]) : changed;
  if (full && current.size === 0) throw new AuditError("empty-inventory");
  return { commit, current, previous, changed, untracked, files: [...files].sort() };
}

function readCurrent(root, file) {
  const abs = resolve(root, file);
  try {
    if (realpathSync(abs) !== abs || !lstatSync(abs).isFile()) throw new Error();
    return utf8.decode(readFileSync(abs));
  } catch {
    throw new AuditError("unreadable-source", file);
  }
}

function literalPattern(re, rule) {
  // esquery uses '/' as the regex delimiter, including inside character classes.
  const pattern = "/" + re.source.replaceAll("\\/", "\\x2f") + "/" + re.flags;
  return [
    { selector: "Literal[value=type(string)][value=" + pattern + "]", message: rule },
    { selector: "TemplateElement[value.cooked=" + pattern + "]", message: rule },
  ];
}

function argumentPatterns(names, positions, rule) {
  const call = ":matches(CallExpression[callee.name=/^(" + names + ")$/],CallExpression[callee.property.name=/^(" + names + ")$/])";
  return positions.map((position) => ({
    selector: call + " > :matches(Literal[value=type(number)][value!=0], UnaryExpression[argument.value=type(number)][argument.value!=0], BinaryExpression[left.value=type(number)][right.value=type(number)]):nth-child(" + position + ")",
    message: rule,
  }));
}

const commonRestrictions = [
  // The callback timers take a duration second; node:timers/promises takes it first.
  ...argumentPatterns("setTimeout|setInterval", [1, 2], "literal-delay"),
  ...argumentPatterns("sleep|sleepSync|delay|wait|waitForTimeout|timeout|pause", [1], "literal-delay"),
  ...literalPattern(/(?:^|[\s=(]|file:\/\/)(?:\/Users\/|\/home\/[^/\s]+\/|\/private\/var\/folders\/|[A-Za-z]:[\\/][Uu]sers[\\/])/, "machine-path"),
];
const testRestrictions = [
  ...argumentPatterns("listen|bind", [1], "fixed-test-port"),
  {
    selector: "CallExpression[callee.property.name=/^(listen|bind)$/] > Identifier.arguments:nth-child(1)",
    message: "bound-test-port",
  },
  {
    selector: "Property:matches([key.name='port'],[key.value='port']) > Literal.value[value=type(number)][value>0]",
    message: "fixed-test-port",
  },
  ...literalPattern(/(?:^|\/\/)(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):[1-9]\d*(?:\b|$)/i, "fixed-test-port"),
];

let engine;
function getEngine() {
  if (engine) return engine;
  try {
    const req = createRequire(resolve(REPO_ROOT, "apps/mobile/package.json"));
    const { Linter } = req("eslint");
    const config = req("eslint-config-expo/flat").flat(Infinity).find(c => c.plugins?.["@typescript-eslint"] && c.languageOptions?.parser);
    const plugin = config?.plugins["@typescript-eslint"];
    if (!Linter.version.startsWith("9.") || !plugin?.rules["no-magic-numbers"]) throw new Error();
    const makeConfig = (test) => [{
      files: ["**/*.{js,cjs,mjs,jsx,ts,cts,mts,tsx}"],
      linterOptions: { noInlineConfig: true },
      plugins: { "@typescript-eslint": plugin },
      languageOptions: { parser: config.languageOptions.parser, ecmaVersion: "latest", parserOptions: { ecmaFeatures: { jsx: true } } },
      rules: {
        [MAGIC]: ["warn", { ignore: [-1, 0, 1], ignoreArrayIndexes: true, detectObjects: true }],
        [RESTRICTED]: ["error", ...commonRestrictions, ...(test ? testRestrictions : [])],
      },
    }];
    engine = { linter: new Linter({ configType: "flat" }), source: makeConfig(false), test: makeConfig(true) };
    return engine;
  } catch {
    throw new AuditError("eslint-unavailable-install-apps-mobile");
  }
}

const digest = text => createHash("sha256").update(text).digest("hex");
const ANCHORS = new Set([
  "Property", "PropertyDefinition", "VariableDeclarator", "AssignmentExpression", "CallExpression",
  "NewExpression", "JSXAttribute", "ReturnStatement", "BinaryExpression", "ImportDeclaration",
]);

function fingerprints(source, file) {
  const anchors = new WeakMap();
  const signature = node => {
    if (!anchors.has(node)) anchors.set(node, digest(JSON.stringify(source.getTokens(node).map(t => t.value))));
    return anchors.get(node);
  };
  return (rule, node, binding) => {
    let current = node, anchor, previous;
    const scope = binding ? [signature(binding)] : [];
    while (current && current.type !== "Program") {
      if (!anchor && ANCHORS.has(current.type)) anchor = current;
      if (current.test) {
        scope.push(signature(current.test), current.alternate === previous ? "alternate" : "primary");
      }
      if (current.type === "AssignmentExpression") scope.push(signature(current.left));
      if (current.id?.type === "Identifier") scope.push(current.id.name);
      if (current.key?.type === "Identifier") scope.push(current.key.name);
      if (current.type === "CallExpression" && current !== anchor) {
        scope.push(signature(current.callee));
        if (current.arguments[0]?.type === "Literal") scope.push(signature(current.arguments[0]));
      }
      previous = current;
      current = current.parent;
    }
    return digest(JSON.stringify([file, rule, signature(anchor ?? node), scope]));
  };
}

// A named literal is still a fixed bind port. Never evaluate project code or guess dynamic values.
function fixedPortBinding(tree, node) {
  for (let scope = tree.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (!variable) continue;
    const declaration = variable.defs[0];
    if (declaration?.type !== "Variable" || declaration.parent?.kind !== "const") return null;
    const init = declaration.node.init;
    return init?.type === "Literal" && typeof init.value === "number" && init.value > 0 ? init : null;
  }
  return null;
}

export function inspectHardcoding(file, text) {
  const { linter, source, test } = getEngine();
  const extension = file.slice(file.lastIndexOf(".")).toLowerCase();
  const config = TEST_FILE.test(file) ? test : source;
  try {
    const messages = linter.verify(text, config, { filename: "source" + extension, allowInlineConfig: false });
    const tree = linter.getSourceCode();
    const invalid = messages.find(m => m.fatal || ![MAGIC, RESTRICTED].includes(m.ruleId));
    if (invalid || !tree) throw new AuditError("eslint-could-not-analyze", file, invalid?.line, invalid?.column);
    const key = fingerprints(tree, file);
    const hits = [];
    for (const { ruleId, message, line, column } of messages) {
      const rule = ruleId === MAGIC ? MAGIC : message === "bound-test-port" ? "fixed-test-port" : message;
      if (rule !== MAGIC && !BLOCKERS.includes(rule)) throw new AuditError("unknown-rule", file);
      const node = tree.getNodeByRangeIndex(tree.getIndexFromLoc({ line, column: column - 1 }));
      if (!node) throw new AuditError("missing-syntax-node", file, line, column);
      const binding = message === "bound-test-port" ? fixedPortBinding(tree, node) : null;
      if (message === "bound-test-port" && !binding) continue;
      hits.push({ file, rule, line, column, fingerprint: key(rule, node, binding) });
    }
    for (const comment of tree.getAllComments()) {
      if (!/^\s*eslint(?:-disable(?:-next-line|-line)?\b|\s+)/u.test(comment.value)) continue;
      const { line, column } = comment.loc.start;
      const next = tree.getTokenAfter(comment);
      const fingerprint = digest(JSON.stringify([file, "inline-disable", comment.value.trim(), next ? key("inline-disable", tree.getNodeByRangeIndex(next.range[0])) : null]));
      hits.push({ file, rule: "inline-disable", line, column: column + 1, fingerprint });
    }
    return hits;
  } catch (error) {
    if (error instanceof AuditError) throw error;
    throw new AuditError("eslint-analysis-failed", file);
  }
}

export function auditHardcoding({ root = process.cwd(), base = "HEAD", full = false } = {}) {
  root = realpathSync(root);
  const { commit, current, previous, changed, untracked, files } = inventory(root, base, full);
  // Even an empty diff must not make a missing analyzer look like a clean run.
  getEngine();
  const rules = Object.fromEntries([MAGIC, ...BLOCKERS].map(rule => [rule, {
    before: 0, after: 0, added: 0, removed: 0, blocking: rule !== MAGIC,
  }]));
  const violations = [];
  for (const file of files) {
    const after = current.has(file) ? inspectHardcoding(file, readCurrent(root, file)) : [];
    const before = !previous.has(file) ? []
      : changed.has(file) ? inspectHardcoding(file, readGit(root, ["cat-file", "blob", previous.get(file)]))
      : after;
    const available = new Map();
    for (const { rule, fingerprint } of before) {
      rules[rule].before++;
      available.set(fingerprint, (available.get(fingerprint) ?? 0) + 1);
    }
    for (const { rule, fingerprint, line, column } of after) {
      rules[rule].after++;
      const count = available.get(fingerprint) ?? 0;
      if (count > 0) {
        available.set(fingerprint, count - 1);
      } else {
        rules[rule].added++;
        if (rules[rule].blocking) violations.push({ file, rule, line, column });
      }
    }
  }
  for (const counter of Object.values(rules)) counter.removed = counter.before + counter.added - counter.after;
  return {
    ok: violations.length === 0,
    mode: full ? "full" : "incremental",
    base: commit,
    files: files.length,
    untracked: untracked.size,
    rules,
    violations,
  };
}

const HELP = "Usage: node scripts/verify/hardcoding.mjs [--base <commit>] [--full] [--json]";

export function main(args = normalizeCliArgs()) {
  const json = args.includes("--json");
  try {
    const { values } = parseArgs({
      args,
      options: {
        base: { type: "string", default: "HEAD" }, full: { type: "boolean" },
        json: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(HELP);
      return 0;
    }
    const result = auditHardcoding(values);
    if (json) {
      console.log(JSON.stringify(result));
    } else {
      console.log("[hardcoding]", result.mode, "files:", result.files, "untracked:", result.untracked);
      for (const [rule, counts] of Object.entries(result.rules)) {
        console.log(rule, counts.blocking ? "ratchet" : "inventory only", counts.before, "→", counts.after, "added:", counts.added, "removed:", counts.removed);
      }
      for (const item of result.violations) console.log(item.rule, JSON.stringify(item.file), item.line + ":" + item.column);
      console.log("[hardcoding]", result.ok ? "PASS" : "FAIL", "new violations:", result.violations.length);
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    const failure = error instanceof AuditError ? error.detail : { code: "invalid-arguments-or-audit-error" };
    const report = JSON.stringify({ ok: false, error: failure });
    if (json) console.log(report);
    else console.error("[hardcoding] ERROR", report, HELP);
    return 2;
  }
}

if (isDirectRun(import.meta.url)) process.exitCode = main();
