/**
 * Permanent deterministic regression, stress, guardrail, and real-Headless-Chrome E2E suite for Issue #42:
 *
 * - I42-BE-01: `commonBins` includes `~/.gemini/bin`, `getBuiltinSlashCommands("antigravity")` includes
 *   `/usage` and `/btw`, and `SAFE_IDEMPOTENT_READ_RPCS.has("host.quotas")` is `true`.
 * - I42-BE-02: `agy usage --json` 4-row TSV parsing, `< 1.5.22` unsupported subcommand detection,
 *   `windowMinutes`/`source` normalization, and `hasAntigravityOAuth` detection.
 * - I42-BE-03: Codex OAuth detection (strict API-key skip + JWT redaction), zero-network rollout
 *   `rate_limits` parsing, `parseCodexWhamUsageJson`, and bounded `fetchCodexWhamQuotas` fallback.
 * - I42-BE-04: Pi OAuth-only detection, Claude `.credentials.json` & macOS Keychain fallback
 *   (plain + hex-encoded UTF-8 JSON, non-darwin/env/missing-dir guards), `parseClaudeOAuthUsageJson`
 *   & `fetchClaudeOAuthQuotas`, and sanitized `detectGeminiCliOAuth`.
 * - I42-BE-05: Strict `sanitizeAccountLabel` redaction and 20-way concurrent non-blocking SWR (< 50ms)
 *   for `getAgentUsageReport` (`lite: true` & `lite: false`), `getDefaultOmpQuotas`, and `getHostOAuthQuotas`.
 * - I42-PROTO-01: `pickInlineQuotaSummary`, `sortQuotasForAgent`, `computeQuotaPace`,
 *   `evaluateQuotaAlerts` + deterministic `collectNewQuotaAlerts` (no magic time windows, 256 FIFO cap),
 *   and `groupHostQuotasForStatusBar`.
 * - I42-UI-01 / UI-42-01..05: `agentUsageStore` per-key isolation & 128 FIFO eviction,
 *   `StatusQuotaStrip` 152px chip width & `visibleCount = 0` aggregate pill, 6-tier
 *   `resolveLiveQuotaAnchorRect` detached-anchor recovery, ultra-short viewport `computeQuotaPopoverPlacement`,
 *   `z-index = 56` (`30 < 56 < 60`), `QUOTA_OVERLAY_OPEN_EVENT` + `shellStore` modal mutual exclusion,
 *   live `anchorEl` + `ResizeObserver` pane-head tracking, progressive `@container panehead` &
 *   `<= 1080px` voice narrowing, `ShellStatus` `memo(` + clutter removal, `PocketSwitch`/`PocketSelect`,
 *   mode-preserving `openUsageCard`, zero dangerous `:has()`, and zero `var(--primary)` + `#fff` contrast breaks.
 * - I42-PBT-01: Deterministic Mulberry32 seeded Property-Based Test suite (3,000 randomized cases +
 *   boundary mutation killers) across `pickInlineQuotaSummary`, `sortQuotasForAgent`, `computeQuotaPace`,
 *   `evaluateQuotaAlerts` + `collectNewQuotaAlerts`, and `computeVisibleQuotaChipCount` + `computeQuotaPopoverPlacement`.
 * - I42-CHROME-01: Real Headless Chrome E2E against built `apps/desktop/dist` (`?mock=1`) covering
 *   Light 1440×900, dynamic open-popover resize (`1440×900 -> 860×640 -> 1280×420 -> 1440×900`),
 *   Cmd+K mutual exclusion, Terminal mode non-switching `AgentUsageCard` + live `1440×900 -> 960×540` resize,
 *   and Dark 1440×900.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, AgentQuotaBar, AgentUsageReport } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const TEST_DIR = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = path.resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_DIST_DIR = path.resolve(DESKTOP_ROOT, "dist");
const DESKTOP_PKG_PATH = path.resolve(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const HOSTD_PKG_PATH = path.resolve(REPO_ROOT, "apps/hostd/package.json");
const HOSTD_PKG_URL = pathToFileURL(HOSTD_PKG_PATH).href;
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const STYLES_DIR = path.resolve(DESKTOP_ROOT, "src/styles");

const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const hostdRequire = createRequire(HOSTD_PKG_PATH);
const WsClient = hostdRequire("ws");
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-i42-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-i42-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-i42-stub:tauri-noop", shortCircuit: true };
    }
    if (specifier === "@xterm/xterm") {
      return { url: "herdr-i42-stub:xterm", shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/addon-")) {
      return { url: "herdr-i42-stub:xterm-addon", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-i42-stub:asset", shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }

    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if (
        (err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" &&
        parentIsRepo &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:") &&
        !specifier.startsWith("herdr-i42-stub:")
      ) {
        for (const [pkgUrl, req] of [
          [DESKTOP_PKG_URL, desktopRequire],
          [HOSTD_PKG_URL, hostdRequire],
        ] as const) {
          try {
            return nextResolve(specifier, { ...context, parentURL: pkgUrl });
          } catch {
            // fall through
          }
          try {
            const resolved = req.resolve(specifier);
            return { url: pathToFileURL(resolved).href, shortCircuit: true };
          } catch {
            // fall through
          }
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-i42-stub:asset" || url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-i42-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-i42-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-i42-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url === "herdr-i42-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal { constructor() {} }" };
    }
    if (url === "herdr-i42-stub:xterm-addon") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (url.startsWith("file://") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const [cleanUrl, queryPart] = url.split("?");
      const baseClean = cleanUrl!.split("#")[0]!;
      if (baseClean.endsWith(".tsx") || baseClean.endsWith(".ts")) {
        const fsPath = path.resolve(fileURLToPath(baseClean));
        if (fsPath !== THIS_FILE) {
          let src = readFileSync(fsPath, "utf8");
          if (queryPart === "i42-expose=agentUsageStore") {
            src += "\nexport { subscribeAgentUsageSnapshot };\n";
          }
          const out = ts.transpileModule(src, {
            fileName: fsPath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
    }
    return nextLoad(url, context);
  },
});

const protoMod = await import("@herdr-pocket/protocol");
const {
  SAFE_IDEMPOTENT_READ_RPCS,
  getBuiltinSlashCommands,
  pickInlineQuotaSummary,
  sortQuotasForAgent,
  computeQuotaPace,
  evaluateQuotaAlerts,
  groupHostQuotasForStatusBar,
  inferQuotaWindowMinutes,
  DEFAULT_QUOTA_WARN_REMAINING_PCT,
  DEFAULT_QUOTA_CRITICAL_REMAINING_PCT,
  QUOTA_ALERT_THRESHOLD_OPTIONS,
} = protoMod;

const { commonBins } = await import("../../apps/hostd/src/create.ts");
const {
  parseAgyUsageJson,
  isAgyUsageUnsupportedError,
  hasAntigravityOAuth,
  detectCodexOAuth,
  parseCodexRateLimits,
  parseCodexWhamUsageJson,
  readCodexRolloutRateLimits,
  fetchCodexWhamQuotas,
  detectPiOAuthProviders,
  detectClaudeOAuth,
  parseClaudeOAuthUsageJson,
  fetchClaudeOAuthQuotas,
  parseClaudeKeychainCredentialsJson,
  readClaudeOAuthFromMacosKeychain,
  detectGeminiCliOAuth,
  sanitizeAccountLabel,
  getHostOAuthQuotas,
  getAgentUsageReport,
  getDefaultOmpQuotas,
  clearUsageCachesForTest,
  CLAUDE_KEYCHAIN_SERVICE,
  HOST_QUOTAS_CACHE_MS,
} = await import("../../apps/hostd/src/usage.ts");

const agentUsageStoreMod = (await import(
  `${pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/agentUsageStore.ts")).href}?i42-expose=agentUsageStore`
)) as typeof import("../../apps/desktop/src/lib/agentUsageStore") & {
  subscribeAgentUsageSnapshot: (agentKey: string, listener: () => void) => () => void;
};

const {
  MAX_CACHED_USAGE_AGENTS,
  setAgentUsageSnapshot,
  getAgentUsageSnapshot,
  clearAgentUsageStoreForTest,
  subscribeAgentUsageSnapshot,
} = agentUsageStoreMod;

const {
  collectNewQuotaAlerts,
  quotaAlertPrefsStore,
  setQuotaAlertsEnabled,
  setQuotaAlertWarnPct,
  setHostQuotasSnapshot,
  subscribeQuotaAlertToast,
  clearHostQuotasStoreForTest,
  MAX_NOTIFIED_QUOTA_ALERTS,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/hostQuotasStore.ts")).href
)) as typeof import("../../apps/desktop/src/lib/hostQuotasStore");

const {
  QUOTA_OVERLAY_OPEN_EVENT,
  computeVisibleQuotaChipCount,
  resolveLiveQuotaAnchorRect,
  computeQuotaPopoverPlacement,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/components/StatusQuotaStrip.tsx")).href
)) as typeof import("../../apps/desktop/src/components/StatusQuotaStrip");

const EMOJI_RE = /[\p{Extended_Pictographic}]/u;
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
const YEAR_MS = 365 * DAY_MS;

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" }), "utf8").toString("base64url");
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${header}.${body}.placeholder-signature`;
}

function makeTestAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "dev-demo/hc:t1",
    deviceId: "dev-demo",
    source: "hc",
    localId: "t1",
    harness: "claude-code",
    title: "Demo Agent",
    where: "workspace",
    status: "idle",
    statusSince: 1_760_000_000_000,
    model: "claude-opus-4-6",
    ...overrides,
  };
}

function makeMockUsageReport(overrides: Partial<AgentUsageReport> = {}): AgentUsageReport {
  return {
    harness: "claude-code",
    model: "claude-opus-4-6",
    session: null,
    models: [],
    day24h: null,
    day7d: null,
    quotas: [],
    ...overrides,
  };
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function stripLineAndBlockComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function findSystemChrome(): string | null {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
};

function startStaticDistServer(distDir: string) {
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const decoded = decodeURIComponent(reqUrl.pathname);
    const rel = decoded.replace(/^\/+/, "");
    const candidate = path.resolve(distDir, rel || "index.html");
    if (!candidate.startsWith(distDir)) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    let filePath = candidate;
    if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
      if (decoded === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }
      filePath = path.join(distDir, "index.html");
    }
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
    try {
      const body = readFileSync(filePath);
      res.writeHead(200, {
        "Content-Type": mime,
        "Cache-Control": "no-store",
        Connection: "close",
      });
      res.end(body);
    } catch {
      res.writeHead(404, { Connection: "close" });
      res.end("not found");
    }
  });
  return server;
}

function parseCssRgb(raw: string): [number, number, number] | null {
  const m = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/.exec(raw);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance(rgb: [number, number, number]): number {
  const toLinear = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

// ============================================================================
// 1. I42-BE-01 — commonBins + ANTIGRAVITY_COMMANDS + SAFE_IDEMPOTENT_READ_RPCS
// ============================================================================

describe("I42-BE-01: commonBins, ANTIGRAVITY_COMMANDS & SAFE_IDEMPOTENT_READ_RPCS", () => {
  test("commonBins includes ~/.gemini/bin, Antigravity exposes /usage & /btw, and host.quotas is replay-safe", () => {
    const bins = commonBins("/home/demo");
    assert.ok(bins.includes("/home/demo/.gemini/bin"), "commonBins must include /home/demo/.gemini/bin for agy discovery");

    const agyCommands = getBuiltinSlashCommands("antigravity");
    const names = new Set(agyCommands.map((cmd) => cmd.name));
    assert.ok(names.has("/usage"), 'getBuiltinSlashCommands("antigravity") must include /usage');
    assert.ok(names.has("/btw"), 'getBuiltinSlashCommands("antigravity") must include /btw');

    const usageCmd = agyCommands.find((cmd) => cmd.name === "/usage");
    const btwCmd = agyCommands.find((cmd) => cmd.name === "/btw");
    assert.equal(usageCmd?.actionKind, "local_ui");
    assert.equal(btwCmd?.actionKind, "side_channel");

    assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has("host.quotas"), true, 'SAFE_IDEMPOTENT_READ_RPCS must include "host.quotas"');
  });
});

// ============================================================================
// 2. I42-BE-02 — agy usage --json TSV + < 1.5.22 downgrade + hasAntigravityOAuth
// ============================================================================

describe("I42-BE-02: agy usage --json TSV parsing, < 1.5.22 downgrade & Antigravity OAuth detection", () => {
  test("parseAgyUsageJson parses exact 4-row TSV with usedPct, provider, source, windowMinutes & ISO resetAt", () => {
    const resetWeekIso = "2026-12-18T12:00:00Z";
    const reset5hIso = "2026-12-11T20:00:00Z";
    const payload = JSON.stringify({
      status: "SUCCESS",
      email: "alice.dev@example.com",
      response: [
        `Gemini Models\tWeekly limit remaining\t97%\t${resetWeekIso}`,
        `Gemini Models\tFive hour limit remaining\t95%\t${reset5hIso}`,
        `Claude and GPT models\tWeekly limit remaining\t100%\t${resetWeekIso}`,
        `Claude and GPT models\tFive hour limit remaining\t100%\t${reset5hIso}`,
      ].join("\n"),
    });

    const bars = parseAgyUsageJson(payload);
    assert.equal(bars.length, 4, "must parse all 4 TSV rows");

    assert.equal(bars[0]!.provider, "google");
    assert.equal(bars[0]!.usedPct, 3);
    assert.equal(bars[0]!.source, "agy");
    assert.equal(bars[0]!.windowMinutes, 10_080);
    assert.equal(bars[0]!.label, "7d · Gemini");
    assert.equal(bars[0]!.resetAt, Date.parse(resetWeekIso));
    assert.equal(bars[0]!.account, "al***@example.com");

    assert.equal(bars[1]!.provider, "google");
    assert.equal(bars[1]!.usedPct, 5);
    assert.equal(bars[1]!.source, "agy");
    assert.equal(bars[1]!.windowMinutes, 300);
    assert.equal(bars[1]!.label, "5h · Gemini");
    assert.equal(bars[1]!.resetAt, Date.parse(reset5hIso));

    assert.equal(bars[2]!.provider, "claude");
    assert.equal(bars[2]!.usedPct, 0);
    assert.equal(bars[2]!.source, "agy");
    assert.equal(bars[2]!.windowMinutes, 10_080);
    assert.equal(bars[2]!.label, "7d · Claude/GPT");
    assert.equal(bars[2]!.resetAt, Date.parse(resetWeekIso));

    assert.equal(bars[3]!.provider, "claude");
    assert.equal(bars[3]!.usedPct, 0);
    assert.equal(bars[3]!.source, "agy");
    assert.equal(bars[3]!.windowMinutes, 300);
    assert.equal(bars[3]!.label, "5h · Claude/GPT");
    assert.equal(bars[3]!.resetAt, Date.parse(reset5hIso));

    // Malformed / non-SUCCESS / empty payloads degrade to [] without throwing.
    assert.deepEqual(parseAgyUsageJson("{not valid json"), []);
    assert.deepEqual(parseAgyUsageJson(JSON.stringify({ status: "ERROR", response: "failed" })), []);
    assert.deepEqual(parseAgyUsageJson(JSON.stringify({ status: "SUCCESS", response: "" })), []);
  });

  test("isAgyUsageUnsupportedError detects < 1.5.22 subcommand errors and hasAntigravityOAuth gates on non-empty creds", () => {
    assert.equal(isAgyUsageUnsupportedError('Error: unexpected argument "usage".'), true);
    assert.equal(isAgyUsageUnsupportedError("unrecognized subcommand 'usage'"), true);
    assert.equal(isAgyUsageUnsupportedError("unknown command: usage"), true);
    assert.equal(isAgyUsageUnsupportedError("connection timed out"), false);
    assert.equal(isAgyUsageUnsupportedError(""), false);

    const tmpHome = makeTempDir("hp-i42-agy-");
    try {
      assert.equal(hasAntigravityOAuth(tmpHome), false, "missing files must return false");

      const tokenDir = path.join(tmpHome, ".gemini", "antigravity-cli");
      mkdirSync(tokenDir, { recursive: true });
      const tokenPath = path.join(tokenDir, "antigravity-oauth-token");
      writeFileSync(tokenPath, "   \n", "utf8");
      assert.equal(hasAntigravityOAuth(tmpHome), false, "whitespace-only token file must return false");

      writeFileSync(tokenPath, "placeholder-oauth-token-value\n", "utf8");
      assert.equal(hasAntigravityOAuth(tmpHome), true, "non-empty token file must return true");

      // Also verify fallback via ~/.pi/agent/auth.json google-antigravity oauth entry.
      rmSync(tokenPath, { force: true });
      assert.equal(hasAntigravityOAuth(tmpHome), false);
      const piAgentDir = path.join(tmpHome, ".pi", "agent");
      mkdirSync(piAgentDir, { recursive: true });
      writeFileSync(
        path.join(piAgentDir, "auth.json"),
        JSON.stringify({ "google-antigravity": { type: "api_key", key: "placeholder-key" } }),
        "utf8",
      );
      assert.equal(hasAntigravityOAuth(tmpHome), false, "api_key entry must not qualify as Antigravity OAuth");
      writeFileSync(
        path.join(piAgentDir, "auth.json"),
        JSON.stringify({ "google-antigravity": { type: "oauth", access: "placeholder-access-token" } }),
        "utf8",
      );
      assert.equal(hasAntigravityOAuth(tmpHome), true, "pi google-antigravity oauth entry must return true");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 3. I42-BE-03 — Codex OAuth + rollout rate_limits + wham/usage + API-key skip
// ============================================================================

describe("I42-BE-03: Codex OAuth detection, rollout rate_limits & wham/usage fallback", () => {
  test("detectCodexOAuth skips API-key-only auth.json and redacts OAuth JWT claims without leaking raw email/token", () => {
    const tmpCodex = makeTempDir("hp-i42-codex-auth-");
    try {
      assert.deepEqual(detectCodexOAuth(tmpCodex), { isOAuth: false });

      // API-key-only mode
      writeFileSync(
        path.join(tmpCodex, "auth.json"),
        JSON.stringify({
          auth_mode: "api_key",
          OPENAI_API_KEY: "sk-placeholder-api-key-example-1234567890",
        }),
        "utf8",
      );
      assert.deepEqual(detectCodexOAuth(tmpCodex), { isOAuth: false });

      // Plain key without tokens object
      writeFileSync(
        path.join(tmpCodex, "auth.json"),
        JSON.stringify({ OPENAI_API_KEY: "sk-placeholder-api-key-example-1234567890" }),
        "utf8",
      );
      assert.deepEqual(detectCodexOAuth(tmpCodex), { isOAuth: false });

      // OAuth mode with JWT claims
      const rawEmail = "alice.codex@example.com";
      const fakeIdToken = makeFakeJwt({
        email: rawEmail,
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acct-demo-42",
          chatgpt_plan_type: "plus",
        },
      });
      const fakeAccessToken = makeFakeJwt({
        sub: "demo-user-42",
        "https://api.openai.com/auth": { chatgpt_account_id: "acct-demo-42" },
      });
      writeFileSync(
        path.join(tmpCodex, "auth.json"),
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            access_token: fakeAccessToken,
            id_token: fakeIdToken,
            account_id: "acct-demo-42",
          },
        }),
        "utf8",
      );

      const detected = detectCodexOAuth(tmpCodex);
      assert.equal(detected.isOAuth, true);
      assert.equal(detected.accountLabel, "al***@example.com");
      assert.equal(detected.accountId, "acct-demo-42");
      assert.ok(detected.accessToken, "internal detection retains accessToken for hostd probe");

      // Parsed quota bars must NEVER leak raw email or access/id tokens.
      const bars = parseCodexRateLimits(
        {
          plan_type: "plus",
          primary: { used_percent: 32, window_minutes: 300, resets_at: 1_765_500_000 },
          secondary: { used_percent: 14, window_minutes: 10_080, resets_at: 1_766_000_000 },
        },
        detected.accountLabel,
      );
      const serialized = JSON.stringify(bars);
      assert.equal(serialized.includes(rawEmail), false, "raw email must never appear in parsed bars");
      assert.equal(serialized.includes(fakeAccessToken), false, "access_token must never appear in parsed bars");
      assert.equal(serialized.includes(fakeIdToken), false, "id_token must never appear in parsed bars");
    } finally {
      rmSync(tmpCodex, { recursive: true, force: true });
    }
  });

  test("readCodexRolloutRateLimits reads latest event_msg.token_count.payload.rate_limits from rollout jsonl", async () => {
    const tmpCodex = makeTempDir("hp-i42-codex-rollout-");
    try {
      const sessDir = path.join(tmpCodex, "sessions", "2026", "12", "11");
      mkdirSync(sessDir, { recursive: true });
      const rolloutPath = path.join(sessDir, "rollout-2026-12-11T10-00-00-sess-demo42.jsonl");
      const lines = [
        JSON.stringify({ type: "session_meta", payload: { id: "sess-demo42" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", rate_limits: null } }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "pro",
              primary: { used_percent: 41.5, window_minutes: 300, resets_at: 1_765_500_000 },
              secondary: { used_percent: 19.0, window_minutes: 10_080, resets_at: 1_766_100_000 },
            },
          },
        }),
      ];
      writeFileSync(rolloutPath, `${lines.join("\n")}\n`, "utf8");

      const bars = await readCodexRolloutRateLimits(tmpCodex, {
        sessionId: "codex:sess-demo42",
        account: "alice.codex@example.com",
      });
      assert.equal(bars.length, 2);
      assert.equal(bars[0]!.provider, "openai");
      assert.equal(bars[0]!.source, "codex");
      assert.equal(bars[0]!.windowMinutes, 300);
      assert.equal(bars[0]!.usedPct, 41.5);
      assert.equal(bars[0]!.account, "al***@example.com");
      assert.equal(bars[0]!.note, "pro");
      assert.equal(bars[0]!.resetAt, 1_765_500_000 * 1000);

      assert.equal(bars[1]!.provider, "openai");
      assert.equal(bars[1]!.source, "codex");
      assert.equal(bars[1]!.windowMinutes, 10_080);
      assert.equal(bars[1]!.usedPct, 19);
      assert.equal(bars[1]!.resetAt, 1_766_100_000 * 1000);
    } finally {
      rmSync(tmpCodex, { recursive: true, force: true });
    }
  });

  test("parseCodexWhamUsageJson and fetchCodexWhamQuotas handle success, 401 & network errors cleanly", async () => {
    const whamBody = JSON.stringify({
      plan_type: "plus",
      rate_limit: {
        primary_window: {
          used_percent: 84,
          limit_window_seconds: 18_000,
          reset_after_seconds: 3_600,
        },
        secondary_window: {
          used_percent: 24,
          limit_window_seconds: 604_800,
          reset_after_seconds: 432_000,
        },
      },
    });

    const directParsed = parseCodexWhamUsageJson(whamBody, "codex.user@example.com");
    assert.equal(directParsed.length, 2);
    assert.equal(directParsed[0]!.provider, "openai");
    assert.equal(directParsed[0]!.source, "codex");
    assert.equal(directParsed[0]!.windowMinutes, 300);
    assert.equal(directParsed[0]!.usedPct, 84);
    assert.equal(directParsed[0]!.account, "co***@example.com");
    assert.equal(directParsed[1]!.windowMinutes, 10_080);
    assert.equal(directParsed[1]!.usedPct, 24);
    assert.deepEqual(parseCodexWhamUsageJson("invalid-json"), []);

    let capturedHeaders: Record<string, string> = {};
    const okFetch = (async (_url: unknown, init?: RequestInit) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(whamBody, { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    const fakeToken = "placeholder-codex-token-must-never-leak";
    const fetched = await fetchCodexWhamQuotas({
      accessToken: fakeToken,
      accountId: "acct-demo-99",
      accountLabel: "codex.user@example.com",
      fetchImpl: okFetch,
    });
    assert.equal(capturedHeaders["Authorization"], `Bearer ${fakeToken}`);
    assert.equal(capturedHeaders["ChatGPT-Account-Id"], "acct-demo-99");
    assert.equal(fetched.length, 2);
    assert.equal(JSON.stringify(fetched).includes(fakeToken), false, "token must never appear in fetched bars");

    const unauthFetch = (async () => new Response("unauthorized", { status: 401 })) as typeof fetch;
    assert.deepEqual(
      await fetchCodexWhamQuotas({ accessToken: fakeToken, fetchImpl: unauthFetch }),
      [],
      "401 must degrade silently to []",
    );

    const errFetch = (async () => {
      throw new Error("ECONNRESET");
    }) as typeof fetch;
    assert.deepEqual(
      await fetchCodexWhamQuotas({ accessToken: fakeToken, fetchImpl: errFetch }),
      [],
      "network failure must swallow cleanly and return []",
    );
  });
});

// ============================================================================
// 4. I42-BE-04 — Pi OAuth + Claude file & macOS Keychain + Gemini OAuth
// ============================================================================

describe("I42-BE-04: Pi OAuth, Claude file & macOS Keychain fallback, Claude usage parser & Gemini OAuth", () => {
  test("detectPiOAuthProviders returns ONLY type === 'oauth' entries with sanitized accounts", () => {
    const tmpPi = makeTempDir("hp-i42-pi-");
    try {
      const agentDir = path.join(tmpPi, "agent");
      mkdirSync(agentDir, { recursive: true });
      writeFileSync(
        path.join(agentDir, "auth.json"),
        JSON.stringify({
          "openai-codex": {
            type: "oauth",
            access: "placeholder-pi-codex-token",
            email: "pi.codex@example.com",
            accountId: "acct-pi-1",
          },
          anthropic: {
            type: "oauth",
            access_token: "placeholder-pi-claude-token",
            email: "pi.claude@example.com",
          },
          deepseek: {
            type: "api_key",
            key: "sk-placeholder-deepseek-example-1234567890",
          },
          openrouter: {
            type: "api_key",
            key: "sk-placeholder-openrouter-example-1234567890",
          },
          broken: "not-an-object",
        }),
        "utf8",
      );

      const providers = detectPiOAuthProviders(tmpPi);
      assert.deepEqual(
        providers.map((p) => p.provider),
        ["openai-codex", "anthropic"],
        "must filter out api_key and malformed entries",
      );
      assert.equal(providers[0]!.account, "pi***@example.com");
      assert.equal(providers[0]!.accountId, "acct-pi-1");
      assert.equal(providers[1]!.account, "pi***@example.com");
    } finally {
      rmSync(tmpPi, { recursive: true, force: true });
    }
  });

  test("detectClaudeOAuth honors .credentials.json on clean env and skips when ANTHROPIC_API_KEY or 3rd-party BASE_URL is set", () => {
    const tmpClaude = makeTempDir("hp-i42-claude-");
    try {
      writeFileSync(
        path.join(tmpClaude, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: "placeholder-claude-oauth-token",
            email: "claude.dev@example.com",
          },
        }),
        "utf8",
      );

      const clean = detectClaudeOAuth(tmpClaude, {});
      assert.equal(clean.isOAuth, true);
      assert.equal(clean.accessToken, "placeholder-claude-oauth-token");
      assert.equal(clean.account, "cl***@example.com");

      const officialUrl = detectClaudeOAuth(tmpClaude, {
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      });
      assert.equal(officialUrl.isOAuth, true, "official api.anthropic.com URL must allow OAuth");

      const withApiKey = detectClaudeOAuth(tmpClaude, {
        ANTHROPIC_API_KEY: "sk-ant-placeholder-example-1234567890123456",
      });
      assert.deepEqual(withApiKey, { isOAuth: false });

      const withThirdPartyUrl = detectClaudeOAuth(tmpClaude, {
        ANTHROPIC_BASE_URL: "https://gateway.example.com/anthropic",
      });
      assert.deepEqual(withThirdPartyUrl, { isOAuth: false });
    } finally {
      rmSync(tmpClaude, { recursive: true, force: true });
    }
  });

  test("parseClaudeKeychainCredentialsJson & readClaudeOAuthFromMacosKeychain cover plain/hex JSON, platform/env/dir guards & error swallowing", async () => {
    const plainJson = JSON.stringify({
      claudeAiOauth: {
        accessToken: "placeholder-keychain-token",
        email: "keychain.dev@example.com",
      },
    });
    const parsedPlain = parseClaudeKeychainCredentialsJson(plainJson);
    assert.equal(parsedPlain.isOAuth, true);
    assert.equal(parsedPlain.accessToken, "placeholder-keychain-token");
    assert.equal(parsedPlain.account, "ke***@example.com");

    // macOS `security -w` hex-encoded UTF-8 JSON (e.g. containing newline/non-ASCII)
    const hexPayload = Buffer.from(`${plainJson}\n`, "utf8").toString("hex");
    const parsedHex = parseClaudeKeychainCredentialsJson(hexPayload);
    assert.equal(parsedHex.isOAuth, true);
    assert.equal(parsedHex.accessToken, "placeholder-keychain-token");
    assert.equal(parsedHex.account, "ke***@example.com");

    // Token-shaped account field must be redacted out
    const tokenAsAccount = parseClaudeKeychainCredentialsJson(
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "placeholder-keychain-token-2",
          account: "Bearer must-never-leak-token-value",
        },
      }),
    );
    assert.equal(tokenAsAccount.isOAuth, true);
    assert.equal(tokenAsAccount.account, undefined);
    assert.deepEqual(parseClaudeKeychainCredentialsJson("not-json-not-hex!!"), { isOAuth: false });

    const tmpClaudeDir = makeTempDir("hp-i42-keychain-");
    const missingDir = path.join(tmpClaudeDir, "does-not-exist");
    try {
      let execCalls = 0;
      const countingExec = async () => {
        execCalls += 1;
        return { stdout: plainJson };
      };

      // Non-darwin skips without calling execSecurity
      assert.deepEqual(
        await readClaudeOAuthFromMacosKeychain({
          platform: "linux",
          claudeHome: tmpClaudeDir,
          env: {},
          execSecurity: countingExec,
        }),
        { isOAuth: false },
      );
      assert.equal(execCalls, 0, "non-darwin must not invoke execSecurity");

      // ANTHROPIC_API_KEY skips without calling execSecurity
      assert.deepEqual(
        await readClaudeOAuthFromMacosKeychain({
          platform: "darwin",
          claudeHome: tmpClaudeDir,
          env: { ANTHROPIC_API_KEY: "sk-ant-placeholder-example-1234567890123456" },
          execSecurity: countingExec,
        }),
        { isOAuth: false },
      );
      assert.equal(execCalls, 0, "ANTHROPIC_API_KEY must skip Keychain lookup");

      // Missing ~/.claude directory skips without calling execSecurity
      assert.deepEqual(
        await readClaudeOAuthFromMacosKeychain({
          platform: "darwin",
          claudeHome: missingDir,
          env: {},
          execSecurity: countingExec,
        }),
        { isOAuth: false },
      );
      assert.equal(execCalls, 0, "missing claudeHome must skip Keychain lookup");

      // Error/timeout from execSecurity swallows silently
      assert.deepEqual(
        await readClaudeOAuthFromMacosKeychain({
          platform: "darwin",
          claudeHome: tmpClaudeDir,
          env: {},
          execSecurity: async () => {
            throw new Error("security: SecKeychainSearchCopyNext: item not found");
          },
        }),
        { isOAuth: false },
      );

      // Valid mocked stdout on darwin returns sanitized OAuth detection with exact CLI args
      let seenFile = "";
      let seenArgs: readonly string[] = [];
      const res = await readClaudeOAuthFromMacosKeychain({
        platform: "darwin",
        claudeHome: tmpClaudeDir,
        env: {},
        execSecurity: async (file, args) => {
          seenFile = file;
          seenArgs = args;
          return { stdout: hexPayload };
        },
      });
      assert.equal(seenFile, "/usr/bin/security");
      assert.deepEqual(seenArgs, ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"]);
      assert.equal(res.isOAuth, true);
      assert.equal(res.account, "ke***@example.com");
      assert.equal(res.accessToken, "placeholder-keychain-token");
    } finally {
      rmSync(tmpClaudeDir, { recursive: true, force: true });
    }
  });

  test("parseClaudeOAuthUsageJson, fetchClaudeOAuthQuotas & detectGeminiCliOAuth normalize windows & redact secrets", async () => {
    const reset5h = "2026-12-11T19:00:00Z";
    const reset7d = "2026-12-18T19:00:00Z";

    // Fraction (0..1) input
    const fracBars = parseClaudeOAuthUsageJson(
      JSON.stringify({
        five_hour: { utilization: 0.25, resets_at: reset5h },
        seven_day: { utilization: 0.125, resets_at: reset7d },
      }),
      "claude.user@example.com",
    );
    assert.equal(fracBars.length, 2);
    assert.equal(fracBars[0]!.provider, "claude");
    assert.equal(fracBars[0]!.source, "claude");
    assert.equal(fracBars[0]!.usedPct, 25);
    assert.equal(fracBars[0]!.windowMinutes, 300);
    assert.equal(fracBars[0]!.resetAt, Date.parse(reset5h));
    assert.equal(fracBars[0]!.account, "cl***@example.com");
    assert.equal(fracBars[1]!.usedPct, 12.5);
    assert.equal(fracBars[1]!.windowMinutes, 10_080);

    // Percent (0..100) input
    const pctBody = JSON.stringify({
      five_hour: { utilization: 62, resets_at: reset5h },
      seven_day: { utilization: 18, resets_at: reset7d },
    });
    const pctBars = parseClaudeOAuthUsageJson(pctBody);
    assert.equal(pctBars[0]!.usedPct, 62);
    assert.equal(pctBars[0]!.windowMinutes, 300);
    assert.equal(pctBars[1]!.usedPct, 18);
    assert.equal(pctBars[1]!.windowMinutes, 10_080);

    // fetchClaudeOAuthQuotas headers + error handling
    let headersSeen: Record<string, string> = {};
    const fetched = await fetchClaudeOAuthQuotas({
      accessToken: "placeholder-anthropic-oauth-token",
      account: "claude.user@example.com",
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        headersSeen = (init?.headers ?? {}) as Record<string, string>;
        return new Response(pctBody, { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(headersSeen["anthropic-beta"], "oauth-2025-04-20");
    assert.equal(headersSeen["Authorization"], "Bearer placeholder-anthropic-oauth-token");
    assert.equal(fetched.length, 2);
    assert.equal(fetched[0]!.usedPct, 62);
    assert.deepEqual(
      await fetchClaudeOAuthQuotas({
        accessToken: "placeholder-anthropic-oauth-token",
        fetchImpl: (async () => new Response("denied", { status: 403 })) as typeof fetch,
      }),
      [],
    );

    // detectGeminiCliOAuth returns sanitized account only, zero raw tokens
    const tmpGeminiHome = makeTempDir("hp-i42-gemini-");
    try {
      assert.deepEqual(detectGeminiCliOAuth(tmpGeminiHome), { isOAuth: false });
      const gemDir = path.join(tmpGeminiHome, ".gemini");
      mkdirSync(gemDir, { recursive: true });
      const fakeAccess = "ya29.placeholder-gemini-access-token-must-never-leak";
      const fakeRefresh = "placeholder-gemini-refresh-token-must-never-leak";
      const fakeId = makeFakeJwt({ email: "gemini.dev@example.com" });
      writeFileSync(
        path.join(gemDir, "oauth_creds.json"),
        JSON.stringify({
          access_token: fakeAccess,
          refresh_token: fakeRefresh,
          id_token: fakeId,
        }),
        "utf8",
      );
      const gem = detectGeminiCliOAuth(tmpGeminiHome);
      assert.equal(gem.isOAuth, true);
      assert.equal(gem.account, "ge***@example.com");
      const gemJson = JSON.stringify(gem);
      assert.equal(gemJson.includes(fakeAccess), false, "access_token must never leak");
      assert.equal(gemJson.includes(fakeRefresh), false, "refresh_token must never leak");
      assert.equal(gemJson.includes("gemini.dev@example.com"), false, "raw email must never leak");
    } finally {
      rmSync(tmpGeminiHome, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 5. I42-BE-05 — Strict Redaction + 20-Way Non-Blocking SWR (< 50ms)
// ============================================================================

describe("I42-BE-05: strict account redaction & 20-way non-blocking SWR (< 50ms)", () => {
  test("sanitizeAccountLabel masks emails and rejects JWT/Bearer/API-key/token-shaped strings", () => {
    assert.equal(sanitizeAccountLabel("alice.dev@example.com"), "al***@example.com");
    assert.equal(sanitizeAccountLabel("ab@example.com"), "***@example.com");
    assert.equal(sanitizeAccountLabel("plus"), "plus");
    assert.equal(sanitizeAccountLabel("   "), undefined);
    assert.equal(sanitizeAccountLabel(makeFakeJwt({ sub: "x" })), undefined);
    assert.equal(sanitizeAccountLabel("Bearer placeholder-token-value"), undefined);
    assert.equal(sanitizeAccountLabel(`${"sk"}-placeholder-token-1234567890`), undefined);
    assert.equal(sanitizeAccountLabel(`${"AI"}${"za"}PlaceholderKey123456789012345678901`), undefined);
    assert.equal(sanitizeAccountLabel("ya29.placeholder-oauth-token"), undefined);
  });

  test("20-way concurrent agent.usage (lite & full), host.quotas & getDefaultOmpQuotas finish in < 50ms and lite never calls readOmpQuotas", async () => {
    const prevCodexHome = process.env.CODEX_HOME;
    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const tmpRoot = makeTempDir("hp-i42-swr-");
    const tmpCodex = path.join(tmpRoot, "codex");
    const tmpClaude = path.join(tmpRoot, "claude-empty");
    mkdirSync(path.join(tmpCodex, "sessions", "2026", "12", "11"), { recursive: true });
    mkdirSync(tmpClaude, { recursive: true });

    writeFileSync(
      path.join(tmpCodex, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          access_token: makeFakeJwt({ email: "swr.dev@example.com" }),
          id_token: makeFakeJwt({ email: "swr.dev@example.com" }),
        },
      }),
      "utf8",
    );
    writeFileSync(
      path.join(tmpCodex, "sessions", "2026", "12", "11", "rollout-2026-12-11-swr1.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            plan_type: "pro",
            primary: { used_percent: 28, window_minutes: 300, resets_at: Math.floor((Date.now() + 3 * HOUR_MS) / 1000) },
          },
        },
      })}\n`,
      "utf8",
    );

    process.env.CODEX_HOME = tmpCodex;
    process.env.CLAUDE_CONFIG_DIR = tmpClaude;
    clearUsageCachesForTest();

    try {
      assert.equal(HOST_QUOTAS_CACHE_MS, 60_000);
      const codexAgent = makeTestAgent({ harness: "codex", model: "gpt-5.3-codex", sessionKey: "codex:swr1" });

      // 20-way concurrent cold non-blocking SWR checks across all entry points MUST finish in < 50ms.
      const t0 = performance.now();
      const [liteReports, fullReports, hostSnapList, defaultOmpList] = await Promise.all([
        Promise.all(Array.from({ length: 20 }, () => getAgentUsageReport(codexAgent, { lite: true }))),
        Promise.all(Array.from({ length: 20 }, () => getAgentUsageReport(codexAgent, { lite: false }))),
        Promise.resolve(Array.from({ length: 20 }, () => getHostOAuthQuotas({ forceRefresh: true }))),
        Promise.all(Array.from({ length: 20 }, () => getDefaultOmpQuotas({ harness: "codex", model: "gpt-5.3-codex" }))),
      ]);
      const elapsedMs = performance.now() - t0;

      assert.equal(liteReports.length, 20);
      assert.equal(fullReports.length, 20);
      assert.equal(hostSnapList.length, 20);
      assert.equal(defaultOmpList.length, 20);
      assert.ok(
        elapsedMs < 50,
        `80 concurrent SWR calls (20 lite + 20 full + 20 host.quotas + 20 defaultOmp) must complete in < 50ms, took ${elapsedMs.toFixed(2)}ms`,
      );

      // Let the single-flight background local Codex rollout reader warm the SWR cache (pure local disk).
      const deadline = performance.now() + 2_000;
      while (getHostOAuthQuotas().quotas.length === 0 && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const warmedHost = getHostOAuthQuotas();
      assert.ok(warmedHost.quotas.some((b) => b.provider === "openai" && b.source === "codex"), "warmed host.quotas must contain local codex rollout bar");
      assert.ok(warmedHost.sources.includes("codex"));
      assert.ok(warmedHost.updatedAt > 0);

      // Verify `lite: true` returns warm cached quotas immediately WITHOUT invoking `opts.readOmpQuotas`!
      let customReaderCalls = 0;
      const customReader = async (): Promise<AgentQuotaBar[]> => {
        customReaderCalls += 1;
        return [{ provider: "claude", label: "5h", usedPct: 10 }];
      };
      const liteWarm = await getAgentUsageReport(codexAgent, {
        lite: true,
        readOmpQuotas: customReader,
      });
      assert.equal(customReaderCalls, 0, "lite: true must NEVER invoke opts.readOmpQuotas");
      assert.ok(
        liteWarm.quotas.some((b) => b.provider === "openai" && b.usedPct === 28),
        "lite: true must immediately serve warm cached quotas",
      );

      // Contrast: non-lite mode DOES invoke opts.readOmpQuotas when explicitly provided.
      const fullCustom = await getAgentUsageReport(codexAgent, {
        lite: false,
        readOmpQuotas: customReader,
      });
      assert.equal(customReaderCalls, 1);
      assert.equal(fullCustom.quotas[0]?.provider, "claude");
    } finally {
      clearUsageCachesForTest();
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 6. I42-PROTO-01 — Protocol Quota Summary, Pace, Alerts & Status-Bar Grouping
// ============================================================================

describe("I42-PROTO-01: pickInlineQuotaSummary, sortQuotasForAgent, computeQuotaPace, evaluateQuotaAlerts & groupHostQuotasForStatusBar", () => {
  test("pickInlineQuotaSummary & sortQuotasForAgent prevent cross-provider contamination and emit zero emoji", () => {
    const nowMs = 1_765_000_000_000;
    const hostBars: AgentQuotaBar[] = [
      { provider: "google", source: "agy", account: "al***@example.com", label: "7d · Gemini", usedPct: 3, windowMinutes: 10_080, resetAt: nowMs + 6 * DAY_MS },
      { provider: "google", source: "agy", account: "al***@example.com", label: "5h · Gemini", usedPct: 5, windowMinutes: 300, resetAt: nowMs + 4 * HOUR_MS },
      { provider: "claude", source: "agy", account: "al***@example.com", label: "5h · Claude/GPT", usedPct: 12, windowMinutes: 300, resetAt: nowMs + 4 * HOUR_MS },
      { provider: "claude", source: "agy", account: "al***@example.com", label: "7d · Claude/GPT", usedPct: 6, windowMinutes: 10_080, resetAt: nowMs + 6 * DAY_MS },
      { provider: "openai", source: "codex", account: "al***@example.com", label: "5h窗口", usedPct: 84, windowMinutes: 300, resetAt: nowMs + 1 * HOUR_MS },
      { provider: "openai", source: "codex", account: "al***@example.com", label: "周额度", usedPct: 24, windowMinutes: 10_080, resetAt: nowMs + 5 * DAY_MS },
      { provider: "anthropic", source: "claude", account: "al***@example.com", label: "5 小时滑动窗口", usedPct: 35, windowMinutes: 300, resetAt: nowMs + 2 * HOUR_MS },
      { provider: "anthropic", source: "claude", account: "al***@example.com", label: "7 天周额度", usedPct: 18, windowMinutes: 10_080, resetAt: nowMs + 4 * DAY_MS },
    ];

    // 1. Antigravity + Gemini model -> Google/Gemini AGY pool
    const agyGemini = pickInlineQuotaSummary(hostBars, "antigravity", "gemini-2.5-pro", nowMs);
    assert.ok(agyGemini);
    assert.equal(agyGemini.providerKey, "google");
    assert.equal(agyGemini.items[0]!.remainPct, 95);
    assert.equal(agyGemini.items[1]!.remainPct, 97);
    assert.equal(EMOJI_RE.test(`${agyGemini.compactText} ${agyGemini.shortText} ${agyGemini.tooltip}`), false);

    // 2. Antigravity + Claude/GPT model -> Claude/GPT AGY pool
    const agyClaude = pickInlineQuotaSummary(hostBars, "antigravity", "claude-opus-4-6", nowMs);
    assert.ok(agyClaude);
    assert.equal(agyClaude.providerKey, "claude");
    assert.equal(agyClaude.items[0]!.remainPct, 88);
    assert.equal(agyClaude.items[1]!.remainPct, 94);

    // 3. Codex -> OpenAI pool (16% remaining -> bad tone)
    const codexSummary = pickInlineQuotaSummary(hostBars, "codex", "gpt-5.3-codex", nowMs);
    assert.ok(codexSummary);
    assert.equal(codexSummary.providerKey, "openai");
    assert.equal(codexSummary.tone, "bad");
    assert.equal(codexSummary.minRemainPct, 16);
    assert.equal(EMOJI_RE.test(`${codexSummary.compactText} ${codexSummary.shortText} ${codexSummary.tooltip}`), false);

    // 4. Claude Code + Claude model -> native Claude bars (NOT AGY Claude/GPT bars!)
    const claudeSummary = pickInlineQuotaSummary(hostBars, "claude-code", "claude-opus-4-6", nowMs);
    assert.ok(claudeSummary);
    assert.equal(claudeSummary.providerKey, "claude");
    assert.equal(claudeSummary.items[0]!.remainPct, 65);
    assert.equal(claudeSummary.items[1]!.remainPct, 82);

    // 5. Claude Code running DeepSeek API-key model -> null (ZERO cross-contamination!)
    const deepseekOnClaude = pickInlineQuotaSummary(hostBars, "claude-code", "deepseek-reasoner", nowMs);
    assert.equal(deepseekOnClaude, null, "DeepSeek API-key model on Claude Code must NEVER show Anthropic/OpenAI OAuth quotas");

    // 6. sortQuotasForAgent preserves all bars without mutating input, matching provider & 5h-before-7d first
    const snapshotBefore = hostBars.map((b) => `${b.provider}:${b.label}`);
    const sortedCodex = sortQuotasForAgent(hostBars, "codex", "gpt-5.3-codex");
    assert.deepEqual(
      hostBars.map((b) => `${b.provider}:${b.label}`),
      snapshotBefore,
      "sortQuotasForAgent must not mutate input",
    );
    assert.equal(sortedCodex.length, hostBars.length);
    assert.equal(sortedCodex[0]!.provider, "openai");
    assert.equal(sortedCodex[0]!.label, "5h窗口");
    assert.equal(sortedCodex[1]!.provider, "openai");
    assert.equal(sortedCodex[1]!.label, "周额度");
  });

  test("computeQuotaPace covers relaxed/on_track/fast/exhausted, early-window suppression & ±24h/±1y clock shifts", () => {
    const nowMs = 1_765_000_000_000;
    const win5h = 300;

    // inferQuotaWindowMinutes checks
    assert.equal(inferQuotaWindowMinutes({ label: "custom", windowMinutes: 420 }), 420);
    assert.equal(inferQuotaWindowMinutes({ label: "5h · Gemini" }), 300);
    assert.equal(inferQuotaWindowMinutes({ label: "7 天周额度" }), 10_080);
    assert.equal(inferQuotaWindowMinutes({ label: "24h 限额" }), 1_440);
    assert.equal(inferQuotaWindowMinutes({ label: "30d 月额度" }), 43_200);

    // Relaxed: 50% elapsed (2.5h left), 20% used -> delta -30%
    const relaxed = computeQuotaPace(20, nowMs + 150 * MIN_MS, win5h, nowMs);
    assert.ok(relaxed);
    assert.equal(relaxed.status, "relaxed");
    assert.equal(relaxed.elapsedPct, 50);
    assert.equal(relaxed.label, "节奏充裕");
    assert.equal(relaxed.projectedExhaustText, undefined);

    // On track: 50% elapsed, 52% used -> delta +2%
    const onTrack = computeQuotaPace(52, nowMs + 150 * MIN_MS, win5h, nowMs);
    assert.ok(onTrack);
    assert.equal(onTrack.status, "on_track");
    assert.equal(onTrack.label, "节奏正常");

    // Fast: 40% elapsed (3h remaining of 5h), 80% used -> delta +40%, projected exhaustion ~30m
    const fast = computeQuotaPace(80, nowMs + 180 * MIN_MS, win5h, nowMs);
    assert.ok(fast);
    assert.equal(fast.status, "fast");
    assert.equal(fast.elapsedPct, 40);
    assert.equal(fast.paceDeltaPct, 40);
    assert.equal(fast.label, "消耗偏快 +40%");
    assert.ok(fast.projectedExhaustInMs && fast.projectedExhaustInMs > 0);
    assert.match(fast.projectedExhaustText ?? "", /^预计 .+ 后耗尽$/);

    // Exhausted
    const exhausted = computeQuotaPace(100, nowMs + 120 * MIN_MS, win5h, nowMs);
    assert.ok(exhausted);
    assert.equal(exhausted.status, "exhausted");
    assert.equal(exhausted.label, "已耗尽");

    // Early-window suppression: elapsed 1% (< 3%) and used 12% (< 15%) -> suppressed to on_track
    const early = computeQuotaPace(12, nowMs + 297 * MIN_MS, win5h, nowMs);
    assert.ok(early);
    assert.equal(early.status, "on_track");
    assert.equal(early.label, "节奏正常");

    // Missing/stale/extreme clock skew (±24h, ±1y) -> null
    assert.equal(computeQuotaPace(40, undefined, win5h, nowMs), null);
    assert.equal(computeQuotaPace(40, nowMs + 60 * MIN_MS, undefined, nowMs), null);
    assert.equal(computeQuotaPace(40, nowMs - 1_000, win5h, nowMs), null, "stale resetAt must return null");
    assert.equal(computeQuotaPace(40, nowMs + DAY_MS, win5h, nowMs), null, "+24h ahead of 5h window must return null");
    assert.equal(computeQuotaPace(40, nowMs - DAY_MS, win5h, nowMs), null, "-24h stale must return null");
    assert.equal(computeQuotaPace(40, nowMs + YEAR_MS, win5h, nowMs), null, "+1y clock skew must return null");
    assert.equal(computeQuotaPace(40, nowMs - YEAR_MS, win5h, nowMs), null, "-1y clock skew must return null");
  });

  test("evaluateQuotaAlerts & collectNewQuotaAlerts enforce deterministic alertKey (no magic time windows), escalation, reset unlock & 256 FIFO cap", () => {
    assert.equal(DEFAULT_QUOTA_WARN_REMAINING_PCT, 20);
    assert.equal(DEFAULT_QUOTA_CRITICAL_REMAINING_PCT, 10);
    assert.deepEqual([...QUOTA_ALERT_THRESHOLD_OPTIONS], [10, 20, 30]);
    assert.equal(MAX_NOTIFIED_QUOTA_ALERTS, 256);

    const nowMs = 1_765_000_000_000;
    const reset1 = nowMs + 2 * HOUR_MS;
    const barWarn: AgentQuotaBar = {
      provider: "openai",
      source: "codex",
      account: "al***@example.com",
      label: "5h窗口",
      usedPct: 84, // 16% remaining
      windowMinutes: 300,
      resetAt: reset1,
    };

    // Thresholds 10 / 20 / 30 + monotonic critical <= warn clamping
    assert.equal(evaluateQuotaAlerts([barWarn], { warnRemainingPct: 10, nowMs }).length, 0, "16% remaining > 10% threshold");
    const at20 = evaluateQuotaAlerts([barWarn], { warnRemainingPct: 20, nowMs });
    assert.equal(at20.length, 1);
    assert.equal(at20[0]!.severity, "warn");
    const at30 = evaluateQuotaAlerts([barWarn], { warnRemainingPct: 30, nowMs });
    assert.equal(at30.length, 1);
    assert.equal(at30[0]!.severity, "warn");

    // MUT-02: exact equality boundaries (remainPct <= warn / critical / exhausted, never strict <)
    const exactWarn = evaluateQuotaAlerts([{ ...barWarn, usedPct: 80 }], { warnRemainingPct: 20, nowMs });
    assert.equal(exactWarn.length, 1, "remainPct === 20 (usedPct=80) must trigger warn at warnRemainingPct=20");
    assert.equal(exactWarn[0]!.severity, "warn");
    assert.equal(
      evaluateQuotaAlerts([{ ...barWarn, usedPct: 79.9 }], { warnRemainingPct: 20, nowMs }).length,
      0,
      "remainPct === 20.1 (usedPct=79.9) must NOT trigger warn at warnRemainingPct=20",
    );
    const exactCritical = evaluateQuotaAlerts([{ ...barWarn, usedPct: 90 }], { warnRemainingPct: 20, nowMs });
    assert.equal(exactCritical.length, 1);
    assert.equal(exactCritical[0]!.severity, "critical", "remainPct === 10 (usedPct=90) must trigger critical");
    const justAboveCritical = evaluateQuotaAlerts([{ ...barWarn, usedPct: 89.9 }], { warnRemainingPct: 20, nowMs });
    assert.equal(justAboveCritical.length, 1);
    assert.equal(justAboveCritical[0]!.severity, "warn", "remainPct === 10.1 (usedPct=89.9) must stay warn");
    const exactExhausted = evaluateQuotaAlerts([{ ...barWarn, usedPct: 100 }], { warnRemainingPct: 20, nowMs });
    assert.equal(exactExhausted[0]!.severity, "exhausted", "remainPct === 0 (usedPct=100) must trigger exhausted");
    const justAboveExhausted = evaluateQuotaAlerts([{ ...barWarn, usedPct: 99.9 }], { warnRemainingPct: 20, nowMs });
    assert.equal(justAboveExhausted[0]!.severity, "critical", "remainPct === 0.1 (usedPct=99.9) must stay critical");

    // MUT-01: raw unredacted email addresses MUST be masked across all protocol quota summary/alert/group outputs
    const rawEmail = "alice.smith@corp.example";
    const expectedMasked = "al***@corp.example";
    const rawEmailBar: AgentQuotaBar = { ...barWarn, account: rawEmail };
    const inlineMasked = pickInlineQuotaSummary([rawEmailBar], "codex", "gpt-5.4", nowMs);
    assert.ok(inlineMasked, "pickInlineQuotaSummary must resolve codex bar with raw email input");
    assert.equal(inlineMasked.items[0]!.account, expectedMasked, "pickInlineQuotaSummary item account must mask raw email");
    assert.equal(inlineMasked.tooltip.includes(rawEmail), false, "pickInlineQuotaSummary tooltip must never leak raw email");
    assert.equal(inlineMasked.tooltip.includes(expectedMasked), true, "pickInlineQuotaSummary tooltip must include masked email");
    const alertsMasked = evaluateQuotaAlerts([rawEmailBar], { warnRemainingPct: 20, nowMs });
    assert.equal(alertsMasked.length, 1);
    assert.equal(alertsMasked[0]!.account, expectedMasked, "evaluateQuotaAlerts account must mask raw email");
    assert.equal(alertsMasked[0]!.alertKey.includes(rawEmail), false, "evaluateQuotaAlerts alertKey must never leak raw email");
    assert.equal(alertsMasked[0]!.alertKey.includes(expectedMasked), true, "evaluateQuotaAlerts alertKey must use masked email");
    assert.equal(alertsMasked[0]!.headline.includes(rawEmail), false, "evaluateQuotaAlerts headline must never leak raw email");
    const groupsMasked = groupHostQuotasForStatusBar([rawEmailBar], { warnRemainingPct: 20, nowMs });
    assert.equal(groupsMasked.length, 1);
    assert.equal(groupsMasked[0]!.account, expectedMasked, "groupHostQuotasForStatusBar group account must mask raw email");
    assert.equal(groupsMasked[0]!.bars[0]!.account, expectedMasked, "groupHostQuotasForStatusBar bar account must mask raw email");
    assert.equal(JSON.stringify(groupsMasked).includes(rawEmail), false, "serialized status-bar groups must never leak raw email");

    // Monotonic clamping: criticalRemainingPct=25 with warnRemainingPct=10 clamps critical to <= 10 (never fires above warn!)
    const clampedBar: AgentQuotaBar = { ...barWarn, usedPct: 92 }; // 8% remaining
    const clampedAlerts = evaluateQuotaAlerts([clampedBar], {
      warnRemainingPct: 10,
      criticalRemainingPct: 25,
      nowMs,
    });
    assert.equal(clampedAlerts.length, 1);
    assert.equal(clampedAlerts[0]!.severity, "critical");
    assert.equal(
      evaluateQuotaAlerts([barWarn], { warnRemainingPct: 10, criticalRemainingPct: 25, nowMs }).length,
      0,
      "clamped critical <= warn must never fire when remainPct > warnRemainingPct",
    );

    // Deterministic alertKey across ±24h / ±1y nowMs shifts (zero magic time windows!)
    const keyBase = at20[0]!.alertKey;
    assert.equal(keyBase, `openai|al***@example.com|5h窗口|${reset1}|warn`);
    for (const shiftedNow of [nowMs - DAY_MS, nowMs + DAY_MS, nowMs - YEAR_MS, nowMs + YEAR_MS]) {
      const shifted = evaluateQuotaAlerts([barWarn], { warnRemainingPct: 20, nowMs: shiftedNow });
      assert.equal(shifted[0]!.alertKey, keyBase, "alertKey must not depend on nowMs or magic time windows");
    }

    // alertsEnabled === false returns [] WITHOUT polluting seenKeys
    const seen = new Set<string>();
    assert.deepEqual(collectNewQuotaAlerts(at20, seen, false), []);
    assert.equal(seen.size, 0, "disabled alerts must not pollute seenKeys");

    // Same window + same severity fires ONCE across 50 polls
    const firstFire = collectNewQuotaAlerts(at20, seen, true);
    assert.equal(firstFire.length, 1);
    for (let poll = 2; poll <= 50; poll += 1) {
      assert.deepEqual(
        collectNewQuotaAlerts(at20, seen, true),
        [],
        `poll #${poll} with same alertKey must NOT refire`,
      );
    }

    // Severity escalation warn -> critical -> exhausted fires IMMEDIATELY
    const criticalAlerts = evaluateQuotaAlerts([{ ...barWarn, usedPct: 93 }], { warnRemainingPct: 20, nowMs });
    assert.equal(criticalAlerts[0]!.severity, "critical");
    assert.equal(collectNewQuotaAlerts(criticalAlerts, seen, true).length, 1, "warn -> critical escalation must fire immediately");

    const exhaustedAlerts = evaluateQuotaAlerts([{ ...barWarn, usedPct: 100 }], { warnRemainingPct: 20, nowMs });
    assert.equal(exhaustedAlerts[0]!.severity, "exhausted");
    assert.equal(collectNewQuotaAlerts(exhaustedAlerts, seen, true).length, 1, "critical -> exhausted escalation must fire immediately");

    // Window reset (new resetAt) unlocks and fires cleanly on next breach
    const reset2 = reset1 + 5 * HOUR_MS;
    const nextWindowAlerts = evaluateQuotaAlerts([{ ...barWarn, resetAt: reset2 }], { warnRemainingPct: 20, nowMs: reset1 + HOUR_MS });
    assert.equal(collectNewQuotaAlerts(nextWindowAlerts, seen, true).length, 1, "new resetAt must unlock and fire cleanly");

    // 500-alert churn enforces MAX_NOTIFIED_QUOTA_ALERTS = 256 FIFO cap
    const churnSeen = new Set<string>();
    for (let i = 0; i < 500; i += 1) {
      const bar: AgentQuotaBar = {
        provider: "openai",
        label: "5h窗口",
        usedPct: 85,
        resetAt: nowMs + (i + 1) * HOUR_MS,
      };
      const items = evaluateQuotaAlerts([bar], { warnRemainingPct: 20, nowMs });
      const fired = collectNewQuotaAlerts(items, churnSeen, true);
      assert.equal(fired.length, 1);
      assert.ok(churnSeen.size <= MAX_NOTIFIED_QUOTA_ALERTS);
    }
    assert.equal(churnSeen.size, 256, "seenKeys must cap cleanly at MAX_NOTIFIED_QUOTA_ALERTS (256)");
    assert.equal(churnSeen.has(`openai||5h窗口|${nowMs + 1 * HOUR_MS}|warn`), false, "oldest key must be FIFO-evicted");
    assert.equal(churnSeen.has(`openai||5h窗口|${nowMs + 500 * HOUR_MS}|warn`), true, "newest key must be retained");
  });

  test("groupHostQuotasForStatusBar groups AGY (merging Gemini + Claude/GPT), Codex, Claude & Gemini with severity, minRemainPct & pace", () => {
    const nowMs = 1_765_000_000_000;
    const bars: AgentQuotaBar[] = [
      { provider: "google", source: "agy", account: "al***@example.com", label: "5h · Gemini", usedPct: 5, windowMinutes: 300, resetAt: nowMs + 4 * HOUR_MS },
      { provider: "claude", source: "agy", account: "al***@example.com", label: "5h · Claude/GPT", usedPct: 20, windowMinutes: 300, resetAt: nowMs + 4 * HOUR_MS },
      { provider: "openai", source: "codex", account: "al***@example.com", label: "5h窗口", usedPct: 84, windowMinutes: 300, resetAt: nowMs + 2 * HOUR_MS },
      { provider: "anthropic", source: "claude", account: "al***@example.com", label: "5 小时滑动窗口", usedPct: 35, windowMinutes: 300, resetAt: nowMs + 2 * HOUR_MS },
      { provider: "google", source: "gemini", account: "ge***@example.com", label: "24h窗口", usedPct: 10, windowMinutes: 1_440, resetAt: nowMs + 12 * HOUR_MS },
    ];

    const groups = groupHostQuotasForStatusBar(bars, { warnRemainingPct: 20, nowMs });
    const byId = new Map(groups.map((g) => [g.id, g]));
    assert.deepEqual(
      groups.map((g) => g.shortLabel),
      ["Claude", "Codex", "AGY", "Gemini"],
      "status bar groups must follow stable priority order Claude -> Codex -> AGY -> Gemini",
    );

    const agy = byId.get("agy")!;
    assert.equal(agy.bars.length, 2, "AGY must merge Gemini + Claude/GPT bars under one chip");
    assert.equal(agy.minRemainPct, 80);
    assert.equal(agy.alertSeverity, null);
    assert.ok(agy.bars.every((b) => b.pace !== null), "each AGY bar with windowMinutes+resetAt must compute pace");

    const codex = byId.get("openai")!;
    assert.equal(codex.shortLabel, "Codex");
    assert.equal(codex.minRemainPct, 16);
    assert.equal(codex.tone, "bad");
    assert.equal(codex.alertSeverity, "warn");
    assert.equal(codex.bars[0]!.pace?.status, "fast");

    const claude = byId.get("claude")!;
    assert.equal(claude.minRemainPct, 65);
    assert.equal(claude.alertSeverity, null);

    const gemini = byId.get("google")!;
    assert.equal(gemini.shortLabel, "Gemini");
    assert.equal(gemini.minRemainPct, 90);
    assert.equal(gemini.bars[0]!.pace?.status, "relaxed");
  });
});

// ============================================================================
// 7. I42-UI-01 — Stores, Placement/Overflow Helpers & Static Guardrails
// ============================================================================

describe("I42-UI-01: stores, StatusQuotaStrip helpers & structural/CSS guardrails", () => {
  test("agentUsageStore isolates per-key notifications and enforces MAX_CACHED_USAGE_AGENTS = 128 FIFO eviction", () => {
    clearAgentUsageStoreForTest();
    try {
      assert.equal(MAX_CACHED_USAGE_AGENTS, 128);
      let hitsA = 0;
      let hitsB = 0;
      const unsubA = subscribeAgentUsageSnapshot("dev/a", () => {
        hitsA += 1;
      });
      const unsubB = subscribeAgentUsageSnapshot("dev/b", () => {
        hitsB += 1;
      });
      try {
        const repA = makeMockUsageReport({ model: "claude-opus-4-6" });
        setAgentUsageSnapshot("dev/a", repA);
        assert.equal(hitsA, 1);
        assert.equal(hitsB, 0, "updating dev/a must NEVER notify dev/b listeners");
        assert.equal(getAgentUsageSnapshot("dev/a"), repA);

        // Identical reference is a no-op
        setAgentUsageSnapshot("dev/a", repA);
        assert.equal(hitsA, 1);

        // Fill 150 distinct keys -> FIFO eviction bounds cache at 128
        for (let i = 0; i < 150; i += 1) {
          setAgentUsageSnapshot(`dev/agent-${i}`, makeMockUsageReport({ sessionKey: `s-${i}` }));
        }
        assert.equal(getAgentUsageSnapshot("dev/a"), null, "oldest entry must be evicted past 128 cap");
        assert.equal(getAgentUsageSnapshot("dev/agent-0"), null, "early FIFO entries must be evicted");
        assert.ok(getAgentUsageSnapshot("dev/agent-149") !== null, "newest entry must be retained");
        let cachedCount = 0;
        for (let i = 0; i < 150; i += 1) {
          if (getAgentUsageSnapshot(`dev/agent-${i}`) !== null) cachedCount += 1;
        }
        assert.equal(cachedCount, MAX_CACHED_USAGE_AGENTS);
      } finally {
        unsubA();
        unsubB();
      }
    } finally {
      clearAgentUsageStoreForTest();
    }
  });

  test("hostQuotasStore alert prefs & toast notifications respect enabled toggle and valid threshold options", () => {
    clearHostQuotasStoreForTest();
    try {
      assert.equal(quotaAlertPrefsStore.get().alertsEnabled, true);
      assert.equal(quotaAlertPrefsStore.get().warnRemainingPct, 20);

      setQuotaAlertWarnPct(30);
      assert.equal(quotaAlertPrefsStore.get().warnRemainingPct, 30);
      // Invalid threshold must be ignored
      setQuotaAlertWarnPct(99 as unknown as 10);
      assert.equal(quotaAlertPrefsStore.get().warnRemainingPct, 30);

      const received: string[] = [];
      const unsub = subscribeQuotaAlertToast((a) => received.push(a.alertKey));
      try {
        setQuotaAlertsEnabled(false);
        const resetAt = Date.now() + 2 * HOUR_MS;
        setHostQuotasSnapshot("dev-demo", {
          updatedAt: Date.now(),
          sources: ["codex"],
          quotas: [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 86, windowMinutes: 300, resetAt }],
        });
        assert.deepEqual(received, [], "alerts disabled must not emit toasts");

        setQuotaAlertsEnabled(true);
        setHostQuotasSnapshot("dev-demo", {
          updatedAt: Date.now(),
          sources: ["codex"],
          quotas: [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 86, windowMinutes: 300, resetAt }],
        });
        assert.equal(received.length, 1, "re-enabling alerts must fire once without prior seenKeys pollution");
      } finally {
        unsub();
      }
    } finally {
      clearHostQuotasStoreForTest();
    }
  });

  test("UI-42-05: computeVisibleQuotaChipCount enforces 152px chip width, visibleCount = 0 aggregate pill & exact overflow boundaries", () => {
    assert.equal(computeVisibleQuotaChipCount(500, 0), 0);
    assert.equal(computeVisibleQuotaChipCount(500, -1), 0);
    assert.equal(computeVisibleQuotaChipCount(0, 3), 3, "unmeasured width 0 keeps all chips until ResizeObserver settles");
    assert.equal(computeVisibleQuotaChipCount(Number.NaN, 3), 3);

    // UI-42-05: ultra-narrow strip returns 0 so StatusQuotaStrip renders compact aggregate `额度 (N)` pill with 0 overflow
    assert.equal(computeVisibleQuotaChipCount(80, 4), 0, "ultra-narrow 80px strip must return 0 for aggregate pill");
    assert.equal(computeVisibleQuotaChipCount(151, 1), 0, "151px cannot fit a 152px single chip");
    assert.equal(computeVisibleQuotaChipCount(152, 1), 1, "152px fits exact 152px single chip");
    assert.equal(computeVisibleQuotaChipCount(156, 1), 1);

    // Multi-chip overflow thresholds (chip=152, gap=6, overflow=40, safetyPad=4):
    // 1 chip + overflow + safetyPad = 152 + 6 + 40 + 4 = 202px; 2 chips + overflow + safetyPad = 360px; 3 full = 472px
    assert.equal(computeVisibleQuotaChipCount(197, 3), 0, "197px < 198px min-for-1+overflow must return 0");
    assert.equal(computeVisibleQuotaChipCount(201, 3), 0, "201px lacks 4px safety pad for 1 chip + overflow -> 0");
    assert.equal(computeVisibleQuotaChipCount(202, 3), 1, "202px fits 1 chip (152) + gap (6) + overflow (40) + pad (4)");
    assert.equal(computeVisibleQuotaChipCount(260, 4), 1, "260px fits 1 chip + +3 overflow");
    assert.equal(computeVisibleQuotaChipCount(359, 3), 1, "359px fits 1 chip + +2 overflow");
    assert.equal(computeVisibleQuotaChipCount(360, 3), 2, "360px fits 2 chips + +1 overflow");
    assert.equal(computeVisibleQuotaChipCount(471, 3), 2, "471px < 472px full width folds to 2 + +1");
    assert.equal(computeVisibleQuotaChipCount(472, 3), 3, "472px fits all 3 chips without overflow");
    assert.equal(computeVisibleQuotaChipCount(600, 3), 3, "wide strip shows all 3 chips");
  });

  test("UI-42-02: resolveLiveQuotaAnchorRect never returns detached {0,0,0,0} rects and follows exact 6-tier fallback chain", () => {
    const makeMockEl = (
      rect: { left: number; top: number; width: number; height: number },
      opts: { isConnected?: boolean; queryMap?: Record<string, unknown> } = {},
    ) =>
      ({
        isConnected: opts.isConnected ?? true,
        getBoundingClientRect: () => ({
          left: rect.left,
          top: rect.top,
          right: rect.left + rect.width,
          bottom: rect.top + rect.height,
          width: rect.width,
          height: rect.height,
        }),
        querySelector: (selector: string) => opts.queryMap?.[selector] ?? null,
      }) as unknown as HTMLElement;

    const detachedZeroAnchor = makeMockEl(
      { left: 0, top: 0, width: 0, height: 0 },
      { isConnected: false },
    );
    const liveChip = makeMockEl({ left: 320, top: 874, width: 144, height: 24 });
    const overflowBtn = makeMockEl({ left: 260, top: 874, width: 52, height: 24 });
    const emptyBtn = makeMockEl({ left: 210, top: 874, width: 48, height: 24 });
    const liveAnchor = makeMockEl({ left: 410, top: 874, width: 136, height: 24 });
    const zeroConnectedEl = makeMockEl({ left: 0, top: 0, width: 0, height: 0 }, { isConnected: true });

    // Tier 1: detached anchorEl + live [data-provider="agy"] inside stripEl -> resolves live chip rect (NEVER {0,0,0,0}!)
    const stripWithChip = makeMockEl(
      { left: 100, top: 872, width: 460, height: 28 },
      {
        queryMap: {
          '[data-provider="agy"]': liveChip,
          '[data-testid="status-quota-overflow"], [data-testid="status-quota-empty"]': overflowBtn,
        },
      },
    );
    assert.deepEqual(
      resolveLiveQuotaAnchorRect(stripWithChip, "agy", detachedZeroAnchor, 900),
      { left: 320, top: 874, right: 464, bottom: 898, width: 144, height: 24 },
      "detached anchorEl must resolve live [data-provider] chip inside stripEl",
    );

    // Focused "__overflow__" must skip tier 1 and hit tier 2 ([data-testid="status-quota-overflow"])
    assert.deepEqual(
      resolveLiveQuotaAnchorRect(stripWithChip, "__overflow__", detachedZeroAnchor, 900),
      { left: 260, top: 874, right: 312, bottom: 898, width: 52, height: 24 },
      "focusedGroupId === '__overflow__' must resolve overflow trigger rect",
    );

    // Tier 2: focused chip unmounted (or zero-sized) -> falls back to overflow/empty button inside stripEl
    const stripWithOverflowOnly = makeMockEl(
      { left: 100, top: 872, width: 180, height: 28 },
      {
        queryMap: {
          '[data-provider="agy"]': zeroConnectedEl,
          '[data-testid="status-quota-overflow"], [data-testid="status-quota-empty"]': emptyBtn,
        },
      },
    );
    assert.deepEqual(
      resolveLiveQuotaAnchorRect(stripWithOverflowOnly, "agy", detachedZeroAnchor, 900),
      { left: 210, top: 874, right: 258, bottom: 898, width: 48, height: 24 },
      "missing/zero-rect focused chip must fall back to overflow/empty button",
    );

    // Tier 3: no matching trigger in strip -> live connected non-zero anchorEl
    const bareConnectedStrip = makeMockEl({ left: 100, top: 872, width: 180, height: 28 });
    assert.deepEqual(
      resolveLiveQuotaAnchorRect(bareConnectedStrip, "agy", liveAnchor, 900),
      { left: 410, top: 874, right: 546, bottom: 898, width: 136, height: 24 },
      "connected non-zero anchorEl must be used before stripEl fallback",
    );

    // Tier 4: detached anchorEl (or zero-sized connected anchorEl) + connected bare stripEl -> stripEl rect
    assert.deepEqual(
      resolveLiveQuotaAnchorRect(bareConnectedStrip, "agy", detachedZeroAnchor, 900),
      { left: 100, top: 872, right: 280, bottom: 900, width: 180, height: 28 },
      "detached anchorEl must fall back to live stripEl rect",
    );
    assert.deepEqual(
      resolveLiveQuotaAnchorRect(bareConnectedStrip, "agy", zeroConnectedEl, 900),
      { left: 100, top: 872, right: 280, bottom: 900, width: 180, height: 28 },
      "connected zero-rect anchorEl must fall back to live stripEl rect",
    );

    // Tier 5: detached stripEl + detached anchorEl -> falls back to live document.querySelector(".v3-status")
    const detachedStrip = makeMockEl({ left: 0, top: 0, width: 0, height: 0 }, { isConnected: false });
    const liveStatusBar = makeMockEl({ left: 0, top: 872, width: 1440, height: 28 });
    const prevDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
    try {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: {
          querySelector: (selector: string) => (selector === ".v3-status" ? liveStatusBar : null),
        },
      });
      assert.deepEqual(
        resolveLiveQuotaAnchorRect(detachedStrip, "agy", detachedZeroAnchor, 900),
        { left: 0, top: 872, right: 1440, bottom: 900, width: 1440, height: 28 },
        "detached strip & anchor must fall back to live .v3-status rect",
      );

      // Tier 6: even .v3-status absent -> synthetic bottom-left rect anchored to viewportH (never {0,0,0,0})
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        writable: true,
        value: { querySelector: () => null },
      });
      assert.deepEqual(
        resolveLiveQuotaAnchorRect(detachedStrip, "agy", detachedZeroAnchor, 640),
        { left: 12, top: 612, right: 132, bottom: 640, width: 120, height: 28 },
        "absent .v3-status must return synthetic bottom-left anchor at viewportH - 28",
      );
      assert.deepEqual(
        resolveLiveQuotaAnchorRect(detachedStrip, "agy", detachedZeroAnchor, 30),
        { left: 12, top: 12, right: 132, bottom: 30, width: 120, height: 18 },
        "tiny viewportH must clamp synthetic anchor top to 12px",
      );
      assert.equal(resolveLiveQuotaAnchorRect(detachedStrip, "agy", detachedZeroAnchor, 0), null);
      assert.equal(resolveLiveQuotaAnchorRect(detachedStrip, "agy", detachedZeroAnchor, Number.NaN), null);
    } finally {
      if (prevDocDesc) Object.defineProperty(globalThis, "document", prevDocDesc);
      else delete (globalThis as Record<string, unknown>).document;
    }
  });

  test("UI-42-02: computeQuotaPopoverPlacement stays strictly above .v3-status across normal, 1280x420 & ultra-short 1280x220/1280x180 viewports", () => {
    // Normal bottom anchor at 960x720
    const p1 = computeQuotaPopoverPlacement(
      { left: 820, top: 692, right: 940, bottom: 716, width: 120, height: 24 },
      960,
      720,
    );
    assert.ok(p1.left >= 12, `left >= 12 (got ${p1.left})`);
    assert.ok(p1.left + p1.width <= 960 - 12, `right <= 948 (got ${p1.left + p1.width})`);
    assert.equal(p1.top, undefined);
    assert.equal(p1.bottom, 720 - 692 + 8);
    assert.ok(p1.maxHeight > 0 && p1.maxHeight <= 540);

    // Short viewport 1280x420 (status bar at top = 392)
    const pShort = computeQuotaPopoverPlacement(
      { left: 420, top: 392, right: 560, bottom: 420, width: 140, height: 28 },
      1280,
      420,
    );
    assert.equal(pShort.top, undefined, "1280x420 must anchor via bottom, never top");
    assert.ok(
      pShort.bottom !== undefined && pShort.bottom >= 420 - 392 + 8,
      `1280x420 bottom must clear .v3-status by >= 8px (got ${pShort.bottom})`,
    );
    assert.ok(
      pShort.maxHeight <= 392 - 8 - 12,
      `1280x420 maxHeight must stay <= availAbove (${pShort.maxHeight} <= ${392 - 20})`,
    );

    // Ultra-short viewport 1280x220 with bottom bar at top = 192 (availAbove = 172 >= 140)
    const p220Bottom = computeQuotaPopoverPlacement(
      { left: 300, top: 192, right: 440, bottom: 220, width: 140, height: 28 },
      1280,
      220,
    );
    assert.equal(p220Bottom.top, undefined);
    assert.equal(p220Bottom.bottom, 220 - 192 + 8);
    assert.equal(p220Bottom.maxHeight, 192 - 20);

    // Ultra-short viewport 1280x220 where availAbove < 140 while rect.top > 120 (e.g. rect.top = 140 -> availAbove = 120)
    const p220Tight = computeQuotaPopoverPlacement(
      { left: 300, top: 140, right: 440, bottom: 168, width: 140, height: 28 },
      1280,
      220,
    );
    assert.equal(p220Tight.top, undefined, "availAbove < 140 with rect.top > 120 must still open above .v3-status");
    assert.ok(
      p220Tight.bottom !== undefined && p220Tight.bottom >= 220 - 140 + 8,
      `1280x220 tight bottom must be >= 88 (got ${p220Tight.bottom})`,
    );
    assert.ok(
      p220Tight.maxHeight <= 140 - 8 - 12,
      `1280x220 tight maxHeight must be <= availAbove 120 (got ${p220Tight.maxHeight})`,
    );
    assert.equal(p220Tight.maxHeight, 120);

    // Exact boundary mutation killers: rect.top = 121 (> 120 -> opens above) vs rect.top = 120 (<= 120 -> top-edge fallback)
    const pBoundaryAbove = computeQuotaPopoverPlacement(
      { left: 200, top: 121, right: 320, bottom: 149, width: 120, height: 28 },
      1280,
      220,
    );
    assert.equal(pBoundaryAbove.top, undefined, "rect.top = 121 (> 120) must anchor above");
    assert.equal(pBoundaryAbove.bottom, 220 - 121 + 8);
    assert.equal(pBoundaryAbove.maxHeight, 101);

    const pBoundaryTop = computeQuotaPopoverPlacement(
      { left: 200, top: 120, right: 320, bottom: 148, width: 120, height: 28 },
      1280,
      220,
    );
    assert.equal(pBoundaryTop.top, 12, "rect.top = 120 (<= 120) must use top-edge fallback");
    assert.equal(pBoundaryTop.bottom, undefined);

    // Anchor near top edge with negative left -> clamps left = 12, top = 12
    const pTop = computeQuotaPopoverPlacement(
      { left: -40, top: 32, right: 80, bottom: 56, width: 120, height: 24 },
      400,
      500,
    );
    assert.equal(pTop.left, 12, "negative anchor left must clamp to 12");
    assert.equal(pTop.top, 12, "insufficient space above must clamp top to 12");
    assert.ok(pTop.left + pTop.width <= 400 - 12);
    assert.ok(pTop.maxHeight <= 500 - 24);
  });

  test("UI-42-01/03/04 structural guardrails: z-index 56, overlay & modal mutual exclusion, live anchorEl/ResizeObserver, progressive @container panehead, <=1080px voice narrowing, ShellStatus memo & zero :has()/contrast bugs", () => {
    const shellWorkSrc = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8"),
    );
    const statusStripSrc = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/components/StatusQuotaStrip.tsx"), "utf8"),
    );
    const agentsViewSrc = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8"),
    );
    const usageCardSrc = stripLineAndBlockComments(
      readFileSync(path.join(DESKTOP_ROOT, "src/components/AgentUsageCard.tsx"), "utf8"),
    );
    const shellCss = stripCssComments(readFileSync(path.join(STYLES_DIR, "shell.css"), "utf8"));

    // 1. UI-42-01: z-index hierarchy: .v3-status (30) < QUOTA_POPOVER_Z_INDEX (56) === USAGE_PORTAL_Z_INDEX (56) < .v3-chord-hud (60)
    const quotaZMatch = /const\s+QUOTA_POPOVER_Z_INDEX\s*=\s*(\d+)/.exec(statusStripSrc);
    const usageZMatch = /const\s+USAGE_PORTAL_Z_INDEX\s*=\s*(\d+)/.exec(usageCardSrc);
    const statusZMatch = /\.v3-status\s*\{[^}]*z-index:\s*(\d+)/s.exec(shellCss);
    const chordHudZMatch = /\.v3-chord-hud\s*\{[^}]*z-index:\s*(\d+)/s.exec(shellCss);
    assert.ok(quotaZMatch, "StatusQuotaStrip.tsx must define QUOTA_POPOVER_Z_INDEX");
    assert.ok(usageZMatch, "AgentUsageCard.tsx must define USAGE_PORTAL_Z_INDEX");
    assert.ok(statusZMatch, "shell.css must define .v3-status z-index");
    assert.ok(chordHudZMatch, "shell.css must define .v3-chord-hud z-index");
    const quotaZ = Number(quotaZMatch[1]);
    const usageZ = Number(usageZMatch[1]);
    const statusZ = Number(statusZMatch[1]);
    const chordHudZ = Number(chordHudZMatch[1]);
    assert.equal(quotaZ, 56, `QUOTA_POPOVER_Z_INDEX must be 56 (got ${quotaZ})`);
    assert.equal(usageZ, 56, `USAGE_PORTAL_Z_INDEX must be 56 (got ${usageZ})`);
    assert.ok(statusZ < quotaZ && quotaZ < chordHudZ, `z-index hierarchy must satisfy .v3-status (${statusZ}) < 56 < .v3-chord-hud (${chordHudZ})`);

    // 2. UI-42-01: QUOTA_OVERLAY_OPEN_EVENT & shellStore modal mutual exclusion in both StatusQuotaStrip & AgentsView
    assert.equal(QUOTA_OVERLAY_OPEN_EVENT, "pocket:quota-overlay-open");
    assert.ok(
      statusStripSrc.includes("new CustomEvent(QUOTA_OVERLAY_OPEN_EVENT") &&
        statusStripSrc.includes("window.addEventListener(QUOTA_OVERLAY_OPEN_EVENT"),
      "StatusQuotaStrip.tsx must both dispatch and listen on QUOTA_OVERLAY_OPEN_EVENT",
    );
    assert.ok(
      agentsViewSrc.includes('new CustomEvent("pocket:quota-overlay-open"') &&
        agentsViewSrc.includes('window.addEventListener("pocket:quota-overlay-open"'),
      'AgentsView.tsx must both dispatch and listen on "pocket:quota-overlay-open"',
    );
    const modalMutexRe = /s\.palette\s*\|\|\s*s\.settings\s*\|\|\s*s\.browserHubOpen\s*\|\|\s*s\.recoveryOpen/;
    assert.match(
      statusStripSrc,
      modalMutexRe,
      "StatusQuotaStrip.tsx must close popover on shellStore modal mutual exclusion (palette || settings || browserHubOpen || recoveryOpen)",
    );
    assert.match(
      agentsViewSrc,
      modalMutexRe,
      "AgentsView.tsx must close usage card on shellStore modal mutual exclusion (palette || settings || browserHubOpen || recoveryOpen)",
    );

    // 3. UI-42-03: ShellWork PaneHead quota chip passes live anchorEl & AgentUsageCard observes anchorEl + .v3-pane-head via ResizeObserver
    const paneChipIdx = shellWorkSrc.indexOf('data-testid="pane-head-quota-chip"');
    assert.ok(paneChipIdx >= 0, 'ShellWork.tsx must render data-testid="pane-head-quota-chip"');
    const paneChipSlice = shellWorkSrc.slice(paneChipIdx, paneChipIdx + 1_400);
    assert.ok(paneChipSlice.includes('action: "openUsageCard"'), 'pane-head-quota-chip must dispatch action: "openUsageCard"');
    assert.match(paneChipSlice, /\banchorEl\s*:\s*targetEl\b/, "pane-head-quota-chip click must pass live anchorEl: targetEl");

    assert.ok(usageCardSrc.includes("new ResizeObserver("), "AgentUsageCard.tsx must use ResizeObserver for live anchor tracking");
    assert.match(usageCardSrc, /targets\.add\(\s*anchorEl\s*\)/, "AgentUsageCard.tsx must observe anchorEl via ResizeObserver");
    assert.match(
      usageCardSrc,
      /anchorEl\.closest\(\s*["']\.v3-pane-head["']\s*\)/,
      'AgentUsageCard.tsx must also observe anchorEl.closest(".v3-pane-head") via ResizeObserver',
    );

    // 4. UI-42-04: Progressive @container panehead breakpoints (580px, 420px, 300px, 210px) + @media (max-width: 1080px) voice narrowing
    for (const bp of [580, 420, 300, 210]) {
      assert.match(
        shellCss,
        new RegExp(`@container\\s+panehead\\s*\\(\\s*max-width:\\s*${bp}px\\s*\\)`),
        `shell.css must declare @container panehead (max-width: ${bp}px)`,
      );
    }
    const media1080Match = /@media\s*\(\s*max-width:\s*1080px\s*\)\s*\{([\s\S]*?)\n\}/.exec(shellCss);
    assert.ok(media1080Match, "shell.css must declare @media (max-width: 1080px)");
    assert.ok(
      media1080Match[1]!.includes('[data-voice-trigger="true"]:not(.on) > span') &&
        media1080Match[1]!.includes("display: none"),
      "@media (max-width: 1080px) must narrow idle voice trigger label to icon-only",
    );

    // 5. ShellStatus is memoized, mounts <StatusQuotaStrip, drops duplicate online clutter, keeps [⌘/] & [⌘K]
    const shellStatusIdx = shellWorkSrc.indexOf("export const ShellStatus = memo(");
    assert.ok(shellStatusIdx >= 0, "ShellStatus must be wrapped in memo(");
    const peekIdx = shellWorkSrc.indexOf("export const PeekOverlay =", shellStatusIdx);
    const shellStatusBlock = shellWorkSrc.slice(shellStatusIdx, peekIdx > shellStatusIdx ? peekIdx : undefined);

    assert.ok(shellStatusBlock.includes("<StatusQuotaStrip"), "ShellStatus must mount <StatusQuotaStrip");
    assert.ok(
      shellStatusBlock.includes('const showRelayAlert = !server || link !== "online";'),
      "ShellStatus must hide duplicate online Relay indicator when connected",
    );
    assert.equal(shellStatusBlock.includes("个 Agent"), false, "ShellStatus must not render duplicate totalAgents clutter");
    assert.ok(shellStatusBlock.includes('shortcutText("shortcutHelp")'), "ShellStatus must keep compact [⌘/] shortcut button");
    assert.ok(shellStatusBlock.includes('shortcutText("palette")'), "ShellStatus must keep compact [⌘K] palette button");
    assert.ok(shellStatusBlock.includes("v3-status-compact-key"), "ShellStatus shortcut buttons must use compact key class");

    // 6. StatusQuotaStrip uses Pocket primitives, tracks overlayStore, zero native inputs/selects/confirm, zero emoji
    assert.ok(statusStripSrc.includes("<PocketSwitch"), "StatusQuotaStrip must use PocketSwitch");
    assert.ok(statusStripSrc.includes("<PocketSelect"), "StatusQuotaStrip must use PocketSelect");
    assert.ok(statusStripSrc.includes("overlayStore.set((p) => ({ open: p.open + 1 }))"), "QuotaOverviewPopover must increment overlayStore");
    assert.ok(statusStripSrc.includes("overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }))"), "QuotaOverviewPopover must decrement overlayStore");
    assert.doesNotMatch(statusStripSrc, /<select\b/i, "StatusQuotaStrip must never use native <select>");
    assert.doesNotMatch(statusStripSrc, /type\s*=\s*["']checkbox["']/i, "StatusQuotaStrip must never use native checkbox");
    assert.doesNotMatch(statusStripSrc, /\bwindow\.confirm\b/, "StatusQuotaStrip must never call window.confirm");
    assert.equal(EMOJI_RE.test(statusStripSrc), false, "StatusQuotaStrip.tsx must contain zero emoji");
    assert.equal(EMOJI_RE.test(usageCardSrc), false, "AgentUsageCard.tsx must contain zero emoji");

    // 7. AgentsView.tsx case "openUsageCard" must NOT force selectMode("chat")
    const openUsageCaseMatch = /case\s+"openUsageCard"\s*:([\s\S]*?)break;/.exec(agentsViewSrc);
    assert.ok(openUsageCaseMatch, 'AgentsView.tsx must define case "openUsageCard"');
    assert.equal(
      openUsageCaseMatch[1]!.includes('selectMode("chat")'),
      false,
      'case "openUsageCard" must NOT force selectMode("chat") when triggered from Terminal mode',
    );

    // 8. Zero dangerous :has() in shell.css, app.css, mobile-parity.css
    const dangerousHasPatterns = [
      /(?:^|[\s>+~,]):has\(/,
      /\.v3-main:has\(/,
      /\.chat-pane-layer[^\n{]*:has\(/,
      /\.v3-status[^\n{]*:has\(/,
      /\.v3-quota-strip[^\n{]*:has\(/,
      /\.qov-popover[^\n{]*:has\(/,
    ];
    const hasViolations: string[] = [];
    for (const cssFile of ["shell.css", "app.css", "mobile-parity.css"]) {
      const stripped = stripCssComments(readFileSync(path.join(STYLES_DIR, cssFile), "utf8"));
      const lines = stripped.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!;
        if (dangerousHasPatterns.some((re) => re.test(line))) {
          hasViolations.push(`${cssFile}:${i + 1}: ${line.trim()}`);
        }
      }
    }
    assert.deepEqual(hasViolations, [], `Dangerous :has() selector detected:\n${hasViolations.join("\n")}`);

    // 9. Zero background: var(--primary) paired with hardcoded white text across ALL styles/*.css
    const cssFiles = readdirSync(STYLES_DIR).filter((f) => f.endsWith(".css")).sort();
    const contrastViolations: Array<{ file: string; selector: string }> = [];
    for (const file of cssFiles) {
      const stripped = stripCssComments(readFileSync(path.join(STYLES_DIR, file), "utf8"));
      const stack: Array<{ headerStart: number; bracePos: number; hasChildBlock: boolean }> = [];
      let headerStart = 0;
      for (let i = 0; i < stripped.length; i += 1) {
        const ch = stripped[i]!;
        if (ch === "{") {
          if (stack.length > 0) stack[stack.length - 1]!.hasChildBlock = true;
          stack.push({ headerStart, bracePos: i, hasChildBlock: false });
          headerStart = i + 1;
        } else if (ch === "}") {
          const block = stack.pop();
          if (block && !block.hasChildBlock) {
            const selector = stripped.slice(block.headerStart, block.bracePos).trim();
            const body = stripped.slice(block.bracePos + 1, i);
            const hasPrimaryBg = /(?:^|;|\s)background(?:-color)?\s*:\s*[^;}]*var\(\s*--primary\b[^;}]*(?:;|$)/i.test(body);
            const hasHardWhite = /(?:^|;|\s)color\s*:\s*(?:#fff(?:fff)?(?![0-9a-f])|white\b)(?:\s*!important)?\s*(?:;|$)/i.test(body);
            if (hasPrimaryBg && hasHardWhite) {
              contrastViolations.push({ file, selector: selector.replace(/\s+/g, " ") });
            }
          }
          headerStart = i + 1;
        } else if (ch === ";" && stack.length === 0) {
          headerStart = i + 1;
        }
      }
    }
    assert.deepEqual(contrastViolations, [], `var(--primary) + hardcoded white violations: ${JSON.stringify(contrastViolations)}`);
  });
});

// ============================================================================
// 8. I42-PBT-01 — Deterministic Seeded Property-Based Test Suite (3,000 cases)
// ============================================================================

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pbtInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pbtPick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function pbtRoundTenths(value: number): number {
  const r = Math.round(value * 10) / 10;
  return r === 0 ? 0 : r;
}

function pbtClampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

describe("I42-PBT-01: deterministic Mulberry32 property-based tests (3,000 randomized cases + boundary mutation killers)", () => {
  test("PBT-1 (600 cases): pickInlineQuotaSummary bounds, exact tone boundaries, zero emoji, shortText <= 14 & strict anti-cross-contamination", () => {
    const rng = mulberry32(0x42_0001);
    const nowMs = 1_765_000_000_000;
    const providers = ["google", "claude", "anthropic", "openai", "codex", "copilot", "deepseek", "qwen", "kimi", "zhipu"] as const;
    const oauthOnlyProviders = ["google", "claude", "anthropic", "openai", "codex"] as const;
    const sources = [undefined, "agy", "codex", "claude", "gemini", "omp", "pi"] as const;
    const labels = [
      "5h窗口",
      "5 小时滑动窗口",
      "7 天周额度",
      "24h 日额度",
      "30d 月额度",
      "5h · Gemini",
      "5h · Claude/GPT",
      "7d · Claude/GPT",
      "custom-very-long-window-label-xyz",
      "",
    ] as const;
    const harnesses = ["claude-code", "codex", "antigravity", "gemini", "copilot", "omp", "pi"] as const;
    const matchedModels = [
      undefined,
      "claude-opus-4-6",
      "claude-sonnet-4-5",
      "gpt-5.3-codex",
      "gemini-2.5-pro",
      "deepseek-reasoner",
      "qwen-3-coder",
      "kimi-k2",
      "glm-4.7",
    ] as const;
    const unmatchedApiModels = [
      "deepseek-reasoner",
      "qwen-3-coder",
      "glm-4.7",
      "kimi-k2",
      "minimax-m1",
      "grok-3",
      "mimo-v2-pro",
    ] as const;

    // Exact boundary mutation killers for toneForMinRemain (>= 50 ok, 20..49.9 warn, < 20 bad)
    const boundaryCases: Array<[number, number, "ok" | "warn" | "bad"]> = [
      [0, 100, "ok"],
      [50, 50, "ok"],
      [50.1, 49.9, "warn"],
      [80, 20, "warn"],
      [80.1, 19.9, "bad"],
      [100, 0, "bad"],
      [125, 0, "bad"],
      [-15, 100, "ok"],
    ];
    for (const [usedPct, expectedRemain, expectedTone] of boundaryCases) {
      const s = pickInlineQuotaSummary(
        [{ provider: "openai", source: "codex", label: "5h窗口", usedPct, resetAt: nowMs + HOUR_MS }],
        "codex",
        "gpt-5.3-codex",
        nowMs,
      );
      assert.ok(s);
      assert.equal(s.minRemainPct, expectedRemain);
      assert.equal(s.tone, expectedTone, `usedPct=${usedPct} -> remain=${expectedRemain} must yield tone=${expectedTone}`);
      assert.ok(s.shortText.length <= 14, `shortText "${s.shortText}" length <= 14`);
    }

    for (let i = 0; i < 600; i += 1) {
      const barCount = pbtInt(rng, 1, 8);
      const isContamProbe = i % 3 === 0;
      const bars: AgentQuotaBar[] = [];
      for (let j = 0; j < barCount; j += 1) {
        const provider = isContamProbe ? pbtPick(rng, oauthOnlyProviders) : pbtPick(rng, providers);
        const rawUsed = pbtInt(rng, -200, 1200) / 10;
        const hasReset = rng() > 0.25;
        const resetAt = hasReset ? nowMs + pbtInt(rng, -HOUR_MS, 10 * DAY_MS) : undefined;
        bars.push({
          provider,
          source: pbtPick(rng, sources),
          account: rng() > 0.5 ? `user${j}@example.com` : undefined,
          label: pbtPick(rng, labels),
          usedPct: rawUsed,
          windowMinutes: rng() > 0.4 ? pbtPick(rng, [300, 1_440, 10_080, 43_200]) : undefined,
          resetAt,
        });
      }

      if (isContamProbe) {
        // Strict anti-cross-contamination: unmatched API-key models on claude-code/gemini/omp/pi must NEVER borrow OAuth bars!
        const harness = pbtPick(rng, ["claude-code", "gemini", "omp", "pi"] as const);
        const apiModel = pbtPick(rng, unmatchedApiModels);
        const summary = pickInlineQuotaSummary(bars, harness, apiModel, nowMs);
        assert.equal(
          summary,
          null,
          `iter ${i}: unmatched API model ${apiModel} on ${harness} must NEVER return cross-provider OAuth summary`,
        );
        continue;
      }

      const harness = pbtPick(rng, harnesses);
      const model = pbtPick(rng, matchedModels);
      const summary = pickInlineQuotaSummary(bars, harness, model, nowMs);
      if (!summary) continue;

      assert.ok(summary.minRemainPct >= 0 && summary.minRemainPct <= 100, `iter ${i}: minRemainPct out of [0,100]`);
      assert.ok(summary.items.length >= 1 && summary.items.length <= 2, `iter ${i}: items length must be 1..2`);
      const actualMin = Math.min(...summary.items.map((item) => item.remainPct));
      assert.equal(summary.minRemainPct, actualMin, `iter ${i}: minRemainPct must match min(items)`);

      const expectedTone =
        summary.minRemainPct >= 50 ? "ok" : summary.minRemainPct >= 20 ? "warn" : "bad";
      assert.equal(summary.tone, expectedTone, `iter ${i}: tone mismatch for minRemainPct=${summary.minRemainPct}`);
      assert.ok(
        summary.shortText.length <= 14,
        `iter ${i}: shortText "${summary.shortText}" exceeded 14 chars (${summary.shortText.length})`,
      );
      assert.equal(
        EMOJI_RE.test(`${summary.providerTitle} ${summary.compactText} ${summary.shortText} ${summary.tooltip}`),
        false,
        `iter ${i}: summary emitted emoji`,
      );
    }
  });

  test("PBT-2 (600 cases): sortQuotasForAgent preserves exact length & multiset, never mutates input & ranks matching provider first", () => {
    const rng = mulberry32(0x42_0002);
    const providers = ["google", "claude", "anthropic", "openai", "copilot", "deepseek"] as const;
    const labels = ["5h窗口", "7 天周额度", "24h 限额", "30d 月额度", "自定义窗口"] as const;
    const specs: ReadonlyArray<{ harness: string; model: string; expectedPrimary: string; nativeSource: string }> = [
      { harness: "codex", model: "gpt-5.3-codex", expectedPrimary: "openai", nativeSource: "codex" },
      { harness: "claude-code", model: "claude-opus-4-6", expectedPrimary: "claude", nativeSource: "claude" },
      { harness: "gemini", model: "gemini-2.5-pro", expectedPrimary: "google", nativeSource: "gemini" },
      { harness: "copilot", model: "gpt-5", expectedPrimary: "copilot", nativeSource: "copilot" },
      { harness: "antigravity", model: "gemini-2.5-pro", expectedPrimary: "google", nativeSource: "agy" },
      { harness: "antigravity", model: "claude-opus-4-6", expectedPrimary: "claude", nativeSource: "agy" },
    ];

    for (let i = 0; i < 600; i += 1) {
      const spec = pbtPick(rng, specs);
      const count = pbtInt(rng, 0, 12);
      const input: AgentQuotaBar[] = [];
      for (let j = 0; j < count; j += 1) {
        const provider = pbtPick(rng, providers);
        input.push({
          provider,
          source: rng() > 0.5 ? (provider === "google" ? "gemini" : provider === "openai" ? "codex" : "claude") : undefined,
          label: pbtPick(rng, labels),
          usedPct: pbtInt(rng, 0, 100),
        });
      }
      // Inject a matching non-AGY (or AGY for antigravity) 7d and 5h pair on 2/3 of cases to verify strict ranking
      const injectedPair = i % 3 !== 0;
      const bar7d: AgentQuotaBar = {
        provider: spec.expectedPrimary === "claude" ? "anthropic" : spec.expectedPrimary,
        source: spec.nativeSource,
        label: "7 天周额度",
        usedPct: 22,
      };
      const bar5h: AgentQuotaBar = {
        provider: spec.expectedPrimary === "claude" ? "anthropic" : spec.expectedPrimary,
        source: spec.nativeSource,
        label: "5h窗口",
        usedPct: 44,
      };
      if (injectedPair) {
        // Place matching 7d before matching 5h near the tail so sort must genuinely reorder them
        input.push(bar7d, bar5h);
      }

      const refSnapshot = input.slice();
      const sorted = sortQuotasForAgent(input, spec.harness, spec.model);

      // Exact non-mutation + length + object-identity multiset preservation
      assert.equal(input.length, refSnapshot.length);
      for (let k = 0; k < refSnapshot.length; k += 1) {
        assert.equal(input[k], refSnapshot[k], `iter ${i}: sortQuotasForAgent mutated input at index ${k}`);
      }
      assert.equal(sorted.length, input.length, `iter ${i}: sorted length must equal input length`);

      const inputCounts = new Map<AgentQuotaBar, number>();
      const sortedCounts = new Map<AgentQuotaBar, number>();
      for (const b of input) inputCounts.set(b, (inputCounts.get(b) ?? 0) + 1);
      for (const b of sorted) sortedCounts.set(b, (sortedCounts.get(b) ?? 0) + 1);
      assert.equal(sortedCounts.size, inputCounts.size, `iter ${i}: multiset distinct count mismatch`);
      for (const [bar, cnt] of inputCounts) {
        assert.equal(sortedCounts.get(bar), cnt, `iter ${i}: multiset occurrence mismatch`);
      }

      if (injectedPair) {
        const firstProvider = protoMod.normalizeQuotaProviderKey(sorted[0]!.provider);
        assert.equal(
          firstProvider,
          spec.expectedPrimary,
          `iter ${i}: matching provider ${spec.expectedPrimary} must rank first (got ${firstProvider})`,
        );
        const idx5h = sorted.indexOf(bar5h);
        const idx7d = sorted.indexOf(bar7d);
        assert.ok(idx5h >= 0 && idx7d >= 0 && idx5h < idx7d, `iter ${i}: 5h window must sort before 7d window`);
      }
    }
  });

  test("PBT-3 (600 cases): computeQuotaPace exhausted/fast/relaxed/on_track sign invariants, exhaustion projection bounds & invalid window rejection", () => {
    const rng = mulberry32(0x42_0003);
    const nowMs = 1_765_000_000_000;
    const windows = [60, 300, 1_440, 10_080, 43_200] as const;

    // Exact boundary mutation killers: ±10 delta, 3%/15% early suppression, 1.15 drift cap, 100% exhaustion
    const winMs5h = 300 * MIN_MS;
    assert.equal(computeQuotaPace(60, nowMs + winMs5h * 0.5, 300, nowMs)?.status, "fast", "delta +10.0 -> fast");
    assert.equal(computeQuotaPace(59.9, nowMs + winMs5h * 0.5, 300, nowMs)?.status, "on_track", "delta +9.9 -> on_track");
    assert.equal(computeQuotaPace(40, nowMs + winMs5h * 0.5, 300, nowMs)?.status, "relaxed", "delta -10.0 -> relaxed");
    assert.equal(computeQuotaPace(40.1, nowMs + winMs5h * 0.5, 300, nowMs)?.status, "on_track", "delta -9.9 -> on_track");
    assert.equal(computeQuotaPace(14.9, nowMs + Math.round(winMs5h * 0.971), 300, nowMs)?.status, "on_track", "elapsed<3% & used<15% suppressed");
    assert.equal(computeQuotaPace(15.0, nowMs + Math.round(winMs5h * 0.971), 300, nowMs)?.status, "fast", "used=15% not suppressed");
    assert.equal(computeQuotaPace(14.9, nowMs + Math.round(winMs5h * 0.97), 300, nowMs)?.status, "fast", "elapsed=3% not suppressed");
    assert.ok(computeQuotaPace(50, nowMs + Math.floor(winMs5h * 1.15), 300, nowMs) !== null, "remainingMs == 1.15*windowMs valid");
    assert.equal(computeQuotaPace(50, nowMs + Math.floor(winMs5h * 1.15) + 1, 300, nowMs), null, "remainingMs > 1.15*windowMs invalid");
    assert.equal(computeQuotaPace(50, nowMs, 300, nowMs), null, "remainingMs == 0 invalid");
    assert.equal(computeQuotaPace(100, undefined, undefined, nowMs)?.status, "exhausted", "100% used -> exhausted even without window");
    assert.equal(computeQuotaPace(Number.NaN, nowMs + HOUR_MS, 300, nowMs), null);

    for (let i = 0; i < 600; i += 1) {
      const winMin = pbtPick(rng, windows);
      const winMs = winMin * MIN_MS;
      const mode = i % 10;

      if (mode === 0) {
        // Invalid/stale window with usedPct < 100 MUST return null
        const usedPct = pbtInt(rng, 0, 999) / 10;
        const badReset = pbtPick(rng, [
          undefined,
          0,
          -1_000,
          nowMs,
          nowMs - pbtInt(rng, 1, YEAR_MS),
          nowMs + Math.floor(winMs * 1.15) + pbtInt(rng, 1, DAY_MS),
        ]);
        const badWin = rng() > 0.8 ? pbtPick(rng, [undefined, 0, -60]) : winMin;
        assert.equal(
          computeQuotaPace(usedPct, badReset, badWin, nowMs),
          null,
          `iter ${i}: stale/invalid window must return null`,
        );
        continue;
      }

      const usedPct = mode === 1 ? pbtInt(rng, 1000, 1250) / 10 : pbtInt(rng, -50, 999) / 10;
      const remainingMs = pbtInt(rng, 1_000, Math.floor(winMs * 1.15));
      const resetAt = nowMs + remainingMs;
      const pace = computeQuotaPace(usedPct, resetAt, winMin, nowMs);
      assert.ok(pace !== null, `iter ${i}: valid window must yield non-null pace`);

      const clampedUsed = pbtRoundTenths(pbtClampPct(usedPct));
      assert.equal(pace.usedPct, clampedUsed);
      assert.ok(pace.elapsedPct >= 0 && pace.elapsedPct <= 100);
      assert.equal(EMOJI_RE.test(`${pace.label} ${pace.projectedExhaustText ?? ""}`), false);

      if (clampedUsed >= 100) {
        assert.equal(pace.status, "exhausted");
        assert.equal(pace.label, "已耗尽");
        assert.equal(pace.projectedExhaustInMs, undefined);
        assert.equal(pace.projectedExhaustText, undefined);
        continue;
      }

      const elapsedMs = Math.max(0, winMs - remainingMs);
      const elapsedFraction = elapsedMs / winMs;
      const expectedDelta = pbtRoundTenths(clampedUsed - pace.elapsedPct);
      assert.equal(pace.paceDeltaPct, expectedDelta);

      if (elapsedFraction < 0.03 && clampedUsed < 15) {
        assert.equal(pace.status, "on_track");
        assert.equal(pace.label, "节奏正常");
      } else if (pace.paceDeltaPct >= 10) {
        assert.equal(pace.status, "fast");
        assert.ok(pace.label.startsWith("消耗偏快 +"));
      } else if (pace.paceDeltaPct <= -10) {
        assert.equal(pace.status, "relaxed");
        assert.equal(pace.label, "节奏充裕");
      } else {
        assert.equal(pace.status, "on_track");
        assert.equal(pace.label, "节奏正常");
      }

      if (pace.projectedExhaustText !== undefined) {
        assert.equal(pace.status, "fast");
        assert.ok(
          pace.projectedExhaustInMs !== undefined &&
            pace.projectedExhaustInMs > 0 &&
            pace.projectedExhaustInMs < remainingMs,
          `iter ${i}: projectedExhaustInMs (${pace.projectedExhaustInMs}) must be strictly < remainingMs (${remainingMs})`,
        );
      }
    }
  });

  test("PBT-4 (600 cases): evaluateQuotaAlerts & collectNewQuotaAlerts threshold monotonicity, ±1y alertKey invariance, dedup, escalation & 256 cap", () => {
    const rng = mulberry32(0x42_0004);
    const nowMs = 1_765_000_000_000;
    const providers = ["openai", "claude", "google", "copilot"] as const;
    const severityRank = { exhausted: 0, critical: 1, warn: 2 } as const;

    const persistentSeen = new Set<string>();
    for (let i = 0; i < 600; i += 1) {
      const rawWarn = pbtInt(rng, 1, 85);
      const rawCrit = pbtInt(rng, 0, 90);
      const effWarn = Math.max(1, Math.min(80, rawWarn));
      const effCrit = Math.max(0, Math.min(effWarn, rawCrit));

      const barCount = pbtInt(rng, 1, 6);
      const bars: AgentQuotaBar[] = [];
      for (let j = 0; j < barCount; j += 1) {
        bars.push({
          provider: pbtPick(rng, providers),
          account: `acct${j}@example.com`,
          label: j % 2 === 0 ? "5h窗口" : "7 天周额度",
          usedPct: pbtInt(rng, 0, 1100) / 10,
          windowMinutes: j % 2 === 0 ? 300 : 10_080,
          resetAt: nowMs + (i * 10 + j + 1) * MIN_MS,
        });
      }

      const alerts = evaluateQuotaAlerts(bars, {
        warnRemainingPct: rawWarn,
        criticalRemainingPct: rawCrit,
        nowMs,
      });

      // Exact threshold monotonicity + sort order + zero emoji
      for (let k = 0; k < alerts.length; k += 1) {
        const a = alerts[k]!;
        assert.ok(a.remainPct <= effWarn, `iter ${i}: emitted alert remainPct ${a.remainPct} > effWarn ${effWarn}`);
        const expectedSev =
          a.remainPct <= 0 ? "exhausted" : a.remainPct <= effCrit ? "critical" : "warn";
        assert.equal(a.severity, expectedSev, `iter ${i}: severity mismatch for remain=${a.remainPct} (crit=${effCrit}, warn=${effWarn})`);
        assert.equal(EMOJI_RE.test(a.headline), false);
        if (k > 0) {
          const prev = alerts[k - 1]!;
          const rankDiff = severityRank[prev.severity] - severityRank[a.severity];
          assert.ok(rankDiff <= 0, `iter ${i}: alerts must be sorted by severity`);
          if (rankDiff === 0) {
            assert.ok(prev.remainPct <= a.remainPct, `iter ${i}: equal-severity alerts must sort by lowest remainPct first`);
          }
        }
      }

      // Deterministic alertKey across ±24h / ±1y clock shifts
      if (i % 15 === 0 && alerts.length > 0) {
        const shifted = evaluateQuotaAlerts(bars, {
          warnRemainingPct: rawWarn,
          criticalRemainingPct: rawCrit,
          nowMs: nowMs + (i % 30 === 0 ? YEAR_MS : -DAY_MS),
        });
        assert.deepEqual(
          shifted.map((x) => x.alertKey),
          alerts.map((x) => x.alertKey),
          `iter ${i}: alertKey must be invariant under ±24h/±1y nowMs shifts`,
        );
      }

      // alertsEnabled === false returns [] with ZERO seenKeys mutation
      const sizeBeforeDisabled = persistentSeen.size;
      assert.deepEqual(collectNewQuotaAlerts(alerts, persistentSeen, false), []);
      assert.equal(persistentSeen.size, sizeBeforeDisabled, "disabled alerts must not mutate seenKeys");

      // Enabled first pass fires new alerts; immediate repeat poll fires 0 duplicates; cap <= 256
      const fired1 = collectNewQuotaAlerts(alerts, persistentSeen, true);
      assert.ok(persistentSeen.size <= MAX_NOTIFIED_QUOTA_ALERTS, `seenKeys size must stay <= ${MAX_NOTIFIED_QUOTA_ALERTS}`);
      if (fired1.length > 0) {
        assert.deepEqual(collectNewQuotaAlerts(alerts, persistentSeen, true), [], `iter ${i}: repeat poll must emit 0 duplicates`);
      }

      // Escalation & resetAt unlock checks on every 10th case
      if (i % 10 === 0) {
        const localSeen = new Set<string>();
        const r1 = nowMs + (i + 1) * HOUR_MS;
        const r2 = r1 + 5 * HOUR_MS;
        const baseBar: AgentQuotaBar = { provider: "openai", label: "5h窗口", usedPct: 85, windowMinutes: 300, resetAt: r1 };
        assert.equal(collectNewQuotaAlerts(evaluateQuotaAlerts([baseBar], { warnRemainingPct: 20, nowMs }), localSeen, true).length, 1);
        assert.equal(collectNewQuotaAlerts(evaluateQuotaAlerts([{ ...baseBar, usedPct: 95 }], { warnRemainingPct: 20, nowMs }), localSeen, true).length, 1, "escalation warn->critical must fire");
        assert.equal(collectNewQuotaAlerts(evaluateQuotaAlerts([{ ...baseBar, usedPct: 100 }], { warnRemainingPct: 20, nowMs }), localSeen, true).length, 1, "escalation critical->exhausted must fire");
        assert.equal(collectNewQuotaAlerts(evaluateQuotaAlerts([{ ...baseBar, resetAt: r2 }], { warnRemainingPct: 20, nowMs }), localSeen, true).length, 1, "new resetAt must unlock and fire");
      }
    }
    assert.ok(persistentSeen.size <= MAX_NOTIFIED_QUOTA_ALERTS);
  });

  test("PBT-5 (600 cases): computeVisibleQuotaChipCount overflow/monotonicity & computeQuotaPopoverPlacement viewport/non-overlap bounds", () => {
    const rng = mulberry32(0x42_0005);
    const CHIP_W = 152;
    const OVERFLOW_W = 40;
    const GAP_W = 6;
    const PAD_W = 4;

    for (let i = 0; i < 600; i += 1) {
      // 1. computeVisibleQuotaChipCount invariants
      const total = pbtInt(rng, 0, 10);
      const containerW = i % 20 === 0 ? pbtPick(rng, [-50, 0, 80, 151, 152, 197, 201, 202, 359, 360, 471, 472]) : pbtInt(rng, 1, 1_600);
      const visible = computeVisibleQuotaChipCount(containerW, total);

      assert.ok(visible >= 0 && visible <= total, `iter ${i}: visible (${visible}) must be in [0, ${total}]`);
      if (total <= 0) {
        assert.equal(visible, 0);
      } else if (containerW > 0) {
        const wider = computeVisibleQuotaChipCount(containerW + 1, total);
        assert.ok(wider >= visible, `iter ${i}: computeVisibleQuotaChipCount must be monotonic in width (${containerW}->${visible}, ${containerW + 1}->${wider})`);
        if (visible > 0) {
          const requiredPx =
            visible === total
              ? total === 1
                ? CHIP_W
                : total * CHIP_W + (total - 1) * GAP_W + PAD_W
              : visible * CHIP_W + visible * GAP_W + OVERFLOW_W + PAD_W;
          assert.ok(
            requiredPx <= containerW,
            `iter ${i}: visible=${visible}/${total} requires ${requiredPx}px > containerW=${containerW}px`,
          );
        }
      }

      // 2. computeQuotaPopoverPlacement invariants
      const viewportW = pbtInt(rng, 260, 2_560);
      const viewportH = pbtInt(rng, 180, 1_440);
      const anchorLeft = pbtInt(rng, -120, viewportW + 120);
      const anchorTop = i % 5 === 0 ? pbtPick(rng, [0, 32, 120, 121, 140, viewportH - 28]) : pbtInt(rng, 0, viewportH - 20);
      const anchorW = pbtInt(rng, 40, 220);
      const anchorH = 24;
      const placement = computeQuotaPopoverPlacement(
        { left: anchorLeft, top: anchorTop, right: anchorLeft + anchorW, bottom: anchorTop + anchorH, width: anchorW, height: anchorH },
        viewportW,
        viewportH,
      );

      assert.ok(placement.left >= 12, `iter ${i}: left >= 12 (got ${placement.left})`);
      assert.ok(
        placement.left + placement.width <= viewportW - 12,
        `iter ${i}: right ${placement.left + placement.width} <= viewportW - 12 (${viewportW - 12})`,
      );
      assert.ok(placement.width >= 220 && placement.width <= 420, `iter ${i}: width in [220, 420]`);
      assert.ok(placement.maxHeight > 0 && placement.maxHeight <= 540, `iter ${i}: maxHeight in (0, 540]`);

      if (anchorTop > 120) {
        const availAbove = Math.floor(anchorTop - 8 - 12);
        assert.equal(placement.top, undefined, `iter ${i}: anchorTop=${anchorTop} > 120 must anchor via bottom`);
        assert.ok(placement.bottom !== undefined && placement.bottom >= 12);
        assert.ok(
          placement.bottom >= Math.round(viewportH - anchorTop + 8),
          `iter ${i}: bottom (${placement.bottom}) must keep popover >= 8px above anchorTop (${anchorTop})`,
        );
        assert.ok(
          placement.maxHeight <= availAbove,
          `iter ${i}: maxHeight (${placement.maxHeight}) must not exceed availAbove (${availAbove})`,
        );
        const topEdge = viewportH - placement.bottom - placement.maxHeight;
        assert.ok(topEdge >= 12, `iter ${i}: rendered top edge (${topEdge}) must stay >= 12`);
      } else {
        assert.equal(placement.top, 12, `iter ${i}: anchorTop=${anchorTop} <= 120 must anchor at top=12`);
        assert.equal(placement.bottom, undefined);
        assert.ok(
          placement.top + placement.maxHeight <= viewportH - 12,
          `iter ${i}: rendered bottom (${placement.top + placement.maxHeight}) must stay <= viewportH - 12 (${viewportH - 12})`,
        );
      }
    }
  });
});

// ============================================================================
// 9. I42-CHROME-01 — Fast Real Headless Chrome E2E (< 15s, zero hang!)
// ============================================================================

describe("I42-CHROME-01: real Headless Chrome E2E against built apps/desktop/dist (?mock=1)", () => {
  test("Light 1440x900, dynamic open-popover resize (1440->860->1280->1440), Cmd+K mutual exclusion, Terminal mode non-switching AgentUsageCard + live resize & Dark 1440x900", async (t) => {
    const chromeBin = findSystemChrome();
    if (!chromeBin) {
      t.skip("No system Chrome/Chromium binary found on this runner");
      return;
    }
    if (!existsSync(path.join(DESKTOP_DIST_DIR, "index.html"))) {
      t.skip("apps/desktop/dist/index.html is not built on this runner");
      return;
    }

    const profileDir = makeTempDir("hp-i42-chrome-");
    const server = startStaticDistServer(DESKTOP_DIST_DIR);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const httpPort = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${httpPort}/?mock=1`;

    const proc = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-timer-throttling",
        `--user-data-dir=${profileDir}`,
        "--remote-debugging-port=0",
        "--window-size=1440,900",
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    proc.stdout.resume();

    const exitPromise = new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      proc.once("exit", () => resolve());
    });

    let ws: any = null;
    const pending = new Map<
      number,
      { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
    >();
    const rejectAllPending = (reason: string) => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(new Error(reason));
      }
    };

    try {
      const wsUrl = await new Promise<string>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error("Chrome DevTools WS did not start within 10s")), 10_000);
        let stderrBuf = "";
        proc.stderr.on("data", (chunk: Buffer) => {
          stderrBuf += chunk.toString("utf8");
          const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
          if (m?.[1]) {
            clearTimeout(timer);
            resolveReady(m[1]);
          }
        });
        proc.once("exit", (code) => {
          clearTimeout(timer);
          rejectReady(new Error(`Chrome exited early (${code}): ${stderrBuf.slice(0, 400)}`));
        });
      });

      const debugPort = Number(new URL(wsUrl).port);
      const targets = (await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
        headers: { Connection: "close" },
        signal: AbortSignal.timeout(5_000),
      }).then((r) => r.json())) as Array<{
        type: string;
        webSocketDebuggerUrl?: string;
      }>;
      const pageTarget = targets.find((x) => x.type === "page" && x.webSocketDebuggerUrl);
      assert.ok(pageTarget?.webSocketDebuggerUrl, "CDP page target must exist");

      ws = new WsClient(pageTarget.webSocketDebuggerUrl);
      await new Promise<void>((resolve, reject) => {
        const openTimer = setTimeout(() => reject(new Error("CDP WebSocket open timed out after 5s")), 5_000);
        ws.once("open", () => {
          clearTimeout(openTimer);
          resolve();
        });
        ws.once("error", (err: Error) => {
          clearTimeout(openTimer);
          reject(err);
        });
      });

      let cdpId = 0;
      const loadWaiters: Array<() => void> = [];
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];

      ws.on("close", () => rejectAllPending("CDP WebSocket closed unexpectedly"));
      ws.on("error", (err: Error) => rejectAllPending(`CDP WebSocket error: ${err.message}`));

      ws.on("message", (raw: Buffer) => {
        let msg: {
          id?: number;
          method?: string;
          params?: any;
          result?: any;
          error?: { message?: string };
        };
        try {
          msg = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }
        if (typeof msg.id === "number") {
          const p = pending.get(msg.id);
          if (p) {
            clearTimeout(p.timer);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
            else p.resolve(msg.result);
          }
          return;
        }
        if (msg.method === "Page.loadEventFired") {
          for (const w of loadWaiters.splice(0)) w();
        } else if (msg.method === "Runtime.exceptionThrown") {
          const desc =
            msg.params?.exceptionDetails?.exception?.description ||
            msg.params?.exceptionDetails?.text ||
            "uncaught exception";
          pageErrors.push(String(desc));
        } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
          const text = (msg.params?.args ?? [])
            .map((a: { value?: unknown; description?: string }) => String(a.value ?? a.description ?? ""))
            .join(" ");
          consoleErrors.push(text);
        }
      });

      const cdp = (method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000) =>
        new Promise<any>((resolve, reject) => {
          const id = ++cdpId;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`CDP call timed out after ${timeoutMs}ms: ${method}`));
          }, timeoutMs);
          pending.set(id, { resolve, reject, timer });
          ws.send(JSON.stringify({ id, method, params }));
        });

      const evalVal = async <T = any>(expression: string): Promise<T> => {
        const res = await cdp("Runtime.evaluate", {
          expression,
          returnByValue: true,
          awaitPromise: true,
        });
        if (res?.exceptionDetails) {
          throw new Error(
            `Runtime.evaluate exception: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`,
          );
        }
        return res?.result?.value as T;
      };

      const waitForExpr = async <T = any>(expression: string, timeoutMs = 8_000, label = expression): Promise<T> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const val = await evalVal<T>(expression);
          if (val) return val;
          await new Promise((r) => setTimeout(r, 35));
        }
        const diag = await evalVal(`({
          url: location.href,
          theme: document.documentElement.getAttribute('data-theme'),
          inner: window.innerWidth + 'x' + window.innerHeight,
          docClient: document.documentElement.clientWidth + 'x' + document.documentElement.clientHeight,
          v3Rect: (() => { const r = document.querySelector('.v3')?.getBoundingClientRect(); return r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'none'; })(),
          v3Style: (() => { const e = document.querySelector('.v3'); if (!e) return 'none'; const s = getComputedStyle(e); return s.width + '/' + s.height + '/zoom=' + s.zoom + '/tf=' + s.transform; })(),
          htmlAttrs: Array.from(document.documentElement.attributes).map(a => a.name + '=' + a.value).join(','),
          chips: document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]').length,
          popover: Boolean(document.querySelector('[data-testid="quota-overview-popover"]')),
          usageCard: Boolean(document.querySelector('.usage-card')),
          palette: Boolean(document.getElementById('v3-palette-list')),
        })`).catch(() => null);
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for: ${label} | diag=${JSON.stringify(diag)} | pageErrors=${JSON.stringify(pageErrors)} | consoleErrors=${JSON.stringify(consoleErrors)}`,
        );
      };

      const settleLayout = async () => {
        await evalVal(
          `new Promise(resolve => {
            const fallback = setTimeout(resolve, 140);
            requestAnimationFrame(() => requestAnimationFrame(() => {
              clearTimeout(fallback);
              setTimeout(resolve, 40);
            }));
          })`,
        );
      };

      const resizeViewport = async (width: number, height: number) => {
        await cdp("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          screenWidth: width,
          screenHeight: height,
          deviceScaleFactor: 1,
          mobile: false,
          dontSetVisibleSize: false,
        });
        await cdp("Page.bringToFront");
        await waitForExpr(
          `(() => {
            if (window.innerWidth !== ${width} || window.innerHeight !== ${height}) return false;
            const v3 = document.querySelector('.v3');
            if (!v3) return true;
            const r = v3.getBoundingClientRect();
            return Math.abs(Math.round(r.width) - ${width}) <= 2 && Math.abs(Math.round(r.height) - ${height}) <= 2;
          })()`,
          3_000,
          `viewport & .v3 layout resize to ${width}x${height}`,
        );
        await settleLayout();
      };

      const clickSelector = async (selector: string) => {
        const pt = await evalVal<{ x: number; y: number } | null>(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        assert.ok(pt, `Expected visible clickable element matching ${selector}`);
        await cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: pt.x,
          y: pt.y,
          button: "left",
          clickCount: 1,
        });
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: pt.x,
          y: pt.y,
          button: "left",
          clickCount: 1,
        });
      };

      const pressKey = async (
        key: string,
        code: string,
        keyCode: number,
        modifiers = 0,
      ) => {
        await cdp("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key,
          code,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
          modifiers,
        });
        await cdp("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          code,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
          modifiers,
        });
      };

      const pressEscape = () => pressKey("Escape", "Escape", 27, 0);

      await cdp("Page.enable");
      await cdp("Runtime.enable");
      await cdp("Page.bringToFront");
      await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
      await cdp("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: "light" }],
      });
      await cdp("Emulation.setDeviceMetricsOverride", {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });

      // Pre-seed demo://local session and completed onboarding/tutorial so built dist boots directly into desktop mock mode.
      await cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: `
          (() => {
            if (!localStorage.getItem("herdr-pocket-client-session-v1")) {
              localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                server: "demo://local",
                token: "demo-token",
                deviceId: "dev-viewer",
                deviceName: "ChromeE2E",
                lastServer: "demo://local"
              }));
            }
            if (!localStorage.getItem("herdr-pocket-client-prefs-v1")) {
              localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
                theme: "light",
                onboarding: "done",
                tutorialStatus: 2,
                h5LayoutMode: "desktop"
              }));
            }
          })();
        `,
      });

      const firstLoaded = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Page.loadEventFired timed out after 10s")), 10_000);
        loadWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      await cdp("Page.navigate", { url: baseUrl });
      await firstLoaded;
      await cdp("Page.bringToFront");

      // ---------- 1. Light 1440x900 ----------
      await waitForExpr(
        `Boolean(
          document.querySelector('.v3-status') &&
          document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]').length === 1 &&
          document.querySelector('[data-testid="status-quota-strip"] [data-testid="status-quota-overflow"]') &&
          document.querySelector('.v3-pane .v3-act-mode')
        )`,
        10_000,
        "contextual single status quota chip, expand pill and pane mode button in Light 1440x900",
      );

      const lightStatus = await evalVal<{
        theme: string | null;
        scrollW: number;
        clientW: number;
        statusText: string;
        hasExpandPill: boolean;
        chips: Array<{ provider: string | null; text: string; classes: string; top: number; height: number }>;
      }>(`(() => {
        const st = document.querySelector('.v3-status');
        const chips = Array.from(document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]')).map((el) => {
          const r = el.getBoundingClientRect();
          return {
            provider: el.getAttribute('data-provider'),
            text: (el.textContent || '').trim(),
            classes: el.className,
            top: Math.round(r.top),
            height: Math.round(r.height),
          };
        });
        return {
          theme: document.documentElement.getAttribute('data-theme'),
          scrollW: st.scrollWidth,
          clientW: st.clientWidth,
          statusText: (st.textContent || '').trim(),
          hasExpandPill: Boolean(document.querySelector('[data-testid="status-quota-strip"] [data-testid="status-quota-overflow"]')),
          chips,
        };
      })()`);

      assert.equal(lightStatus.theme, "light");
      assert.ok(
        lightStatus.scrollW <= lightStatus.clientW + 1,
        `Light 1440px .v3-status must have 0 horizontal overflow (${lightStatus.scrollW} > ${lightStatus.clientW})`,
      );
      assert.equal(lightStatus.statusText.includes("个 Agent"), false, "status bar must not show duplicate '个 Agent' count");
      assert.equal(lightStatus.statusText.includes("已连接"), false, "status bar must not show duplicate online relay label");

      // v0.3.19 contextual smart single-chip bar: at most 1 primary contextual chip + expand pill
      assert.equal(lightStatus.chips.length, 1, `status bar must render 1 contextual primary chip, got ${lightStatus.chips.length}`);
      assert.equal(lightStatus.hasExpandPill, true, "status bar must render expand pill when multiple subscriptions exist");

      // Click primary contextual chip -> inspect QuotaOverviewPopover above .v3-status with z-index === "56" containing all 3+ providers
      await clickSelector('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`, 5_000, "quota overview popover open on primary chip");

      const lightPop = await evalVal<{
        top: number;
        left: number;
        right: number;
        bottom: number;
        barTop: number;
        zIndex: string;
        hasAlertBanner: boolean;
        hasSwitch: boolean;
        hasSelect: boolean;
        nativeSelects: number;
        nativeCheckboxes: number;
        paceTicks: number;
        text: string;
      }>(`(() => {
        const pop = document.querySelector('[data-testid="quota-overview-popover"]');
        const st = document.querySelector('.v3-status');
        const r = pop.getBoundingClientRect();
        const sr = st.getBoundingClientRect();
        return {
          top: Math.round(r.top),
          left: Math.round(r.left),
          right: Math.round(r.right),
          bottom: Math.round(r.bottom),
          barTop: Math.round(sr.top),
          zIndex: getComputedStyle(pop).zIndex,
          hasAlertBanner: Boolean(pop.querySelector('[data-testid="qov-alert-banner"]')),
          hasSwitch: Boolean(pop.querySelector('[role="switch"]')),
          hasSelect: Boolean(pop.querySelector('[role="combobox"]')),
          nativeSelects: pop.querySelectorAll('select').length,
          nativeCheckboxes: pop.querySelectorAll('input[type="checkbox"]').length,
          paceTicks: pop.querySelectorAll('.qov-pace-tick').length,
          text: (pop.textContent || '').trim(),
        };
      })()`);

      assert.ok(lightPop.top >= 12, `Light popover top >= 12 (got ${lightPop.top})`);
      assert.ok(lightPop.left >= 12, `Light popover left >= 12 (got ${lightPop.left})`);
      assert.ok(lightPop.right <= 1428, `Light popover right <= 1428 (got ${lightPop.right})`);
      assert.ok(lightPop.bottom <= lightPop.barTop + 1, `Popover must open above .v3-status (${lightPop.bottom} <= ${lightPop.barTop})`);
      assert.equal(lightPop.zIndex, "56", `Popover z-index must be "56" (got ${lightPop.zIndex})`);
      assert.equal(lightPop.hasAlertBanner, true, "Popover must show [data-testid='qov-alert-banner']");
      assert.equal(lightPop.hasSwitch, true, "Popover must render PocketSwitch");
      assert.equal(lightPop.hasSelect, true, "Popover must render PocketSelect");
      assert.equal(lightPop.nativeSelects, 0, "Popover must have 0 native <select>");
      assert.equal(lightPop.nativeCheckboxes, 0, "Popover must have 0 native checkboxes");
      assert.ok(lightPop.paceTicks >= 1, `Popover must render Pace ticks (got ${lightPop.paceTicks})`);
      assert.equal(EMOJI_RE.test(lightPop.text), false, "QuotaOverviewPopover text must contain zero emoji");
      assert.ok(lightPop.text.includes("Claude"), "QuotaOverviewPopover must include Claude subscription");
      assert.ok(lightPop.text.includes("Codex") && lightPop.text.includes("16%"), "QuotaOverviewPopover must include Codex 16% subscription");
      assert.ok(lightPop.text.includes("AGY") || lightPop.text.includes("Antigravity"), "QuotaOverviewPopover must include Antigravity subscription");

      // ---------- 2. Dynamic Resize while Popover Open (1440x900 -> 860x640 -> 1280x420 -> 1440x900) ----------
      const resizeTrace: string[] = [];
      for (const [vw, vh] of [
        [860, 640],
        [1280, 420],
        [1440, 900],
      ] as const) {
        await resizeViewport(vw, vh);
        const snap = await evalVal<{
          open: boolean;
          top: number;
          left: number;
          right: number;
          bottom: number;
          barTop: number;
          statusScrollW: number;
          statusClientW: number;
          chips: number;
          hasOverflow: boolean;
        }>(`(() => {
          const pop = document.querySelector('[data-testid="quota-overview-popover"]');
          const st = document.querySelector('.v3-status');
          const sr = st.getBoundingClientRect();
          const pr = pop ? pop.getBoundingClientRect() : null;
          return {
            open: Boolean(pop),
            top: pr ? Math.round(pr.top) : -1,
            left: pr ? Math.round(pr.left) : -1,
            right: pr ? Math.round(pr.right) : -1,
            bottom: pr ? Math.round(pr.bottom) : -1,
            barTop: Math.round(sr.top),
            statusScrollW: st.scrollWidth,
            statusClientW: st.clientWidth,
            chips: document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]').length,
            hasOverflow: Boolean(document.querySelector('[data-testid="status-quota-overflow"]')),
          };
        })()`);

        assert.equal(snap.open, true, `Popover must remain open across resize to ${vw}x${vh}`);
        assert.ok(
          snap.bottom <= snap.barTop + 1,
          `UI-42-02: Popover at ${vw}x${vh} must stay above .v3-status (bottom=${snap.bottom} <= barTop=${snap.barTop})`,
        );
        assert.ok(snap.top >= 8, `Popover at ${vw}x${vh} top >= 8 (got ${snap.top})`);
        assert.ok(snap.left >= 8, `Popover at ${vw}x${vh} left >= 8 (got ${snap.left})`);
        assert.ok(snap.right <= vw - 8, `Popover at ${vw}x${vh} right <= ${vw - 8} (got ${snap.right})`);
        assert.equal(
          snap.left === 12 && snap.top === 12 && snap.bottom < snap.barTop - 40,
          false,
          `UI-42-02: Popover at ${vw}x${vh} must NEVER teleport to top-left (12,12) on detached anchor (rect=[${snap.left},${snap.top},${snap.right},${snap.bottom}], barTop=${snap.barTop})`,
        );
        assert.ok(
          snap.statusScrollW <= snap.statusClientW + 1,
          `UI-42-05: .v3-status at ${vw}x${vh} must have 0 horizontal overflow (${snap.statusScrollW} > ${snap.statusClientW})`,
        );
        resizeTrace.push(`${vw}x${vh}:pop=[${snap.left},${snap.top},${snap.right},${snap.bottom}]/bar=${snap.barTop}/st=${snap.statusScrollW}/${snap.statusClientW}`);
      }

      // ---------- 3. Cmd+K Mutual Exclusion while Popover is Open ----------
      const isMac = await evalVal<boolean>(`/mac/i.test(navigator.platform || navigator.userAgent)`);
      await pressKey("k", "KeyK", 75, isMac ? 4 : 2);
      await waitForExpr(
        `!document.querySelector('[data-testid="quota-overview-popover"]') && Boolean(document.getElementById('v3-palette-list'))`,
        5_000,
        "UI-42-01: Cmd+K closes QuotaOverviewPopover and opens Command Palette",
      );
      await pressEscape();
      await waitForExpr(`!document.getElementById('v3-palette-list')`, 5_000, "Command Palette closes on Escape");

      // ---------- 4. ChatUI .composer-foot (0 duplicate quota pill, 0 overlap, .composer-hud-pill -> .usage-card) -> Terminal Mode Non-Switching AgentUsageCard + Live Resize ----------
      // Visit ChatUI first so .chat-pane-layer mounts (chatVisited=true) & verify .composer-foot stays uncluttered, then switch to Terminal mode
      const needsSwitchToChat = await evalVal<boolean>(
        `document.querySelector('.v3-pane .v3-act-mode')?.getAttribute('aria-label') === '切换到对话视图'`,
      );
      if (needsSwitchToChat) {
        await clickSelector(".v3-pane .v3-act-mode");
      }
      await waitForExpr(
        `Boolean(document.querySelector('.composer-foot .composer-hud-pill'))`,
        6_000,
        "composer-hud-pill visible in ChatUI",
      );
      const chatFootCheck = await evalVal<{
        quotaPillCount: number;
        scrollW: number;
        clientW: number;
        overlaps: string[];
      }>(`(() => {
        const foot = document.querySelector('.composer-foot');
        const items = Array.from(foot.querySelectorAll('.composer-model-btn, .composer-effort-btn, .composer-hud-pill, .composer-send, .composer-stop-btn'))
          .filter((el) => {
            const st = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
          })
          .map((el) => ({ cls: el.className, r: el.getBoundingClientRect() }));
        const overlaps = [];
        for (let i = 0; i < items.length; i++) {
          for (let j = i + 1; j < items.length; j++) {
            const a = items[i].r;
            const b = items[j].r;
            const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (ox > 1 && oy > 1) {
              overlaps.push(items[i].cls + ' <-> ' + items[j].cls + ' (' + Math.round(ox) + 'x' + Math.round(oy) + ')');
            }
          }
        }
        return {
          quotaPillCount: document.querySelectorAll('[data-testid="composer-quota-pill"]').length,
          scrollW: foot.scrollWidth,
          clientW: foot.clientWidth,
          overlaps,
        };
      })()`);
      assert.equal(chatFootCheck.quotaPillCount, 0, "ChatUI .composer-foot must NOT render duplicate [data-testid='composer-quota-pill']");
      assert.ok(
        chatFootCheck.scrollW <= chatFootCheck.clientW + 2,
        `ChatUI .composer-foot must have 0 horizontal overflow (${chatFootCheck.scrollW} <= ${chatFootCheck.clientW + 2})`,
      );
      assert.deepEqual(chatFootCheck.overlaps, [], `ChatUI .composer-foot core controls must have 0 overlap: ${chatFootCheck.overlaps.join("; ")}`);

      // Clicking .composer-hud-pill in ChatUI still opens .usage-card with OAuth quotas
      await clickSelector(".composer-foot .composer-hud-pill");
      await waitForExpr(`Boolean(document.querySelector('.usage-card'))`, 5_000, "usage-card open from ChatUI .composer-hud-pill");
      const chatUsageCardText = await evalVal<string>(`(document.querySelector('.usage-card')?.textContent || '').trim()`);
      assert.ok(chatUsageCardText.includes("订阅") || chatUsageCardText.includes("额度") || chatUsageCardText.includes("%"), "ChatUI .usage-card must display quota details");
      await pressEscape();
      await waitForExpr(`!document.querySelector('.usage-card')`, 5_000, "ChatUI usage-card closed on Escape");

      // Switch to Terminal mode -> click pane-head-quota-chip -> .usage-card opens WITHOUT switching back to ChatUI
      await clickSelector(".v3-pane .v3-act-mode");
      await waitForExpr(
        `Boolean(
          document.querySelector('.v3-pane .chat-pane-layer.is-hidden') &&
          document.querySelector('.v3-pane [data-testid="pane-head-quota-chip"]')
        )`,
        6_000,
        "Terminal mode active & pane-head-quota-chip visible",
      );

      const termChipText = await evalVal<string>(
        `(document.querySelector('.v3-pane [data-testid="pane-head-quota-chip"]')?.textContent || '').trim()`,
      );
      assert.ok(termChipText.includes("余"), `pane-head-quota-chip must contain '余', got "${termChipText}"`);
      assert.equal(EMOJI_RE.test(termChipText), false, "pane-head-quota-chip must contain zero emoji");

      await clickSelector('.v3-pane [data-testid="pane-head-quota-chip"]');
      await waitForExpr(`Boolean(document.querySelector('.usage-card'))`, 5_000, "usage-card open from Terminal chip");

      const termUsage1440 = await evalVal<{
        top: number;
        left: number;
        right: number;
        bottom: number;
        zIndex: string;
        chatStillHidden: boolean;
      }>(`(() => {
        const card = document.querySelector('.usage-card');
        const r = card.getBoundingClientRect();
        const chatLayer = document.querySelector('.v3-pane .chat-pane-layer');
        return {
          top: Math.round(r.top),
          left: Math.round(r.left),
          right: Math.round(r.right),
          bottom: Math.round(r.bottom),
          zIndex: getComputedStyle(card).zIndex,
          chatStillHidden: Boolean(chatLayer && chatLayer.classList.contains('is-hidden')),
        };
      })()`);
      assert.ok(termUsage1440.top >= 12, `Terminal usage-card top >= 12 (got ${termUsage1440.top})`);
      assert.ok(termUsage1440.left >= 12 && termUsage1440.right <= 1428 && termUsage1440.bottom <= 900);
      assert.equal(termUsage1440.zIndex, "56", `AgentUsageCard z-index must be "56" (got ${termUsage1440.zIndex})`);
      assert.equal(termUsage1440.chatStillHidden, true, "Opening usage card from Terminal chip must NOT switch back to ChatUI");

      // UI-42-03: Live resize 1440x900 -> 960x540 while Terminal .usage-card is open
      await resizeViewport(960, 540);
      const termUsage960 = await evalVal<{
        open: boolean;
        top: number;
        left: number;
        right: number;
        bottom: number;
        chatStillHidden: boolean;
      }>(`(() => {
        const card = document.querySelector('.usage-card');
        const r = card ? card.getBoundingClientRect() : null;
        const chatLayer = document.querySelector('.v3-pane .chat-pane-layer');
        return {
          open: Boolean(card),
          top: r ? Math.round(r.top) : -1,
          left: r ? Math.round(r.left) : -1,
          right: r ? Math.round(r.right) : -1,
          bottom: r ? Math.round(r.bottom) : -1,
          chatStillHidden: Boolean(chatLayer && chatLayer.classList.contains('is-hidden')),
        };
      })()`);
      assert.equal(termUsage960.open, true, "Terminal .usage-card must stay open during resize");
      assert.ok(termUsage960.right <= 960 - 8, `UI-42-03: .usage-card right <= 952 at 960x540 (got ${termUsage960.right})`);
      assert.ok(termUsage960.left >= 8, `UI-42-03: .usage-card left >= 8 at 960x540 (got ${termUsage960.left})`);
      assert.ok(termUsage960.top >= 8, `UI-42-03: .usage-card top >= 8 at 960x540 (got ${termUsage960.top})`);
      assert.ok(termUsage960.bottom <= 540, `UI-42-03: .usage-card bottom <= 540 at 960x540 (got ${termUsage960.bottom})`);
      assert.equal(termUsage960.chatStillHidden, true, "Terminal mode must stay hidden-chat after resize");

      // Move focus to the usage card header so xterm helper textarea does not intercept Escape
      await clickSelector(".usage-card .usage-card-title");
      await pressEscape();
      await waitForExpr(`!document.querySelector('.usage-card')`, 5_000, "Terminal usage-card dismiss on Escape");

      // ---------- 5. Dark 1440x900 ----------
      await resizeViewport(1440, 900);
      await evalVal(`(() => { document.documentElement.dataset.theme = "dark"; return document.documentElement.dataset.theme; })()`);
      await settleLayout();

      await clickSelector('[data-testid="status-quota-chip"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`, 5_000, "Dark popover open");

      const darkPop = await evalVal<{
        theme: string | null;
        innerW: number;
        innerH: number;
        v3Rect: string;
        kbOpen: string | null;
        h5VvH: string;
        top: number;
        left: number;
        right: number;
        bottom: number;
        barTop: number;
        zIndex: string;
        scrollW: number;
        clientW: number;
        statusScrollW: number;
        statusClientW: number;
        bg: string;
        color: string;
      }>(`(() => {
        const pop = document.querySelector('[data-testid="quota-overview-popover"]');
        const st = document.querySelector('.v3-status');
        const v3 = document.querySelector('.v3');
        const vr = v3 ? v3.getBoundingClientRect() : null;
        const r = pop.getBoundingClientRect();
        const sr = st.getBoundingClientRect();
        const title = pop.querySelector('.qov-head-title') || pop;
        return {
          theme: document.documentElement.getAttribute('data-theme'),
          innerW: window.innerWidth,
          innerH: window.innerHeight,
          v3Rect: vr ? Math.round(vr.width) + 'x' + Math.round(vr.height) : 'none',
          kbOpen: document.documentElement.getAttribute('data-kb-open'),
          h5VvH: document.documentElement.style.getPropertyValue('--h5-vv-height'),
          top: Math.round(r.top),
          left: Math.round(r.left),
          right: Math.round(r.right),
          bottom: Math.round(r.bottom),
          barTop: Math.round(sr.top),
          zIndex: getComputedStyle(pop).zIndex,
          scrollW: pop.scrollWidth,
          clientW: pop.clientWidth,
          statusScrollW: st.scrollWidth,
          statusClientW: st.clientWidth,
          bg: getComputedStyle(pop).backgroundColor,
          color: getComputedStyle(title).color,
        };
      })()`);

      assert.equal(darkPop.theme, "dark");
      assert.ok(
        darkPop.barTop >= 860 && darkPop.barTop <= 900,
        `Dark 1440x900 status bar must be at 900px bottom (got barTop=${darkPop.barTop}, inner=${darkPop.innerW}x${darkPop.innerH}, v3=${darkPop.v3Rect}, kbOpen=${darkPop.kbOpen}, vvH=${darkPop.h5VvH})`,
      );
      assert.ok(darkPop.top >= 12 && darkPop.left >= 12 && darkPop.right <= 1428 && darkPop.bottom <= darkPop.barTop + 1);
      assert.equal(darkPop.zIndex, "56");
      assert.ok(darkPop.scrollW <= darkPop.clientW + 1, `Dark popover must have 0 horizontal overflow (${darkPop.scrollW} > ${darkPop.clientW})`);
      assert.ok(darkPop.statusScrollW <= darkPop.statusClientW + 1, "Dark .v3-status must have 0 horizontal overflow");

      const darkBgRgb = parseCssRgb(darkPop.bg);
      const darkFgRgb = parseCssRgb(darkPop.color);
      assert.ok(darkBgRgb && darkFgRgb, `Dark popover must resolve computed RGB colors (bg=${darkPop.bg}, fg=${darkPop.color})`);
      assert.ok(relativeLuminance(darkBgRgb) < 0.25, `Dark popover background must be dark (bg=${darkPop.bg})`);
      assert.ok(
        contrastRatio(darkBgRgb, darkFgRgb) >= 4.5,
        `Dark popover title contrast must be >= 4.5 (bg=${darkPop.bg}, fg=${darkPop.color}, ratio=${contrastRatio(darkBgRgb, darkFgRgb).toFixed(2)})`,
      );

      await pressEscape();
      await waitForExpr(`!document.querySelector('[data-testid="quota-overview-popover"]')`, 5_000, "Dark popover dismiss");

      // ---------- 6. UI-42-06: Mobile Web 390x844 `.mp-detail-top` zero physical overlap ----------
      await evalVal(`(() => {
        delete document.documentElement.dataset.theme;
        const cur = JSON.parse(localStorage.getItem("herdr-pocket-client-prefs-v1") || "{}");
        cur.h5LayoutMode = "mobile";
        localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify(cur));
        return true;
      })()`);
      await cdp("Emulation.setDeviceMetricsOverride", {
        width: 390,
        height: 844,
        screenWidth: 390,
        screenHeight: 844,
        deviceScaleFactor: 2,
        mobile: true,
        dontSetVisibleSize: false,
      });
      await cdp("Page.navigate", { url: `${baseUrl}&agent=dev-mac%2Fhc%3At1` });
      await cdp("Page.bringToFront");
      await waitForExpr(`Boolean(document.querySelector('.mp-shell'))`, 8_000, "Mobile shell active at 390x844");

      // Open an OAuth-backed agent row (non-shell) if we landed on the mobile list/assistant view
      const hasMobileDetail = await evalVal<boolean>(`Boolean(document.querySelector('.mp-detail-top'))`);
      if (!hasMobileDetail) {
        await evalVal(`(() => {
          const tabs = Array.from(document.querySelectorAll('.mp-shell button'));
          const workTab = tabs.find((el) => /Agents|工作|代理|任务/i.test((el.textContent || el.getAttribute('aria-label') || '').trim()));
          if (workTab) workTab.click();
          return Boolean(workTab);
        })()`);
        await waitForExpr(`Boolean(document.querySelector('.mp-shell .mp-v3-task-row, .mp-shell .agent-row'))`, 6_000, "Mobile agent list visible");
        await evalVal(`(() => {
          const rows = Array.from(document.querySelectorAll('.mp-shell .mp-v3-task-row, .mp-shell .agent-row'));
          const target = rows.find((el) => /claude|codex|gemini|antigravity/i.test(el.textContent || '')) || rows[0];
          if (target) target.click();
          return Boolean(target);
        })()`);
        await waitForExpr(`Boolean(document.querySelector('.mp-detail-top'))`, 6_000, "Mobile agent detail opened");
      }
      await waitForExpr(
        `Boolean(document.querySelector('.mp-detail-top [data-testid="mobile-quota-chip"]'))`,
        6_000,
        "Mobile topbar quota chip visible at 390x844",
      );
      await settleLayout();

      const mobileTop = await evalVal<{
        topScrollW: number;
        topClientW: number;
        titleRight: number;
        chipLeft: number;
        chipRight: number;
        findLeft: number;
        visiblePortChips: number;
        maxSiblingOverlapPx: number;
      }>(`(() => {
        const top = document.querySelector('.mp-detail-top');
        const grow = top.querySelector(':scope > .grow');
        const chip = top.querySelector('[data-testid="mobile-quota-chip"]');
        const find = top.querySelector('[data-testid="mobile-detail-find-btn"]');
        const ports = Array.from(top.querySelectorAll('.v3-port-chip')).filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
        });
        const children = Array.from(top.children)
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.width > 0 && r.height > 0)
          .sort((a, b) => a.left - b.left);
        let maxOverlap = 0;
        for (let i = 1; i < children.length; i += 1) {
          maxOverlap = Math.max(maxOverlap, Math.round(children[i - 1].right - children[i].left));
        }
        const gr = grow.getBoundingClientRect();
        const cr = chip.getBoundingClientRect();
        const fr = find ? find.getBoundingClientRect() : { left: top.getBoundingClientRect().right };
        return {
          topScrollW: top.scrollWidth,
          topClientW: top.clientWidth,
          titleRight: Math.round(gr.right),
          chipLeft: Math.round(cr.left),
          chipRight: Math.round(cr.right),
          findLeft: Math.round(fr.left),
          visiblePortChips: ports.length,
          maxSiblingOverlapPx: maxOverlap,
        };
      })()`);

      assert.ok(
        mobileTop.topScrollW <= mobileTop.topClientW + 1,
        `UI-42-06: 390x844 .mp-detail-top must have 0 horizontal overflow (${mobileTop.topScrollW} > ${mobileTop.topClientW})`,
      );
      assert.equal(mobileTop.visiblePortChips, 0, "UI-42-06: .v3-port-chip must be hidden in 390px .mp-detail-top");
      assert.ok(
        mobileTop.titleRight <= mobileTop.chipLeft + 1,
        `UI-42-06: title column (${mobileTop.titleRight}) must not overlap mobile-quota-chip (${mobileTop.chipLeft})`,
      );
      assert.ok(
        mobileTop.chipRight <= mobileTop.findLeft + 1,
        `UI-42-06: mobile-quota-chip (${mobileTop.chipRight}) must not overlap find button (${mobileTop.findLeft})`,
      );
      assert.ok(
        mobileTop.maxSiblingOverlapPx <= 1,
        `UI-42-06: .mp-detail-top siblings must have 0 physical overlap (maxOverlap=${mobileTop.maxSiblingOverlapPx}px)`,
      );

      t.diagnostic(
        `Chrome E2E metrics: ` +
          `Light1440(status=${lightStatus.scrollW}/${lightStatus.clientW}, chips=${lightStatus.chips.length}, agyPop=[${lightPop.left},${lightPop.top},${lightPop.right},${lightPop.bottom}], z=${lightPop.zIndex}, paceTicks=${lightPop.paceTicks}) | ` +
          `Resize(${resizeTrace.join(" -> ")}) | ` +
          `TermUsage(1440=[${termUsage1440.left},${termUsage1440.top},${termUsage1440.right},${termUsage1440.bottom}] z=${termUsage1440.zIndex}, 960=[${termUsage960.left},${termUsage960.top},${termUsage960.right},${termUsage960.bottom}], chatStillHidden=${termUsage960.chatStillHidden}) | ` +
          `Dark1440(status=${darkPop.statusScrollW}/${darkPop.statusClientW}, pop=[${darkPop.left},${darkPop.top},${darkPop.right},${darkPop.bottom}], bg=${darkPop.bg}, fg=${darkPop.color}, contrast=${contrastRatio(darkBgRgb, darkFgRgb).toFixed(2)}) | ` +
          `Mobile390(top=${mobileTop.topScrollW}/${mobileTop.topClientW}, titleR=${mobileTop.titleRight}<=chipL=${mobileTop.chipLeft}, chipR=${mobileTop.chipRight}<=findL=${mobileTop.findLeft}, ports=${mobileTop.visiblePortChips}, overlap=${mobileTop.maxSiblingOverlapPx}px)`,
      );

      assert.deepEqual(pageErrors, [], `Uncaught page errors detected: ${pageErrors.join("\n")}`);
      assert.deepEqual(consoleErrors, [], `Console errors detected: ${consoleErrors.join("\n")}`);
    } finally {
      rejectAllPending("Chrome E2E teardown");
      try {
        ws?.terminate?.();
      } catch {
        // ignore
      }
      try {
        ws?.close?.();
      } catch {
        // ignore
      }
      try {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGTERM");
          const sigkillTimer = setTimeout(() => {
            try {
              if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
            } catch {
              // ignore
            }
          }, 1_000);
          await Promise.race([
            exitPromise,
            new Promise<void>((r) => setTimeout(r, 2_500)),
          ]);
          clearTimeout(sigkillTimer);
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // ignore
            }
            await Promise.race([exitPromise, new Promise<void>((r) => setTimeout(r, 1_000))]);
          }
        }
      } catch {
        // ignore
      }
      try {
        proc.stdout?.destroy();
        proc.stderr?.destroy();
      } catch {
        // ignore
      }
      try {
        server.closeAllConnections?.();
        await Promise.race([
          new Promise<void>((resolve) => server.close(() => resolve())),
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      } catch {
        // ignore
      }
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // ignore transient OS lock
      }
    }
  });
});
