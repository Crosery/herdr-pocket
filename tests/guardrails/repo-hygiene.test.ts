import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");

const BINARY_OR_LOCK_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".ico",
  ".icns",
  ".svg",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pdf",
  ".mp4",
  ".mov",
  ".webm",
  ".mp3",
  ".wav",
  ".m4a",
  ".pcm",
  ".zip",
  ".gz",
  ".tar",
  ".tgz",
  ".jar",
  ".aar",
  ".apk",
  ".ipa",
  ".hap",
  ".dmg",
  ".exe",
  ".msi",
  ".onnx",
  ".bin",
  ".lock",
]);

const SKIP_EXACT_BASENAMES = new Set(["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "Cargo.lock"]);

/** Generic usernames explicitly allowed in example/test fixture paths. */
const ALLOWED_PLACEHOLDER_HOME_USERS = new Set([
  "me",
  "demo",
  "dev",
  "alice",
  "bob",
  "someone",
  "remote",
  "local",
  "other",
  "node",
  "user",
  "example",
  "test",
  "runner",
  "ubuntu",
  "admin",
  "a",
  "b",
  "u",
  "x",
  "...",
]);

/** AGPL-3.0-only compatible SPDX license identifiers (per AGENTS.md). */
const AGPL3_COMPATIBLE_IDS = new Set([
  "MIT",
  "MIT-0",
  "ISC",
  "OFL-1.1",
  "0BSD",
  "BSD",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BSD-3-Clause-Clear",
  "Apache-2.0",
  "MPL-2.0",
  "LGPL-2.1",
  "LGPL-2.1-only",
  "LGPL-2.1-or-later",
  "LGPL-3.0",
  "LGPL-3.0-only",
  "LGPL-3.0-or-later",
  "GPL-3.0",
  "GPL-3.0-only",
  "GPL-3.0-or-later",
  "AGPL-3.0",
  "AGPL-3.0-only",
  "AGPL-3.0-or-later",
  "Unlicense",
  "CC0-1.0",
  "CC-BY-3.0",
  "CC-BY-4.0",
  "BlueOak-1.0.0",
  "WTFPL",
  "Zlib",
  "Python-2.0",
  "PSF-2.0",
  "Artistic-2.0",
  "UPL-1.0",
  "BSL-1.0",
  "AFL-2.1",
  "AFL-3.0",
  "PostgreSQL",
  "Public-Domain",
]);

/** Section 7 site-only packages documented in README.md and AGENTS.md. */
const SECTION7_SCOPED_PACKAGES: Record<string, string> = {
  gsap: "apps/site",
  remotion: "apps/site/video",
};

const KNOWN_NON_AGPL_PACKAGES = new Set([
  "ag-grid-enterprise",
  "highcharts",
  "mapbox-gl",
  "@syncfusion/ej2",
]);

function gitTrackedFiles(): string[] {
  const raw = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" });
  return raw.split("\0").filter(Boolean);
}

function isTextScanCandidate(relPath: string): boolean {
  const base = basename(relPath);
  if (SKIP_EXACT_BASENAMES.has(base)) return false;
  const ext = extname(relPath).toLowerCase();
  if (BINARY_OR_LOCK_EXTS.has(ext)) return false;
  return true;
}

function isTestPath(relPath: string): boolean {
  return (
    relPath.startsWith("tests/") ||
    /(?:^|\/)test\//.test(relPath) ||
    /\.test\.[cm]?[jt]sx?$/.test(relPath)
  );
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

/**
 * Evaluates an SPDX license expression for AGPL-3.0 compatibility:
 * - `A OR B`: compatible if EITHER side is compatible
 * - `A AND B`: compatible only if BOTH sides are compatible
 * - `A WITH Exception`: evaluates base license `A`
 */
function isAgplCompatibleLicense(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const cleaned = raw.trim();
  if (!cleaned) return false;

  // Tokenize parentheses, OR, AND, and identifiers (collapsing `WITH <exception>` onto the base id).
  const tokens: string[] = [];
  const re = /\(|\)|\bOR\b|\bAND\b|\bWITH\b|[A-Za-z0-9.+_-]+/g;
  for (const m of cleaned.matchAll(re)) tokens.push(m[0]!);
  if (!tokens.length) return false;

  let pos = 0;
  const parseOr = (): boolean => {
    let left = parseAnd();
    while (tokens[pos] === "OR") {
      pos += 1;
      const right = parseAnd();
      left = left || right;
    }
    return left;
  };
  const parseAnd = (): boolean => {
    let left = parseAtom();
    while (tokens[pos] === "AND") {
      pos += 1;
      const right = parseAtom();
      left = left && right;
    }
    return left;
  };
  const parseAtom = (): boolean => {
    const tok = tokens[pos];
    if (!tok) return false;
    if (tok === "(") {
      pos += 1;
      const val = parseOr();
      if (tokens[pos] === ")") pos += 1;
      return val;
    }
    pos += 1;
    if (tokens[pos] === "WITH") {
      pos += 2; // skip `WITH <exception>`
    }
    return AGPL3_COMPATIBLE_IDS.has(tok);
  };

  const ok = parseOr();
  return pos === tokens.length && ok;
}

function isSection7Allowed(pkgName: string, manifestRelDir: string): boolean {
  if (pkgName === "gsap") return manifestRelDir === SECTION7_SCOPED_PACKAGES.gsap;
  if (pkgName === "remotion" || pkgName.startsWith("@remotion/")) {
    return manifestRelDir === SECTION7_SCOPED_PACKAGES.remotion;
  }
  return false;
}

// ---------------------------------------------------------------------------
// (a) Public-Repo Hygiene: Secrets, Private IPs, Local Paths, Deploy Placeholders
// ---------------------------------------------------------------------------

test("guardrail: tracked repository contains no secret files, hardcoded credentials, private IPs, or personal local paths", () => {
  const tracked = gitTrackedFiles();
  assert.ok(tracked.length > 100, `expected tracked files from git ls-files, got ${tracked.length}`);

  const forbiddenTrackedFiles: string[] = [];
  const secretFindings: string[] = [];
  const privateIpFindings: string[] = [];
  const localPathFindings: string[] = [];

  const forbiddenFileRe =
    /(?:^|\/)\.env(?:\.(?!example$)[^/]+)?$|(?:^|\/)AGENTS\.local\.md$|\.(?:pem|key|p12|pfx|keystore|jks)$/i;

  const highConfidenceSecrets: Array<{ label: string; re: RegExp }> = [
    { label: "GitHub token", re: /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
    { label: "AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/g },
    { label: "Slack token", re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
    { label: "PEM private key", re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g },
    { label: "JWT token", re: /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g },
  ];

  const skKeyRe = /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g;
  const syntheticSentinelRe = /(?:secret|test|dummy|fake|mock|example|placeholder|must-not|do-not)/i;

  // RFC1918 (10/8, 172.16/12, 192.168/16) and CGNAT/Tailscale (100.64/10).
  const privateIpRe =
    /(?<![0-9.])(?:10\.(?:\d{1,3}\.){2}\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?:\/\d{1,2})?(?![0-9.])/g;
  const allowedCidrNetworks = new Set(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10"]);

  const homePathRe = /(?:\/Users\/|\/home\/|C:\\{1,2}Users\\{1,2})([A-Za-z0-9._-]+)/g;

  for (const relPath of tracked) {
    if (forbiddenFileRe.test(relPath)) {
      forbiddenTrackedFiles.push(relPath);
      continue;
    }
    if (!isTextScanCandidate(relPath)) continue;

    const fullPath = join(repoRoot, relPath);
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) continue;
    const text = readFileSync(fullPath, "utf8");
    const inTestFile = isTestPath(relPath);
    const rustTestOffset = relPath.endsWith(".rs") ? text.indexOf("#[cfg(test)]") : -1;

    // 1. High-confidence hardcoded secrets
    for (const { label, re } of highConfidenceSecrets) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        secretFindings.push(`${relPath}: ${label} (${m[0].slice(0, 12)}...)`);
      }
    }

    // 2. Provider `sk-...` keys (allow explicit synthetic redaction sentinels only in tests)
    skKeyRe.lastIndex = 0;
    for (const m of text.matchAll(skKeyRe)) {
      const idx = m.index ?? 0;
      const inRustUnitTests = rustTestOffset >= 0 && idx > rustTestOffset;
      if ((inTestFile || inRustUnitTests) && syntheticSentinelRe.test(m[0])) continue;
      secretFindings.push(`${relPath}: sk- key (${m[0].slice(0, 10)}...)`);
    }

    // 3. Private RFC1918 / CGNAT IPv4 addresses outside test fixtures & CIDR definitions
    if (!inTestFile) {
      privateIpRe.lastIndex = 0;
      for (const m of text.matchAll(privateIpRe)) {
        if (allowedCidrNetworks.has(m[0])) continue;
        privateIpFindings.push(`${relPath}: ${m[0]}`);
      }
    }

    // 4. Local developer home paths (allow documented generic placeholder names only)
    homePathRe.lastIndex = 0;
    for (const m of text.matchAll(homePathRe)) {
      const username = m[1]!;
      if (ALLOWED_PLACEHOLDER_HOME_USERS.has(username.toLowerCase())) continue;
      localPathFindings.push(`${relPath}: ${m[0]}`);
    }
  }

  assert.deepEqual(forbiddenTrackedFiles, [], `forbidden secret/local files tracked: ${forbiddenTrackedFiles.join(", ")}`);
  assert.deepEqual(secretFindings, [], `hardcoded secrets detected:\n${secretFindings.join("\n")}`);
  assert.deepEqual(privateIpFindings, [], `private IPv4 addresses in non-test files:\n${privateIpFindings.join("\n")}`);
  assert.deepEqual(localPathFindings, [], `non-placeholder local home paths detected:\n${localPathFindings.join("\n")}`);
});

test("guardrail: deploy templates keep placeholder domain and empty secrets while public repo constant stays intact", () => {
  const caddyfile = readFileSync(join(repoRoot, "deploy/Caddyfile"), "utf8");
  assert.match(caddyfile, /pocket\.example\.com/);

  const relayEnv = readFileSync(join(repoRoot, "deploy/relay.env.example"), "utf8");
  assert.match(relayEnv, /POCKET_PUBLIC_URL=https:\/\/pocket\.example\.com/);

  for (const rawLine of relayEnv.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (/(?:TOKEN|API_KEY|SECRET|_KEY)$/.test(key)) {
      assert.equal(val, "", `deploy/relay.env.example must not ship a real value for ${key}`);
    }
  }

  // Documented public exception (AGENTS.md): RELEASE_REPO stays real so in-app updates work.
  const protocolSrc = readFileSync(join(repoRoot, "packages/protocol/src/index.ts"), "utf8");
  assert.match(protocolSrc, /export const RELEASE_REPO = "Crosery\/herdr-pocket";/);
});

// ---------------------------------------------------------------------------
// (b) AGPL-3.0 License & Dependency Compatibility (Offline, Zero Network)
// ---------------------------------------------------------------------------

test("guardrail: SPDX AGPL-3.0 compatibility evaluator handles single, compound, and incompatible licenses accurately", () => {
  // Compatible licenses & expressions
  assert.equal(isAgplCompatibleLicense("MIT"), true);
  assert.equal(isAgplCompatibleLicense("Apache-2.0"), true);
  assert.equal(isAgplCompatibleLicense("BSD-3-Clause"), true);
  assert.equal(isAgplCompatibleLicense("ISC"), true);
  assert.equal(isAgplCompatibleLicense("MPL-2.0"), true);
  assert.equal(isAgplCompatibleLicense("LGPL-3.0-or-later"), true);
  assert.equal(isAgplCompatibleLicense("GPL-3.0-only"), true);
  assert.equal(isAgplCompatibleLicense("AGPL-3.0-only"), true);
  assert.equal(isAgplCompatibleLicense("(MIT OR GPL-2.0-only)"), true);
  assert.equal(isAgplCompatibleLicense("(MIT AND Apache-2.0)"), true);
  assert.equal(isAgplCompatibleLicense("MIT AND OFL-1.1"), true);
  assert.equal(isAgplCompatibleLicense("Apache-2.0 WITH LLVM-exception"), true);

  // Incompatible or proprietary expressions
  assert.equal(isAgplCompatibleLicense("GPL-2.0-only"), false);
  assert.equal(isAgplCompatibleLicense("UNLICENSED"), false);
  assert.equal(isAgplCompatibleLicense("SEE LICENSE IN LICENSE.md"), false);
  assert.equal(isAgplCompatibleLicense("(MIT AND GPL-2.0-only)"), false);
  assert.equal(isAgplCompatibleLicense(""), false);
  assert.equal(isAgplCompatibleLicense(undefined), false);
});

test("guardrail: all manifests declare AGPL-3.0-only, section-7 deps stay scoped to site, and installed deps are compatible", () => {
  const rootLicense = readFileSync(join(repoRoot, "LICENSE"), "utf8");
  assert.match(rootLicense, /GNU AFFERO GENERAL PUBLIC LICENSE/);
  assert.match(rootLicense, /Version 3/);

  const cargoToml = readFileSync(join(repoRoot, "apps/desktop/src-tauri/Cargo.toml"), "utf8");
  assert.match(cargoToml, /^license\s*=\s*"AGPL-3\.0-only"/m);

  const trackedPkgFiles = gitTrackedFiles().filter((f) => basename(f) === "package.json");
  assert.ok(trackedPkgFiles.length >= 8, `expected >= 8 tracked package.json manifests, got ${trackedPkgFiles.length}`);

  const licenseViolations: string[] = [];
  const depPolicyViolations: string[] = [];
  const installedLicenseViolations: string[] = [];

  for (const relPkg of trackedPkgFiles) {
    const manifestDir = dirname(relPkg) === "." ? "" : dirname(relPkg);
    const pkg = JSON.parse(readFileSync(join(repoRoot, relPkg), "utf8")) as {
      license?: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };

    if (pkg.license !== "AGPL-3.0-only") {
      licenseViolations.push(`${relPkg}: expected license "AGPL-3.0-only", got ${JSON.stringify(pkg.license)}`);
    }

    const allDeps = {
      ...pkg.dependencies,
      ...pkg.optionalDependencies,
      ...pkg.devDependencies,
    };

    for (const [depName, spec] of Object.entries(allDeps)) {
      if (spec.startsWith("workspace:")) continue;

      if (KNOWN_NON_AGPL_PACKAGES.has(depName)) {
        depPolicyViolations.push(`${relPkg}: disallowed non-AGPL package "${depName}"`);
      }

      if (depName === "gsap" || depName === "remotion" || depName.startsWith("@remotion/")) {
        if (!isSection7Allowed(depName, manifestDir)) {
          depPolicyViolations.push(`${relPkg}: section-7 site-only dependency "${depName}" is forbidden outside its site package`);
        }
      }

      // Offline license metadata inspection whenever local node_modules exists (CI & dev workspaces).
      const candidatePaths = [
        join(repoRoot, manifestDir, "node_modules", depName, "package.json"),
        join(repoRoot, "node_modules", depName, "package.json"),
      ];
      const installedPkgJson = candidatePaths.find((p) => existsSync(p));
      if (!installedPkgJson) continue;
      if (isSection7Allowed(depName, manifestDir)) continue;

      const depMeta = JSON.parse(readFileSync(installedPkgJson, "utf8")) as {
        license?: string | { type?: string };
        licenses?: Array<{ type?: string }>;
      };
      const expr =
        typeof depMeta.license === "string"
          ? depMeta.license
          : typeof depMeta.license?.type === "string"
            ? depMeta.license.type
            : Array.isArray(depMeta.licenses) && depMeta.licenses.length
              ? depMeta.licenses.map((l) => l.type).filter(Boolean).join(" OR ")
              : "";

      if (!isAgplCompatibleLicense(expr)) {
        installedLicenseViolations.push(`${relPkg} -> ${depName}: incompatible or missing license ${JSON.stringify(expr)}`);
      }
    }
  }

  assert.deepEqual(licenseViolations, [], `manifest license mismatches:\n${licenseViolations.join("\n")}`);
  assert.deepEqual(depPolicyViolations, [], `AGPL dependency policy violations:\n${depPolicyViolations.join("\n")}`);
  assert.deepEqual(installedLicenseViolations, [], `installed dependency license violations:\n${installedLicenseViolations.join("\n")}`);
});

// ---------------------------------------------------------------------------
// (c) `tests/` Directory Structure, Naming & Anti-Flake / Anti-Cheat Guardrails
// ---------------------------------------------------------------------------

test("guardrail: root tests/ layout, READMEs, naming conventions, and bug-ledger pairing remain intact", () => {
  const testsRoot = join(repoRoot, "tests");
  assert.ok(existsSync(testsRoot), "root tests/ directory must exist");

  const requiredFiles = [
    "tests/README.md",
    "tests/e2e/README.md",
    "tests/golden/README.md",
    "tests/simulation/README.md",
  ];
  for (const rel of requiredFiles) {
    assert.ok(existsSync(join(repoRoot, rel)), `required spec file missing: ${rel}`);
  }

  const rootReadme = readFileSync(join(repoRoot, "tests/README.md"), "utf8");
  for (const requiredToken of ["L1", "L2", "L3", "L4", "L5", "tests/bugs/", "ALLOW_TEST_EDIT=1"]) {
    assert.ok(rootReadme.includes(requiredToken), `tests/README.md must document ${requiredToken}`);
  }

  const allowedTopDirs = new Set(["contracts", "e2e", "golden", "simulation", "guardrails", "bugs"]);
  const topEntries = readdirSync(testsRoot, { withFileTypes: true });
  for (const entry of topEntries) {
    if (entry.isDirectory()) {
      assert.ok(allowedTopDirs.has(entry.name), `unexpected directory under tests/: tests/${entry.name}`);
    } else if (entry.isFile()) {
      assert.ok(
        entry.name === "README.md" || entry.name === "package.json" || /^_.*\.(?:ts|mjs)$/.test(entry.name),
        `unexpected top-level file in tests/: ${entry.name}`,
      );
      if (entry.name === "package.json") {
        const testsPkg = JSON.parse(readFileSync(join(testsRoot, "package.json"), "utf8")) as {
          private?: boolean;
          license?: string;
          type?: string;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        assert.equal(testsPkg.private, true);
        assert.equal(testsPkg.license, "AGPL-3.0-only");
        assert.equal(testsPkg.type, "module");
        assert.equal(testsPkg.dependencies, undefined, "tests/package.json must declare zero npm dependencies");
        assert.equal(testsPkg.devDependencies, undefined, "tests/package.json must declare zero npm devDependencies");
      }
    }
  }

  for (const requiredSuiteDir of ["contracts", "guardrails"]) {
    const dir = join(testsRoot, requiredSuiteDir);
    assert.ok(existsSync(dir), `tests/${requiredSuiteDir} must exist`);
    const suiteFiles = readdirSync(dir).filter((name) => name.endsWith(".test.ts"));
    assert.ok(suiteFiles.length >= 1, `tests/${requiredSuiteDir} must contain at least one *.test.ts file`);
  }

  const namingViolations: string[] = [];
  for (const absFile of walkFiles(testsRoot)) {
    const relFromTests = relative(testsRoot, absFile).replace(/\\/g, "/");
    const segments = relFromTests.split("/");
    if (segments.length === 1) continue;

    const topDir = segments[0]!;
    const fileName = segments[segments.length - 1]!;

    // Fixtures & golden snapshots may contain arbitrary static data files.
    if (segments.includes("fixtures") || segments.includes("snapshots")) continue;

    if (topDir === "bugs") {
      const ok =
        fileName === "README.md" ||
        /^[a-z0-9-]+-bugs\.test\.ts$/.test(fileName) ||
        /^[a-z0-9-]+-bugs\.md$/.test(fileName) ||
        /^_[A-Za-z0-9._-]+\.(?:ts|mjs)$/.test(fileName);
      if (!ok) namingViolations.push(`tests/${relFromTests}`);
    } else {
      const ok =
        fileName === "README.md" ||
        /^[A-Za-z0-9._-]+\.test\.ts$/.test(fileName) ||
        /^_[A-Za-z0-9._-]+\.(?:ts|mjs)$/.test(fileName);
      if (!ok) namingViolations.push(`tests/${relFromTests}`);
    }
  }
  assert.deepEqual(namingViolations, [], `tests/ naming convention violations:\n${namingViolations.join("\n")}`);

  // If tests/bugs/ exists, every <domain>-bugs.test.ts must have a matching <domain>-bugs.md ledger and vice versa.
  const bugsDir = join(testsRoot, "bugs");
  if (existsSync(bugsDir)) {
    const bugEntries = readdirSync(bugsDir);
    const testDomains = new Set(
      bugEntries.filter((f) => f.endsWith("-bugs.test.ts")).map((f) => f.slice(0, -"-bugs.test.ts".length)),
    );
    const docDomains = new Set(
      bugEntries.filter((f) => f.endsWith("-bugs.md")).map((f) => f.slice(0, -"-bugs.md".length)),
    );
    for (const d of testDomains) {
      assert.ok(docDomains.has(d), `tests/bugs/${d}-bugs.test.ts is missing companion ledger tests/bugs/${d}-bugs.md`);
    }
    for (const d of docDomains) {
      assert.ok(testDomains.has(d), `tests/bugs/${d}-bugs.md is missing executable repro tests/bugs/${d}-bugs.test.ts`);
    }
  }

  // Existing Windows CI E2E harnesses remain intact at their documented paths.
  assert.ok(existsSync(join(repoRoot, ".github/windows-agents/e2e.ts")));
  assert.ok(existsSync(join(repoRoot, ".github/windows-install-test.ps1")));
});

/** Replaces JS/TS comments and string literal bodies with spaces so code-level checks ignore prose/fixtures. */
function stripCommentsAndStrings(src: string): string {
  const out: string[] = [];
  let i = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i]!;
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? len : nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? len : end + 2;
      out.push(" ");
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      out.push(" ");
      while (i < len) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

test("guardrail: no committed .only(), early exit(0), assertion-free root tests, or unseeded Math.random() in safety/root suites", () => {
  const trackedTests = gitTrackedFiles().filter((f) => f.endsWith(".test.ts"));
  const rootTests = walkFiles(join(repoRoot, "tests"))
    .map((abs) => relative(repoRoot, abs).replace(/\\/g, "/"))
    .filter((rel) => rel.endsWith(".test.ts"));
  const allCandidateTests = [...new Set([...trackedTests, ...rootTests])];

  const onlyRe = new RegExp("\\b(?:test|describe|it)\\." + "only\\s*\\(");
  const exitZeroRe = new RegExp("\\bprocess\\." + "exit\\s*\\(\\s*0\\s*\\)");
  const mathRandomRe = new RegExp("\\bMath\\." + "random\\s*\\(");

  const onlyHits: string[] = [];
  const rootCheatHits: string[] = [];
  const randomHits: string[] = [];

  for (const rel of allCandidateTests) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    const code = stripCommentsAndStrings(readFileSync(abs, "utf8"));

    if (onlyRe.test(code)) {
      onlyHits.push(rel);
    }

    const isRootSuite = rel.startsWith("tests/");
    const isSafetySuite = /(?:^|\/)safety-[^/]+\.test\.ts$/.test(rel);

    if (isRootSuite) {
      if (exitZeroRe.test(code)) rootCheatHits.push(`${rel}: contains early exit(0)`);
      if (!/\bassert\b/.test(code)) rootCheatHits.push(`${rel}: contains no assert calls`);
    }

    if (isRootSuite || isSafetySuite) {
      if (mathRandomRe.test(code)) {
        randomHits.push(rel);
      }
    }
  }

  assert.deepEqual(onlyHits, [], `committed .only() filter found in test files: ${onlyHits.join(", ")}`);
  assert.deepEqual(rootCheatHits, [], `root test integrity violations:\n${rootCheatHits.join("\n")}`);
  assert.deepEqual(randomHits, [], `unseeded Math.random() found in root/safety test suites: ${randomHits.join(", ")}`);
});
