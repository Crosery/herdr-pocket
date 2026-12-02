/**
 * Executable Failing-First TDD Regression Suite for Tauri Rust (`cef_host.rs`,
 * `browser.rs`, `cookies/mod.rs`) and Standalone CEF 158 Engine (`ipc.rs`,
 * `engine.rs`, version sync, and packaging).
 *
 * Every test asserts the TRUE target invariant and MUST FAIL strictly on
 * `ERR_ASSERTION` against unmodified HEAD (`b57c25b`) while keeping
 * `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml` compiling
 * cleanly (`apps/desktop/src-tauri/src/lib.rs` keeps `browser`, `cef_host`, and
 * `cookies` private, so new Rust unit tests live inline under `#[cfg(test)]`
 * once fixers land).
 *
 * Paired bug & contract ledger:
 *   `tests/bugs/rust-cef-browser-edge-bugs.md`
 *
 * Run directly from repository root (zero external loader flags required):
 *   node --test tests/bugs/rust-cef-browser-edge-bugs.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

function readRepoText(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Deterministic Semver & Rust Integer Expression Evaluators
// ---------------------------------------------------------------------------

function parseSemverTuple(raw: string): number[] {
  const cleaned = raw.trim().replace(/^v/i, "");
  assert.match(
    cleaned,
    /^\d+(?:\.\d+)*$/,
    `expected dotted numeric semver string, got ${JSON.stringify(raw)}`,
  );
  return cleaned.split(".").map((part) => Number.parseInt(part, 10));
}

function compareSemver(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/**
 * Safely evaluates a Rust integer constant expression (e.g. `512 * 1024 * 1024`,
 * `536_870_912`, `1u64 << 29`) without dynamic code execution.
 */
function evalRustU64Expr(expr: string): number {
  const cleaned = expr.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "").trim();
  const tokens: string[] = [];
  const tokenRe = /<<|>>|[()+\-*/]|0x[0-9a-fA-F_]+(?:u\d+|i\d+|usize|isize)?|\d[\d_]*(?:u\d+|i\d+|usize|isize)?/g;
  let cursor = 0;
  for (const m of cleaned.matchAll(tokenRe)) {
    const gap = cleaned.slice(cursor, m.index ?? 0).trim();
    if (gap.length > 0) {
      throw new Error(`unsupported token ${JSON.stringify(gap)} in Rust constant expr ${JSON.stringify(expr)}`);
    }
    tokens.push(m[0]!);
    cursor = (m.index ?? 0) + m[0]!.length;
  }
  const trailing = cleaned.slice(cursor).trim();
  if (trailing.length > 0 || tokens.length === 0) {
    throw new Error(`unable to parse Rust constant expr ${JSON.stringify(expr)}`);
  }

  let pos = 0;
  const parseShift = (): number => {
    let val = parseAddSub();
    while (tokens[pos] === "<<" || tokens[pos] === ">>") {
      const op = tokens[pos++]!;
      const rhs = parseAddSub();
      val = op === "<<" ? val * 2 ** rhs : Math.floor(val / 2 ** rhs);
    }
    return val;
  };
  const parseAddSub = (): number => {
    let val = parseMulDiv();
    while (tokens[pos] === "+" || tokens[pos] === "-") {
      const op = tokens[pos++]!;
      const rhs = parseMulDiv();
      val = op === "+" ? val + rhs : val - rhs;
    }
    return val;
  };
  const parseMulDiv = (): number => {
    let val = parseAtom();
    while (tokens[pos] === "*" || tokens[pos] === "/") {
      const op = tokens[pos++]!;
      const rhs = parseAtom();
      val = op === "*" ? val * rhs : Math.floor(val / rhs);
    }
    return val;
  };
  const parseAtom = (): number => {
    const tok = tokens[pos++];
    if (!tok) throw new Error(`unexpected end of Rust constant expr ${JSON.stringify(expr)}`);
    if (tok === "(") {
      const inner = parseShift();
      if (tokens[pos++] !== ")") {
        throw new Error(`unclosed parenthesis in Rust constant expr ${JSON.stringify(expr)}`);
      }
      return inner;
    }
    const stripped = tok.replace(/(?:u\d+|i\d+|usize|isize)$/i, "").replace(/_/g, "");
    const num = stripped.startsWith("0x") || stripped.startsWith("0X")
      ? Number.parseInt(stripped.slice(2), 16)
      : Number.parseInt(stripped, 10);
    if (!Number.isFinite(num)) {
      throw new Error(`invalid integer literal ${JSON.stringify(tok)} in ${JSON.stringify(expr)}`);
    }
    return num;
  };

  const result = parseShift();
  if (pos !== tokens.length) {
    throw new Error(`unexpected trailing token ${JSON.stringify(tokens[pos])} in ${JSON.stringify(expr)}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Rust Lexer-Aware Source Helpers (Comments, Raw Strings, Lifetimes, Braces)
// ---------------------------------------------------------------------------

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/**
 * Returns a same-length masked view of Rust source where comments, string/byte
 * literal bodies, raw-string bodies, and char literal bodies are replaced with
 * spaces (preserving newlines). Lifetimes (`'a`, `'static`) are preserved so
 * brace matching and function extraction are never confused by literals.
 */
function maskRustNonCode(src: string, preserveStrings = false): string {
  const out = new Array<string>(src.length);
  const len = src.length;
  let i = 0;

  const blank = (idx: number) => {
    out[idx] = src[idx] === "\n" ? "\n" : " ";
  };

  while (i < len) {
    const ch = src[i]!;
    const next = src[i + 1];

    // Line comment
    if (ch === "/" && next === "/") {
      while (i < len && src[i] !== "\n") {
        blank(i);
        i += 1;
      }
      continue;
    }

    // Nested block comment
    if (ch === "/" && next === "*") {
      let depth = 1;
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < len && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          blank(i);
          blank(i + 1);
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          blank(i);
          blank(i + 1);
          i += 2;
        } else {
          blank(i);
          i += 1;
        }
      }
      continue;
    }

    // Raw string / raw byte string / raw C string: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      (ch === "r" || ((ch === "b" || ch === "c") && next === "r")) &&
      !isIdentChar(src[i - 1])
    ) {
      const rPos = ch === "r" ? i : i + 1;
      let j = rPos + 1;
      while (j < len && src[j] === "#") j += 1;
      if (src[j] === '"') {
        const hashCount = j - (rPos + 1);
        const start = i;
        i = j + 1;
        while (i < len) {
          if (src[i] === '"') {
            let k = 0;
            while (k < hashCount && src[i + 1 + k] === "#") k += 1;
            if (k === hashCount) {
              i = i + 1 + hashCount;
              break;
            }
          }
          i += 1;
        }
        for (let p = start; p < i; p += 1) {
          out[p] = preserveStrings ? src[p]! : src[p] === "\n" ? "\n" : " ";
        }
        continue;
      }
    }

    // Regular string literal (or b"..." / c"...")
    if (ch === '"' || ((ch === "b" || ch === "c") && next === '"' && !isIdentChar(src[i - 1]))) {
      const start = i;
      i = ch === '"' ? i + 1 : i + 2;
      while (i < len) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      for (let p = start; p < i; p += 1) {
        out[p] = preserveStrings ? src[p]! : src[p] === "\n" ? "\n" : " ";
      }
      continue;
    }

    // Char literal vs lifetime annotation
    if (ch === "'") {
      if (next === "\\") {
        const start = i;
        i += 2;
        while (i < len && src[i] !== "'" && src[i] !== "\n") i += 1;
        if (src[i] === "'") i += 1;
        for (let p = start; p < i; p += 1) {
          out[p] = preserveStrings ? src[p]! : src[p] === "\n" ? "\n" : " ";
        }
        continue;
      }
      if (next !== undefined && next !== "\n" && src[i + 2] === "'") {
        const start = i;
        i += 3;
        for (let p = start; p < i; p += 1) {
          out[p] = preserveStrings ? src[p]! : " ";
        }
        continue;
      }
      // Surrogate pair single Unicode scalar char literal
      if (
        next !== undefined &&
        src.charCodeAt(i + 1) >= 0xd800 &&
        src.charCodeAt(i + 1) <= 0xdbff &&
        src[i + 3] === "'"
      ) {
        const start = i;
        i += 4;
        for (let p = start; p < i; p += 1) {
          out[p] = preserveStrings ? src[p]! : " ";
        }
        continue;
      }
      // Lifetime token ('a, 'static, 'de, etc.)
      out[i] = ch;
      i += 1;
      continue;
    }

    out[i] = ch;
    i += 1;
  }

  return out.join("");
}

function stripRustComments(src: string): string {
  return maskRustNonCode(src, true);
}

function extractBalancedBraceBlock(src: string, masked: string, openBraceIdx: number): string | null {
  if (masked[openBraceIdx] !== "{") return null;
  let depth = 0;
  for (let i = openBraceIdx; i < masked.length; i += 1) {
    const ch = masked[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return src.slice(openBraceIdx, i + 1);
    }
  }
  return null;
}

/**
 * Extracts all `#[cfg(test)]` blocks (modules/functions) from a Rust file,
 * plus returns the non-test production code slice with those blocks removed.
 */
function splitRustProdAndTests(src: string): { prod: string; tests: string } {
  const masked = maskRustNonCode(src, false);
  const cfgRe = /#\[\s*cfg\(\s*test\s*\)\s*\]/g;
  const ranges: Array<[number, number]> = [];
  let m: RegExpExecArray | null;

  while ((m = cfgRe.exec(masked)) !== null) {
    const start = m.index;
    let i = start + m[0].length;
    // Skip any stacked attributes (e.g. `#[allow(...)]`, `#[cfg(...)]`)
    while (i < masked.length) {
      while (i < masked.length && /\s/.test(masked[i]!)) i += 1;
      if (masked[i] === "#" && masked[i + 1] === "[") {
        let bDepth = 0;
        while (i < masked.length) {
          if (masked[i] === "[") bDepth += 1;
          else if (masked[i] === "]") {
            bDepth -= 1;
            if (bDepth === 0) {
              i += 1;
              break;
            }
          }
          i += 1;
        }
        continue;
      }
      break;
    }
    let braceIdx = -1;
    let semiIdx = -1;
    for (let j = i; j < masked.length; j += 1) {
      if (masked[j] === "{") {
        braceIdx = j;
        break;
      }
      if (masked[j] === ";") {
        semiIdx = j;
        break;
      }
    }
    if (braceIdx >= 0) {
      const block = extractBalancedBraceBlock(src, masked, braceIdx);
      if (block) {
        const end = braceIdx + block.length;
        ranges.push([start, end]);
        cfgRe.lastIndex = end;
      }
    } else if (semiIdx >= 0) {
      ranges.push([start, semiIdx + 1]);
      cfgRe.lastIndex = semiIdx + 1;
    }
  }

  const testParts: string[] = [];
  const prodParts: string[] = [];
  let cursor = 0;
  for (const [s, e] of ranges) {
    if (s > cursor) prodParts.push(src.slice(cursor, s));
    testParts.push(src.slice(s, e));
    cursor = e;
  }
  if (cursor < src.length) prodParts.push(src.slice(cursor));
  return {
    prod: prodParts.join("\n"),
    tests: testParts.join("\n"),
  };
}

function extractRustFnBlock(src: string, fnName: string): string | null {
  const masked = maskRustNonCode(src, false);
  const re = new RegExp(
    `(?:^|\\n)[ \\t]*(?:pub(?:\\s*\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:const\\s+)?fn\\s+${escapeRegExp(fnName)}\\b`,
    "g",
  );
  const m = re.exec(masked);
  if (!m) return null;

  const fnStart = m[0].startsWith("\n") ? m.index + 1 : m.index;
  let i = m.index + m[0].length;
  let parenDepth = 0;
  let openBraceIdx = -1;

  while (i < masked.length) {
    const ch = masked[i];
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "{" && parenDepth === 0) {
      openBraceIdx = i;
      break;
    } else if (ch === ";" && parenDepth === 0) {
      return null;
    }
    i += 1;
  }
  if (openBraceIdx < 0) return null;

  const body = extractBalancedBraceBlock(src, masked, openBraceIdx);
  if (!body) return null;
  return src.slice(fnStart, openBraceIdx + body.length);
}

function listDefinedRustFnNames(src: string): Set<string> {
  const masked = maskRustNonCode(src, false);
  const names = new Set<string>();
  const re = /(?:^|\n)[ \t]*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:const\s+)?fn\s+([a-z_][a-z0-9_]*)\b/g;
  for (const m of masked.matchAll(re)) {
    names.add(m[1]!);
  }
  return names;
}

/**
 * Extracts `rootFnName` plus any local Rust helper functions defined in the
 * same production source that it invokes (up to `maxDepth`), excluding named
 * unrelated entrypoints so assertions work cleanly whether a fixer writes code
 * inline or extracts clean unit-testable helpers.
 */
function collectReachableRustCode(
  prodSrc: string,
  rootFnName: string,
  excludeFns: ReadonlySet<string> = new Set(),
  maxDepth = 3,
): { root: string; combined: string; helpers: Map<string, string> } {
  const rootRaw = extractRustFnBlock(prodSrc, rootFnName);
  assert.ok(rootRaw, `expected Rust function \`${rootFnName}\` to exist`);

  const defined = listDefinedRustFnNames(prodSrc);
  const visited = new Set<string>([rootFnName]);
  const helpers = new Map<string, string>();
  const queue: Array<{ code: string; depth: number }> = [{ code: rootRaw, depth: 0 }];

  const callRe = /\b([a-z_][a-z0-9_]*)\s*(?:::<[^>]*>)?\s*\(/g;
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.depth >= maxDepth) continue;
    const masked = maskRustNonCode(cur.code, false);
    for (const m of masked.matchAll(callRe)) {
      const callee = m[1]!;
      if (visited.has(callee) || excludeFns.has(callee) || !defined.has(callee)) continue;
      const body = extractRustFnBlock(prodSrc, callee);
      if (!body) continue;
      visited.add(callee);
      helpers.set(callee, stripRustComments(body));
      queue.push({ code: body, depth: cur.depth + 1 });
    }
  }

  const rootClean = stripRustComments(rootRaw);
  const combined = [rootClean, ...helpers.values()].join("\n\n");
  return { root: rootClean, combined, helpers };
}

// ===========================================================================
// 1. Dogfood Bug #1 / B-RUST-03a: CEF 0.1.1 Version Sync & Archive Headroom
// ===========================================================================

describe("Dogfood Bug #1 / B-RUST-03a: CEF 0.1.1 version sync and archive headroom", () => {
  test("B-RUST-03a.1: CEF_ENGINE_VERSION matches across all 4 files, is >= 0.1.1 while ipc.rs exposes /eval and /zoom, and UNMARKED_ENGINE_VERSION stays 0.1.0", () => {
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const protocolTs = readRepoText("plugins/pocket/ai-browser/protocol.ts");
    const cefCargoToml = readRepoText("plugins/pocket/ai-browser/cef/Cargo.toml");
    const packageCefSh = readRepoText("plugins/pocket/ai-browser/cef/scripts/package-cef.sh");
    const cefIpcRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/ipc.rs");

    // Precondition: ipc.rs already exposes the post-0.1.0 /eval and /zoom endpoints.
    assert.match(cefIpcRs, /\(\s*"POST"\s*,\s*"eval"\s*\)/, "ipc.rs must expose POST /v1/tabs/{id}/eval");
    assert.match(cefIpcRs, /\(\s*"POST"\s*,\s*"zoom"\s*\)/, "ipc.rs must expose POST /v1/tabs/{id}/zoom");

    const hostVerMatch = /\bpub\s+const\s+CEF_ENGINE_VERSION\s*:\s*&str\s*=\s*"([^"]+)"\s*;/.exec(cefHostRs);
    assert.ok(hostVerMatch?.[1], "cef_host.rs must declare pub const CEF_ENGINE_VERSION");

    const unmarkedVerMatch = /\bconst\s+UNMARKED_ENGINE_VERSION\s*:\s*&str\s*=\s*"([^"]+)"\s*;/.exec(cefHostRs);
    assert.ok(unmarkedVerMatch?.[1], "cef_host.rs must declare const UNMARKED_ENGINE_VERSION");
    assert.equal(
      unmarkedVerMatch[1],
      "0.1.0",
      "UNMARKED_ENGINE_VERSION must remain \"0.1.0\" so pre-marker cef-v0.1.0 installs still report needs_update = true",
    );

    const protoVerMatch = /\bexport\s+const\s+CEF_ENGINE_VERSION\s*=\s*"([^"]+)"/.exec(protocolTs);
    assert.ok(protoVerMatch?.[1], "plugins/pocket/ai-browser/protocol.ts must export CEF_ENGINE_VERSION");

    const workspacePkgIdx = cefCargoToml.indexOf("[workspace.package]");
    assert.ok(workspacePkgIdx >= 0, "plugins/pocket/ai-browser/cef/Cargo.toml must define [workspace.package]");
    const cargoVerMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(cefCargoToml.slice(workspacePkgIdx));
    assert.ok(cargoVerMatch?.[1], "plugins/pocket/ai-browser/cef/Cargo.toml [workspace.package] must set version");

    const scriptVerMatch = /VERSION="\$\{1:-\$\{CEF_PLUGIN_VERSION:-([^}]+)\}\}"/.exec(packageCefSh);
    assert.ok(
      scriptVerMatch?.[1],
      "plugins/pocket/ai-browser/cef/scripts/package-cef.sh must set default VERSION fallback",
    );

    const versions = {
      "apps/desktop/src-tauri/src/cef_host.rs": hostVerMatch[1],
      "plugins/pocket/ai-browser/protocol.ts": protoVerMatch[1],
      "plugins/pocket/ai-browser/cef/Cargo.toml": cargoVerMatch[1],
      "plugins/pocket/ai-browser/cef/scripts/package-cef.sh": scriptVerMatch[1],
    };

    const uniqueVersions = new Set(Object.values(versions));
    assert.equal(
      uniqueVersions.size,
      1,
      `CEF engine version must match across all 4 files, got ${JSON.stringify(versions)}`,
    );

    for (const [file, ver] of Object.entries(versions)) {
      assert.ok(
        compareSemver(ver, "0.1.1") >= 0,
        `Dogfood Bug #1 / B-RUST-03a: ${file} still declares CEF version ${JSON.stringify(ver)}, ` +
          `expected >= "0.1.1" because ipc.rs exposes /eval and /zoom`,
      );
    }
  });

  test("B-RUST-03a.2: cef_host.rs MAX_ARCHIVE_BYTES is >= 512 MiB to prevent Linux CEF archive overflow", () => {
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const match = /\bconst\s+MAX_ARCHIVE_BYTES\s*:\s*u64\s*=\s*([^;]+);/.exec(cefHostRs);
    assert.ok(match?.[1], "cef_host.rs must declare const MAX_ARCHIVE_BYTES: u64");

    const maxBytes = evalRustU64Expr(match[1]);
    const minRequiredBytes = 512 * 1024 * 1024;
    assert.ok(
      maxBytes >= minRequiredBytes,
      `B-RUST-03a: MAX_ARCHIVE_BYTES is ${maxBytes} bytes (${(maxBytes / (1024 * 1024)).toFixed(1)} MiB), ` +
        `must be >= ${minRequiredBytes} bytes (512 MiB) so Linux CEF archives (~365 MiB) never overflow the download cap`,
    );
  });
});

// ===========================================================================
// 2. B-RUST-03b: Live health.version Check, Inherited bridge.pid Stop & Atomic Swap
// ===========================================================================

describe("B-RUST-03b: CEF live health.version check, inherited bridge.pid stop, and atomic backup/swap upgrade", () => {
  test("B-RUST-03b.1: current_status_inner() flags needs_update = true when live running health.version is older than CEF_ENGINE_VERSION", () => {
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const { prod, tests } = splitRustProdAndTests(cefHostRs);

    const statusExclude = new Set([
      "install_root_dir",
      "discover_binary",
      "read_bridge",
      "fetch_health",
      "install_progress_slot",
      "installed_engine_version",
      "binary_inside_root",
      "is_executable_file",
    ]);
    const { root, combined } = collectReachableRustCode(prod, "current_status_inner", statusExclude, 2);

    const structIdx = root.indexOf("CefRuntimeInstallStatus");
    assert.ok(structIdx > 0, "current_status_inner must construct CefRuntimeInstallStatus");
    const preStruct = root.slice(0, structIdx);

    // The buggy code ONLY inspects `downloaded_version` before constructing the status struct.
    assert.doesNotMatch(
      preStruct,
      /let\s+needs_update\s*=\s*downloaded_version\s*\.as_deref\(\)\s*\.is_some_and\(\s*\|\s*v\s*\|\s*version_older\(\s*v\s*,\s*CEF_ENGINE_VERSION\s*\)\s*\)\s*;/,
      "B-RUST-03b: current_status_inner() must not compute needs_update from disk downloaded_version alone; it must also check live running health.version",
    );

    // Must incorporate live `health` `.version` into the `needs_update` computation (inline or via helper).
    const inspectsHealthVersionForNeedsUpdate =
      /\.version\b/.test(preStruct) ||
      /needs_update\s*:\s*[^,\n}]*health[\s\S]{0,160}\.version/.test(root.slice(structIdx)) ||
      /\bneeds_update\s*=[\s\S]{0,200}\bhealth\b/.test(preStruct);
    assert.ok(
      inspectsHealthVersionForNeedsUpdate,
      "B-RUST-03b: current_status_inner() must pass live running health.version into needs_update calculation",
    );

    assert.match(
      combined,
      /version_older\s*\(/,
      "B-RUST-03b: needs_update logic must compare versions using version_older(..., CEF_ENGINE_VERSION)",
    );

    // Require inline Rust unit test in cef_host.rs verifying live running version mismatch forces needs_update.
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /needs_update|running_version|live_version|health_version|status_needs_update|engine_needs_update/,
      "B-RUST-03b: apps/desktop/src-tauri/src/cef_host.rs #[cfg(test)] must include an automated Rust unit test verifying live running health.version < CEF_ENGINE_VERSION sets needs_update = true",
    );
  });

  test("B-RUST-03b.2: cef_engine_stop() stops inherited bridge.pid, waits for process exit, and removes stale cef-bridge.json", () => {
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const { prod, tests } = splitRustProdAndTests(cefHostRs);

    const stopExclude = new Set([
      "current_status_inner",
      "invalidate_bridge_cache",
      "loopback_client",
      "read_bridge",
      "detach_all_sync",
    ]);
    const { combined } = collectReachableRustCode(prod, "cef_engine_stop", stopExclude, 3);

    // 1. Must read inherited `bridge.pid` (not only in-memory `SPAWNED_PID`).
    assert.match(
      combined,
      /\b\w+\.pid\b/,
      "B-RUST-03b: cef_engine_stop() must inspect bridge.pid to terminate inherited CEF processes surviving desktop restarts",
    );

    // 2. Must actively wait in a loop for process exit / shutdown (not just a single fixed sleep).
    const hasExitWaitLoop =
      /\b(?:while|loop|for)\b/.test(combined) &&
      /(?:libc::kill|kill\s*\(|is_pid_alive|pid_alive|process_alive|process_running|fetch_health|OpenProcess|WaitForSingleObject|GetExitCodeProcess)/.test(
        combined,
      );
    assert.ok(
      hasExitWaitLoop,
      "B-RUST-03b: cef_engine_stop() must poll/wait in a loop for the CEF process to exit instead of sleeping a fixed 400ms",
    );

    // 3. Must remove stale cef-bridge.json so subsequent status/start calls never reconnect to stale metadata.
    const removesBridgeFile =
      /bridge_file_path\s*\(/.test(combined) && /remove_file\s*\(/.test(combined);
    assert.ok(
      removesBridgeFile,
      "B-RUST-03b: cef_engine_stop() must remove stale cef-bridge.json via bridge_file_path() + fs::remove_file()",
    );

    // 4. Require inline Rust unit test in cef_host.rs covering stop PID fallback / bridge file cleanup.
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /cef-bridge\.json|CEF_BRIDGE_FILENAME|bridge_pid|stop_pids|collect_stop|remove_stale_bridge|cleanup_bridge/,
      "B-RUST-03b: apps/desktop/src-tauri/src/cef_host.rs #[cfg(test)] must include an automated Rust unit test verifying inherited bridge.pid stop targeting and stale cef-bridge.json cleanup",
    );
  });

  test("B-RUST-03b.3: cef_engine_install() uses atomic backup/swap with rollback and honors explicit version parameter", () => {
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const { prod, tests } = splitRustProdAndTests(cefHostRs);

    const installExclude = new Set([
      "cef_engine_stop",
      "ensure_running_bridge",
      "current_status_inner",
      "download_archive_with_mirrors",
      "extract_archive",
      "fetch_official_sha256",
      "emit_progress",
      "discover_binary",
      "platform_asset_suffix",
      "install_root_dir",
      "cef_data_dir",
      "binary_inside_root",
      "is_executable_file",
    ]);
    const { root, combined } = collectReachableRustCode(prod, "cef_engine_install", installExclude, 3);

    // 1. Must NOT destructively wipe `&root` before renaming `&stage_dir` into `&root`.
    assert.doesNotMatch(
      combined,
      /fs::remove_dir_all\(\s*&?root\s*\)\s*;[\s\S]{0,120}fs::rename\(\s*&?stage_dir\s*,\s*&?root\s*\)/,
      "B-RUST-03b: cef_engine_install() must NOT call fs::remove_dir_all(&root) before fs::rename(&stage_dir, &root); a failed rename wipes the working engine",
    );

    // 2. Must perform atomic backup -> swap -> rollback on failure (>= 3 rename calls: root->backup, stage->root, backup->root rollback).
    const renameCalls = combined.match(/\b(?:fs::)?rename\s*\(/g) ?? [];
    assert.ok(
      renameCalls.length >= 3,
      `B-RUST-03b: atomic backup/swap with rollback requires renaming existing root -> backup, stage -> root, and backup -> root on failure (found ${renameCalls.length} rename call(s))`,
    );
    assert.match(
      combined,
      /\b(?:backup|bak|prev|old)[A-Za-z0-9_]*\b/i,
      "B-RUST-03b: cef_engine_install() swap logic must stage an explicit backup directory for rollback safety",
    );

    // 3. Explicit `version` parameter must be resolved & checked before early-return short-circuiting.
    assert.doesNotMatch(
      root,
      /if\s+force\s*!=\s*Some\(\s*true\s*\)\s*&&\s*discover_binary\(\)\.is_some\(\)\s*&&\s*!installed_engine_outdated\(\s*\)/,
      "B-RUST-03b: cef_engine_install() must not short-circuit via zero-arg installed_engine_outdated() before comparing against the explicit requested `version` parameter",
    );
    const verDeclIdx = root.search(/\blet\s+\w+\s*=\s*version\b/);
    const forceGuardIdx = root.search(/\bif\s+force\s*!=\s*Some\(\s*true\s*\)/);
    assert.ok(
      verDeclIdx >= 0 && forceGuardIdx >= 0 && verDeclIdx < forceGuardIdx,
      "B-RUST-03b: cef_engine_install() must resolve the requested `version` parameter BEFORE the early-return `if force != Some(true)` check",
    );

    // 4. Require inline Rust unit test in cef_host.rs covering atomic swap + rollback (and/or explicit version check).
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /rollback|backup|swap_install|atomic_replace|replace_install_dir/,
      "B-RUST-03b: apps/desktop/src-tauri/src/cef_host.rs #[cfg(test)] must include an automated Rust unit test verifying atomic backup/swap and rollback on failure",
    );
  });
});

// ===========================================================================
// 3. B-RUST-01: Path Traversal / validate_cef_tab_id on ALL 11 CEF Commands
// ===========================================================================

describe("B-RUST-01: Path traversal prevention via validate_cef_tab_id on all 11 CEF tab commands", () => {
  const ALL_11_CEF_TAB_COMMANDS = [
    "cef_tab_navigate",
    "cef_tab_resize",
    "cef_tab_input",
    "cef_tab_popout",
    "cef_tab_close",
    "cef_tab_ui",
    "cef_tab_ui_resolve",
    "cef_tab_devtools",
    "cef_tab_frame_png",
    "cef_tab_eval",
    "cef_tab_set_zoom",
  ] as const;

  test("B-RUST-01: all 11 Tauri CEF tab commands validate tab_id via validate_cef_tab_id before interpolating into /v1/tabs/", () => {
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const { prod } = splitRustProdAndTests(cefHostRs);

    const exclude = new Set([
      "cef_post_json",
      "cef_get_json",
      "ensure_running_bridge",
      "loopback_client",
      "encode_base64",
      "clamp_cef_zoom_factor",
      "detach",
    ]);

    const missingValidation: string[] = [];

    for (const cmdName of ALL_11_CEF_TAB_COMMANDS) {
      const { root, combined } = collectReachableRustCode(prod, cmdName, exclude, 2);

      // Direct check inside the command body or via a validated endpoint helper.
      const directUrlIdx = root.indexOf("/v1/tabs/");
      const directValIdx = root.indexOf("validate_cef_tab_id(");

      if (directUrlIdx >= 0) {
        if (directValIdx < 0 || directValIdx > directUrlIdx) {
          missingValidation.push(`${cmdName}: interpolates /v1/tabs/ without prior validate_cef_tab_id()`);
          continue;
        }
        // Ensure validation result is not silently ignored via `let _ = validate_cef_tab_id(...)`.
        if (/let\s+_\s*=\s*validate_cef_tab_id\s*\(/.test(root)) {
          missingValidation.push(`${cmdName}: discards validate_cef_tab_id() Result`);
          continue;
        }
        // If bound to a renamed variable (e.g. `let clean_id = validate_cef_tab_id(...)`),
        // ensure `/v1/tabs/` uses that validated variable rather than the raw `tab_id`.
        const bindMatch = /\blet\s+([a-z_][a-z0-9_]*)\s*=\s*validate_cef_tab_id\s*\([^;]*?\)\s*\?/.exec(root);
        if (bindMatch?.[1] && bindMatch[1] !== "tab_id") {
          const cleanVar = bindMatch[1];
          const urlSlice = root.slice(directUrlIdx, directUrlIdx + 60);
          if (!urlSlice.includes(`{${cleanVar}}`) && !urlSlice.includes(cleanVar)) {
            missingValidation.push(
              `${cmdName}: binds validated id to \`${cleanVar}\` but interpolates unvalidated id into /v1/tabs/`,
            );
          }
        }
      } else {
        // Delegated to a local endpoint builder helper: helper must call validate_cef_tab_id before /v1/tabs/.
        const helperValIdx = combined.indexOf("validate_cef_tab_id(");
        const helperUrlIdx = combined.indexOf("/v1/tabs/");
        if (helperValIdx < 0 || helperUrlIdx < 0 || helperValIdx > helperUrlIdx) {
          missingValidation.push(`${cmdName}: helper does not call validate_cef_tab_id() before /v1/tabs/`);
        }
      }
    }

    assert.deepEqual(
      missingValidation,
      [],
      `B-RUST-01: unvalidated tab_id path traversal vulnerabilities in ${missingValidation.length}/11 CEF commands:\n` +
        missingValidation.join("\n"),
    );
  });
});

// ===========================================================================
// 4. B-RUST-02: CEF Crash-Loop Backoff / Circuit Breaker
// ===========================================================================

describe("B-RUST-02: CEF crash-loop tracking and exponential backoff circuit breaker", () => {
  test("B-RUST-02: ensure_running_bridge() enforces crash-loop backoff/cooldown before spawning CEF and resets on healthy start", () => {
    const cefHostRs = readRepoText("apps/desktop/src-tauri/src/cef_host.rs");
    const { prod, tests } = splitRustProdAndTests(cefHostRs);

    const bridgeExclude = new Set([
      "read_bridge_cached",
      "read_bridge",
      "fetch_health",
      "invalidate_bridge_cache",
      "start_lock",
      "cached_bridge_slot",
      "discover_binary",
      "cef_data_dir",
      "install_root_dir",
      "binary_inside_root",
      "is_executable_file",
    ]);
    const { root, combined } = collectReachableRustCode(prod, "ensure_running_bridge", bridgeExclude, 3);

    const spawnIdx = root.search(/\.spawn\s*\(\s*\)/);
    assert.ok(spawnIdx > 0, "ensure_running_bridge must spawn the CEF engine binary");

    // 1. Cooldown / circuit-breaker check MUST execute before `.spawn()`.
    const preSpawn = root.slice(0, spawnIdx);
    const hasPreSpawnGate =
      /(?:backoff|cooldown|circuit|crash_loop|crash_count|spawn_guard|spawn_backoff|check_.*backoff|check_.*cooldown|next_allowed|retry_after|rate_limit)/i.test(
        preSpawn,
      );
    assert.ok(
      hasPreSpawnGate,
      "B-RUST-02: ensure_running_bridge() must check a crash-loop backoff/cooldown gate BEFORE calling cmd.spawn() so an immediately-crashing binary cannot trigger a 1.2s-polled spawn storm",
    );

    // 2. Reachable backoff logic must maintain persistent failure state and compute escalating/exponential capped backoff.
    const hasEscalatingBackoff =
      /(?:saturating_mul\s*\(\s*2|checked_shl|<<|\bpow\s*\(|\*\s*2\b|BACKOFF|COOLDOWN)/i.test(combined) &&
      /(?:\.min\s*\(|\.clamp\s*\(|MAX_.*(?:BACKOFF|COOLDOWN|DELAY))/i.test(combined);
    assert.ok(
      hasEscalatingBackoff,
      "B-RUST-02: crash-loop circuit breaker must compute capped exponential/escalating backoff across consecutive startup failures",
    );

    // 3. Must record startup failures and reset state on healthy bridge start.
    const hasFailureRecordingAndReset =
      /(?:record_.*fail|on_.*fail|failures\s*\+=\s*1|failures\s*=\s*.*saturating_add|consecutive_failures)/i.test(
        combined,
      ) && /(?:reset|failures\s*=\s*0|cooldown_until\s*=\s*None|backoff_until\s*=\s*None)/i.test(combined);
    assert.ok(
      hasFailureRecordingAndReset,
      "B-RUST-02: ensure_running_bridge() must record startup/spawn failures and reset backoff state once CEF starts cleanly",
    );

    // 4. Require inline Rust unit test in cef_host.rs exercising crash-loop backoff & cooldown recovery.
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /backoff|cooldown|crash_loop|circuit_breaker/i,
      "B-RUST-02: apps/desktop/src-tauri/src/cef_host.rs #[cfg(test)] must include an automated Rust unit test verifying crash-loop backoff escalation, cooldown enforcement, and reset on success",
    );
  });
});

// ===========================================================================
// 5. B-RUST-04: browser.rs wrap_eval_js Semicolon-in-String Misclassification
// ===========================================================================

describe("B-RUST-04: browser.rs wrap_eval_js semicolon-in-string misclassification", () => {
  test("B-RUST-04: wrap_eval_js() ignores semicolons inside string/template literals and browser.rs includes inline Rust unit test", () => {
    const browserRs = readRepoText("apps/desktop/src-tauri/src/browser.rs");
    const { prod, tests } = splitRustProdAndTests(browserRs);

    const { root, combined } = collectReachableRustCode(prod, "wrap_eval_js", new Set(), 2);

    // 1. Must NOT use naive `.contains(';')` which breaks `location.href.split(';')[0]` and `'a;b'`.
    assert.doesNotMatch(
      root,
      /\b(?:trimmed|js)\s*\.contains\(\s*['"];['"]\s*\)/,
      "B-RUST-04: wrap_eval_js() must NOT use naive `trimmed.contains(';')` (misclassifies expressions with ';' inside strings as statement blocks returning null)",
    );

    // 2. Must perform quote- and escape-aware semicolon scanning (handling `'`, `"`, `` ` ``, and `\\`).
    const hasQuoteAwareScanner =
      combined.includes("';'") &&
      (combined.includes("'\"'") || combined.includes(`'"'`)) &&
      (combined.includes("'\\''") || combined.includes("b'\\''")) &&
      (combined.includes("'\\\\'") || combined.includes("b'\\\\'"));
    assert.ok(
      hasQuoteAwareScanner,
      "B-RUST-04: wrap_eval_js() (or its helper) must scan quotes (`'`, `\"`, `` ` ``) and backslash escapes (`\\`) before treating `;` as a statement separator",
    );

    // 3. Require inline Rust unit test in browser.rs exercising semicolon-inside-string expressions.
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /wrap_eval_js\s*\([^)]*(?:split\s*\(\s*['"];|['"][^'"\n]*;[^'"\n]*['"]|`[^`\n]*;[^`\n]*`)/,
      "B-RUST-04: apps/desktop/src-tauri/src/browser.rs #[cfg(test)] must include an inline Rust unit test verifying wrap_eval_js() wraps semicolon-in-string expressions (e.g. `location.href.split(';')[0]`, `'a;b'`) as expressions (`var __r=(...)`), not statement blocks",
    );
  });
});

// ===========================================================================
// 6. B-RUST-05: browser.rs URL Normalization & cookies/mod.rs JSON Import Edge Cases
// ===========================================================================

describe("B-RUST-05: browser.rs URL normalization (about:srcdoc & [::1]) and cookies/mod.rs JSON import edge cases", () => {
  test("B-RUST-05a: browser.rs normalize_input() handles [::1] IPv6 localhost over http and routes invalid about:* (about:srcdoc) safely", () => {
    const browserRs = readRepoText("apps/desktop/src-tauri/src/browser.rs");
    const { prod, tests } = splitRustProdAndTests(browserRs);

    const { combined } = collectReachableRustCode(prod, "normalize_input", new Set(), 2);

    // 1. Must NOT pass arbitrary `about:*` (e.g. `about:srcdoc`) straight through where `allowed()` refuses it.
    assert.doesNotMatch(
      combined,
      /matches!\(\s*u\.scheme\(\)\s*,\s*"http"\s*\|\s*"https"\s*\|\s*"about"\s*\)/,
      'B-RUST-05: normalize_input() must NOT blindly accept every `about:*` scheme (which causes `about:srcdoc` to hit REFUSED in allowed()); only `about:blank` should pass as an about: URL',
    );
    assert.match(
      combined,
      /about:blank/,
      'B-RUST-05: normalize_input() must explicitly allow only "about:blank" among about:* URLs so invalid about:* inputs route safely to search',
    );

    // 2. Must recognize `[::1]` IPv6 localhost and route it over `http://`.
    assert.ok(
      combined.includes("[::1]"),
      "B-RUST-05: normalize_input() must recognize IPv6 localhost `[::1]` (both in host detection and http scheme selection)",
    );
    assert.match(
      combined,
      /\[::1\][\s\S]{0,200}"http"|"http"[\s\S]{0,200}\[::1\]/,
      'B-RUST-05: normalize_input() must default IPv6 localhost `[::1]` to `"http"` scheme (matching `localhost` and `127.`)',
    );

    // 3. Require inline Rust unit tests in browser.rs covering BOTH `[::1]` and `about:srcdoc` in `normalize_input`.
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /normalize_input\s*\(\s*"\[::1\]/,
      'B-RUST-05: apps/desktop/src-tauri/src/browser.rs #[cfg(test)] must include an inline Rust unit test calling normalize_input("[::1]...", ...)',
    );
    assert.match(
      testClean,
      /normalize_input\s*\(\s*"about:srcdoc"/,
      'B-RUST-05: apps/desktop/src-tauri/src/browser.rs #[cfg(test)] must include an inline Rust unit test calling normalize_input("about:srcdoc", ...)',
    );
  });

  test("B-RUST-05b: cookies/mod.rs parse_json_cookie_file() normalizes millisecond Unix expiry (> 1e11) to seconds and prepends / to relative paths", () => {
    const cookiesRs = readRepoText("apps/desktop/src-tauri/src/cookies/mod.rs");
    const { prod, tests } = splitRustProdAndTests(cookiesRs);

    const { combined } = collectReachableRustCode(
      prod,
      "parse_json_cookie_file",
      new Set(["is_tls_bound_cookie"]),
      2,
    );

    // 1. Millisecond Unix expiry (> 1e11) normalized to seconds by dividing by 1000.
    const normalizesMsExpiry =
      /(?:1e11|1e12|1e10|100_000_000_000|1_000_000_000_000|10_000_000_000)/.test(combined) &&
      /\/\s*(?:1000(?:\.0)?|1_000(?:\.0)?)\b/.test(combined);
    assert.ok(
      normalizesMsExpiry,
      "B-RUST-05: parse_json_cookie_file() must normalize millisecond Unix expiry timestamps (> 1e11) to seconds by dividing by 1000.0",
    );

    // 2. Relative cookie path (missing leading '/') must have '/' prepended.
    const normalizesRelativePath =
      /starts_with\(\s*(?:'\/'|"\/")\s*\)/.test(combined) &&
      /(?:format!\(\s*"\/|insert\(\s*0\s*,\s*'\/'|\/\{)/.test(combined);
    assert.ok(
      normalizesRelativePath,
      "B-RUST-05: parse_json_cookie_file() must prepend `/` to relative cookie paths that do not start with `/`",
    );

    // 3. Require inline Rust unit test in cookies/mod.rs exercising ms expiry and relative path normalization.
    const testClean = stripRustComments(tests);
    const hasMsExpiryTest =
      /parse_json_cookie_file/.test(testClean) &&
      /(?:\*\s*1_?000|1e11|1e12|1_?800_?000_?000_?000|000_000_000_000|millis)/i.test(testClean);
    assert.ok(
      hasMsExpiryTest,
      "B-RUST-05: apps/desktop/src-tauri/src/cookies/mod.rs #[cfg(test)] must include an inline Rust unit test verifying millisecond Unix expiry normalization in parse_json_cookie_file()",
    );
    const hasRelativePathTest =
      /parse_json_cookie_file[\s\S]*?(?:relative|path"\s*:\s*"[^/"\\]|assert_eq!\([^;]*\.path\s*,\s*"\/[a-z])/i.test(
        testClean,
      );
    assert.ok(
      hasRelativePathTest,
      "B-RUST-05: apps/desktop/src-tauri/src/cookies/mod.rs #[cfg(test)] must include an inline Rust unit test verifying relative cookie paths get a leading `/` in parse_json_cookie_file()",
    );
  });
});

// ===========================================================================
// 7. B-CEF-01: CEF HTTP IPC Content-Length Overflow & Connection Cap
// ===========================================================================

describe("B-CEF-01: CEF HTTP IPC Content-Length checked arithmetic, max body cap, and connection concurrency cap", () => {
  test("B-CEF-01a: ipc.rs uses checked_add and an explicit body size cap on Content-Length (zero unchecked he + content_len)", () => {
    const ipcRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/ipc.rs");
    const { prod, tests } = splitRustProdAndTests(ipcRs);

    const { combined } = collectReachableRustCode(
      prod,
      "handle_connection",
      new Set(["send_json", "send_bytes", "constant_time_eq"]),
      2,
    );

    // 1. ZERO unchecked `he + content_len` arithmetic in production IPC code.
    assert.doesNotMatch(
      stripRustComments(prod),
      /\b(?:he\s*\+\s*content_len|content_len\s*\+\s*he)\b/,
      "B-CEF-01: ipc.rs must NOT perform unchecked `he + content_len` addition (panics in debug / wraps in release on huge Content-Length)",
    );

    // 2. Must use `checked_add` for header + body length computation.
    assert.match(
      combined,
      /\.checked_add\s*\(/,
      "B-CEF-01: ipc.rs handle_connection() must use checked_add() when combining header length and Content-Length",
    );

    // 3. Must explicitly reject oversized Content-Length against MAX_REQ_BYTES / MAX_BODY_BYTES before reading/slicing.
    const enforcesContentLenCap =
      /(?:content_len|total_len|expected_len|body_len)\s*(?:>|>=)\s*MAX_(?:REQ|BODY|CONTENT)[A-Z_]*/.test(combined) ||
      /MAX_(?:REQ|BODY|CONTENT)[A-Z_]*\s*(?:<|<=)\s*(?:content_len|total_len|expected_len|body_len)/.test(combined) ||
      /checked_add\([\s\S]{0,120}(?:413|Payload Too Large|MAX_(?:REQ|BODY))/.test(combined);
    assert.ok(
      enforcesContentLenCap,
      "B-CEF-01: ipc.rs must enforce an explicit max body/request size cap on Content-Length and reject oversized/overflowing values (HTTP 413/400)",
    );

    // 4. Require inline Rust unit test in ipc.rs verifying Content-Length overflow & max body rejection.
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /usize::MAX|content[-_]?length|MAX_REQ_BYTES|MAX_BODY_BYTES/i,
      "B-CEF-01: plugins/pocket/ai-browser/cef/engine/src/ipc.rs #[cfg(test)] must include an automated Rust unit test verifying Content-Length overflow and max-body-size rejection",
    );
  });

  test("B-CEF-01b: ipc.rs start_server() bounds concurrent HTTP worker threads/connections (no unbounded thread::spawn DoS)", () => {
    const ipcRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/ipc.rs");
    const { prod, tests } = splitRustProdAndTests(ipcRs);

    const { combined } = collectReachableRustCode(
      prod,
      "start_server",
      new Set(["handle_connection", "send_json", "send_bytes"]),
      2,
    );

    // Must enforce a bounded concurrent connection or fixed worker-pool cap (never unbounded per-connection thread::spawn).
    const prodClean = stripRustComments(prod);
    const hasMaxConnConst = /\bconst\s+MAX_[A-Z0-9_]*(?:CONN|WORKER|THREAD|CLIENT|INFLIGHT|CONCURRENT)[A-Z0-9_]*\s*:\s*usize\s*=/.test(
      prodClean,
    );
    const hasAtomicPermitCap =
      /(?:AtomicUsize|Semaphore|Mutex)/.test(combined) &&
      /(?:fetch_update|compare_exchange|fetch_add|try_acquire|acquire|permit|guard)/i.test(combined);
    const hasBoundedWorkerPool =
      /(?:sync_channel|try_send)/.test(combined) && /\bfor\s+_\s+in\s+0\s*\.\./.test(combined);

    assert.ok(
      hasMaxConnConst && (hasAtomicPermitCap || hasBoundedWorkerPool),
      "B-CEF-01: ipc.rs start_server() must bound concurrent HTTP connections/workers (e.g., MAX_CONCURRENT_CONNECTIONS atomic permit guard with HTTP 503 rejection, or bounded worker thread pool) instead of unbounded std::thread::spawn per TCP connection",
    );

    // Require inline Rust unit test in ipc.rs verifying the connection cap.
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /connection|permit|worker|concurrency|503|MAX_.*(?:CONN|WORKER|INFLIGHT)/i,
      "B-CEF-01: plugins/pocket/ai-browser/cef/engine/src/ipc.rs #[cfg(test)] must include an automated Rust unit test verifying the concurrent connection/worker cap",
    );
  });
});

// ===========================================================================
// 8. B-CEF-02: CEF NaN dpr Sanitization in clamp_viewport
// ===========================================================================

describe("B-CEF-02: CEF NaN/non-finite dpr sanitization in clamp_viewport", () => {
  test("B-CEF-02: engine.rs clamp_viewport() checks dpr.is_finite() before clamping and includes inline Rust unit test", () => {
    const engineRs = readRepoText("plugins/pocket/ai-browser/cef/engine/src/engine.rs");
    const { prod, tests } = splitRustProdAndTests(engineRs);

    const { root, combined } = collectReachableRustCode(prod, "clamp_viewport", new Set(), 2);

    // 1. Must NOT directly call `let dpr = dpr.clamp(1.0, 3.0);` without guarding non-finite floats.
    assert.doesNotMatch(
      root,
      /\blet\s+dpr\s*=\s*dpr\.clamp\(\s*1\.0\s*,\s*3\.0\s*\)\s*;/,
      "B-CEF-02: clamp_viewport() must NOT run raw `dpr.clamp(1.0, 3.0)` without checking `dpr.is_finite()` (in Rust, `f32::NAN.clamp(1.0, 3.0)` returns `NaN`, collapsing viewport to 160x120 and poisoning JSON)",
    );

    // 2. Must check `.is_finite()` BEFORE `.clamp(1.0, 3.0)` with a finite fallback.
    const finiteIdx = combined.indexOf(".is_finite()");
    const clampIdx = combined.indexOf(".clamp(1.0, 3.0)");
    assert.ok(
      finiteIdx >= 0 && clampIdx > finiteIdx,
      "B-CEF-02: clamp_viewport() must guard `if dpr.is_finite() { dpr.clamp(1.0, 3.0) } else { 1.0 }` before clamping",
    );

    // 3. Require inline Rust unit test in engine.rs verifying `clamp_viewport` with `f32::NAN`.
    const testClean = stripRustComments(tests);
    assert.match(
      testClean,
      /clamp_viewport[\s\S]{0,400}f32::NAN|f32::NAN[\s\S]{0,400}clamp_viewport/,
      "B-CEF-02: plugins/pocket/ai-browser/cef/engine/src/engine.rs #[cfg(test)] must include an inline Rust unit test verifying clamp_viewport(..., f32::NAN) produces a finite dpr and non-collapsed viewport",
    );
  });
});
