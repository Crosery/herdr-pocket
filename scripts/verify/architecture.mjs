#!/usr/bin/env node
/** Developer feedback only. The release score includes D5 and requires a paired full replay. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT, isDirectRun, normalizeCliArgs, toPosixPath } from "./lib.mjs";
import { checkFileSizeRatchet, discoverProductionSourceFiles, MAX_NEW_SOURCE_FILE_LINES } from "./file-size-ratchet.mjs";
import { measureArchitecture, compareEdges } from "./quality/architecture.mjs";
import { git } from "./quality/policy.mjs";

function read(root, focus) {
  const graph = measureArchitecture(root, { includeLinks: Boolean(focus) });
  if (!graph.ok) throw new Error(graph.errors.join("\n"));
  const large = discoverProductionSourceFiles(root).filter(f => f.lines > MAX_NEW_SOURCE_FILE_LINES);
  const excess = large.reduce((n, f) => n + f.lines - MAX_NEW_SOURCE_FILE_LINES, 0);
  const largest = large.sort((a, b) => b.lines - a.lines)
    .slice(0, 5).map(({ rel, lines }) => ({ file: rel, lines }));
  return { graph, monoliths: large.length, excess, largest };
}

function readBase(ref) {
  const sha = git(REPO_ROOT, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
  git(REPO_ROOT, "merge-base", "--is-ancestor", sha, "HEAD");
  const temp = mkdtempSync(join(tmpdir(), "pocket-architecture-"));
  const dir = join(temp, "base");
  let added = false;
  try {
    git(REPO_ROOT, "worktree", "add", "--quiet", "--detach", dir, sha);
    added = true;
    // No install, build or script from the baseline checkout.
    return { sha, ...read(dir) };
  } finally {
    if (added) git(REPO_ROOT, "worktree", "remove", "--force", dir);
    rmSync(temp, { recursive: true, force: true });
  }
}

export function focusOn(graph, path) {
  const { links, dimensions } = graph;
  if (!links || !Object.hasOwn(links, path)) throw new Error("Not a measured production module: " + path);
  const upstream = Object.keys(links).filter(file => links[file].includes(path));
  const issues = dimensions.flatMap(d => d.evidence
    .filter(edge => edge.split(" -> ").includes(path)).map(edge => d.id + ": " + edge));
  const packages = [...new Set([path, ...upstream].map(file => file.startsWith("plugins/") ?
    "plugins" : file.split("/").slice(0, 2).join("/")))].sort();
  const checks = packages.map(pkg => pkg === "plugins" ? "node --test tests/contracts/architecture-public-plugins.test.ts"
    : "pnpm -C " + pkg + " typecheck");
  return { path, upstream, imports: links[path], issues, checks };
}

function main() {
  const { values } = parseArgs({ args: normalizeCliArgs(), options: {
    base: { type: "string" }, focus: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
  } });
  if (values.help) {
    console.log("pnpm verify:architecture [--base <ancestor> | --focus <source-file>] [--json]");
    return;
  }
  if (values.focus && values.base) throw new Error("Use either --base or --focus");
  const { graph, ...current } = read(REPO_ROOT, values.focus);
  if (values.focus) {
    const view = focusOn(graph, toPosixPath(relative(REPO_ROOT, resolve(REPO_ROOT, values.focus))));
    console.log(JSON.stringify(view, null, 2));
    return;
  }
  const dirty = Boolean(git(REPO_ROOT, "status", "--porcelain", "--untracked-files=normal", "--", "apps", "packages", "plugins"));
  const base = readBase(values.base ?? (dirty ? "HEAD" : "HEAD^"));
  const changes = compareEdges(base.graph, graph);
  const problems = changes.flatMap(d => d.added.map(edge => d.id + ": " + edge));
  if (current.excess > base.excess) problems.push("Total excess lines increased");
  for (const item of checkFileSizeRatchet().violations) problems.push(item.message);
  const head = git(REPO_ROOT, "rev-parse", "HEAD");
  if (values.json) {
    console.log(JSON.stringify({ ok: !problems.length, base, head, dirty, current: { graph, ...current }, changes, problems }, null, 2));
  } else {
    console.log(base.sha.slice(0, 12) + " → " + head.slice(0, 12) + (dirty ? " + working tree" : ""));
    console.table([
      ...changes.map(d => ({ metric: d.id, before: d.before, after: d.after, delta: d.after - d.before,
        added: d.added.length, removed: d.removed.length })),
      ...["monoliths", "excess"].map(k => ({ metric: k, before: base[k], after: current[k], delta: current[k] - base[k] })),
    ]);
    console.table(current.largest);
    for (const error of problems) console.error(error);
    console.log("[architecture] " + (problems.length ? "BLOCKED" : "No new violations") +
      " · " + graph.modules + " modules · " + graph.edges + " edges · full score: pnpm verify:benchmark");
  }
  if (problems.length) process.exitCode = 1;
}

if (isDirectRun(import.meta.url)) main();
