#!/usr/bin/env node
/**
 * Release Regression Audit Gate (Zero External Dependencies).
 *
 * Enforces SSOT functional reachability & protected-test integrity across `<base>..<head>`:
 *   Gate A1 — Protocol SSOT (`packages/protocol/src/index.ts` -> `ASSISTANT_CONNECTOR_KINDS`):
 *     No SSOT connector kind present in `<base>` may vanish in `<head>` without manifest sign-off.
 *   Gate A2 — Whole-App Functional Reachability (path-agnostic & variable-name-agnostic):
 *     Walks runtime import graphs from Desktop (`main.tsx`/`App.tsx`) and Mobile (`src/app/**`)
 *     entrypoints and verifies every SSOT connector kind reachable to users in `<base>` remains
 *     reachable in `<head>`, regardless of file moves, component renames, or array/SSOT refactors.
 *   Advisories — Top-level `data-testid`/`testID` removals are printed read-only (non-blocking).
 *   Gate B — Protected existing test edit/deletion hard audit (`M`/`D` under test dirs).
 *
 * Usage:
 *   node scripts/verify/release-regression-audit.mjs [--base <ref>] [--head <ref>] [--audit-manifest <file>] [--json]
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  collectSurfaceReachableConnectors,
  stripComments,
  listGitTsFiles,
  readGitFilesBatch,
} from "./connector-reachability-scanner.mjs";

export { collectSurfaceReachableConnectors, extractArrayStringLiterals } from "./connector-reachability-scanner.mjs";

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "../..");
const PROTOCOL_SRC_DIR = "packages/protocol/src";
const PROTOCOL_INDEX_PATH = `${PROTOCOL_SRC_DIR}/index.ts`;
const DESKTOP_SRC_DIR = "apps/desktop/src";
const DESKTOP_ROOTS = ["apps/desktop/src/main.tsx", "apps/desktop/src/App.tsx"];
const DESKTOP_MOBILE_DIR = "apps/desktop/src/mobile";
const MOBILE_SRC_DIR = "apps/mobile/src";
const MOBILE_APP_DIR = "apps/mobile/src/app";
const MOBILE_TABS_DIR = "apps/mobile/src/app/(tabs)";
const PROTECTED_TEST_PATHSPECS = [
  ":(glob)tests/**",
  ":(glob)apps/*/test/**",
  ":(glob)packages/*/test/**",
  ":(glob)apps/desktop/src-tauri/tests/**",
];

function git(repoRoot, args, opts = {}) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch (err) {
    if (opts.allowFail) return null;
    const stderr = err?.stderr ? String(err.stderr).trim() : String(err?.message ?? err);
    throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  }
}

// Keep this gate dependency-free: read declarations as data, never execute code
// from a candidate ref. Erase quoted text only for matching syntax; retain offsets
// to read the actual module specifiers and literal array from the same source.
function protocolModule(source) {
  const clean = stripComments(source);
  const syntax = clean.replace(/"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`/g,
    (literal) => " ".repeat(literal.length));
  return { clean, syntax };
}

function exportsConnectors(modules, target) {
  const pending = new Set([PROTOCOL_INDEX_PATH]);
  for (const path of pending) {
    if (path === target) return true;
    const mod = modules.get(path);
    if (!mod) continue;
    for (const match of mod.syntax.matchAll(/\bexport\s*(\*|\{[^}]*\})\s*from\b/g)) {
      const clause = match[1];
      if (clause !== "*" && !clause.slice(1, -1).split(",").some((name) => name.trim() === "ASSISTANT_CONNECTOR_KINDS")) continue;
      const spec = mod.clean.slice(match.index + match[0].length).match(/^\s*(["'])(\.\.?\/[^"']+)\1/);
      if (spec) pending.add(posix.join(posix.dirname(path), spec[2]));
    }
  }
  return false;
}

function protocolConnectors(repoRoot, ref, errors) {
  const invalid = (reason) => {
    errors.push({ ref, reason: "ASSISTANT_CONNECTOR_KINDS: " + reason });
    return new Map();
  };
  const files = listGitTsFiles(repoRoot, ref, PROTOCOL_SRC_DIR);
  const modules = new Map();
  const declarations = [];
  for (const [path, source] of readGitFilesBatch(repoRoot, ref, files)) {
    if (path.endsWith(".d.ts")) continue;
    const mod = protocolModule(source);
    modules.set(path, mod);
    for (const match of mod.syntax.matchAll(/\b(?:export\s+)?(?:const|let|var)\s+ASSISTANT_CONNECTOR_KINDS\b/g)) {
      declarations.push({ path, source: mod.clean.slice(match.index) });
    }
  }
  if (declarations.length !== 1) {
    const locations = declarations.map((d) => d.path).join(", ") || PROTOCOL_SRC_DIR;
    return invalid(`expected exactly one declaration; found ${declarations.length} in ${locations}`);
  }
  const { path, source } = declarations[0];
  if (!exportsConnectors(modules, path)) return invalid(path + " is not re-exported from " + PROTOCOL_INDEX_PATH);
  const array = source.match(/^export\s+const\s+ASSISTANT_CONNECTOR_KINDS\s*(?::[^=;]*)?=\s*\[([^\]]*)\]\s*(?:as\s+const)?[ \t]*(?:;|[\r\n]|$)/);
  if (!array) return invalid("expected an exported literal array in " + path);
  const members = array[1].trim().replace(/,$/, "").split(",");
  const kinds = members.map((item) => item.trim().match(/^(["'])([a-zA-Z0-9_.:-]+)\1$/)?.[2]);
  if (kinds.includes(undefined) || new Set(kinds).size !== kinds.length) {
    return invalid("expected nonempty, distinct string literals in " + path);
  }
  return new Map(kinds.map((kind) => [kind, path]));
}

function resolveDefaultBaseRef(repoRoot, headRef) {
  const headSha = git(repoRoot, ["rev-parse", headRef]).trim();
  const tagsRaw = git(repoRoot, ["tag", "--list", "v*", "--sort=-version:refname"], { allowFail: true }) ?? "";
  const tags = tagsRaw.split("\n").map((s) => s.trim()).filter(Boolean);
  for (const tag of tags) {
    const tagSha = git(repoRoot, ["rev-parse", `${tag}^{commit}`], { allowFail: true })?.trim();
    if (tagSha && tagSha !== headSha) return tag;
  }
  if (tags.length > 0) return tags[0];
  throw new Error("Unable to infer --base ref: no v* git tags found; pass --base <git-ref> explicitly.");
}

function collectDirTestIdCatalog(repoRoot, ref, dir) {
  const files = listGitTsFiles(repoRoot, ref, dir);
  const rawContents = readGitFilesBatch(repoRoot, ref, files);
  const byId = new Map();
  for (const file of files) {
    const src = rawContents.get(file) ?? "";
    for (const m of src.matchAll(/\b(?:data-testid|testID)\s*=\s*(?:\{\s*)?["']([a-zA-Z0-9_.:-]+)["']/g)) {
      if (!byId.has(m[1])) byId.set(m[1], file);
    }
  }
  return byId;
}

function loadAuditManifest(manifestPath) {
  if (!manifestPath) return { approvedDeprecations: [], approvedTestEdits: [] };
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  return {
    approvedDeprecations: Array.isArray(parsed?.approvedDeprecations) ? parsed.approvedDeprecations : [],
    approvedTestEdits: Array.isArray(parsed?.approvedTestEdits) ? parsed.approvedTestEdits : [],
  };
}

function isDeprecationApproved(manifest, item) {
  return manifest.approvedDeprecations.some((e) => {
    if (!e || typeof e !== "object" || String(e.id ?? "") !== item.id) return false;
    if (e.catalog && String(e.catalog) !== item.catalog) return false;
    return typeof e.reason === "string" && e.reason.trim().length > 0;
  });
}

function isTestEditApproved(manifest, edit) {
  return manifest.approvedTestEdits.some((e) =>
    e && typeof e === "object" && String(e.path ?? "") === edit.path &&
    e.verifiedNoFeatureLoss === true && typeof e.reason === "string" && e.reason.trim().length > 0,
  );
}

function collectModifiedOrDeletedTests(repoRoot, baseRef, headRef) {
  const diffArgs = (flag) => ["diff", flag, "--diff-filter=MD", baseRef, headRef, "--", ...PROTECTED_TEST_PATHSPECS];
  const statsByPath = new Map();
  for (const line of git(repoRoot, diffArgs("--numstat")).split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    statsByPath.set(parts.slice(2).join("\t"), {
      added: parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0,
      deleted: parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0,
    });
  }
  const edits = [];
  for (const line of git(repoRoot, diffArgs("--name-status")).split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 2) continue;
    const filePath = parts.slice(1).join("\t").trim();
    const counts = statsByPath.get(filePath) ?? { added: 0, deleted: 0 };
    edits.push({ path: filePath, status: parts[0].trim(), added: counts.added, deleted: counts.deleted });
  }
  return edits.sort((a, b) => a.path.localeCompare(b.path));
}

export function runReleaseRegressionAudit(opts = {}) {
  const repoRoot = resolve(opts.repoRoot ?? DEFAULT_REPO_ROOT);
  const headRef = opts.head || "HEAD";
  const baseRef = opts.base || resolveDefaultBaseRef(repoRoot, headRef);
  const baseSha = git(repoRoot, ["rev-parse", "--short", baseRef]).trim();
  const headSha = git(repoRoot, ["rev-parse", "--short", headRef]).trim();
  const manifest = loadAuditManifest(opts.auditManifest);

  const protocolErrors = [];
  const baseSsot = protocolConnectors(repoRoot, baseRef, protocolErrors);
  const headSsot = protocolConnectors(repoRoot, headRef, protocolErrors);

  const baseMobileRoots = listGitTsFiles(repoRoot, baseRef, MOBILE_APP_DIR);
  const headMobileRoots = listGitTsFiles(repoRoot, headRef, MOBILE_APP_DIR);

  const blockingSpecs = [
    ["protocol.ASSISTANT_CONNECTOR_KINDS", baseSsot, headSsot],
    [
      "desktop.reachableConnectors",
      collectSurfaceReachableConnectors(repoRoot, baseRef, DESKTOP_SRC_DIR, DESKTOP_ROOTS, [...baseSsot.keys()]),
      collectSurfaceReachableConnectors(repoRoot, headRef, DESKTOP_SRC_DIR, DESKTOP_ROOTS, [...headSsot.keys()]),
    ],
    [
      "mobile.reachableConnectors",
      collectSurfaceReachableConnectors(repoRoot, baseRef, MOBILE_SRC_DIR, baseMobileRoots, [...baseSsot.keys()]),
      collectSurfaceReachableConnectors(repoRoot, headRef, MOBILE_SRC_DIR, headMobileRoots, [...headSsot.keys()]),
    ],
  ];

  const missingAll = [];
  const catalogSummaries = [];
  for (const [catalog, baseMap, headMap] of blockingSpecs) {
    let removedCount = 0;
    for (const [id, file] of baseMap.entries()) {
      if (!headMap.has(id)) {
        missingAll.push({ catalog, id, file });
        removedCount += 1;
      }
    }
    catalogSummaries.push({ catalog, baseCount: baseMap.size, headCount: headMap.size, removedCount });
  }

  // Non-blocking read-only advisories for top-level testID changes
  const advisories = [];
  for (const [catalog, dir] of [["desktop.mobileSurfaceTestIds", DESKTOP_MOBILE_DIR], ["mobile.tabsTestIds", MOBILE_TABS_DIR]]) {
    const baseIds = collectDirTestIdCatalog(repoRoot, baseRef, dir);
    const headIds = collectDirTestIdCatalog(repoRoot, headRef, dir);
    for (const [id, file] of baseIds.entries()) {
      if (!headIds.has(id)) advisories.push({ catalog, id, file });
    }
  }

  const unapprovedMissing = missingAll.filter((m) => !isDeprecationApproved(manifest, m));
  const approvedMissing = missingAll.filter((m) => isDeprecationApproved(manifest, m));
  const testEdits = collectModifiedOrDeletedTests(repoRoot, baseRef, headRef);
  const unapprovedTestEdits = testEdits.filter((e) => !isTestEditApproved(manifest, e));
  const approvedTestEdits = testEdits.filter((e) => isTestEditApproved(manifest, e));
  const gateAOk = protocolErrors.length === 0 && unapprovedMissing.length === 0;
  const ok = gateAOk && unapprovedTestEdits.length === 0;

  return {
    ok,
    base: baseRef,
    head: headRef,
    baseSha,
    headSha,
    auditManifest: opts.auditManifest ?? null,
    gateA: { ok: gateAOk, protocolErrors, catalogs: catalogSummaries, totalMissing: missingAll.length, approvedMissing, unapprovedMissing },
    advisories,
    gateB: { ok: unapprovedTestEdits.length === 0, totalModifiedOrDeleted: testEdits.length, approvedTestEdits, unapprovedTestEdits },
  };
}

function formatHumanReport(res) {
  const lines = [
    `[release-regression-audit] ${res.base} (${res.baseSha}) -> ${res.head} (${res.headSha})`,
    `Gate A (Protocol SSOT & Functional Reachability): ${res.gateA.ok ? "PASS" : "FAIL"} (${res.gateA.unapprovedMissing.length} unapproved missing / ${res.gateA.totalMissing} total lost)`,
  ];
  for (const e of res.gateA.protocolErrors) lines.push(`  x [invalid-protocol] ${e.ref}: ${e.reason}`);
  for (const c of res.gateA.catalogs) {
    lines.push(`  - ${c.catalog}: base=${c.baseCount}, head=${c.headCount}, lost=${c.removedCount}`);
  }
  for (const m of res.gateA.unapprovedMissing) {
    lines.push(`  x [unapproved-missing] ${m.catalog}: "${m.id}" (previously reachable via ${m.file})`);
  }
  if (res.advisories.length > 0) {
    lines.push(`Advisories (Read-Only testID changes, non-blocking): ${res.advisories.length}`);
    for (const a of res.advisories) lines.push(`  i [advisory] ${a.catalog}: "${a.id}" (moved/removed from ${a.file})`);
  }
  lines.push(`Gate B (Protected Existing Test Edits): ${res.gateB.ok ? "PASS" : "FAIL"} (${res.gateB.unapprovedTestEdits.length} unapproved / ${res.gateB.totalModifiedOrDeleted} modified or deleted)`);
  for (const e of res.gateB.unapprovedTestEdits) lines.push(`  x [unapproved-test-edit] ${e.status} +${e.added}/-${e.deleted} ${e.path}`);
  lines.push(`Result: ${res.ok ? "PASS" : "FAIL"}`);
  return lines.join("\n");
}

if (Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      base: { type: "string" },
      head: { type: "string" },
      "audit-manifest": { type: "string" },
      repo: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const result = runReleaseRegressionAudit({ repoRoot: values.repo, base: values.base, head: values.head, auditManifest: values["audit-manifest"] });
  console.log(values.json ? JSON.stringify(result, null, 2) : formatHumanReport(result));
  if (!result.ok) process.exit(1);
}
