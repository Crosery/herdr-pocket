#!/usr/bin/env node
/**
 * Single-File Line-Count Ratchet Gate (Shift Left Layer 2).
 *
 * Enforces:
 *   1. Every newly added production source file under `apps/` or `packages/`
 *      (`.ts`, `.tsx`, `.rs`, excluding tests/build artifacts/declarations)
 *      MUST be <= 800 lines (`MAX_NEW_SOURCE_FILE_LINES`).
 *   2. Every legacy >800-line file recorded in `scripts/verify/file-size-ratchet.json`
 *      may ONLY stay <= its recorded cap (never grow).
 *   3. `--update-down` ONLY tightens existing caps downward or deletes entries
 *      that dropped <= 800 lines (or were removed). It NEVER raises caps or
 *      adds new >800-line files.
 *
 * Usage:
 *   node scripts/verify/file-size-ratchet.mjs [--json] [--update-down] [-h|--help]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT, VERIFY_DIR, isDirectRun, normalizeCliArgs, toPosixPath } from "./lib.mjs";

export const MAX_NEW_SOURCE_FILE_LINES = 800;
export const DEFAULT_RATCHET_PATH = join(VERIFY_DIR, "file-size-ratchet.json");

const SCAN_ROOTS = ["apps", "packages"];
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".rs"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "target",
  "build",
  ".expo",
  ".git",
  ".hvigor",
  "oh_modules",
  "test",
  "tests",
  "ohosTest",
]);
const EXCLUDED_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|\.d\.ts)$/i;

const USAGE = `Usage: node scripts/verify/file-size-ratchet.mjs [options]

Checks production source files under apps/ and packages/ against the
800-line new-file cap and the shrinking-only giant-file ratchet.

Options:
  --update-down       Tighten ratchet caps downward (and remove entries <= 800L); never raises caps
  --root <dir>        Repository root to scan (default: repo root)
  --ratchet <path>    Path to file-size-ratchet.json
  --json              Emit machine-readable JSON report to stdout
  -h, --help          Show this help message
`;

/**
 * Counts exact logical lines in a UTF-8 text file (matches `wc -l` for LF-terminated files
 * and counts non-empty trailing lines without a final LF accurately).
 */
export function countFileLines(filePath) {
  const text = readFileSync(filePath, "utf8");
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return text.endsWith("\n") ? lines - 1 : lines;
}

/**
 * Discovers all production `.ts` / `.tsx` / `.rs` files under `apps/` and `packages/`,
 * sorted deterministically by POSIX repo-relative path.
 */
export function discoverProductionSourceFiles(rootDir = REPO_ROOT) {
  const resolvedRoot = resolve(rootDir);
  const results = [];

  for (const top of SCAN_ROOTS) {
    const startDir = join(resolvedRoot, top);
    if (!existsSync(startDir)) continue;
    const stack = [startDir];
    while (stack.length > 0) {
      const current = stack.pop();
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) {
            stack.push(join(current, entry.name));
          }
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = extname(entry.name).toLowerCase();
        if (!SOURCE_EXTENSIONS.has(ext)) continue;
        if (EXCLUDED_FILE_RE.test(entry.name)) continue;

        const abs = join(current, entry.name);
        const rel = toPosixPath(relative(resolvedRoot, abs));
        results.push({ rel, abs, lines: countFileLines(abs) });
      }
    }
  }

  results.sort((a, b) => a.rel.localeCompare(b.rel));
  return results;
}

/**
 * Loads and validates a `file-size-ratchet.json` file.
 */
export function loadFileSizeRatchet(ratchetPath = DEFAULT_RATCHET_PATH) {
  if (!existsSync(ratchetPath)) {
    throw new Error(`File-size ratchet manifest not found: ${ratchetPath}`);
  }
  const parsed = JSON.parse(readFileSync(ratchetPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid file-size ratchet manifest (expected JSON object): ${ratchetPath}`);
  }
  const maxNewFileLines =
    typeof parsed.maxNewFileLines === "number" &&
    Number.isInteger(parsed.maxNewFileLines) &&
    parsed.maxNewFileLines > 0
      ? parsed.maxNewFileLines
      : MAX_NEW_SOURCE_FILE_LINES;
  const rawFiles = parsed.files;
  if (!rawFiles || typeof rawFiles !== "object" || Array.isArray(rawFiles)) {
    throw new Error(`Invalid file-size ratchet manifest ("files" map missing): ${ratchetPath}`);
  }

  const files = new Map();
  for (const [rel, cap] of Object.entries(rawFiles)) {
    const normRel = toPosixPath(rel);
    if (typeof cap !== "number" || !Number.isInteger(cap) || cap <= maxNewFileLines) {
      throw new Error(
        `Invalid ratchet cap for "${normRel}": expected integer > ${maxNewFileLines}, got ${String(cap)}`,
      );
    }
    files.set(normRel, cap);
  }

  return { maxNewFileLines, files };
}

/**
 * Checks all production source files under `rootDir` against the new-file cap and legacy ratchet.
 */
export function checkFileSizeRatchet(options = {}) {
  const rootDir = resolve(options.rootDir ?? REPO_ROOT);
  const ratchetPath = resolve(
    options.ratchetPath ?? join(rootDir, "scripts", "verify", "file-size-ratchet.json"),
  );
  const { maxNewFileLines, files: caps } = loadFileSizeRatchet(ratchetPath);
  const discovered = discoverProductionSourceFiles(rootDir);

  const violations = [];
  const shrinkable = [];
  const presentSet = new Set();

  for (const item of discovered) {
    presentSet.add(item.rel);
    const cap = caps.get(item.rel);
    if (cap !== undefined) {
      if (item.lines > cap) {
        violations.push({
          rule: "file-size-ratchet-exceeded",
          file: item.rel,
          lines: item.lines,
          cap,
          delta: item.lines - cap,
          message: `${item.rel} grew to ${item.lines} lines (+${item.lines - cap} over ratchet cap ${cap}). Extract cohesive domain modules (<= ${maxNewFileLines} lines each) instead of growing legacy giant files.`,
        });
      } else if (item.lines < cap) {
        shrinkable.push({
          file: item.rel,
          lines: item.lines,
          cap,
          canRemove: item.lines <= maxNewFileLines,
        });
      }
      continue;
    }

    if (item.lines > maxNewFileLines) {
      violations.push({
        rule: "file-size-new-file-limit",
        file: item.rel,
        lines: item.lines,
        cap: maxNewFileLines,
        delta: item.lines - maxNewFileLines,
        message: `${item.rel} is ${item.lines} lines (exceeds new-file limit of ${maxNewFileLines} lines by +${item.lines - maxNewFileLines}). Split this file into focused domain modules <= ${maxNewFileLines} lines each.`,
      });
    }
  }

  for (const [rel, cap] of caps.entries()) {
    if (!presentSet.has(rel)) {
      shrinkable.push({ file: rel, lines: 0, cap, canRemove: true });
    }
  }

  return {
    ok: violations.length === 0,
    maxNewFileLines,
    scannedFiles: discovered.length,
    ratchetedCount: caps.size,
    violations,
    shrinkable,
  };
}

/**
 * Tightens `file-size-ratchet.json` strictly downward:
 * - Lowers caps for files whose current line count dropped below their cap.
 * - Deletes entries for files that dropped <= maxNewFileLines or no longer exist.
 * - NEVER raises any cap and NEVER adds new >800-line files (reports violations and returns `ok: false`).
 */
export function updateFileSizeRatchetDown(options = {}) {
  const rootDir = resolve(options.rootDir ?? REPO_ROOT);
  const ratchetPath = resolve(
    options.ratchetPath ?? join(rootDir, "scripts", "verify", "file-size-ratchet.json"),
  );
  const write = options.write !== false;
  const { maxNewFileLines, files: caps } = loadFileSizeRatchet(ratchetPath);
  const discovered = discoverProductionSourceFiles(rootDir);
  const byRel = new Map(discovered.map((f) => [f.rel, f.lines]));

  const nextEntries = [];
  const lowered = [];
  const removed = [];
  const violations = [];

  for (const [rel, oldCap] of caps.entries()) {
    const actual = byRel.get(rel);
    if (actual === undefined) {
      removed.push({ file: rel, oldCap, reason: "deleted" });
      continue;
    }
    if (actual <= maxNewFileLines) {
      removed.push({ file: rel, oldCap, lines: actual, reason: "under_limit" });
      continue;
    }
    if (actual < oldCap) {
      lowered.push({ file: rel, oldCap, newCap: actual });
      nextEntries.push([rel, actual]);
      continue;
    }
    if (actual > oldCap) {
      violations.push({
        rule: "file-size-ratchet-refuse-raise",
        file: rel,
        lines: actual,
        cap: oldCap,
        delta: actual - oldCap,
        message: `Refusing to raise ratchet cap for ${rel} (${actual} > ${oldCap}). --update-down only tightens caps downward.`,
      });
    }
    nextEntries.push([rel, oldCap]);
  }

  for (const item of discovered) {
    if (!caps.has(item.rel) && item.lines > maxNewFileLines) {
      violations.push({
        rule: "file-size-ratchet-refuse-add",
        file: item.rel,
        lines: item.lines,
        cap: maxNewFileLines,
        delta: item.lines - maxNewFileLines,
        message: `Refusing to add new >${maxNewFileLines}-line file ${item.rel} (${item.lines} lines) to ratchet. Split by domain instead.`,
      });
    }
  }

  nextEntries.sort((a, b) => a[0].localeCompare(b[0]));
  const nextFiles = Object.fromEntries(nextEntries);
  const payload = {
    maxNewFileLines,
    files: nextFiles,
  };

  const changed = lowered.length > 0 || removed.length > 0;
  if (write && changed) {
    writeFileSync(ratchetPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }

  return {
    ok: violations.length === 0,
    changed,
    maxNewFileLines,
    ratchetedCount: nextEntries.length,
    lowered,
    removed,
    violations,
    nextFiles,
  };
}

function main() {
  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeCliArgs(),
      allowPositionals: false,
      options: {
        "update-down": { type: "boolean", default: false },
        root: { type: "string" },
        ratchet: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    process.stderr.write(`ERROR: ${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  const { values } = parsed;
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }

  const opts = {
    ...(values.root ? { rootDir: values.root } : {}),
    ...(values.ratchet ? { ratchetPath: values.ratchet } : {}),
  };

  try {
    if (values["update-down"]) {
      const res = updateFileSizeRatchetDown(opts);
      if (values.json) {
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        if (res.lowered.length > 0 || res.removed.length > 0) {
          process.stdout.write(
            `[file-size-ratchet] Tightened ratchet: ${res.lowered.length} lowered, ${res.removed.length} removed (${res.ratchetedCount} remaining).\n`,
          );
        } else {
          process.stdout.write(
            `[file-size-ratchet] No downward cap updates needed (${res.ratchetedCount} ratcheted files).\n`,
          );
        }
        if (!res.ok) {
          for (const v of res.violations) {
            process.stderr.write(`  x [${v.rule}] ${v.message}\n`);
          }
        }
      }
      process.exit(res.ok ? 0 : 1);
    }

    const res = checkFileSizeRatchet(opts);
    if (values.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (res.ok) {
      process.stdout.write(
        `[file-size-ratchet] PASS: ${res.scannedFiles} production source file(s) verified (${res.ratchetedCount} legacy ratcheted, new-file limit <= ${res.maxNewFileLines} lines).\n`,
      );
      if (res.shrinkable.length > 0) {
        process.stdout.write(
          `[file-size-ratchet] INFO: ${res.shrinkable.length} ratcheted file(s) shrank; run "node scripts/verify/file-size-ratchet.mjs --update-down" to lock in lower caps.\n`,
        );
      }
    } else {
      process.stderr.write(
        `[file-size-ratchet] FAIL: ${res.violations.length} file-size ratchet violation(s):\n`,
      );
      for (const v of res.violations) {
        process.stderr.write(`  x [${v.rule}] ${v.message}\n`);
      }
    }
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (values.json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    } else {
      process.stderr.write(`[file-size-ratchet] ERROR: ${msg}\n`);
    }
    process.exit(1);
  }
}

if (isDirectRun(import.meta.url)) {
  main();
}
