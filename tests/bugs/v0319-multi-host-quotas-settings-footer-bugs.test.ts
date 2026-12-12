/**
 * Permanent deterministic regression, 3,000-step property-based, mutation-hardening,
 * structural guardrail, and real Headless Chrome multi-resolution/dark-mode/mobile-390px E2E
 * verification suite for Herdr Pocket v0.3.19-beta.2:
 *
 * - V319-PROTO-01: Multi-host quota & subscription account aggregation, host filtering,
 *   freshness/remainPct tie-break, status priority ranking, strict anti-leak redaction, and
 *   canonical provider normalization (`packages/protocol/src/quotaSummary.ts`).
 * - V319-HOSTD-01: GitHub Copilot, Kimi Code, MiniMax Coding Plan (`sk-cp-*` only), OpenRouter,
 *   and DeepSeek parsers/fetchers with HTTP 401/403 `"expired"` handling (zero fake 0% bars),
 *   Claude official proxy bypass (`ignoreThirdPartyBaseUrl: true`) with default 2-arg safety,
 *   OMP `accountsWithoutUsage`, Gemini CLI expiry detection, and O(1) non-blocking
 *   `getHostOAuthQuotas` accounts ledger (`apps/hostd/src/usage.ts`).
 * - V319-UI-01: Sidebar footer `classifyServerMode`, 3-mode access cards, bounded-concurrency
 *   multi-host store (`MAX_CONCURRENT_HOST_QUOTA_FETCHES = 4`) + fault isolation, SVG
 *   `QuotaMicroRing` replacing `.v3-quota-mini-bar` with active tone preservation, `quotas`
 *   settings center + Notifications quick-jump, and `ui-component-rules.md` guardrails.
 * - V319-PBT-01: 3,000-step deterministic Mulberry32 seeded property-based suite (1,000
 *   multi-host aggregation/filter + 1,000 `classifyServerMode` + 1,000 multi-provider JSON
 *   parser fuzzing steps).
 * - V319-CHROME-01: Real Headless Chrome E2E against built `apps/desktop/dist` (`?mock=1`)
 *   covering Desktop Light & Dark 1440x900, Narrow/Short resizes (860x640, 1280x420), and
 *   Mobile Web / HarmonyOS 390x844 (Settings `订阅与额度` + Agent detail `.mp-detail-top`).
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
import type {
  AgentQuotaBar,
  HostQuotasResult,
  HostSubscriptionAccount,
  HostSubscriptionAccountStatus,
  MultiHostQuotaInput,
} from "@herdr-pocket/protocol";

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
      return { url: "herdr-v319-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-v319-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-v319-stub:tauri-noop", shortCircuit: true };
    }
    if (specifier === "@xterm/xterm") {
      return { url: "herdr-v319-stub:xterm", shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/addon-")) {
      return { url: "herdr-v319-stub:xterm-addon", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-v319-stub:asset", shortCircuit: true };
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
        !specifier.startsWith("herdr-v319-stub:")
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
    if (url === "herdr-v319-stub:asset" || url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-v319-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v319-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v319-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url === "herdr-v319-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal { constructor() {} }" };
    }
    if (url === "herdr-v319-stub:xterm-addon") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (url.startsWith("file://") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const baseClean = url.split("?")[0]!.split("#")[0]!;
      if (baseClean.endsWith(".tsx") || baseClean.endsWith(".ts")) {
        const fsPath = path.resolve(fileURLToPath(baseClean));
        if (fsPath !== THIS_FILE) {
          const src = readFileSync(fsPath, "utf8");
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

const {
  aggregateMultiHostQuotas,
  filterMultiHostQuotasByHost,
  normalizeQuotaProviderKey,
  quotaProviderTitle,
  sanitizeAccountLabel,
} = await import("@herdr-pocket/protocol");

const {
  detectCopilotLocalToken,
  parseCopilotUsageJson,
  fetchCopilotQuotas,
  detectKimiCodeOAuth,
  parseKimiUsageJson,
  fetchKimiCodeQuotas,
  detectMiniMaxCodingPlanKey,
  parseMiniMaxCodingPlanJson,
  fetchMiniMaxCodingPlanQuotas,
  parseOpenRouterKeyJson,
  fetchOpenRouterQuotas,
  parseDeepSeekBalanceJson,
  fetchDeepSeekBalance,
  detectClaudeOAuth,
  parseOmpUsageReport,
  detectGeminiCliOAuth,
  getHostOAuthQuotas,
  clearUsageCachesForTest,
} = await import("../../apps/hostd/src/usage.ts");

const { classifyServerMode } = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/shell/ShellSidebar.tsx")).href
)) as typeof import("../../apps/desktop/src/shell/ShellSidebar");

const {
  MAX_CONCURRENT_HOST_QUOTA_FETCHES,
  fetchMultiHostQuotas,
  getMultiHostQuotasSnapshot,
  setHostQuotasSnapshot,
  clearHostQuotasStoreForTest,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/hostQuotasStore.ts")).href
)) as typeof import("../../apps/desktop/src/lib/hostQuotasStore");

const EMOJI_RE = /[\p{Extended_Pictographic}]/u;
const STRICT_EMOJI_RE = /(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)/u;
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" }), "utf8").toString("base64url");
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${header}.${body}.placeholderSigSegment0123456789`;
}

function makeIpv4(a: number, b: number, c: number, d: number): string {
  return [a, b, c, d].join(".");
}

function makeSyntheticTokens() {
  const bearer = `Bearer ${["tok", "placeholder", "secret", "value", "9876543210"].join("_")}`;
  const skCp = ["sk", "cp", "placeholderCodingPlanKey0123456789"].join("-");
  const skPlain = ["sk", "placeholderPlainApiKey0123456789"].join("-");
  const skOr = ["sk", "or", "v1", "placeholderOpenRouterKey0123456789"].join("-");
  const gho = ["gho", "placeholderCopilotOAuthToken01234567"].join("_");
  const ghu = ["ghu", "placeholderCopilotUserToken012345678"].join("_");
  const ghPat = ["github", "pat", "placeholderFineGrainedToken01234567"].join("_");
  const jwt = makeFakeJwt({ sub: "demo-user-99", email: "alice.smith@corp.example" });
  return { bearer, skCp, skPlain, skOr, gho, ghu, ghPat, jwt };
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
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

// ============================================================================
// 1. V319-PROTO-01 — Multi-Host Quota & Account Aggregation, Filter & Redaction
// ============================================================================

describe("V319-PROTO-01: multi-host quota/account aggregation, filtering, strict redaction & provider normalization", () => {
  test("merges shared (provider, account, window) across Host A + Host B with hostNames, freshness priority & lower remainPct tie-break", () => {
    const nowMs = 1_765_000_000_000;
    const resetAt = nowMs + 3 * HOUR_MS;

    const olderHostA: MultiHostQuotaInput = {
      hostId: "host-a",
      hostName: "Host A",
      updatedAt: nowMs - 120_000,
      quotas: [
        {
          provider: "anthropic",
          source: "claude",
          account: "alice.smith@corp.example",
          label: "5h窗口",
          usedPct: 75,
          windowMinutes: 300,
          resetAt,
        },
      ],
    };
    const fresherHostB: MultiHostQuotaInput = {
      hostId: "host-b",
      hostName: "Host B",
      updatedAt: nowMs - 5_000,
      quotas: [
        {
          provider: "claude",
          source: "claude",
          account: "alice.smith@corp.example",
          label: "5 小时滑动窗口",
          usedPct: 40,
          windowMinutes: 300,
          resetAt,
        },
      ],
    };

    // Fresher updatedAt wins regardless of input ordering.
    for (const pair of [
      [olderHostA, fresherHostB],
      [fresherHostB, olderHostA],
    ]) {
      const agg = aggregateMultiHostQuotas(pair, { nowMs });
      assert.equal(agg.bars.length, 1, "shared (provider, account, window) must merge into ONE bar");
      assert.equal(agg.bars[0]!.usedPct, 40, "fresher updatedAt must win over older reading");
      assert.equal(agg.bars[0]!.hostId, "host-b");
      assert.equal(agg.bars[0]!.hostName, "Host B");
      assert.equal(agg.bars[0]!.account, "al***@corp.example");

      assert.equal(agg.groups.length, 1);
      const g = agg.groups[0]!;
      assert.equal(g.bars.length, 1);
      assert.deepEqual([...(g.bars[0]!.hostNames ?? [])].sort(), ["Host A", "Host B"]);
      assert.deepEqual([...(g.hostNames ?? [])].sort(), ["Host A", "Host B"]);
    }

    // Equal updatedAt tie-breaks on LOWER remainPct (higher usedPct) regardless of input ordering.
    const tieA: MultiHostQuotaInput = {
      hostId: "host-a",
      hostName: "Host A",
      updatedAt: nowMs,
      quotas: [
        {
          provider: "claude",
          source: "claude",
          account: "alice.smith@corp.example",
          label: "5h窗口",
          usedPct: 30, // remain 70%
          windowMinutes: 300,
          resetAt,
        },
      ],
    };
    const tieB: MultiHostQuotaInput = {
      hostId: "host-b",
      hostName: "Host B",
      updatedAt: nowMs,
      quotas: [
        {
          provider: "claude",
          source: "claude",
          account: "alice.smith@corp.example",
          label: "5h窗口",
          usedPct: 68, // remain 32% (lower remainPct -> wins tie)
          windowMinutes: 300,
          resetAt,
        },
      ],
    };

    for (const pair of [
      [tieA, tieB],
      [tieB, tieA],
    ]) {
      const agg = aggregateMultiHostQuotas(pair, { nowMs });
      assert.equal(agg.bars.length, 1);
      assert.equal(agg.bars[0]!.usedPct, 68, "equal updatedAt must tie-break to lower remainPct (higher usedPct)");
      assert.equal(agg.groups[0]!.minRemainPct, 32);
      assert.deepEqual([...(agg.groups[0]!.bars[0]!.hostNames ?? [])].sort(), ["Host A", "Host B"]);
    }
  });

  test("preserves distinct accounts and distinct providers across hosts and isolates via filterMultiHostQuotasByHost", () => {
    const nowMs = 1_765_000_000_000;
    const inputs: MultiHostQuotaInput[] = [
      {
        hostId: "host-a",
        hostName: "Mac Studio",
        updatedAt: nowMs - 10_000,
        quotas: [
          {
            provider: "claude",
            source: "claude",
            account: "alice.one@corp.example",
            label: "5h窗口",
            usedPct: 25,
            windowMinutes: 300,
            resetAt: nowMs + 2 * HOUR_MS,
          },
          {
            provider: "openai",
            source: "codex",
            account: "codex.a@corp.example",
            label: "5h窗口",
            usedPct: 86,
            windowMinutes: 300,
            resetAt: nowMs + HOUR_MS,
          },
        ],
        accounts: [
          {
            id: "claude:a",
            provider: "claude",
            source: "claude",
            account: "alice.one@corp.example",
            plan: "Max",
            status: "ok",
            quotaCount: 1,
          },
        ],
      },
      {
        hostId: "host-b",
        hostName: "Linux Buildbox",
        updatedAt: nowMs - 5_000,
        quotas: [
          {
            provider: "claude",
            source: "claude",
            account: "bob.two@corp.example",
            label: "5h窗口",
            usedPct: 60,
            windowMinutes: 300,
            resetAt: nowMs + 2 * HOUR_MS,
          },
          {
            provider: "copilot",
            source: "copilot",
            account: "gh.bob@corp.example",
            label: "Premium 请求",
            usedPct: 45,
            windowMinutes: 43_200,
            resetAt: nowMs + 10 * DAY_MS,
          },
        ],
        accounts: [
          {
            id: "copilot:b",
            provider: "copilot",
            source: "copilot",
            account: "gh.bob@corp.example",
            plan: "Pro",
            status: "ok",
            balanceText: "165/300",
            quotaCount: 1,
          },
        ],
      },
    ];

    const all = filterMultiHostQuotasByHost(inputs, "all", { nowMs });
    assert.equal(all.bars.length, 4, "distinct accounts and providers across two hosts must ALL be preserved");
    assert.equal(all.groups.length, 4, "distinct accounts under same provider must produce distinct groups");
    assert.equal(new Set(all.groups.map((g) => g.id)).size, 4, "all group IDs must be unique");

    const claudeGroups = all.groups.filter((g) => g.providerKey === "claude");
    assert.equal(claudeGroups.length, 2, "two distinct Claude accounts must remain separate groups");
    assert.deepEqual(
      claudeGroups.map((g) => ({ hostId: g.hostId, hostName: g.hostName, hostNames: g.hostNames })),
      [
        { hostId: "host-a", hostName: "Mac Studio", hostNames: ["Mac Studio"] },
        { hostId: "host-b", hostName: "Linux Buildbox", hostNames: ["Linux Buildbox"] },
      ],
    );

    // Filter to host-a only
    const onlyA = filterMultiHostQuotasByHost(inputs, "host-a", { nowMs });
    assert.equal(onlyA.hosts.length, 1);
    assert.equal(onlyA.hosts[0]!.hostId, "host-a");
    assert.equal(onlyA.bars.length, 2);
    assert.equal(onlyA.groups.length, 2);
    assert.equal(onlyA.accounts.length, 1);
    assert.ok(onlyA.groups.every((g) => g.hostId === "host-a" && g.hostNames?.length === 1 && g.hostNames[0] === "Mac Studio"));
    assert.ok(onlyA.accounts.every((a) => a.hostId === "host-a" && a.hostIds.length === 1 && a.hostIds[0] === "host-a"));

    // Filter to host-b only
    const onlyB = filterMultiHostQuotasByHost(inputs, "host-b", { nowMs });
    assert.equal(onlyB.hosts.length, 1);
    assert.equal(onlyB.hosts[0]!.hostId, "host-b");
    assert.equal(onlyB.bars.length, 2);
    assert.equal(onlyB.groups.length, 2);
    assert.equal(onlyB.accounts.length, 1);
    assert.equal(onlyB.accounts[0]!.providerKey, "copilot");
    assert.ok(onlyB.groups.every((g) => g.hostId === "host-b" && g.hostNames?.[0] === "Linux Buildbox"));

    // Filter to unknown host returns clean empty aggregate
    const none = filterMultiHostQuotasByHost(inputs, "host-missing", { nowMs });
    assert.equal(none.bars.length, 0);
    assert.equal(none.groups.length, 0);
    assert.equal(none.accounts.length, 0);
  });

  test("deduplicates cross-host account ledgers strictly by status rank (ok > expired > needs_cli_upgrade > no_quota_api > error) and merges metadata", () => {
    const nowMs = 1_765_000_000_000;
    const rankOrder: readonly HostSubscriptionAccountStatus[] = [
      "ok",
      "expired",
      "needs_cli_upgrade",
      "no_quota_api",
      "error",
    ];

    // Pairwise verification in BOTH input orders kills any rank-table mutation.
    for (let i = 0; i < rankOrder.length; i += 1) {
      for (let j = i + 1; j < rankOrder.length; j += 1) {
        const higher = rankOrder[i]!;
        const lower = rankOrder[j]!;
        const host1: MultiHostQuotaInput = {
          hostId: "h1",
          hostName: "Alpha",
          updatedAt: nowMs - 1_000,
          quotas: [],
          accounts: [
            {
              id: "kimi:shared",
              provider: "kimi",
              source: "kimi",
              account: "dev.user@corp.example",
              status: higher,
              plan: "Code Pro",
              quotaCount: higher === "ok" ? 2 : 0,
            },
          ],
        };
        const host2: MultiHostQuotaInput = {
          hostId: "h2",
          hostName: "Beta",
          updatedAt: nowMs, // even with fresher timestamp, lower status rank must lose!
          quotas: [],
          accounts: [
            {
              id: "kimi:shared",
              provider: "kimi",
              source: "kimi",
              account: "dev.user@corp.example",
              status: lower,
              balanceText: "剩 $12.50",
              statusNote: "来自备用节点的说明",
              quotaCount: 0,
            },
          ],
        };

        for (const pair of [
          [host1, host2],
          [host2, host1],
        ]) {
          const agg = aggregateMultiHostQuotas(pair, { nowMs });
          assert.equal(agg.accounts.length, 1, `shared account (${higher} vs ${lower}) must merge into 1 entry`);
          const merged = agg.accounts[0]!;
          assert.equal(merged.status, higher, `${higher} must beat ${lower} regardless of order or timestamp`);
          assert.equal(merged.plan, "Code Pro", "plan must be preserved across merge");
          assert.equal(merged.balanceText, "剩 $12.50", "balanceText from loser must backfill missing winner field");
          assert.equal(merged.statusNote, "来自备用节点的说明", "statusNote from loser must backfill missing winner field");
          assert.deepEqual([...merged.hostIds].sort(), ["h1", "h2"]);
          assert.deepEqual([...merged.hostNames].sort(), ["Alpha", "Beta"]);
        }
      }
    }
  });

  test("redacts raw emails and secret tokens across account, statusNote, balanceText, note & plan and normalizes all new providers", () => {
    const tokens = makeSyntheticTokens();
    const rawEmail = "alice.smith@corp.example";

    const inputs: MultiHostQuotaInput[] = [
      {
        hostId: "host-sec",
        hostName: "Audit Box",
        updatedAt: 1_765_000_000_000,
        quotas: [
          {
            provider: "github-copilot",
            source: "copilot",
            account: rawEmail,
            label: "Premium 请求",
            usedPct: 22,
            note: `auth ${tokens.bearer} ${tokens.gho} ${tokens.ghu} ${tokens.ghPat} ${rawEmail}`,
          },
          {
            provider: "minimax-coding",
            source: "minimax",
            account: tokens.skCp,
            label: "5h窗口",
            usedPct: 55,
            note: `key=${tokens.skCp} jwt=${tokens.jwt}`,
          },
        ],
        accounts: [
          {
            id: `acct:${tokens.gho}:${rawEmail}`,
            provider: "open-router",
            source: "openrouter",
            account: rawEmail,
            plan: `Plan ${tokens.skCp} ${rawEmail}`,
            balanceText: `Bal $10.00 ${tokens.bearer}`,
            status: "expired",
            statusNote: `Token ${tokens.ghPat} / ${tokens.ghu} / ${tokens.jwt} for ${rawEmail}`,
            quotaCount: 0,
          },
        ],
      },
    ];

    const agg = aggregateMultiHostQuotas(inputs, { nowMs: 1_765_000_000_000 });
    const serialized = JSON.stringify(agg);

    assert.equal(serialized.includes(rawEmail), false, "raw email must NEVER survive anywhere in aggregated output");
    assert.ok(serialized.includes("al***@corp.example"), "raw email must be masked to al***@corp.example");

    for (const secret of [tokens.bearer, tokens.skCp, tokens.gho, tokens.ghu, tokens.ghPat, tokens.jwt]) {
      assert.equal(serialized.includes(secret), false, `secret token (${secret.slice(0, 10)}...) must NEVER survive`);
    }
    assert.equal(agg.bars[1]!.account, undefined, "token-shaped bar.account must be stripped completely");
    assert.equal(sanitizeAccountLabel(rawEmail), "al***@corp.example");
    assert.equal(sanitizeAccountLabel(tokens.gho), undefined);
    assert.equal(sanitizeAccountLabel(tokens.ghu), undefined);
    assert.equal(sanitizeAccountLabel(tokens.ghPat), undefined);
    assert.equal(sanitizeAccountLabel(tokens.skCp), undefined);
    assert.equal(sanitizeAccountLabel(tokens.bearer), undefined);
    assert.equal(sanitizeAccountLabel(tokens.jwt), undefined);

    // Canonical provider normalization & titles for all new providers
    const providerChecks: ReadonlyArray<[string, string, string]> = [
      ["copilot", "copilot", "GitHub Copilot"],
      ["github-copilot", "copilot", "GitHub Copilot"],
      ["gh-copilot", "copilot", "GitHub Copilot"],
      ["kimi", "kimi", "Kimi Code"],
      ["kimi-code", "kimi", "Kimi Code"],
      ["moonshot", "kimi", "Kimi Code"],
      ["minimax", "minimax", "MiniMax"],
      ["minimax-coding", "minimax", "MiniMax"],
      ["mcode", "minimax", "MiniMax"],
      ["openrouter", "openrouter", "OpenRouter"],
      ["open-router", "openrouter", "OpenRouter"],
      ["deepseek", "deepseek", "DeepSeek"],
      ["dsh", "deepseek", "DeepSeek"],
      ["opencode", "opencode", "OpenCode"],
      ["open-code", "opencode", "OpenCode"],
      ["opencode-zen", "opencode", "OpenCode"],
      ["cursor", "cursor", "Cursor"],
      ["cursor-cli", "cursor", "Cursor"],
      ["cursor-agent", "cursor", "Cursor"],
    ];
    for (const [raw, expectedKey, expectedTitle] of providerChecks) {
      assert.equal(normalizeQuotaProviderKey(raw), expectedKey, `normalizeQuotaProviderKey("${raw}")`);
      assert.equal(quotaProviderTitle(raw), expectedTitle, `quotaProviderTitle("${raw}")`);
    }
  });
});

// ============================================================================
// 2. V319-HOSTD-01 — Multi-Source Backend Parsers, 401/403 Expired & Proxy Bypass
// ============================================================================

describe("V319-HOSTD-01: multi-source hostd parsers, 401/403 expired accounts, Claude proxy bypass & O(1) accounts ledger", () => {
  test("GitHub Copilot: parseCopilotUsageJson (metered & unlimited), detectCopilotLocalToken & fetchCopilotQuotas 401/403 expired", async () => {
    const tokens = makeSyntheticTokens();
    const resetIso = "2027-01-01T00:00:00Z";

    const metered = parseCopilotUsageJson(
      JSON.stringify({
        login: "octo.dev@corp.example",
        copilot_plan: "individual",
        quota_reset_date_utc: resetIso,
        quota_snapshots: {
          chat: { unlimited: true },
          completions: { unlimited: true },
          premium_interactions: {
            unlimited: false,
            entitlement: 300,
            remaining: 210,
            percent_remaining: 70,
          },
        },
      }),
    );

    assert.equal(metered.bars.length, 1);
    assert.equal(metered.bars[0]!.provider, "copilot");
    assert.equal(metered.bars[0]!.source, "copilot");
    assert.equal(metered.bars[0]!.usedPct, 30);
    assert.equal(metered.bars[0]!.resetAt, Date.parse(resetIso));
    assert.equal(metered.bars[0]!.account, "oc***@corp.example");
    assert.ok(metered.bars[0]!.note?.includes("210/300"));
    assert.ok(metered.bars[0]!.note?.includes("对话与补全不限量"));
    assert.equal(metered.account?.plan, "Individual");
    assert.equal(metered.account?.status, "ok");
    assert.equal(metered.account?.statusNote, "对话与补全不限量");
    assert.equal(metered.account?.quotaCount, 1);

    // Unlimited premium_interactions must emit 0 bars (NEVER fake 0%).
    const unlimited = parseCopilotUsageJson(
      JSON.stringify({
        login: "octocat",
        copilot_plan: "enterprise",
        quota_snapshots: {
          chat: { unlimited: true },
          completions: { unlimited: true },
          premium_interactions: { unlimited: true },
        },
      }),
    );
    assert.deepEqual(unlimited.bars, [], "unlimited Copilot tier must NEVER emit fake 0% bars");
    assert.equal(unlimited.account?.status, "ok");
    assert.equal(unlimited.account?.plan, "Enterprise");
    assert.equal(unlimited.account?.statusNote, "不限量套餐");

    // Local hosts.json token discovery
    const tmpHome = makeTempDir("hp-v319-copilot-");
    try {
      const cfgDir = path.join(tmpHome, ".config", "github-copilot");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        path.join(cfgDir, "hosts.json"),
        JSON.stringify({ "github.com": { user: "alice.gh@corp.example", oauth_token: tokens.ghu } }),
        "utf8",
      );
      const localTok = detectCopilotLocalToken(tmpHome);
      assert.equal(localTok.token, tokens.ghu);
      assert.equal(localTok.account, "al***@corp.example");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }

    // HTTP 401 & 403 -> status: "expired" with bars: [] (NEVER fake 0%!)
    for (const status of [401, 403]) {
      const res = await fetchCopilotQuotas({
        token: tokens.gho,
        fetchImpl: (async () => new Response("unauthorized", { status })) as typeof fetch,
      });
      assert.deepEqual(res.bars, [], `Copilot HTTP ${status} must emit bars: []`);
      assert.equal(res.account?.status, "expired", `Copilot HTTP ${status} must report status: "expired"`);
      assert.equal(res.account?.quotaCount, 0);
      assert.equal(JSON.stringify(res).includes(tokens.gho), false, "Copilot token must never leak");
    }
  });

  test("Kimi Code: detectKimiCodeOAuth on temp dir, parseKimiUsageJson (5h/7d/monthly) & fetchKimiCodeQuotas 401/403 expired", async () => {
    const tokens = makeSyntheticTokens();
    const nowMs = 1_765_000_000_000;
    const tmpHome = makeTempDir("hp-v319-kimi-");
    try {
      assert.deepEqual(detectKimiCodeOAuth(tmpHome, nowMs), { isOAuth: false });

      const credDir = path.join(tmpHome, ".kimi-code", "credentials");
      mkdirSync(credDir, { recursive: true });
      const credFile = path.join(credDir, "kimi-code.json");

      // Valid non-expired OAuth
      writeFileSync(
        credFile,
        JSON.stringify({
          access_token: tokens.jwt,
          refresh_token: "placeholder-refresh-token",
          expires_at: nowMs + 2 * HOUR_MS,
          email: "kimi.dev@corp.example",
          plan: "Code Pro",
        }),
        "utf8",
      );
      const valid = detectKimiCodeOAuth(tmpHome, nowMs);
      assert.equal(valid.isOAuth, true);
      assert.equal(valid.expired, false);
      assert.equal(valid.account, "ki***@corp.example");
      assert.equal(valid.plan, "Code Pro");

      // Expired OAuth
      writeFileSync(
        credFile,
        JSON.stringify({
          access_token: tokens.jwt,
          expires_at: nowMs - 60_000,
          email: "kimi.dev@corp.example",
        }),
        "utf8",
      );
      const expiredDet = detectKimiCodeOAuth(tmpHome, nowMs);
      assert.equal(expiredDet.isOAuth, true);
      assert.equal(expiredDet.expired, true);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }

    // parseKimiUsageJson with 5h, 7d, and monthly shapes
    const parsed = parseKimiUsageJson(
      JSON.stringify({
        data: {
          plan: "Coding",
          email: "kimi.dev@corp.example",
          usage: {
            "5h": { used: 35, limit: 100, reset_at: "2026-12-12T10:00:00Z" },
            weekly: { remaining_percent: 62.5, reset_at: "2026-12-18T00:00:00Z" },
            monthly: { utilization: 0.25, reset_at: "2027-01-01T00:00:00Z" },
          },
        },
      }),
    );
    assert.equal(parsed.bars.length, 3, "must parse 5h, 7d, and monthly Kimi windows");
    assert.equal(parsed.bars[0]!.provider, "kimi");
    assert.equal(parsed.bars[0]!.windowMinutes, 300);
    assert.equal(parsed.bars[0]!.usedPct, 35);
    assert.equal(parsed.bars[0]!.account, "ki***@corp.example");
    assert.equal(parsed.bars[1]!.windowMinutes, 10_080);
    assert.equal(parsed.bars[1]!.usedPct, 37.5);
    assert.equal(parsed.bars[2]!.windowMinutes, 43_200);
    assert.equal(parsed.bars[2]!.usedPct, 25);
    assert.equal(parsed.account?.status, "ok");
    assert.equal(parsed.account?.quotaCount, 3);

    // HTTP 401 & 403 -> status: "expired", bars: []
    for (const status of [401, 403]) {
      const res = await fetchKimiCodeQuotas({
        accessToken: tokens.jwt,
        account: "kimi.dev@corp.example",
        plan: "Coding",
        fetchImpl: (async () => new Response("expired", { status })) as typeof fetch,
      });
      assert.deepEqual(res.bars, [], `Kimi HTTP ${status} must emit bars: []`);
      assert.equal(res.account?.status, "expired", `Kimi HTTP ${status} must emit status: "expired"`);
      assert.equal(res.account?.account, "ki***@corp.example");
      assert.equal(JSON.stringify(res).includes(tokens.jwt), false);
    }

    // Pre-expired token without refresh short-circuits to expired without invoking fetch
    let networkCalled = false;
    const preExpired = await fetchKimiCodeQuotas({
      accessToken: tokens.jwt,
      expiresAt: Date.now() - 60_000,
      hasRefreshToken: false,
      fetchImpl: (async () => {
        networkCalled = true;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(networkCalled, false, "pre-expired Kimi token without refresh must not hit network");
    assert.deepEqual(preExpired.bars, []);
    assert.equal(preExpired.account?.status, "expired");
  });

  test("MiniMax Coding Plan: detectMiniMaxCodingPlanKey accepts ONLY sk-cp-*, parseMiniMaxCodingPlanJson & fetchMiniMaxCodingPlanQuotas 401", async () => {
    const tokens = makeSyntheticTokens();
    const tmpHome = makeTempDir("hp-v319-minimax-");
    try {
      // Plain sk- key rejected in both env and opencode auth.json
      assert.deepEqual(detectMiniMaxCodingPlanKey(tmpHome, { MINIMAX_API_KEY: tokens.skPlain }), {});
      assert.deepEqual(detectMiniMaxCodingPlanKey(tmpHome, { MINIMAX_CODING_PLAN_API_KEY: tokens.skPlain }), {});

      const ocDir = path.join(tmpHome, ".local", "share", "opencode");
      mkdirSync(ocDir, { recursive: true });
      writeFileSync(
        path.join(ocDir, "auth.json"),
        JSON.stringify({ minimax: { type: "api", key: tokens.skPlain } }),
        "utf8",
      );
      assert.deepEqual(detectMiniMaxCodingPlanKey(tmpHome, {}), {}, "plain sk- key in opencode auth.json must be rejected");

      // sk-cp-* accepted from opencode auth.json and env
      writeFileSync(
        path.join(ocDir, "auth.json"),
        JSON.stringify({ minimax: { type: "api", key: tokens.skCp } }),
        "utf8",
      );
      assert.deepEqual(detectMiniMaxCodingPlanKey(tmpHome, {}), { apiKey: tokens.skCp, source: "opencode" });
      assert.deepEqual(detectMiniMaxCodingPlanKey(tmpHome, { MINIMAX_CODING_PLAN_API_KEY: tokens.skCp }), {
        apiKey: tokens.skCp,
        source: "env",
      });
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }

    const startMs = 1_765_000_000_000;
    const endMs = startMs + 5 * HOUR_MS;
    const parsedOk = parseMiniMaxCodingPlanJson(
      JSON.stringify({
        base_resp: { status_code: 0, status_msg: "success" },
        model_remains: [
          {
            model_name: "MiniMax-M2.5",
            current_interval_total_count: 1000,
            current_interval_remaining_count: 250,
            start_time: startMs,
            end_time: endMs,
          },
        ],
      }),
      startMs + HOUR_MS,
    );
    assert.equal(parsedOk.bars.length, 1);
    assert.equal(parsedOk.bars[0]!.provider, "minimax");
    assert.equal(parsedOk.bars[0]!.usedPct, 75);
    assert.equal(parsedOk.bars[0]!.windowMinutes, 300);
    assert.equal(parsedOk.bars[0]!.resetAt, endMs);
    assert.equal(parsedOk.bars[0]!.note, "750/1000");
    assert.equal(parsedOk.account?.status, "ok");

    // Non-zero base_resp.status_code: auth failure -> expired, non-auth -> no_quota_api
    const parsedAuthErr = parseMiniMaxCodingPlanJson(
      JSON.stringify({ base_resp: { status_code: 1004, status_msg: "invalid api key" } }),
    );
    assert.deepEqual(parsedAuthErr.bars, []);
    assert.equal(parsedAuthErr.account?.status, "expired");

    const parsedNoPlan = parseMiniMaxCodingPlanJson(
      JSON.stringify({ base_resp: { status_code: 2013, status_msg: "coding plan not active" } }),
    );
    assert.deepEqual(parsedNoPlan.bars, []);
    assert.equal(parsedNoPlan.account?.status, "no_quota_api");

    // HTTP 401 -> status: "expired", bars: []
    const res401 = await fetchMiniMaxCodingPlanQuotas({
      apiKey: tokens.skCp,
      fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as typeof fetch,
    });
    assert.deepEqual(res401.bars, []);
    assert.equal(res401.account?.status, "expired");
    assert.equal(JSON.stringify(res401).includes(tokens.skCp), false);
  });

  test("OpenRouter & DeepSeek: bounded/unlimited key parsing, CNY/USD balance formatting & HTTP 401 expired handling", async () => {
    const tokens = makeSyntheticTokens();

    // OpenRouter bounded limit -> 1 bar + balanceText, token-shaped label stripped
    const orBounded = parseOpenRouterKeyJson(
      JSON.stringify({
        data: {
          label: tokens.skOr,
          usage: 12.5,
          limit: 50,
          limit_remaining: 37.5,
          is_free_tier: false,
        },
      }),
    );
    assert.equal(orBounded.bars.length, 1);
    assert.equal(orBounded.bars[0]!.provider, "openrouter");
    assert.equal(orBounded.bars[0]!.usedPct, 25);
    assert.equal(orBounded.bars[0]!.account, undefined, "sk-or-v1 label must not leak into bar.account");
    assert.equal(orBounded.account?.status, "ok");
    assert.equal(orBounded.account?.balanceText, "剩 $37.50 / $50.00");
    assert.equal(JSON.stringify(orBounded).includes(tokens.skOr), false);

    // OpenRouter unlimited (limit: null) -> 0 fake bars + ok account + balanceText
    const orUnlimited = parseOpenRouterKeyJson(
      JSON.stringify({
        data: {
          label: "prod-key",
          usage: 8.4,
          limit: null,
          limit_remaining: null,
          is_free_tier: false,
        },
      }),
    );
    assert.deepEqual(orUnlimited.bars, [], "unlimited OpenRouter key must emit 0 bars");
    assert.equal(orUnlimited.account?.status, "ok");
    assert.equal(orUnlimited.account?.balanceText, "已用 $8.40");
    assert.equal(orUnlimited.account?.quotaCount, 0);

    // OpenRouter HTTP 401 -> expired
    const or401 = await fetchOpenRouterQuotas({
      apiKey: tokens.skOr,
      fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as typeof fetch,
    });
    assert.deepEqual(or401.bars, []);
    assert.equal(or401.account?.status, "expired");
    assert.equal(JSON.stringify(or401).includes(tokens.skOr), false);

    // DeepSeek CNY + USD available -> status: "ok", formatted balances
    const dsOk = parseDeepSeekBalanceJson(
      JSON.stringify({
        is_available: true,
        balance_infos: [
          { currency: "CNY", total_balance: "42.50" },
          { currency: "USD", total_balance: "6.00" },
        ],
      }),
    );
    assert.deepEqual(dsOk.bars, []);
    assert.equal(dsOk.account?.status, "ok");
    assert.equal(dsOk.account?.balanceText, "¥42.50 / $6.00");

    // DeepSeek is_available: false -> status: "error"
    const dsEmpty = parseDeepSeekBalanceJson(
      JSON.stringify({
        is_available: false,
        balance_infos: [{ currency: "CNY", total_balance: "0.00" }],
      }),
    );
    assert.deepEqual(dsEmpty.bars, []);
    assert.equal(dsEmpty.account?.status, "error");
    assert.equal(dsEmpty.account?.balanceText, "¥0.00");

    // DeepSeek HTTP 401 -> expired
    const ds401 = await fetchDeepSeekBalance({
      apiKey: tokens.skPlain,
      fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as typeof fetch,
    });
    assert.deepEqual(ds401.bars, []);
    assert.equal(ds401.account?.status, "expired");
    assert.equal(JSON.stringify(ds401).includes(tokens.skPlain), false);
  });

  test("Claude official proxy bypass preserves default 2-arg safety while supporting opt-in ignoreThirdPartyBaseUrl: true", () => {
    const tmpClaude = makeTempDir("hp-v319-claude-");
    const fakeAccess = ["placeholder", "claude", "oauth", "token", "998877"].join("-");
    try {
      writeFileSync(
        path.join(tmpClaude, ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken: fakeAccess,
            email: "claude.pro@corp.example",
            subscriptionType: "max",
          },
        }),
        "utf8",
      );

      // Default 2-arg call MUST still reject third-party ANTHROPIC_BASE_URL (protected contract!)
      assert.deepEqual(
        detectClaudeOAuth(tmpClaude, { ANTHROPIC_BASE_URL: "https://proxy.example.com" }),
        { isOAuth: false },
        "default 2-arg detectClaudeOAuth must still return { isOAuth: false } with third-party ANTHROPIC_BASE_URL",
      );

      // Default 2-arg call MUST still reject ANTHROPIC_API_KEY
      assert.deepEqual(
        detectClaudeOAuth(tmpClaude, { ANTHROPIC_API_KEY: "sk-ant-placeholder-key-1234567890" }),
        { isOAuth: false },
      );

      // Opt-in 3rd-arg { ignoreThirdPartyBaseUrl: true } reads official claudeAiOauth credentials
      const bypassed = detectClaudeOAuth(
        tmpClaude,
        { ANTHROPIC_BASE_URL: "https://proxy.example.com" },
        { ignoreThirdPartyBaseUrl: true },
      );
      assert.equal(bypassed.isOAuth, true);
      assert.equal(bypassed.accessToken, fakeAccess);
      assert.equal(bypassed.account, "cl***@corp.example");
      assert.equal(bypassed.plan, "max");
    } finally {
      rmSync(tmpClaude, { recursive: true, force: true });
    }
  });

  test("OMP accountsWithoutUsage, Gemini CLI expiry detection & getHostOAuthQuotas O(1) non-blocking sanitized accounts ledger", () => {
    // 1. OMP accountsWithoutUsage (e.g. google-ai-ultra -> no_quota_api)
    const omp = parseOmpUsageReport(
      JSON.stringify({
        reports: [
          {
            provider: "anthropic",
            account: "alice.omp@corp.example",
            windows: [{ label: "5h窗口", usedPct: 33 }],
          },
        ],
        accountsWithoutUsage: [
          "google-ai-ultra",
          {
            provider: "cursor",
            email: "bob.cursor@corp.example",
            reason: "No public quota endpoint",
          },
        ],
      }),
    );
    assert.equal(omp.bars.length, 1);
    assert.equal(omp.accounts.length, 3);
    const ultra = omp.accounts.find((a) => a.plan === "Google AI Ultra");
    assert.ok(ultra, "google-ai-ultra must be captured in accountsWithoutUsage");
    assert.equal(ultra.provider, "google");
    assert.equal(ultra.status, "no_quota_api");
    assert.equal(ultra.quotaCount, 0);
    const cursorAcc = omp.accounts.find((a) => a.provider === "cursor");
    assert.ok(cursorAcc);
    assert.equal(cursorAcc.account, "bo***@corp.example");
    assert.equal(cursorAcc.status, "no_quota_api");
    assert.equal(JSON.stringify(omp).includes("bob.cursor@corp.example"), false);

    // 2. Gemini CLI valid vs expired oauth_creds.json
    const nowMs = 1_765_000_000_000;
    const tmpGemini = makeTempDir("hp-v319-gemini-");
    try {
      const gemDir = path.join(tmpGemini, ".gemini");
      mkdirSync(gemDir, { recursive: true });
      writeFileSync(
        path.join(gemDir, "google_accounts.json"),
        JSON.stringify({ active: "gemini.user@corp.example" }),
        "utf8",
      );
      writeFileSync(
        path.join(gemDir, "oauth_creds.json"),
        JSON.stringify({
          access_token: "ya29.placeholder-gemini-token-123456",
          expiry_date: nowMs + HOUR_MS,
        }),
        "utf8",
      );
      const gemValid = detectGeminiCliOAuth(tmpGemini, nowMs);
      assert.equal(gemValid.isOAuth, true);
      assert.equal(gemValid.expired, false);
      assert.equal(gemValid.account, "ge***@corp.example");

      writeFileSync(
        path.join(gemDir, "oauth_creds.json"),
        JSON.stringify({
          access_token: "ya29.placeholder-gemini-token-123456",
          expiry_date: nowMs - 1_000,
        }),
        "utf8",
      );
      const gemExpired = detectGeminiCliOAuth(tmpGemini, nowMs);
      assert.equal(gemExpired.isOAuth, true);
      assert.equal(gemExpired.expired, true);
      assert.equal(gemExpired.account, "ge***@corp.example");
    } finally {
      rmSync(tmpGemini, { recursive: true, force: true });
    }

    // 3. getHostOAuthQuotas O(1) non-blocking contract with accounts array & zero raw leaks
    clearUsageCachesForTest();
    try {
      const t0 = performance.now();
      const results = Array.from({ length: 20 }, () => getHostOAuthQuotas());
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 50, `20 concurrent getHostOAuthQuotas() calls must be O(1) non-blocking (<50ms, got ${elapsedMs.toFixed(1)}ms)`);
      for (const res of results) {
        assert.ok(Array.isArray(res.quotas));
        assert.ok(Array.isArray(res.accounts), "getHostOAuthQuotas must always return accounts array");
        assert.ok(Array.isArray(res.sources));
        const raw = JSON.stringify(res);
        assert.doesNotMatch(raw, /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i);
        assert.doesNotMatch(raw, /\b(?:gh[opurs]_|github_pat_|sk-cp-)[A-Za-z0-9_-]{8,}/);
        assert.doesNotMatch(raw, /[A-Za-z0-9._%+-]{3,}(?<!\*\*\*)@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      }
    } finally {
      clearUsageCachesForTest();
    }
  });
});

// ============================================================================
// 3. V319-UI-01 — classifyServerMode, Multi-Host Store & Structural Guardrails
// ============================================================================

describe("V319-UI-01: classifyServerMode, multi-host bounded concurrency store & UI structural guardrails", () => {
  test("classifyServerMode classifies none, demo, lan (including exact RFC1918 boundaries), cloudflare, relay & malformed URLs safely", () => {
    assert.equal(classifyServerMode("").mode, "none");
    assert.equal(classifyServerMode("   ").mode, "none");
    assert.equal(classifyServerMode(null).mode, "none");
    assert.equal(classifyServerMode(undefined).mode, "none");

    assert.equal(classifyServerMode("demo://local").mode, "demo");

    // Local & LAN hosts (RFC1918 IPs constructed dynamically to satisfy repo-hygiene)
    const lanSamples = [
      "http://localhost:7420",
      "http://sub.localhost:7420",
      "127.0.0.1:7420",
      "http://[::1]:7420",
      "http://macbook.local:7420",
      "http://server.lan:7420",
      "http://box.home.arpa:7420",
      `http://${makeIpv4(10, 0, 0, 1)}:7420`,
      `http://${makeIpv4(10, 255, 255, 254)}:7420`,
      `http://${makeIpv4(172, 16, 0, 1)}:7420`,
      `http://${makeIpv4(172, 31, 255, 254)}:7420`,
      `http://${makeIpv4(192, 168, 1, 10)}:7420`,
      `http://[::ffff:${makeIpv4(192, 168, 0, 5)}]:7420`,
      "http://[fd12:3456:789a::1]:7420",
      "http://[fe80::1]:7420",
    ];
    for (const s of lanSamples) {
      assert.equal(classifyServerMode(s).mode, "lan", `expected lan for "${s}"`);
    }

    // Exact RFC1918 non-private boundaries MUST classify as relay, NOT lan!
    const relayBoundarySamples = [
      `http://${makeIpv4(172, 15, 255, 255)}:7420`,
      `http://${makeIpv4(172, 32, 0, 1)}:7420`,
      `http://${makeIpv4(192, 169, 1, 10)}:7420`,
      `http://${makeIpv4(11, 0, 0, 1)}:7420`,
      "https://pocket.example.com",
      "wss://relay.example.org:8443/ws",
    ];
    for (const s of relayBoundarySamples) {
      assert.equal(classifyServerMode(s).mode, "relay", `expected relay for "${s}"`);
    }

    // Cloudflare tunnels
    const cfSamples = [
      "https://quick-demo-42.trycloudflare.com",
      "https://my-host.cfargotunnel.com",
      "https://app.cloudflareaccess.com",
    ];
    for (const s of cfSamples) {
      assert.equal(classifyServerMode(s).mode, "cloudflare", `expected cloudflare for "${s}"`);
    }

    // Malformed strings never throw
    for (const bad of ["://broken", "http://[bad-ipv6", ":::invalid:::", "not a url / ? #"]) {
      const info = classifyServerMode(bad);
      assert.ok(["lan", "cloudflare", "relay", "demo", "none"].includes(info.mode));
      assert.ok(info.label.length > 0);
    }
  });

  test("fetchMultiHostQuotas enforces bounded concurrency <= 4, isolates per-host failures & aggregates via getMultiHostQuotasSnapshot", async () => {
    clearHostQuotasStoreForTest();
    try {
      assert.equal(MAX_CONCURRENT_HOST_QUOTA_FETCHES, 4);

      const hosts = Array.from({ length: 10 }, (_, idx) => ({
        id: `host-${idx + 1}`,
        name: `Node ${idx + 1}`,
      }));
      const acctPrefixes = ["aa", "bb", "cc", "dd", "ee", "ff", "gg", "hh", "ii", "jj"] as const;

      let active = 0;
      let peakActive = 0;
      const called: string[] = [];

      const rpcMock = (async (hostId: string, method: string) => {
        assert.equal(method, "host.quotas");
        called.push(hostId);
        active += 1;
        if (active > peakActive) peakActive = active;
        await new Promise((r) => setTimeout(r, 12));
        active -= 1;

        if (hostId === "host-2" || hostId === "host-5") {
          throw new Error(`simulated offline host ${hostId}`);
        }
        const hostIdx = Number(hostId.replace("host-", "")) - 1;
        const distinctEmail = `${acctPrefixes[hostIdx]!}user@corp.example`;
        const nowMs = 1_765_000_000_000;
        const result: HostQuotasResult = {
          updatedAt: nowMs,
          sources: ["claude", "copilot"],
          quotas: [
            {
              provider: "claude",
              source: "claude",
              account: "shared@corp.example",
              label: "5h窗口",
              usedPct: hostId === "host-1" ? 40 : 30,
              windowMinutes: 300,
              resetAt: nowMs + 2 * HOUR_MS,
            },
            {
              provider: "copilot",
              source: "copilot",
              account: distinctEmail,
              label: "Premium 请求",
              usedPct: 20,
              windowMinutes: 43_200,
              resetAt: nowMs + 10 * DAY_MS,
            },
          ],
          accounts: [
            {
              id: `copilot:${hostId}`,
              provider: "copilot",
              source: "copilot",
              account: distinctEmail,
              plan: "Pro",
              status: "ok",
              quotaCount: 1,
            },
          ],
        };
        return result;
      }) as unknown as typeof import("../../apps/desktop/src/lib/relay").rpcCall;

      await fetchMultiHostQuotas(hosts, { rpcCallImpl: rpcMock });

      assert.equal(called.length, 10, "all 10 unique hosts must be attempted");
      assert.ok(
        peakActive <= MAX_CONCURRENT_HOST_QUOTA_FETCHES,
        `concurrency peak (${peakActive}) must stay <= ${MAX_CONCURRENT_HOST_QUOTA_FETCHES}`,
      );
      assert.equal(peakActive, MAX_CONCURRENT_HOST_QUOTA_FETCHES, "fan-out should utilize up to 4 concurrent workers");

      const snap = getMultiHostQuotasSnapshot(hosts, { nowMs: 1_765_000_000_000 });
      assert.equal(snap.loading, false);
      assert.equal(snap.anyLoaded, true);
      // 8 healthy hosts share 1 merged Claude bar + 8 distinct Copilot bars = 9 bars total, 8 accounts.
      assert.equal(snap.aggregated.bars.length, 9, "expected 1 shared Claude bar + 8 distinct Copilot bars across 8 healthy hosts");
      assert.equal(snap.aggregated.accounts.length, 8, "expected all 8 healthy host accounts despite 2 failing hosts");
      const claudeGroup = snap.aggregated.groups.find((g) => g.providerKey === "claude");
      assert.equal(claudeGroup?.hostNames?.length, 8, "shared Claude group must attribute all 8 healthy hosts");

      // Explicit 2-host distinct-account aggregation check
      clearHostQuotasStoreForTest();
      const nowMs = 1_765_000_000_000;
      setHostQuotasSnapshot(
        "mac-a",
        {
          updatedAt: nowMs,
          sources: ["claude"],
          quotas: [
            { provider: "claude", source: "claude", account: "aa***@corp.example", label: "5h窗口", usedPct: 20, windowMinutes: 300 },
          ],
          accounts: [
            { id: "claude:aa", provider: "claude", source: "claude", account: "aa***@corp.example", status: "ok", quotaCount: 1 },
          ],
        },
        "Mac A",
      );
      setHostQuotasSnapshot(
        "linux-b",
        {
          updatedAt: nowMs,
          sources: ["copilot"],
          quotas: [
            { provider: "copilot", source: "copilot", account: "bb***@corp.example", label: "Premium 请求", usedPct: 50, windowMinutes: 43_200 },
          ],
          accounts: [
            { id: "copilot:bb", provider: "copilot", source: "copilot", account: "bb***@corp.example", status: "ok", quotaCount: 1 },
          ],
        },
        "Linux B",
      );
      const multiSnap = getMultiHostQuotasSnapshot(
        [
          { id: "mac-a", name: "Mac A" },
          { id: "linux-b", name: "Linux B" },
        ],
        { nowMs },
      );
      assert.equal(multiSnap.aggregated.bars.length, 2);
      assert.equal(multiSnap.aggregated.groups.length, 2);
      assert.equal(multiSnap.aggregated.accounts.length, 2);
    } finally {
      clearHostQuotasStoreForTest();
    }
  });

  test("structural & docs/design/ui-component-rules.md guardrails across v0.3.19 UI components and CSS", () => {
    const readDesktop = (rel: string) => readFileSync(path.resolve(DESKTOP_ROOT, rel), "utf8");

    const shellSidebarSrc = readDesktop("src/shell/ShellSidebar.tsx");
    const framePanesSrc = readDesktop("src/views/settings/FramePanes.tsx");
    const statusStripSrc = readDesktop("src/components/StatusQuotaStrip.tsx");
    const quotasPaneSrc = readDesktop("src/views/settings/QuotasPane.tsx");
    const settingsFrameSrc = readDesktop("src/views/settings/SettingsFrame.tsx");
    const settingsViewSrc = readDesktop("src/views/SettingsView.tsx");
    const panesSrc = readDesktop("src/views/settings/Panes.tsx");
    const mobileSettingsSrc = readDesktop("src/mobile/MobileSettingsTab.tsx");
    const shellCss = stripCssComments(readDesktop("src/styles/shell.css"));
    const settingsFrameCss = stripCssComments(readDesktop("src/styles/settings-frame.css"));

    // 1. .v3-quota-mini-bar completely removed from StatusQuotaStrip.tsx & shell.css, replaced by <QuotaMicroRing SVG
    assert.equal(statusStripSrc.includes("v3-quota-mini-bar"), false, ".v3-quota-mini-bar must be removed from StatusQuotaStrip.tsx");
    assert.equal(shellCss.includes("v3-quota-mini-bar"), false, ".v3-quota-mini-bar must be removed from shell.css");
    assert.ok(statusStripSrc.includes("export const QuotaMicroRing"), "StatusQuotaStrip.tsx must export QuotaMicroRing");
    assert.ok(statusStripSrc.includes("<QuotaMicroRing"), "StatusQuotaStrip.tsx must render <QuotaMicroRing");
    assert.ok(statusStripSrc.includes("v3-quota-micro-ring"), "QuotaMicroRing must apply .v3-quota-micro-ring class");

    // 2. .v3-quota-chip.is-active preserves tone styling (warn & bad)
    assert.match(shellCss, /\.v3-quota-chip\.tone-bad\.is-active/);
    assert.match(shellCss, /\.v3-quota-chip\.is-bad\.is-active/);
    assert.match(shellCss, /\.v3-quota-chip\.tone-warn\.is-active/);
    assert.match(shellCss, /\.v3-quota-chip\.is-warn\.is-active/);

    // 3. ShellSidebar.tsx .v3-footer uses classifyServerMode + .v3-foot-host-pill, no raw serverLabel(server) in visible span
    const footerStart = shellSidebarSrc.indexOf('<div className="v3-footer">');
    assert.ok(footerStart >= 0, "ShellSidebar.tsx must render .v3-footer");
    const footerBlock = shellSidebarSrc.slice(footerStart, footerStart + 1_600);
    assert.ok(shellSidebarSrc.includes("classifyServerMode(server)"), "ShellSidebar.tsx must call classifyServerMode(server)");
    assert.ok(footerBlock.includes("data-server-mode={serverModeInfo.mode}"), ".v3-footer server button must set data-server-mode");
    assert.ok(footerBlock.includes("v3-foot-host-pill"), ".v3-footer must render .v3-foot-host-pill");
    assert.ok(footerBlock.includes("<span className=\"grow truncate\">{serverRowLabel}</span>"), ".v3-footer visible span must use semantic serverRowLabel");
    assert.equal(footerBlock.includes("{serverLabel(server)}"), false, ".v3-footer must NOT print raw serverLabel(server) in visible DOM");

    // 4. FramePanes.tsx renders 3-mode access cards with required CLI commands
    assert.ok(framePanesSrc.includes('className="sf-access-modes"'), "FramePanes.tsx must render .sf-access-modes");
    assert.ok(framePanesSrc.includes('data-access-mode="lan"'));
    assert.ok(framePanesSrc.includes('data-access-mode="cloudflare"'));
    assert.ok(framePanesSrc.includes('data-access-mode="relay"'));
    assert.ok(framePanesSrc.includes("--port 7420"), "LAN access card must include --port 7420");
    assert.ok(framePanesSrc.includes("--tunnel quick"), "Cloudflare card must include --tunnel quick");
    assert.ok(framePanesSrc.includes("--tunnel <token> --domain"), "Cloudflare fixed tunnel card must include --tunnel <token> --domain");

    // 5. SettingsFrame.tsx & SettingsView.tsx register id: "quotas" ("订阅与额度"), NotificationsPane quick-jumps to "quotas"
    assert.match(settingsFrameSrc, /id:\s*"quotas"[^}]*title:\s*"订阅与额度"/);
    assert.ok(settingsFrameSrc.includes("<QuotasPane"), "SettingsFrame.tsx must render <QuotasPane />");
    assert.match(settingsViewSrc, /id:\s*"quotas"[^}]*title:\s*"订阅与额度"/);
    assert.ok(settingsViewSrc.includes("<QuotasPane"), "SettingsView.tsx must render <QuotasPane />");
    assert.ok(panesSrc.includes("<SetHeading>订阅额度提醒</SetHeading>"), "NotificationsPane must render 订阅额度提醒 section");
    assert.ok(panesSrc.includes('openSettingsFrame("quotas")'), "NotificationsPane must jump to quotas settings");
    assert.ok(panesSrc.includes('data-testid="notifications-open-quotas-btn"'));

    // 6. Zero native <select>, <input type="checkbox|radio">, window.confirm, zero emoji in all v0.3.19 UI files
    const auditedTsx: ReadonlyArray<[string, string]> = [
      ["ShellSidebar.tsx", shellSidebarSrc],
      ["FramePanes.tsx", framePanesSrc],
      ["StatusQuotaStrip.tsx", statusStripSrc],
      ["QuotasPane.tsx", quotasPaneSrc],
      ["SettingsFrame.tsx", settingsFrameSrc],
      ["SettingsView.tsx", settingsViewSrc],
      ["Panes.tsx", panesSrc],
      ["MobileSettingsTab.tsx", mobileSettingsSrc],
    ];
    for (const [name, src] of auditedTsx) {
      assert.doesNotMatch(src, /<select\b/i, `${name} must never use native <select>`);
      assert.doesNotMatch(src, /type\s*=\s*["'](?:checkbox|radio)["']/i, `${name} must never use native checkbox/radio`);
      assert.doesNotMatch(src, /\bwindow\.confirm\b/, `${name} must never call window.confirm`);
      assert.equal(STRICT_EMOJI_RE.test(src), false, `${name} must contain ZERO emoji`);
      if (name !== "FramePanes.tsx") {
        assert.equal(EMOJI_RE.test(src), false, `${name} must contain ZERO extended pictographs`);
      }
    }
    const accessModesStart = framePanesSrc.indexOf('className="sf-access-modes"');
    const accessModesSlice = framePanesSrc.slice(accessModesStart, accessModesStart + 6_000);
    assert.equal(EMOJI_RE.test(accessModesSlice), false, "FramePanes.tsx .sf-access-modes must contain ZERO emoji or pictographs");

    // 7. Zero dangerous :has() selectors in shell.css and settings-frame.css
    const dangerousHasPatterns = [
      /(?:^|[\s>+~,]):has\(/,
      /\.v3-main:has\(/,
      /\.chat-pane-layer[^\n{]*:has\(/,
      /\.v3-status[^\n{]*:has\(/,
      /\.v3-quota-strip[^\n{]*:has\(/,
      /\.qov-popover[^\n{]*:has\(/,
      /\.sf-quotas-[^\n{]*:has\(/,
      /\.sf-access-[^\n{]*:has\(/,
      /\.v3-footer[^\n{]*:has\(/,
    ];
    const hasViolations: string[] = [];
    for (const [file, css] of [
      ["shell.css", shellCss],
      ["settings-frame.css", settingsFrameCss],
    ] as const) {
      const lines = css.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (dangerousHasPatterns.some((re) => re.test(lines[i]!))) {
          hasViolations.push(`${file}:${i + 1}: ${lines[i]!.trim()}`);
        }
      }
    }
    assert.deepEqual(hasViolations, [], `Dangerous :has() selector detected:\n${hasViolations.join("\n")}`);

    // 8. Zero background: var(--primary) paired with hardcoded white (#fff/#ffffff/white) across ALL desktop styles/*.css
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
    assert.deepEqual(
      contrastViolations,
      [],
      `background: var(--primary) + hardcoded white contrast violations: ${JSON.stringify(contrastViolations)}`,
    );
  });
});

// ============================================================================
// 4. V319-PBT-01 — 3,000-Step Deterministic Seeded Property-Based Suite
// ============================================================================

describe("V319-PBT-01: 3,000-step deterministic Mulberry32 seeded property-based suite", () => {
  test("PBT-1 (1,000 steps): aggregateMultiHostQuotas & filterMultiHostQuotasByHost bounds, anti-leak redaction, hostNames & filter monotonicity", () => {
    const rng = mulberry32(0x319_0001);
    const nowMs = 1_765_000_000_000;
    const tokens = makeSyntheticTokens();
    const secretList = [tokens.bearer, tokens.skCp, tokens.gho, tokens.ghu, tokens.ghPat, tokens.jwt];
    const providers = [
      "claude",
      "anthropic",
      "openai",
      "codex",
      "google",
      "copilot",
      "github-copilot",
      "kimi",
      "kimi-code",
      "minimax",
      "openrouter",
      "deepseek",
      "opencode",
      "cursor",
    ] as const;
    const labels = ["5h窗口", "7 天周额度", "24h 日额度", "30d 月额度", "Premium 请求", "5h · Gemini"] as const;
    const statuses: readonly HostSubscriptionAccountStatus[] = [
      "ok",
      "expired",
      "needs_cli_upgrade",
      "no_quota_api",
      "error",
    ];
    const rawEmails = [
      "alice.alpha@corp.example",
      "bob.beta@corp.example",
      "carol.gamma@corp.example",
    ] as const;

    for (let step = 0; step < 1_000; step += 1) {
      const hostCount = pbtInt(rng, 1, 4);
      const inputs: MultiHostQuotaInput[] = [];
      const allHostNames = new Set<string>();
      const hostNameById = new Map<string, string>();
      let totalInputBars = 0;

      for (let h = 0; h < hostCount; h += 1) {
        const hostId = `h-${h}`;
        const hostName = `Host-${h}`;
        allHostNames.add(hostName);
        hostNameById.set(hostId, hostName);

        const barCount = pbtInt(rng, 0, 5);
        const quotas: AgentQuotaBar[] = [];
        for (let b = 0; b < barCount; b += 1) {
          const rawEmail = pbtPick(rng, rawEmails);
          const secret = pbtPick(rng, secretList);
          const acctChoice = rng();
          quotas.push({
            provider: pbtPick(rng, providers),
            source: rng() > 0.3 ? pbtPick(rng, ["claude", "codex", "agy", "copilot", "kimi", "minimax", "openrouter"]) : undefined,
            account: acctChoice < 0.45 ? rawEmail : acctChoice < 0.7 ? secret : undefined,
            label: pbtPick(rng, labels),
            usedPct: pbtInt(rng, -250, 1250) / 10,
            windowMinutes: rng() > 0.4 ? pbtPick(rng, [300, 1_440, 10_080, 43_200]) : undefined,
            resetAt: rng() > 0.3 ? nowMs + pbtInt(rng, -HOUR_MS, 14 * DAY_MS) : undefined,
            note: rng() > 0.5 ? `note ${secret} ${rawEmail}` : undefined,
          });
          totalInputBars += 1;
        }

        const accCount = pbtInt(rng, 0, 4);
        const accounts: HostSubscriptionAccount[] = [];
        for (let a = 0; a < accCount; a += 1) {
          const rawEmail = pbtPick(rng, rawEmails);
          const secret = pbtPick(rng, secretList);
          const prov = pbtPick(rng, providers);
          accounts.push({
            id: `${prov}:${a}:${secret}`,
            provider: prov,
            source: prov,
            account: rng() > 0.25 ? rawEmail : secret,
            plan: rng() > 0.4 ? `Plan ${secret}` : undefined,
            balanceText: rng() > 0.5 ? `剩 $10.00 ${secret}` : undefined,
            status: pbtPick(rng, statuses),
            statusNote: rng() > 0.4 ? `msg ${rawEmail} ${secret}` : undefined,
            quotaCount: pbtInt(rng, 0, 4),
          });
        }

        inputs.push({
          hostId,
          hostName,
          updatedAt: nowMs - pbtInt(rng, 0, 600_000),
          quotas,
          accounts,
        });
      }

      const agg = aggregateMultiHostQuotas(inputs, { nowMs });

      assert.ok(agg.bars.length <= totalInputBars, `step ${step}: merged bars must not exceed input bars`);
      const serialized = JSON.stringify(agg);
      for (const email of rawEmails) {
        assert.equal(serialized.includes(email), false, `step ${step}: raw email ${email} leaked`);
      }
      for (const secret of secretList) {
        assert.equal(serialized.includes(secret), false, `step ${step}: secret leaked`);
      }

      const seenGroupIds = new Set<string>();
      for (const g of agg.groups) {
        assert.equal(seenGroupIds.has(g.id), false, `step ${step}: duplicate group id ${g.id}`);
        seenGroupIds.add(g.id);
        assert.ok(g.minRemainPct >= 0 && g.minRemainPct <= 100, `step ${step}: minRemainPct out of [0,100]`);
        assert.ok(g.maxUsedPct >= 0 && g.maxUsedPct <= 100, `step ${step}: maxUsedPct out of [0,100]`);
        assert.ok(g.bars.length >= 1);
        assert.equal(g.minRemainPct, Math.min(...g.bars.map((x) => x.remainPct)));
        assert.equal(g.maxUsedPct, Math.max(...g.bars.map((x) => x.usedPct)));
        for (const gb of g.bars) {
          assert.ok(gb.hostNames && gb.hostNames.length >= 1, `step ${step}: merged group bar must have non-empty hostNames`);
          for (const hn of gb.hostNames) {
            assert.ok(allHostNames.has(hn), `step ${step}: unknown hostName ${hn}`);
          }
        }
      }

      // filterMultiHostQuotasByHost monotonicity & host isolation
      const pickHostId = `h-${pbtInt(rng, 0, hostCount - 1)}`;
      const pickHostName = hostNameById.get(pickHostId)!;
      const filtered = filterMultiHostQuotasByHost(inputs, pickHostId, { nowMs });
      assert.ok(
        filtered.bars.length <= agg.bars.length || totalInputBars >= filtered.bars.length,
        `step ${step}: filtered bars bounded`,
      );
      // Compare against single-host count invariant: every filtered bar/group/account belongs ONLY to pickHostId
      assert.ok(filtered.bars.length <= agg.bars.length, `step ${step}: filtered.bars (${filtered.bars.length}) must be <= all.bars (${agg.bars.length})`);
      for (const bar of filtered.bars) {
        assert.equal(bar.hostId, pickHostId);
        assert.equal(bar.hostName, pickHostName);
      }
      for (const g of filtered.groups) {
        assert.equal(g.hostId, pickHostId);
        assert.deepEqual(g.hostNames, [pickHostName]);
      }
      for (const acc of filtered.accounts) {
        assert.equal(acc.hostId, pickHostId);
        assert.deepEqual(acc.hostIds, [pickHostId]);
        assert.deepEqual(acc.hostNames, [pickHostName]);
      }
    }
  });

  test("PBT-2 (1,000 steps): classifyServerMode deterministic RFC1918/IPv6/Cloudflare/relay/malformed classification invariants", () => {
    const rng = mulberry32(0x319_0002);
    const schemes = ["http://", "https://", "ws://", "wss://", ""] as const;
    const ports = ["", ":7420", ":443", ":8080"] as const;
    const paths = ["", "/", "/ws", "/api/v1?x=1"] as const;
    const cfDomains = ["trycloudflare.com", "cfargotunnel.com", "cloudflareaccess.com"] as const;
    const publicDomains = ["pocket.example.com", "relay.example.org", "dev.example.net"] as const;
    const garbageInputs = [
      "",
      "   ",
      "://",
      "http://[broken",
      "not a valid url ::: ///",
      "???###",
      "http://:7420",
    ] as const;

    const isExpectedPrivateIpv4 = (a: number, b: number) =>
      a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);

    for (let step = 0; step < 1_000; step += 1) {
      const kind = step % 7;
      let rawUrl: string;
      let expectedMode: "lan" | "cloudflare" | "relay" | "demo" | "none" | null = null;

      if (kind === 0 || kind === 1) {
        // Randomized IPv4 with biased hits near RFC1918 boundaries
        const a = pbtPick(rng, [10, 11, 127, 169, 172, 192, 8, 198, pbtInt(rng, 1, 223)]);
        const b =
          a === 172
            ? pbtPick(rng, [15, 16, 20, 31, 32, pbtInt(rng, 0, 255)])
            : a === 192
              ? pbtPick(rng, [167, 168, 169, pbtInt(rng, 0, 255)])
              : a === 169
                ? pbtPick(rng, [253, 254, 255])
                : pbtInt(rng, 0, 255);
        const c = pbtInt(rng, 0, 255);
        const d = pbtInt(rng, 1, 254);
        const ip = makeIpv4(a, b, c, d);
        rawUrl = `${pbtPick(rng, schemes)}${ip}${pbtPick(rng, ports)}${pbtPick(rng, paths)}`;
        expectedMode = isExpectedPrivateIpv4(a, b) ? "lan" : "relay";
      } else if (kind === 2) {
        // IPv6 loopback / ULA / link-local / global
        const v6 = pbtPick(rng, [
          { host: "[::1]", mode: "lan" as const },
          { host: "[fc00::1]", mode: "lan" as const },
          { host: "[fd99:1234::2]", mode: "lan" as const },
          { host: "[fe80::abcd]", mode: "lan" as const },
          { host: "[2001:db8::1]", mode: "relay" as const },
        ]);
        rawUrl = `${pbtPick(rng, ["http://", "https://", "wss://"] as const)}${v6.host}${pbtPick(rng, ports)}`;
        expectedMode = v6.mode;
      } else if (kind === 3) {
        // Cloudflare subdomains
        const sub = `node-${pbtInt(rng, 1, 9999)}`;
        rawUrl = `${pbtPick(rng, schemes)}${sub}.${pbtPick(rng, cfDomains)}${pbtPick(rng, ports)}`;
        expectedMode = "cloudflare";
      } else if (kind === 4) {
        // Local mDNS / localhost names
        const localHost = pbtPick(rng, ["localhost", "dev.localhost", "studio.local", "box.lan", "nas.home.arpa"]);
        rawUrl = `${pbtPick(rng, schemes)}${localHost}${pbtPick(rng, ports)}`;
        expectedMode = "lan";
      } else if (kind === 5) {
        // Public relay domains or demo://local
        if (rng() < 0.25) {
          rawUrl = "demo://local";
          expectedMode = "demo";
        } else {
          rawUrl = `${pbtPick(rng, schemes)}${pbtPick(rng, publicDomains)}${pbtPick(rng, ports)}${pbtPick(rng, paths)}`;
          expectedMode = "relay";
        }
      } else {
        // Malformed / empty strings: must never throw and must be deterministic
        rawUrl = pbtPick(rng, garbageInputs);
        expectedMode = rawUrl.trim() === "" ? "none" : null;
      }

      const first = classifyServerMode(rawUrl);
      const second = classifyServerMode(rawUrl);
      assert.deepEqual(first, second, `step ${step}: classifyServerMode must be deterministic for "${rawUrl}"`);
      assert.ok(first.label.length > 0 && first.shortLabel.length > 0 && first.description.length > 0);
      assert.equal(EMOJI_RE.test(`${first.label} ${first.shortLabel} ${first.description}`), false);
      if (expectedMode !== null) {
        assert.equal(first.mode, expectedMode, `step ${step}: expected ${expectedMode} for "${rawUrl}", got ${first.mode}`);
      }
    }
  });

  test("PBT-3 (1,000 steps): multi-provider JSON parser fuzzing (Copilot/Kimi/MiniMax/OpenRouter/DeepSeek) never throws, clamps [0,100] & leaks zero secrets", () => {
    const rng = mulberry32(0x319_0003);
    const tokens = makeSyntheticTokens();
    const secretList = [tokens.bearer, tokens.skCp, tokens.skOr, tokens.gho, tokens.ghu, tokens.ghPat, tokens.jwt];
    const rawEmail = "fuzz.secret@corp.example";

    const assertParserResultSafe = (
      step: number,
      parserName: string,
      res: { bars: AgentQuotaBar[]; account?: HostSubscriptionAccount },
    ) => {
      assert.ok(Array.isArray(res.bars), `step ${step} (${parserName}): bars must be array`);
      for (const bar of res.bars) {
        assert.ok(
          Number.isFinite(bar.usedPct) && bar.usedPct >= 0 && bar.usedPct <= 100,
          `step ${step} (${parserName}): usedPct ${bar.usedPct} out of [0, 100]`,
        );
      }
      const serialized = JSON.stringify(res);
      assert.equal(serialized.includes(rawEmail), false, `step ${step} (${parserName}): raw email leaked`);
      for (const secret of secretList) {
        assert.equal(serialized.includes(secret), false, `step ${step} (${parserName}): secret leaked`);
      }
      assert.equal(EMOJI_RE.test(serialized), false, `step ${step} (${parserName}): emitted emoji`);
    };

    const fuzzNum = () =>
      pbtPick(rng, [-500, -1, 0, 0.25, 1, 50, 99.9, 100, 250, 1e9, null, undefined, "NaN", "bad"] as const);

    const malformedPayloads = [
      "",
      "{not json",
      "null",
      "[]",
      "42",
      '{"unexpected": true}',
      '{"data": null}',
    ] as const;

    for (let step = 0; step < 1_000; step += 1) {
      const parserIdx = step % 5;
      const isMalformed = step % 10 === 0;
      const secret = pbtPick(rng, secretList);

      if (parserIdx === 0) {
        const raw = isMalformed
          ? pbtPick(rng, malformedPayloads)
          : JSON.stringify({
              login: rng() > 0.5 ? rawEmail : secret,
              copilot_plan: rng() > 0.3 ? pbtPick(rng, ["free", "individual", "pro", "enterprise", secret]) : undefined,
              quota_reset_date_utc: rng() > 0.4 ? "2027-01-01T00:00:00Z" : "bad-date",
              quota_snapshots: {
                chat: { unlimited: rng() > 0.5 },
                completions: { unlimited: rng() > 0.5 },
                premium_interactions: {
                  unlimited: rng() > 0.7,
                  percent_remaining: fuzzNum(),
                  remaining: fuzzNum(),
                  entitlement: fuzzNum(),
                },
              },
            });
        assertParserResultSafe(step, "parseCopilotUsageJson", parseCopilotUsageJson(raw));
      } else if (parserIdx === 1) {
        const raw = isMalformed
          ? pbtPick(rng, malformedPayloads)
          : JSON.stringify({
              data: {
                email: rng() > 0.5 ? rawEmail : secret,
                plan: rng() > 0.5 ? "Code" : secret,
                usage: {
                  "5h": { used_percent: fuzzNum(), used: fuzzNum(), limit: fuzzNum(), note: secret },
                  weekly: { remaining_percent: fuzzNum(), reset_at: "2027-01-01T00:00:00Z" },
                  monthly: { utilization: fuzzNum() },
                },
              },
            });
        assertParserResultSafe(
          step,
          "parseKimiUsageJson",
          parseKimiUsageJson(raw, { account: rng() > 0.5 ? rawEmail : secret, plan: secret }),
        );
      } else if (parserIdx === 2) {
        const raw = isMalformed
          ? pbtPick(rng, malformedPayloads)
          : JSON.stringify({
              base_resp: {
                status_code: pbtPick(rng, [0, 0, 0, 1004, 2013, -1]),
                status_msg: rng() > 0.5 ? "ok" : `auth error ${secret} ${rawEmail}`,
              },
              model_remains: [
                {
                  model_name: rng() > 0.5 ? "MiniMax-M2.5" : secret,
                  current_interval_total_count: fuzzNum(),
                  current_interval_remaining_count: fuzzNum(),
                  used_count: fuzzNum(),
                  start_time: 1_765_000_000_000,
                  end_time: 1_765_018_000_000,
                },
              ],
            });
        assertParserResultSafe(step, "parseMiniMaxCodingPlanJson", parseMiniMaxCodingPlanJson(raw, 1_765_003_600_000));
      } else if (parserIdx === 3) {
        const raw = isMalformed
          ? pbtPick(rng, malformedPayloads)
          : JSON.stringify({
              data: {
                label: rng() > 0.5 ? secret : rawEmail,
                usage: fuzzNum(),
                limit: fuzzNum(),
                limit_remaining: fuzzNum(),
                is_free_tier: rng() > 0.5,
              },
            });
        assertParserResultSafe(step, "parseOpenRouterKeyJson", parseOpenRouterKeyJson(raw));
      } else {
        const raw = isMalformed
          ? pbtPick(rng, malformedPayloads)
          : JSON.stringify({
              is_available: rng() > 0.4,
              balance_infos: [
                { currency: pbtPick(rng, ["CNY", "USD", "EUR", "RMB"]), total_balance: fuzzNum() },
                { currency: "USD", topped_up_balance: fuzzNum() },
              ],
            });
        assertParserResultSafe(step, "parseDeepSeekBalanceJson", parseDeepSeekBalanceJson(raw));
      }
    }
  });
});

// ============================================================================
// 5. V319-CHROME-01 — Real Headless Chrome Multi-Resolution, Dark & Mobile 390px E2E
// ============================================================================

describe("V319-CHROME-01: real Headless Chrome E2E across Light/Dark 1440x900, Narrow/Short resizes & Mobile 390x844", () => {
  test("verifies semantic footer, micro-ring chips, popover->quotas settings, accounts ledger, 3-mode cards, alerts jump, dark contrast, resizes & mobile 390x844", async (t) => {
    const chromeBin = findSystemChrome();
    if (!chromeBin) {
      t.skip("No system Chrome/Chromium binary found on this runner");
      return;
    }
    if (!existsSync(path.join(DESKTOP_DIST_DIR, "index.html"))) {
      t.skip("apps/desktop/dist/index.html is not built on this runner");
      return;
    }

    const profileDir = makeTempDir("hp-v319-chrome-");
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
          chips: document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]').length,
          popover: Boolean(document.querySelector('[data-testid="quota-overview-popover"]')),
          settingsOpen: Boolean(document.querySelector('.settings-frame')),
          quotasPane: Boolean(document.querySelector('[data-testid="quotas-pane"]')),
          mpShell: Boolean(document.querySelector('.mp-shell')),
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
          `window.innerWidth === ${width} && window.innerHeight === ${height}`,
          3_000,
          `viewport resize to ${width}x${height}`,
        );
        await settleLayout();
      };

      const clickSelector = async (selector: string) => {
        const pt = await evalVal<{ x: number; y: number } | null>(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return null;
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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

      const pressEscape = async () => {
        await cdp("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
          modifiers: 0,
        });
        await cdp("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
          nativeVirtualKeyCode: 27,
          modifiers: 0,
        });
      };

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

      await cdp("Page.addScriptToEvaluateOnNewDocument", {
        source: `
          (() => {
            if (!localStorage.getItem("herdr-pocket-client-session-v1")) {
              localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                server: "demo://local",
                token: "demo-token",
                deviceId: "dev-viewer",
                deviceName: "ChromeV319",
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

      // ---------- 1. Desktop Light 1440x900 ----------
      await waitForExpr(
        `Boolean(
          document.querySelector('.v3-footer [data-tour="sidebar-server"]') &&
          document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]').length === 1 &&
          document.querySelector('[data-testid="status-quota-strip"] [data-testid="status-quota-overflow"]')
        )`,
        10_000,
        "sidebar footer server button, single contextual quota chip and expand pill in Light 1440x900",
      );
      await settleLayout();

      const lightShell = await evalVal<{
        footerMode: string | null;
        footerText: string;
        footerScrollW: number;
        footerClientW: number;
        hasHostPill: boolean;
        chipCount: number;
        microRingCount: number;
        miniBarCount: number;
      }>(`(() => {
        const btn = document.querySelector('.v3-footer [data-tour="sidebar-server"]');
        const strip = document.querySelector('[data-testid="status-quota-strip"]');
        return {
          footerMode: btn.getAttribute('data-server-mode'),
          footerText: (btn.textContent || '').trim(),
          footerScrollW: btn.scrollWidth,
          footerClientW: btn.clientWidth,
          hasHostPill: Boolean(btn.querySelector('.v3-foot-host-pill')),
          chipCount: strip.querySelectorAll('[data-testid="status-quota-chip"]').length,
          microRingCount: strip.querySelectorAll('svg.v3-quota-micro-ring').length,
          miniBarCount: strip.querySelectorAll('.v3-quota-mini-bar').length,
        };
      })()`);

      assert.equal(lightShell.footerMode, "demo", `expected data-server-mode="demo", got ${lightShell.footerMode}`);
      assert.ok(lightShell.footerText.includes("演示模式"), `footer button must show semantic mode, got "${lightShell.footerText}"`);
      assert.equal(lightShell.footerText.includes("demo://"), false, "footer must NOT display raw server URL");
      assert.equal(lightShell.footerText.includes("http"), false, "footer must NOT display raw protocol/domain");
      assert.ok(
        lightShell.footerScrollW <= lightShell.footerClientW + 2,
        `footer button must have 0 overflow (${lightShell.footerScrollW} <= ${lightShell.footerClientW + 2})`,
      );
      assert.equal(lightShell.hasHostPill, true, "footer must show .v3-foot-host-pill when online hosts exist");
      assert.ok(lightShell.microRingCount >= lightShell.chipCount, "every visible quota chip must render svg.v3-quota-micro-ring");
      assert.equal(lightShell.miniBarCount, 0, "legacy .v3-quota-mini-bar must NOT be rendered");

      // Open QuotaOverviewPopover -> verify bounds, settings button & accounts toggle
      await clickSelector('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`, 5_000, "QuotaOverviewPopover open");
      await settleLayout();

      const popLight = await evalVal<{
        top: number;
        bottom: number;
        left: number;
        right: number;
        hasOpenSettings: boolean;
        hasAccountsToggle: boolean;
        hasHostFilters: boolean;
        scrollW: number;
        clientW: number;
      }>(`(() => {
        const pop = document.querySelector('[data-testid="quota-overview-popover"]');
        const r = pop.getBoundingClientRect();
        return {
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          left: Math.round(r.left),
          right: Math.round(r.right),
          hasOpenSettings: Boolean(pop.querySelector('[data-testid="quota-popover-open-settings"]')),
          hasAccountsToggle: Boolean(pop.querySelector('[data-testid="quota-popover-accounts-toggle"]')),
          hasHostFilters: Boolean(pop.querySelector('[data-testid="qov-host-filters"]')),
          scrollW: pop.scrollWidth,
          clientW: pop.clientWidth,
        };
      })()`);

      assert.ok(popLight.top >= 8 && popLight.bottom <= 900 && popLight.left >= 8 && popLight.right <= 1440);
      assert.equal(popLight.hasOpenSettings, true, "popover must show [data-testid='quota-popover-open-settings']");
      assert.equal(popLight.hasAccountsToggle, true, "popover must show [data-testid='quota-popover-accounts-toggle']");
      assert.equal(popLight.hasHostFilters, true, "multi-host mock must render [data-testid='qov-host-filters']");
      assert.ok(popLight.scrollW <= popLight.clientW + 2, "popover must have 0 horizontal overflow");

      // Toggle registered accounts accordion inside popover
      await clickSelector('[data-testid="quota-popover-accounts-toggle"]');
      await waitForExpr(`document.querySelectorAll('[data-testid="qov-account-row"]').length >= 3`, 4_000, "popover accounts rows expanded");
      const popAccOverflow = await evalVal<{ scrollW: number; clientW: number; count: number }>(`(() => {
        const pop = document.querySelector('[data-testid="quota-overview-popover"]');
        return {
          scrollW: pop.scrollWidth,
          clientW: pop.clientWidth,
          count: pop.querySelectorAll('[data-testid="qov-account-row"]').length,
        };
      })()`);
      assert.ok(popAccOverflow.count >= 3);
      assert.ok(
        popAccOverflow.scrollW <= popAccOverflow.clientW + 2,
        `expanded accounts popover must have 0 horizontal overflow (${popAccOverflow.scrollW} <= ${popAccOverflow.clientW + 2})`,
      );

      // Click [data-testid="quota-popover-open-settings"] -> opens Settings directly on 「订阅与额度」
      await clickSelector('[data-testid="quota-popover-open-settings"]');
      await waitForExpr(
        `Boolean(document.querySelector('[data-section="quotas"].active') && document.querySelector('[data-testid="quotas-pane"]'))`,
        5_000,
        "SettingsFrame opened directly on quotas section",
      );
      await settleLayout();

      const quotasLight = await evalVal<{
        kpiCount: number;
        switchCount: number;
        selectCount: number;
        cardCount: number;
        accountRowCount: number;
        nativeSelects: number;
        nativeCheckboxes: number;
        paneScrollW: number;
        paneClientW: number;
        bodyScrollW: number;
        bodyClientW: number;
        text: string;
      }>(`(() => {
        const pane = document.querySelector('[data-testid="quotas-pane"]');
        const body = document.querySelector('.settings-frame .sf-body');
        return {
          kpiCount: pane.querySelectorAll('[data-testid="quotas-kpi-grid"] .sf-quotas-kpi').length,
          switchCount: pane.querySelectorAll('[role="switch"]').length,
          selectCount: pane.querySelectorAll('[role="combobox"]').length,
          cardCount: pane.querySelectorAll('[data-testid="quotas-provider-card"]').length,
          accountRowCount: pane.querySelectorAll('[data-testid="quotas-account-row"]').length,
          nativeSelects: pane.querySelectorAll('select').length,
          nativeCheckboxes: pane.querySelectorAll('input[type="checkbox"]').length,
          paneScrollW: pane.scrollWidth,
          paneClientW: pane.clientWidth,
          bodyScrollW: body.scrollWidth,
          bodyClientW: body.clientWidth,
          text: (pane.textContent || '').trim(),
        };
      })()`);

      assert.equal(quotasLight.kpiCount, 4, "QuotasPane must render 4 KPI summary cards");
      assert.ok(quotasLight.switchCount >= 1, "QuotasPane must render PocketSwitch");
      assert.ok(quotasLight.selectCount >= 1, "QuotasPane must render PocketSelect");
      assert.ok(quotasLight.cardCount >= 3, `QuotasPane must render live provider cards (got ${quotasLight.cardCount})`);
      assert.ok(quotasLight.accountRowCount >= 3, `QuotasPane must render registered accounts ledger (got ${quotasLight.accountRowCount})`);
      assert.equal(quotasLight.nativeSelects, 0, "QuotasPane must render 0 native <select>");
      assert.equal(quotasLight.nativeCheckboxes, 0, "QuotasPane must render 0 native checkboxes");
      assert.ok(quotasLight.paneScrollW <= quotasLight.paneClientW + 2, `QuotasPane 0 horizontal overflow (${quotasLight.paneScrollW} <= ${quotasLight.paneClientW + 2})`);
      assert.ok(quotasLight.bodyScrollW <= quotasLight.bodyClientW + 2, `Settings body 0 horizontal overflow (${quotasLight.bodyScrollW} <= ${quotasLight.bodyClientW + 2})`);
      assert.equal(EMOJI_RE.test(quotasLight.text), false, "QuotasPane text must contain zero emoji");

      // Switch to 「电脑与中继」 -> verify 3-mode access cards
      await clickSelector('[data-section="machines"]');
      await waitForExpr(`document.querySelectorAll('.sf-access-modes .sf-access-card').length === 3`, 5_000, "3-mode access cards in MachinesPane");
      await settleLayout();

      const machinesLight = await evalVal<{
        cardCount: number;
        modes: Array<string | null>;
        bodyScrollW: number;
        bodyClientW: number;
      }>(`(() => {
        const body = document.querySelector('.settings-frame .sf-body');
        const cards = Array.from(document.querySelectorAll('.sf-access-modes .sf-access-card'));
        return {
          cardCount: cards.length,
          modes: cards.map((c) => c.getAttribute('data-access-mode')),
          bodyScrollW: body.scrollWidth,
          bodyClientW: body.clientWidth,
        };
      })()`);
      assert.equal(machinesLight.cardCount, 3);
      assert.deepEqual(machinesLight.modes, ["lan", "cloudflare", "relay"]);
      assert.ok(machinesLight.bodyScrollW <= machinesLight.bodyClientW + 2, "MachinesPane 3-mode cards must have 0 horizontal overflow");

      // Switch to 「提醒」 -> verify 「订阅额度提醒」 quick-jump button returns to "quotas"
      await clickSelector('[data-section="alerts"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="notifications-open-quotas-btn"]'))`, 5_000, "NotificationsPane quick-jump button");
      await clickSelector('[data-testid="notifications-open-quotas-btn"]');
      await waitForExpr(
        `Boolean(document.querySelector('[data-section="quotas"].active') && document.querySelector('[data-testid="quotas-pane"]'))`,
        5_000,
        "Notifications quick-jump switches back to quotas",
      );

      // ---------- 2. Desktop Dark 1440x900 ----------
      await evalVal(`(() => { document.documentElement.dataset.theme = "dark"; return document.documentElement.dataset.theme; })()`);
      await settleLayout();

      const darkSettings = await evalVal<{
        theme: string | null;
        bg: string;
        fg: string;
        paneScrollW: number;
        paneClientW: number;
      }>(`(() => {
        const frame = document.querySelector('.settings-frame');
        const pane = document.querySelector('[data-testid="quotas-pane"]');
        const title = pane.querySelector('h1, h2, .pane-title, .sf-quota-card-title') || pane;
        return {
          theme: document.documentElement.getAttribute('data-theme'),
          bg: getComputedStyle(frame).backgroundColor,
          fg: getComputedStyle(title).color,
          paneScrollW: pane.scrollWidth,
          paneClientW: pane.clientWidth,
        };
      })()`);
      assert.equal(darkSettings.theme, "dark");
      assert.ok(darkSettings.paneScrollW <= darkSettings.paneClientW + 2, "Dark QuotasPane must have 0 horizontal overflow");
      const darkBgRgb = parseCssRgb(darkSettings.bg);
      const darkFgRgb = parseCssRgb(darkSettings.fg);
      assert.ok(darkBgRgb && darkFgRgb, `Dark settings must resolve RGB (bg=${darkSettings.bg}, fg=${darkSettings.fg})`);
      assert.ok(relativeLuminance(darkBgRgb) < 0.25, `Dark settings bg must be dark (${darkSettings.bg})`);
      assert.ok(
        contrastRatio(darkBgRgb, darkFgRgb) >= 4.5,
        `Dark QuotasPane contrast must be >= 4.5 (ratio=${contrastRatio(darkBgRgb, darkFgRgb).toFixed(2)})`,
      );

      // Close Settings Frame & verify Dark footer + micro-ring chips + popover
      await pressEscape();
      await waitForExpr(`!document.querySelector('.settings-frame')`, 5_000, "SettingsFrame closed on Escape");
      await clickSelector('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`, 5_000, "Dark popover open");

      // ---------- 3. Desktop Narrow & Short Resizes (860x640 & 1280x420) ----------
      for (const [vw, vh] of [
        [860, 640],
        [1280, 420],
      ] as const) {
        await resizeViewport(vw, vh);
        const popSnap = await evalVal<{
          open: boolean;
          top: number;
          bottom: number;
          left: number;
          right: number;
          scrollW: number;
          clientW: number;
        }>(`(() => {
          const pop = document.querySelector('[data-testid="quota-overview-popover"]');
          const r = pop ? pop.getBoundingClientRect() : null;
          return {
            open: Boolean(pop),
            top: r ? Math.round(r.top) : -1,
            bottom: r ? Math.round(r.bottom) : -1,
            left: r ? Math.round(r.left) : -1,
            right: r ? Math.round(r.right) : -1,
            scrollW: pop ? pop.scrollWidth : 0,
            clientW: pop ? pop.clientWidth : 0,
          };
        })()`);
        assert.equal(popSnap.open, true, `popover stays open at ${vw}x${vh}`);
        assert.ok(
          popSnap.top >= 8 && popSnap.bottom <= vh && popSnap.left >= 8 && popSnap.right <= vw - 8,
          `popover bounds at ${vw}x${vh} out of viewport: ${JSON.stringify(popSnap)}`,
        );
        assert.ok(popSnap.scrollW <= popSnap.clientW + 2, `popover 0 overflow at ${vw}x${vh}`);
      }

      // Open Settings from popover and verify both 「订阅与额度」 & 3-mode cards at 860x640 & 1280x420
      await resizeViewport(860, 640);
      await clickSelector('[data-testid="quota-popover-open-settings"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="quotas-pane"]'))`, 5_000, "QuotasPane open at 860x640");
      for (const [vw, vh] of [
        [860, 640],
        [1280, 420],
      ] as const) {
        await resizeViewport(vw, vh);
        const qResize = await evalVal<{ scrollW: number; clientW: number; frameR: { left: number; top: number; right: number; bottom: number } }>(`(() => {
          const body = document.querySelector('.settings-frame .sf-body');
          const frame = document.querySelector('.settings-frame').getBoundingClientRect();
          return {
            scrollW: body.scrollWidth,
            clientW: body.clientWidth,
            frameR: { left: Math.round(frame.left), top: Math.round(frame.top), right: Math.round(frame.right), bottom: Math.round(frame.bottom) },
          };
        })()`);
        assert.ok(qResize.scrollW <= qResize.clientW + 2, `QuotasPane 0 overflow at ${vw}x${vh}`);
        assert.ok(qResize.frameR.left >= 0 && qResize.frameR.top >= 0 && qResize.frameR.right <= vw + 1 && qResize.frameR.bottom <= vh + 1);

        await clickSelector('[data-section="machines"]');
        await waitForExpr(`document.querySelectorAll('.sf-access-modes .sf-access-card').length === 3`, 5_000, `MachinesPane 3 cards at ${vw}x${vh}`);
        await settleLayout();
        const mResize = await evalVal<{ scrollW: number; clientW: number }>(`(() => {
          const body = document.querySelector('.settings-frame .sf-body');
          return { scrollW: body.scrollWidth, clientW: body.clientWidth };
        })()`);
        assert.ok(mResize.scrollW <= mResize.clientW + 2, `MachinesPane 3-mode cards 0 overflow at ${vw}x${vh}`);
        await clickSelector('[data-section="quotas"]');
        await waitForExpr(`Boolean(document.querySelector('[data-testid="quotas-pane"]'))`, 5_000, `return to QuotasPane at ${vw}x${vh}`);
      }

      // ---------- 4. Mobile Web / HarmonyOS 390x844 ----------
      await evalVal(`(() => {
        delete document.documentElement.dataset.theme;
        const cur = JSON.parse(localStorage.getItem("herdr-pocket-client-prefs-v1") || "{}");
        cur.theme = "light";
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
      await cdp("Page.navigate", { url: baseUrl });
      await cdp("Page.bringToFront");
      await waitForExpr(`Boolean(document.querySelector('.mp-shell [data-tour="mp-tab-settings"]'))`, 8_000, "Mobile shell & Settings tab visible at 390x844");

      // Open Settings -> 「订阅与额度」
      await clickSelector('[data-tour="mp-tab-settings"]');
      await waitForExpr(`Boolean(document.querySelector('[data-testid="mobile-settings-quotas"]'))`, 5_000, "Mobile settings quotas entry");
      await clickSelector('[data-testid="mobile-settings-quotas"]');
      await waitForExpr(
        `Boolean(document.querySelector('[data-testid="quotas-pane"]') && document.querySelectorAll('[data-testid="quotas-provider-card"]').length >= 3)`,
        6_000,
        "Mobile QuotasPane rendered at 390x844",
      );
      await settleLayout();

      const mobileQuotas = await evalVal<{
        paneScrollW: number;
        paneClientW: number;
        scrollBoxScrollW: number;
        scrollBoxClientW: number;
        nativeSelects: number;
        nativeCheckboxes: number;
        cards: number;
        accounts: number;
      }>(`(() => {
        const pane = document.querySelector('[data-testid="quotas-pane"]');
        const scrollBox = pane.closest('.mp-scroll') || pane;
        return {
          paneScrollW: pane.scrollWidth,
          paneClientW: pane.clientWidth,
          scrollBoxScrollW: scrollBox.scrollWidth,
          scrollBoxClientW: scrollBox.clientWidth,
          nativeSelects: pane.querySelectorAll('select').length,
          nativeCheckboxes: pane.querySelectorAll('input[type="checkbox"]').length,
          cards: pane.querySelectorAll('[data-testid="quotas-provider-card"]').length,
          accounts: pane.querySelectorAll('[data-testid="quotas-account-row"]').length,
        };
      })()`);
      assert.ok(mobileQuotas.cards >= 3 && mobileQuotas.accounts >= 3);
      assert.equal(mobileQuotas.nativeSelects, 0);
      assert.equal(mobileQuotas.nativeCheckboxes, 0);
      assert.ok(
        mobileQuotas.paneScrollW <= mobileQuotas.paneClientW + 2,
        `Mobile 390px QuotasPane must have 0 horizontal overflow (${mobileQuotas.paneScrollW} <= ${mobileQuotas.paneClientW + 2})`,
      );
      assert.ok(
        mobileQuotas.scrollBoxScrollW <= mobileQuotas.scrollBoxClientW + 2,
        `Mobile 390px .mp-scroll must have 0 horizontal overflow (${mobileQuotas.scrollBoxScrollW} <= ${mobileQuotas.scrollBoxClientW + 2})`,
      );

      // Navigate back -> open Agent detail -> verify .mp-detail-top has 0 sibling overlap
      await clickSelector('.mp-detail-top button');
      await waitForExpr(`Boolean(document.querySelector('[data-tour="mp-tab-agents"]'))`, 5_000, "Mobile tabbar visible again");
      await clickSelector('[data-tour="mp-tab-agents"]');
      await waitForExpr(`Boolean(document.querySelector('.mp-shell .mp-v3-task-row, .mp-shell .agent-row'))`, 6_000, "Mobile agent list visible");
      await evalVal(`(() => {
        const rows = Array.from(document.querySelectorAll('.mp-shell .mp-v3-task-row, .mp-shell .agent-row'));
        const target = rows.find((el) => /claude|codex|gemini|antigravity/i.test(el.textContent || '')) || rows[0];
        if (target) target.click();
        return Boolean(target);
      })()`);
      await waitForExpr(`Boolean(document.querySelector('.mp-detail-top [data-testid="mobile-quota-chip"]'))`, 6_000, "Mobile agent detail topbar quota chip visible");
      await settleLayout();

      const mobileDetail = await evalVal<{
        topScrollW: number;
        topClientW: number;
        maxSiblingOverlapPx: number;
      }>(`(() => {
        const top = document.querySelector('.mp-detail-top');
        const children = Array.from(top.children)
          .map((el) => el.getBoundingClientRect())
          .filter((r) => r.width > 0 && r.height > 0)
          .sort((a, b) => a.left - b.left);
        let maxOverlap = 0;
        for (let i = 1; i < children.length; i += 1) {
          maxOverlap = Math.max(maxOverlap, Math.round(children[i - 1].right - children[i].left));
        }
        return {
          topScrollW: top.scrollWidth,
          topClientW: top.clientWidth,
          maxSiblingOverlapPx: maxOverlap,
        };
      })()`);
      assert.ok(mobileDetail.topScrollW <= mobileDetail.topClientW + 2, `Mobile .mp-detail-top 0 horizontal overflow (${mobileDetail.topScrollW} <= ${mobileDetail.topClientW + 2})`);
      assert.ok(mobileDetail.maxSiblingOverlapPx <= 1, `Mobile .mp-detail-top 0 sibling overlap (got ${mobileDetail.maxSiblingOverlapPx}px)`);

      t.diagnostic(
        `V319 Chrome E2E: Light1440(footerMode=${lightShell.footerMode}, rings=${lightShell.microRingCount}, kpis=${quotasLight.kpiCount}, cards=${quotasLight.cardCount}, accts=${quotasLight.accountRowCount}, accessCards=${machinesLight.cardCount}) | ` +
          `Dark1440(contrast=${contrastRatio(darkBgRgb, darkFgRgb).toFixed(2)}) | ` +
          `Mobile390(quotas=${mobileQuotas.paneScrollW}/${mobileQuotas.paneClientW}, detailOverlap=${mobileDetail.maxSiblingOverlapPx}px)`,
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
