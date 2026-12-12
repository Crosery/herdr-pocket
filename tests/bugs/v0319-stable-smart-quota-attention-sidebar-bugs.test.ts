/**
 * Permanent deterministic regression, 3,000-step property-based, mutation-hardening,
 * structural guardrail, and real Headless Chrome E2E verification suite for official
 * stable Herdr Pocket v0.3.19 final 4 fixes:
 *
 * - V319S-HOSTD-01: Antigravity (`agy`) & OMP discovery (`readAntigravityOAuthInfo`,
 *   `hasAntigravityOAuth`), priority multi-binary candidate resolution & symlink dedup
 *   (`resolveQuotaCliCandidates`), structured/TSV `parseAgyUsageJson` with tenths precision
 *   and 1970/epoch-zero filtering, CLI timeout floors, and O(1) non-blocking `getHostOAuthQuotas`.
 * - V319S-QUOTA-01: Contextual smart single-chip selection (`selectContextualStatusQuota`),
 *   strict native-vs-AGY anti-contamination, shell/null smart fallback, `hiddenAlertSeverity`,
 *   `totalSubscriptions`/`otherCount` accounting, and `ShellWork`/`StatusQuotaStrip` guardrails.
 * - V319S-ATTN-01: Deterministic zero-magic-time-window attention dismissal
 *   (`attentionIncidentSignature`, `dismissAttentionInTracker`, `clearAllAttentionInTracker`,
 *   `isAgentAttentionDismissed`), 20-round non-resurrection across `±1y` clock skew, instant
 *   re-alert on new incident/escalation, exited-agent pruning & `MAX_TRACKED_AGENTS` cap, and
 *   `ShellWork`/`PocketDroplet` structural checks.
 * - V319S-PBT-01: 3,000-step deterministic Mulberry32 seeded property-based suite (1,000
 *   `selectContextualStatusQuota` + 1,000 `attentionCenter` state machine + 1,000
 *   `parseAgyUsageJson`/`readAntigravityOAuthInfo` fuzzing steps).
 * - V319S-CHROME-01: Real Headless Chrome E2E against built `apps/desktop/dist` (`?mock=1`)
 *   verifying contextual single-chip switching + `<QuotaOverviewPopover>`, `全部已读`
 *   non-resurrection across ticks, and `.v3-space` row geometry across 5 sidebar widths
 *   (`200px`, `220px`, `256px`, `268px`, `320px`) with zero hover layout shift.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  Agent,
  AggregatedSubscriptionAccount,
  FocusedQuotaAgentContext,
  HostQuotaProviderGroup,
  HostSubscriptionAccountStatus,
  QuotaAlertSeverity,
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
      return { url: "herdr-v319s-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-v319s-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-v319s-stub:tauri-noop", shortCircuit: true };
    }
    if (specifier === "@xterm/xterm") {
      return { url: "herdr-v319s-stub:xterm", shortCircuit: true };
    }
    if (specifier.startsWith("@xterm/addon-")) {
      return { url: "herdr-v319s-stub:xterm-addon", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-v319s-stub:asset", shortCircuit: true };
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
        !specifier.startsWith("herdr-v319s-stub:")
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
    if (url === "herdr-v319s-stub:asset" || url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-v319s-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v319s-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v319s-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url === "herdr-v319s-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal { constructor() {} }" };
    }
    if (url === "herdr-v319s-stub:xterm-addon") {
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

const { selectContextualStatusQuota } = await import("@herdr-pocket/protocol");

const {
  AGY_CLI_TIMEOUT_MS,
  OMP_CLI_TIMEOUT_MS,
  readAntigravityOAuthInfo,
  hasAntigravityOAuth,
  resolveQuotaCliCandidates,
  parseAgyUsageJson,
  isAgyUsageUnsupportedError,
  getHostOAuthQuotas,
  clearUsageCachesForTest,
} = await import("../../apps/hostd/src/usage.ts");

const {
  MAX_TRACKED_AGENTS,
  attentionIncidentSignature,
  classifyAttentionCategory,
  createAttentionTracker,
  dismissAttentionInTracker,
  clearAllAttentionInTracker,
  isAgentAttentionDismissed,
  reconcileAttentionSnapshot,
  resetAttentionRuntimeForTest,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/attentionCenter.ts")).href
)) as typeof import("../../apps/desktop/src/lib/attentionCenter");
type AttentionItem = import("../../apps/desktop/src/lib/attentionCenter").AttentionItem;

const EMOJI_RE = /[\p{Extended_Pictographic}]/u;
const MIN_VALID_RESET_MS = Date.UTC(2000, 0, 1);
const DAY_MS = 86_400_000;
const YEAR_MS = 365 * DAY_MS;
const BASE_NOW_MS = 1_780_000_000_000;

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" }), "utf8").toString("base64url");
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${header}.${body}.placeholderSigSegment0123456789`;
}

function makeSyntheticSecrets() {
  const ya29 = ["ya29", "placeholderAntigravityAccessToken0123456789"].join(".");
  const bearer = `Bearer ${["tok", "placeholder", "secret", "value", "9876543210"].join("_")}`;
  const skKey = ["sk", "placeholderSecretKey0123456789"].join("-");
  const gho = ["gho", "placeholderOAuthToken0123456789"].join("_");
  const jwt = makeFakeJwt({ sub: "demo-user-1", email: "alice.smith@example.com" });
  return { ya29, bearer, skKey, gho, jwt };
}

function writeExecutableFile(filePath: string, body = "#!/bin/sh\necho ok\n"): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, body, "utf8");
  chmodSync(filePath, 0o755);
}

function makeGroup(overrides: Partial<HostQuotaProviderGroup> & Pick<HostQuotaProviderGroup, "id" | "providerKey">): HostQuotaProviderGroup {
  const minRemainPct = overrides.minRemainPct ?? 70;
  const maxUsedPct = overrides.maxUsedPct ?? Math.max(0, Math.min(100, 100 - minRemainPct));
  const alertSeverity: QuotaAlertSeverity | null =
    overrides.alertSeverity !== undefined
      ? overrides.alertSeverity
      : minRemainPct <= 0
        ? "exhausted"
        : minRemainPct <= 10
          ? "critical"
          : minRemainPct <= 20
            ? "warn"
            : null;
  const tone = overrides.tone ?? (minRemainPct < 20 ? "bad" : minRemainPct < 50 ? "warn" : "ok");
  return {
    brandProvider: overrides.brandProvider ?? overrides.providerKey,
    shortLabel: overrides.shortLabel ?? overrides.providerKey.toUpperCase(),
    title: overrides.title ?? overrides.providerKey,
    minRemainPct,
    maxUsedPct,
    tone,
    alertSeverity,
    primaryResetText: overrides.primaryResetText ?? "2h",
    bars: overrides.bars ?? [
      {
        label: "5h窗口",
        windowShort: "5h",
        remainPct: minRemainPct,
        usedPct: maxUsedPct,
        remainText: `${Math.round(minRemainPct)}%`,
        resetText: "2h",
        ...(overrides.hostId ? { hostId: overrides.hostId } : {}),
        ...(overrides.hostName ? { hostName: overrides.hostName } : {}),
        ...(overrides.hostNames ? { hostNames: overrides.hostNames } : {}),
        pace: null,
        alertSeverity,
      },
    ],
    ...overrides,
  };
}

function makeAccount(
  overrides: Partial<AggregatedSubscriptionAccount> &
    Pick<AggregatedSubscriptionAccount, "id" | "provider" | "source" | "providerKey">,
): AggregatedSubscriptionAccount {
  return {
    status: "no_quota_api",
    quotaCount: 0,
    providerTitle: overrides.providerTitle ?? overrides.provider,
    brandProvider: overrides.brandProvider ?? overrides.providerKey,
    hostIds: overrides.hostIds ?? (overrides.hostId ? [overrides.hostId] : ["host-a"]),
    hostNames: overrides.hostNames ?? (overrides.hostName ? [overrides.hostName] : ["Host A"]),
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> & Pick<Agent, "key">): Agent {
  return {
    deviceId: "host-a",
    source: "hc",
    localId: overrides.key,
    harness: "claude-code",
    title: `Task ${overrides.key}`,
    status: "idle",
    updatedAt: BASE_NOW_MS,
    ...overrides,
  };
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

function pbtShuffle<T>(rng: () => number, items: readonly T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

const ALERT_RANK_NUM: Readonly<Record<QuotaAlertSeverity, number>> = {
  warn: 1,
  critical: 2,
  exhausted: 3,
};

function expectedWorstSeverity(
  groups: readonly HostQuotaProviderGroup[],
  excludeGroupId: string | null,
): QuotaAlertSeverity | null {
  let worst: QuotaAlertSeverity | null = null;
  for (const g of groups) {
    if (excludeGroupId && g.id === excludeGroupId) continue;
    if (g.alertSeverity && (!worst || ALERT_RANK_NUM[g.alertSeverity] > ALERT_RANK_NUM[worst])) {
      worst = g.alertSeverity;
    }
  }
  return worst;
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

// ============================================================================
// 1. V319S-HOSTD-01 — Antigravity & OMP Discovery, Multi-Binary Fall-Through,
//    Timeouts & Epoch-Zero Filter (`apps/hostd/src/usage.ts`)
// ============================================================================

describe("V319S-HOSTD-01: Antigravity/OMP OAuth discovery, CLI candidate priority, parseAgyUsageJson & timeouts", () => {
  test("readAntigravityOAuthInfo & hasAntigravityOAuth cover primary macOS path, antigravity-cli, pi fallback, masking & plain-token tolerance", () => {
    const secrets = makeSyntheticSecrets();

    // 1. Empty home -> false
    const emptyHome = makeTempDir("hp-v319s-agy-empty-");
    try {
      assert.deepEqual(readAntigravityOAuthInfo(emptyHome), { hasOAuth: false });
      assert.equal(hasAntigravityOAuth(emptyHome), false);

      // 0-byte token file must still be treated as absent
      const zeroPath = path.join(emptyHome, ".gemini", "antigravity", "antigravity-oauth-token");
      mkdirSync(path.dirname(zeroPath), { recursive: true });
      writeFileSync(zeroPath, "", "utf8");
      assert.equal(hasAntigravityOAuth(emptyHome), false);
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }

    // 2. Primary macOS real path `~/.gemini/antigravity/antigravity-oauth-token` with id_token_email + token/id_token
    const primaryHome = makeTempDir("hp-v319s-agy-primary-");
    try {
      const primaryTokenPath = path.join(primaryHome, ".gemini", "antigravity", "antigravity-oauth-token");
      mkdirSync(path.dirname(primaryTokenPath), { recursive: true });
      writeFileSync(
        primaryTokenPath,
        JSON.stringify({
          id_token_email: "alice.smith@example.com",
          token: {
            access_token: secrets.ya29,
            id_token: secrets.jwt,
          },
        }),
        "utf8",
      );

      const info = readAntigravityOAuthInfo(primaryHome);
      assert.equal(info.hasOAuth, true);
      assert.equal(hasAntigravityOAuth(primaryHome), true);
      assert.equal(info.account, "al***@example.com");
      assert.equal(info.plan, "Antigravity");

      const serialized = JSON.stringify(info);
      assert.equal(serialized.includes("alice.smith@example.com"), false, "must never leak raw email");
      assert.equal(serialized.includes(secrets.ya29), false, "must never leak raw access_token");
      assert.equal(serialized.includes(secrets.jwt), false, "must never leak raw id_token JWT");
    } finally {
      rmSync(primaryHome, { recursive: true, force: true });
    }

    // 3. JWT-only `token.id_token` extraction when `id_token_email` is absent
    const jwtOnlyHome = makeTempDir("hp-v319s-agy-jwt-");
    try {
      const p = path.join(jwtOnlyHome, ".gemini", "antigravity", "antigravity-oauth-token");
      mkdirSync(path.dirname(p), { recursive: true });
      const bobJwt = makeFakeJwt({ sub: "bob-42", email: "bob.dev@corp.example" });
      writeFileSync(
        p,
        JSON.stringify({
          token: { access_token: secrets.ya29, id_token: bobJwt },
          plan: secrets.bearer, // secret-shaped plan must be rejected and default to "Antigravity"
        }),
        "utf8",
      );
      const info = readAntigravityOAuthInfo(jwtOnlyHome);
      assert.equal(info.hasOAuth, true);
      assert.equal(info.account, "bo***@corp.example");
      assert.equal(info.plan, "Antigravity");
      const serialized = JSON.stringify(info);
      assert.equal(serialized.includes("bob.dev@corp.example"), false);
      assert.equal(serialized.includes(bobJwt), false);
      assert.equal(serialized.includes(secrets.bearer), false);
    } finally {
      rmSync(jwtOnlyHome, { recursive: true, force: true });
    }

    // 4. Secondary path `~/.gemini/antigravity-cli/antigravity-oauth-token`
    const cliHome = makeTempDir("hp-v319s-agy-cli-");
    try {
      const cliTokenPath = path.join(cliHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      mkdirSync(path.dirname(cliTokenPath), { recursive: true });
      writeFileSync(
        cliTokenPath,
        JSON.stringify({
          email: "carol.ops@example.com",
          plan: "Pro Ultra",
          access_token: secrets.ya29,
        }),
        "utf8",
      );
      const info = readAntigravityOAuthInfo(cliHome);
      assert.equal(info.hasOAuth, true);
      assert.equal(hasAntigravityOAuth(cliHome), true);
      assert.equal(info.account, "ca***@example.com");
      assert.equal(info.plan, "Pro Ultra");
      assert.equal(JSON.stringify(info).includes("carol.ops@example.com"), false);
    } finally {
      rmSync(cliHome, { recursive: true, force: true });
    }

    // 5. Fallback `~/.pi/agent/auth.json` (`google-antigravity` oauth only; ignores api_key)
    const piHome = makeTempDir("hp-v319s-agy-pi-");
    try {
      const piAuthPath = path.join(piHome, ".pi", "agent", "auth.json");
      mkdirSync(path.dirname(piAuthPath), { recursive: true });

      // api_key must NOT satisfy OAuth detection
      writeFileSync(
        piAuthPath,
        JSON.stringify({
          "google-antigravity": { type: "api_key", key: secrets.skKey },
        }),
        "utf8",
      );
      assert.deepEqual(readAntigravityOAuthInfo(piHome), { hasOAuth: false });
      assert.equal(hasAntigravityOAuth(piHome), false);

      // type: "oauth" satisfies OAuth detection with masked email
      writeFileSync(
        piAuthPath,
        JSON.stringify({
          "google-antigravity": {
            type: "oauth",
            email: "dave.pi@example.com",
            access: secrets.ya29,
          },
        }),
        "utf8",
      );
      const info = readAntigravityOAuthInfo(piHome);
      assert.equal(info.hasOAuth, true);
      assert.equal(hasAntigravityOAuth(piHome), true);
      assert.equal(info.account, "da***@example.com");
      assert.equal(info.plan, "Antigravity");
      assert.equal(JSON.stringify(info).includes("dave.pi@example.com"), false);
      assert.equal(JSON.stringify(info).includes(secrets.ya29), false);
    } finally {
      rmSync(piHome, { recursive: true, force: true });
    }

    // 6. Plain / non-JSON / malformed token files tolerated cleanly without throwing or leaking contents
    const plainHome = makeTempDir("hp-v319s-agy-plain-");
    try {
      const plainPath = path.join(plainHome, ".gemini", "antigravity", "antigravity-oauth-token");
      mkdirSync(path.dirname(plainPath), { recursive: true });
      for (const payload of [
        secrets.ya29,
        secrets.bearer,
        "{broken-json: alice.leak@example.com",
        '["not","an","object"]',
      ]) {
        writeFileSync(plainPath, payload, "utf8");
        const info = readAntigravityOAuthInfo(plainHome);
        assert.equal(info.hasOAuth, true);
        assert.equal(info.account, undefined);
        assert.equal(info.plan, "Antigravity");
        const dump = JSON.stringify(info);
        assert.equal(dump.includes(secrets.ya29), false);
        assert.equal(dump.includes(secrets.bearer), false);
        assert.equal(dump.includes("alice.leak@example.com"), false);
      }

      // Priority enrichment: plain path 1 + `.pi/agent/auth.json` enriches account without losing hasOAuth
      const piAuthPath = path.join(plainHome, ".pi", "agent", "auth.json");
      mkdirSync(path.dirname(piAuthPath), { recursive: true });
      writeFileSync(
        piAuthPath,
        JSON.stringify({
          "google-antigravity": { type: "oauth", email: "erin.enrich@example.com", access: secrets.ya29 },
        }),
        "utf8",
      );
      const enriched = readAntigravityOAuthInfo(plainHome);
      assert.equal(enriched.hasOAuth, true);
      assert.equal(enriched.account, "er***@example.com");
      assert.equal(enriched.plan, "Antigravity");
    } finally {
      rmSync(plainHome, { recursive: true, force: true });
    }
  });

  test("resolveQuotaCliCandidates preserves priority order (PATH -> ~/.local/bin -> homebrew -> usr/local -> commonBins), deduplicates symlinks & keeps distinct binaries", () => {
    const root = makeTempDir("hp-v319s-cli-");
    try {
      const fakeHome = path.join(root, "home");
      const pathBin = path.join(root, "path-bin");
      const localBin = path.join(fakeHome, ".local", "bin");
      const bunBin = path.join(fakeHome, ".bun", "bin");
      const brewBin = path.join(root, "opt", "homebrew", "bin");
      const usrLocalBin = path.join(root, "usr", "local", "bin");
      const symlinkDir = path.join(root, "symlink-bin");
      const nonExecDir = path.join(root, "non-exec-bin");

      const pathOmp = path.join(pathBin, "omp");
      const localOmp = path.join(localBin, "omp");
      const bunOmp = path.join(bunBin, "omp");
      const brewOmp = path.join(brewBin, "omp");
      const usrLocalOmp = path.join(usrLocalBin, "omp");

      writeExecutableFile(pathOmp, "#!/bin/sh\necho path-omp\n");
      writeExecutableFile(localOmp, "#!/bin/sh\necho local-omp\n");
      writeExecutableFile(bunOmp, "#!/bin/sh\necho bun-omp\n");
      writeExecutableFile(brewOmp, "#!/bin/sh\necho brew-omp\n");
      writeExecutableFile(usrLocalOmp, "#!/bin/sh\necho usrlocal-omp\n");

      // Non-executable file & directory named `omp` must be skipped
      mkdirSync(nonExecDir, { recursive: true });
      const nonExecOmp = path.join(nonExecDir, "omp");
      writeFileSync(nonExecOmp, "#!/bin/sh\n", "utf8");
      chmodSync(nonExecOmp, 0o644);
      const dirNamedOmp = path.join(root, "dir-collision", "omp");
      mkdirSync(dirNamedOmp, { recursive: true });

      // Real symlink pointing to localOmp
      mkdirSync(symlinkDir, { recursive: true });
      const symlinkOmp = path.join(symlinkDir, "omp");
      symlinkSync(localOmp, symlinkOmp);

      // 1. Default POSIX `commonBinDirs` (omitted): `~/.local/bin/omp` MUST precede `~/.bun/bin/omp`
      const defaultOrderEmptyPath = resolveQuotaCliCandidates("omp", {
        pathEnv: "",
        homeDir: fakeHome,
        platform: "darwin",
      });
      const idxLocalDefault = defaultOrderEmptyPath.indexOf(localOmp);
      const idxBunDefault = defaultOrderEmptyPath.indexOf(bunOmp);
      assert.ok(idxLocalDefault >= 0, "default order must discover ~/.local/bin/omp");
      assert.ok(idxBunDefault >= 0, "default order must discover ~/.bun/bin/omp");
      assert.ok(
        idxLocalDefault < idxBunDefault,
        `~/.local/bin/omp (${idxLocalDefault}) must precede ~/.bun/bin/omp (${idxBunDefault})`,
      );

      // 2. Explicit `pathEnv` priority ahead of `~/.local/bin` -> `~/.bun/bin`
      const withPathEnv = resolveQuotaCliCandidates("omp", {
        pathEnv: `${pathBin}${path.delimiter}${localBin}`,
        homeDir: fakeHome,
        platform: "darwin",
      });
      assert.equal(withPathEnv[0], pathOmp);
      assert.equal(withPathEnv[1], localOmp);
      assert.ok(withPathEnv.indexOf(bunOmp) > 1);

      // 3. Exact full tier priority: pathEnv -> ~/.local/bin -> homebrew -> usr/local -> remaining commonBins
      const exactTier = resolveQuotaCliCandidates("omp", {
        pathEnv: `${pathBin}${path.delimiter}${nonExecDir}${path.delimiter}${path.join(root, "dir-collision")}`,
        commonBinDirs: [localBin, brewBin, usrLocalBin, bunBin, symlinkDir],
        homeDir: fakeHome,
        platform: "darwin",
      });
      assert.deepEqual(
        exactTier,
        [pathOmp, localOmp, brewOmp, usrLocalOmp, bunOmp],
        "must preserve exact 5-tier order while skipping non-exec, directories, and duplicate symlinks",
      );

      // 4. Multi-binary fall-through for `agy`: distinct `~/.local/bin/agy` and `<brew>/agy` both enumerated in order
      const localAgy = path.join(localBin, "agy");
      const brewAgy = path.join(brewBin, "agy");
      const aliasAgyDir = path.join(root, "alias-agy");
      const aliasAgy = path.join(aliasAgyDir, "agy");
      writeExecutableFile(localAgy, "#!/bin/sh\necho local-agy-1.5.22\n");
      writeExecutableFile(brewAgy, "#!/bin/sh\necho brew-agy-1.5.20\n");
      writeExecutableFile(aliasAgy, "#!/bin/sh\necho alias-agy\n");

      // Distinct physical binaries kept in priority order
      const agyDistinct = resolveQuotaCliCandidates("agy", {
        pathEnv: "",
        commonBinDirs: [localBin, brewBin],
        homeDir: fakeHome,
        platform: "darwin",
      });
      assert.deepEqual(agyDistinct, [localAgy, brewAgy]);

      // Injected `realpathImpl` deduplicates two paths resolving to the same canonical target,
      // while keeping distinct canonical targets intact
      const agyWithRealpathDedup = resolveQuotaCliCandidates("agy", {
        pathEnv: `${localBin}${path.delimiter}${aliasAgyDir}`,
        commonBinDirs: [brewBin],
        homeDir: fakeHome,
        platform: "darwin",
        realpathImpl: (p) => (p === aliasAgy ? localAgy : p),
      });
      assert.deepEqual(agyWithRealpathDedup, [localAgy, brewAgy]);

      // Throwing `realpathImpl` gracefully falls back to `normalize(candidate)` without crashing
      const agyWithThrowingRealpath = resolveQuotaCliCandidates("agy", {
        pathEnv: `${localBin}${path.delimiter}${localBin}/`,
        commonBinDirs: [brewBin],
        homeDir: fakeHome,
        platform: "darwin",
        realpathImpl: () => {
          throw new Error("EACCES");
        },
      });
      assert.deepEqual(agyWithThrowingRealpath, [localAgy, brewAgy]);

      // 5. Windows `.exe` / `.cmd` candidate resolution
      const winDir1 = path.join(root, "win1");
      const winDir2 = path.join(root, "win2");
      mkdirSync(winDir1, { recursive: true });
      mkdirSync(winDir2, { recursive: true });
      const winAgyExe = path.join(winDir1, "agy.exe");
      const winAgyCmd = path.join(winDir2, "agy.cmd");
      writeFileSync(winAgyExe, "MZ", "utf8");
      writeFileSync(winAgyCmd, "@echo off\n", "utf8");
      const winCandidates = resolveQuotaCliCandidates("agy", {
        pathEnv: `${winDir1};${winDir2}`,
        commonBinDirs: [],
        homeDir: fakeHome,
        platform: "win32",
      });
      assert.deepEqual(winCandidates, [winAgyExe, winAgyCmd]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parseAgyUsageJson parses structured groups[].buckets[] with tenths precision, retains TSV fallback & filters 1970/epoch-zero timestamps", () => {
    const validIso = "2026-12-20T15:30:00Z";
    const validMs = Date.parse(validIso);
    const validEpochSec = Math.floor(validMs / 1000);
    const boundary2000 = Date.UTC(2000, 0, 1);

    const structuredPayload = JSON.stringify({
      status: "SUCCESS",
      id_token_email: "alice.smith@example.com",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  name: "Five hour limit remaining",
                  remaining_fraction: 0.946,
                  reset_time: validIso,
                },
                {
                  name: "Weekly limit remaining",
                  remaining_fraction: 0.875,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
            {
              name: "Claude and GPT Models",
              buckets: [
                {
                  window: "5h",
                  remaining_fraction: 0.2,
                  reset_time: 0,
                },
                {
                  window: "7d",
                  remaining_fraction: 0.0,
                  reset_time: "1999-12-31T23:59:59Z",
                },
                {
                  window: "daily",
                  used_fraction: 0.333,
                  reset_time: -5000,
                },
                {
                  window: "monthly",
                  remaining_percent: 62.5,
                  reset_time: validEpochSec,
                },
              ],
            },
          ],
        },
      },
    });

    const bars = parseAgyUsageJson(structuredPayload);
    assert.equal(bars.length, 6);

    assert.equal(bars[0]!.provider, "google");
    assert.equal(bars[0]!.label, "5h · Gemini");
    assert.equal(bars[0]!.usedPct, 5.4);
    assert.equal(bars[0]!.windowMinutes, 300);
    assert.equal(bars[0]!.resetAt, validMs);
    assert.equal(bars[0]!.account, "al***@example.com");
    assert.equal(bars[0]!.source, "agy");

    assert.equal(bars[1]!.provider, "google");
    assert.equal(bars[1]!.label, "7d · Gemini");
    assert.equal(bars[1]!.usedPct, 12.5);
    assert.equal(bars[1]!.windowMinutes, 10_080);
    assert.equal(bars[1]!.resetAt, undefined, "1970-01-01T00:00:00Z must be filtered out");

    assert.equal(bars[2]!.provider, "claude");
    assert.equal(bars[2]!.label, "5h · Claude/GPT");
    assert.equal(bars[2]!.usedPct, 80);
    assert.equal(bars[2]!.windowMinutes, 300);
    assert.equal(bars[2]!.resetAt, undefined, "epoch 0 must be filtered out");

    assert.equal(bars[3]!.provider, "claude");
    assert.equal(bars[3]!.label, "7d · Claude/GPT");
    assert.equal(bars[3]!.usedPct, 100);
    assert.equal(bars[3]!.windowMinutes, 10_080);
    assert.equal(bars[3]!.resetAt, undefined, "pre-2000 timestamp must be filtered out");

    assert.equal(bars[4]!.label, "24h · Claude/GPT");
    assert.equal(bars[4]!.usedPct, 33.3);
    assert.equal(bars[4]!.windowMinutes, 1_440);
    assert.equal(bars[4]!.resetAt, undefined, "negative epoch must be filtered out");

    assert.equal(bars[5]!.label, "30d · Claude/GPT");
    assert.equal(bars[5]!.usedPct, 37.5);
    assert.equal(bars[5]!.windowMinutes, 43_200);
    assert.equal(bars[5]!.resetAt, validEpochSec * 1000);

    // Raw email never leaks
    assert.equal(JSON.stringify(bars).includes("alice.smith@example.com"), false);

    // Exact 2000-01-01 boundary (ISO & epoch seconds) is valid; 1999-12-31T23:59:59.999Z is rejected
    const boundaryBars = parseAgyUsageJson(
      JSON.stringify({
        groups: [
          {
            name: "Gemini",
            buckets: [
              { window: "5h", remaining_fraction: 0.5, reset_time: "2000-01-01T00:00:00Z" },
              { window: "7d", remaining_fraction: 0.5, reset_time: "1999-12-31T23:59:59.999Z" },
              { window: "24h", remaining_fraction: 0.25, reset_time: Math.floor(boundary2000 / 1000) },
              { window: "30d", remaining_fraction: 0.25, reset_time: Math.floor(boundary2000 / 1000) - 1 },
            ],
          },
        ],
      }),
    );
    assert.equal(boundaryBars[0]!.resetAt, boundary2000);
    assert.equal(boundaryBars[1]!.resetAt, undefined);
    assert.equal(boundaryBars[2]!.resetAt, boundary2000);
    assert.equal(boundaryBars[3]!.resetAt, undefined);

    // TSV `response` fallback when structured groups are absent
    const tsvPayload = JSON.stringify({
      status: "SUCCESS",
      email: "bob.tsv@example.com",
      response: [
        `Gemini Models\tFive hour limit remaining\t95%\t${validIso}`,
        "Gemini Models\tWeekly limit remaining\t88.5%\t1970-01-01T00:00:00.000Z",
        "Claude and GPT Models\tFive hour limit used\t42%\t0",
      ].join("\n"),
    });
    const tsvBars = parseAgyUsageJson(tsvPayload);
    assert.equal(tsvBars.length, 3);
    assert.equal(tsvBars[0]!.label, "5h · Gemini");
    assert.equal(tsvBars[0]!.usedPct, 5);
    assert.equal(tsvBars[0]!.windowMinutes, 300);
    assert.equal(tsvBars[0]!.resetAt, validMs);
    assert.equal(tsvBars[0]!.account, "bo***@example.com");
    assert.equal(tsvBars[1]!.label, "7d · Gemini");
    assert.equal(tsvBars[1]!.usedPct, 11.5);
    assert.equal(tsvBars[1]!.windowMinutes, 10_080);
    assert.equal(tsvBars[1]!.resetAt, undefined);
    assert.equal(tsvBars[2]!.label, "5h · Claude/GPT");
    assert.equal(tsvBars[2]!.usedPct, 42);
    assert.equal(tsvBars[2]!.resetAt, undefined);

    // Non-SUCCESS status and unsupported CLI detection
    assert.deepEqual(
      parseAgyUsageJson(JSON.stringify({ status: "ERROR", response: "Gemini\t5h remaining\t50%" })),
      [],
    );
    assert.equal(isAgyUsageUnsupportedError("error: unexpected argument 'usage' found"), true);
    assert.equal(isAgyUsageUnsupportedError("unrecognized subcommand 'usage'"), true);
    assert.equal(isAgyUsageUnsupportedError("connection timed out"), false);
  });

  test("timeout constants meet floors (AGY >= 10s, OMP >= 6s) and getHostOAuthQuotas is O(1) non-blocking (< 50ms)", () => {
    assert.ok(
      AGY_CLI_TIMEOUT_MS >= 10_000,
      `AGY_CLI_TIMEOUT_MS must be >= 10_000, got ${AGY_CLI_TIMEOUT_MS}`,
    );
    assert.ok(
      OMP_CLI_TIMEOUT_MS >= 6_000,
      `OMP_CLI_TIMEOUT_MS must be >= 6_000, got ${OMP_CLI_TIMEOUT_MS}`,
    );

    clearUsageCachesForTest();
    try {
      const t0 = performance.now();
      const snap1 = getHostOAuthQuotas();
      const snap2 = getHostOAuthQuotas({ forceRefresh: true });
      const elapsedMs = performance.now() - t0;

      assert.ok(elapsedMs < 50, `getHostOAuthQuotas must return O(1) in < 50ms, took ${elapsedMs.toFixed(2)}ms`);
      assert.ok(Array.isArray(snap1.quotas));
      assert.ok(Array.isArray(snap1.sources));
      assert.ok(Array.isArray(snap1.accounts));
      assert.ok(Array.isArray(snap2.quotas));
      assert.equal(typeof snap1.updatedAt, "number");
    } finally {
      clearUsageCachesForTest();
    }
  });
});

// ============================================================================
// 2. V319S-QUOTA-01 — Contextual Smart Single-Chip Selection & UI Guardrails
// ============================================================================

describe("V319S-QUOTA-01: contextual smart single-chip quota selection & StatusQuotaStrip/ShellWork guardrails", () => {
  test("selectContextualStatusQuota matches focused harness windows (agy, codex, native claude, omp) with anti-contamination & deviceId preference", () => {
    const claudeGroup = makeGroup({
      id: "claude",
      providerKey: "claude",
      brandProvider: "claude",
      shortLabel: "Claude",
      title: "Claude",
      source: "claude",
      account: "cl***@example.com",
      hostId: "host-a",
      hostName: "Host A",
      minRemainPct: 68,
    });
    const codexGroup = makeGroup({
      id: "openai",
      providerKey: "openai",
      brandProvider: "openai",
      shortLabel: "Codex",
      title: "OpenAI",
      source: "codex",
      account: "co***@example.com",
      hostId: "host-a",
      hostName: "Host A",
      minRemainPct: 45,
    });
    const copilotGroup = makeGroup({
      id: "copilot",
      providerKey: "copilot",
      brandProvider: "copilot",
      shortLabel: "Copilot",
      title: "GitHub Copilot",
      source: "copilot",
      account: "gh***@example.com",
      hostId: "host-a",
      hostName: "Host A",
      minRemainPct: 82,
    });
    const agyHostA = makeGroup({
      id: "agy",
      providerKey: "google",
      brandProvider: "antigravity",
      shortLabel: "AGY",
      title: "Antigravity",
      source: "agy",
      account: "ag***@example.com",
      hostId: "host-a",
      hostName: "Host A",
      minRemainPct: 91,
    });
    const agyHostB = makeGroup({
      id: "agy:host-b",
      providerKey: "google",
      brandProvider: "antigravity",
      shortLabel: "AGY",
      title: "Antigravity",
      source: "agy",
      account: "ag2***@example.com",
      hostId: "host-b",
      hostName: "Host B",
      minRemainPct: 55,
    });

    const ompUltraAccount = makeAccount({
      id: "omp:google-ai-ultra",
      provider: "google-ai-ultra",
      source: "omp",
      providerKey: "google",
      providerTitle: "Google AI Ultra",
      plan: "Google AI Ultra",
      status: "no_quota_api",
      hostId: "host-a",
      hostIds: ["host-a"],
    });
    const agyUpgradeAccount = makeAccount({
      id: "agy:antigravity",
      provider: "google",
      source: "agy",
      providerKey: "google",
      providerTitle: "Antigravity",
      brandProvider: "antigravity",
      status: "needs_cli_upgrade",
      hostId: "host-b",
      hostIds: ["host-b"],
    });

    const allGroups = [claudeGroup, codexGroup, agyHostA, agyHostB, copilotGroup];
    const allAccounts = [ompUltraAccount];

    // 1. Focused `antigravity` / `agy` window prefers same `deviceId`
    const agyOnB = selectContextualStatusQuota({
      groups: allGroups,
      accounts: allAccounts,
      focusedAgent: { key: "host-b/hc:a1", harness: "antigravity", deviceId: "host-b" },
    });
    assert.equal(agyOnB.matchedWindow, true);
    assert.equal(agyOnB.primaryGroup?.id, "agy:host-b");
    assert.equal(agyOnB.primaryAccount, null);

    const agyShortAlias = selectContextualStatusQuota({
      groups: allGroups,
      accounts: allAccounts,
      focusedAgent: { key: "host-a/hc:a2", harness: "agy", deviceId: "host-a" },
    });
    assert.equal(agyShortAlias.matchedWindow, true);
    assert.equal(agyShortAlias.primaryGroup?.id, "agy");

    // 2. Focused `antigravity` when NO live agy bars exist -> falls back to agy registered account (`needs_cli_upgrade`)
    const agyFallbackAcct = selectContextualStatusQuota({
      groups: [claudeGroup, codexGroup],
      accounts: [agyUpgradeAccount, ompUltraAccount],
      focusedAgent: { key: "host-b/hc:a3", harness: "antigravity", deviceId: "host-b" },
    });
    assert.equal(agyFallbackAcct.matchedWindow, true);
    assert.equal(agyFallbackAcct.primaryGroup, null);
    assert.equal(agyFallbackAcct.primaryAccount?.id, "agy:antigravity");
    assert.equal(agyFallbackAcct.primaryAccount?.status, "needs_cli_upgrade");

    // 3. Focused `codex` window -> selects `openai` (`codex`), NOT Copilot/Claude/AGY
    const codexSel = selectContextualStatusQuota({
      groups: [copilotGroup, claudeGroup, agyHostA, codexGroup],
      accounts: allAccounts,
      focusedAgent: { key: "host-a/hc:c1", harness: "codex", model: "gpt-5.4", deviceId: "host-a" },
    });
    assert.equal(codexSel.matchedWindow, true);
    assert.equal(codexSel.primaryGroup?.id, "openai");
    assert.equal(codexSel.primaryGroup?.source, "codex");

    // 4. Focused `claude` window -> selects native `claude`, NEVER `agy` Claude/GPT!
    const claudeSel = selectContextualStatusQuota({
      groups: [agyHostA, claudeGroup, codexGroup],
      accounts: allAccounts,
      focusedAgent: { key: "host-a/hc:cl1", harness: "claude", deviceId: "host-a" },
    });
    assert.equal(claudeSel.matchedWindow, true);
    assert.equal(claudeSel.primaryGroup?.id, "claude");
    assert.equal(claudeSel.primaryGroup?.source, "claude");

    // Anti-contamination: when ONLY `agy` (with providerKey "claude") exists, native `claude` must NOT match `agy`!
    const agyClaudeGroup = makeGroup({
      id: "agy",
      providerKey: "claude",
      brandProvider: "antigravity",
      shortLabel: "AGY",
      title: "Antigravity",
      source: "agy",
      minRemainPct: 90,
    });
    const nativeClaudeNoLive = selectContextualStatusQuota({
      groups: [agyClaudeGroup],
      accounts: [],
      focusedAgent: { key: "host-a/hc:cl2", harness: "claude-code", deviceId: "host-a" },
    });
    assert.equal(
      nativeClaudeNoLive.matchedWindow,
      false,
      "native claude window must NEVER claim an agy Claude/GPT group as matchedWindow",
    );

    // 5. Focused `omp` window with model `claude-opus-4-6` -> selects native `claude`
    const ompClaude = selectContextualStatusQuota({
      groups: [codexGroup, agyHostA, claudeGroup],
      accounts: [ompUltraAccount],
      focusedAgent: {
        key: "host-a/hc:o1",
        harness: "omp",
        model: "claude-opus-4-6",
        deviceId: "host-a",
      },
    });
    assert.equal(ompClaude.matchedWindow, true);
    assert.equal(ompClaude.primaryGroup?.id, "claude");

    // 6. Focused `omp` without matching live bar -> falls back to `omp` `google-ai-ultra` account
    const ompFallback = selectContextualStatusQuota({
      groups: [codexGroup, claudeGroup],
      accounts: [ompUltraAccount],
      focusedAgent: {
        key: "host-a/hc:o2",
        harness: "omp",
        deviceId: "host-a",
      },
    });
    assert.equal(ompFallback.matchedWindow, true);
    assert.equal(ompFallback.primaryGroup, null);
    assert.equal(ompFallback.primaryAccount?.id, "omp:google-ai-ultra");
    assert.equal(ompFallback.primaryAccount?.source, "omp");
  });

  test("selectContextualStatusQuota smart fallback (shell/null), hiddenAlertSeverity escalation & totalSubscriptions/otherCount accounting", () => {
    const okClaude = makeGroup({
      id: "claude",
      providerKey: "claude",
      source: "claude",
      account: "cl***@example.com",
      hostId: "host-a",
      minRemainPct: 85,
      alertSeverity: null,
    });
    const warnOpenai = makeGroup({
      id: "openai",
      providerKey: "openai",
      source: "codex",
      account: "co***@example.com",
      hostId: "host-a",
      minRemainPct: 16,
      alertSeverity: "warn",
    });
    const critCopilot = makeGroup({
      id: "copilot",
      providerKey: "copilot",
      source: "copilot",
      account: "gh***@example.com",
      hostId: "host-b",
      minRemainPct: 8,
      alertSeverity: "critical",
    });
    const exhaustedKimi = makeGroup({
      id: "kimi",
      providerKey: "kimi",
      source: "kimi",
      account: "ki***@example.com",
      hostId: "host-b",
      minRemainPct: 0,
      alertSeverity: "exhausted",
    });

    // 1. Shell window (`isShell: true`, including exited-to-shell retaining old harness/model) & `null` -> `matchedWindow: false`, picks `exhausted > critical > warn`
    const shellSel = selectContextualStatusQuota({
      groups: [okClaude, warnOpenai, critCopilot, exhaustedKimi],
      focusedAgent: { key: "host-a/hc:sh", harness: "zsh", isShell: true, deviceId: "host-a" },
    });
    assert.equal(shellSel.matchedWindow, false);
    assert.equal(shellSel.primaryGroup?.id, "kimi");
    assert.equal(shellSel.hiddenAlertSeverity, "critical", "second-worst hidden group is critCopilot");

    // Mutation killer (M07): agent exited to shell retaining old `claude` harness/model MUST NOT match okClaude
    const exitedShellSel = selectContextualStatusQuota({
      groups: [okClaude, warnOpenai, critCopilot, exhaustedKimi],
      focusedAgent: {
        key: "host-a/hc:sh-exited",
        harness: "claude",
        model: "claude-opus-4-6",
        isShell: true,
        deviceId: "host-a",
      },
    });
    assert.equal(exitedShellSel.matchedWindow, false, "isShell: true must bypass harness/model window match");
    assert.equal(exitedShellSel.primaryGroup?.id, "kimi", "exited-to-shell must fall back to exhaustedKimi, never okClaude");
    assert.equal(exitedShellSel.hiddenAlertSeverity, "critical");

    const nullSelCrit = selectContextualStatusQuota({
      groups: [okClaude, warnOpenai, critCopilot],
      focusedAgent: null,
    });
    assert.equal(nullSelCrit.matchedWindow, false);
    assert.equal(nullSelCrit.primaryGroup?.id, "copilot");
    assert.equal(nullSelCrit.hiddenAlertSeverity, "warn", "hidden warnOpenai surfaces warn");

    // 2. Tie-break on same alert severity: lowest minRemainPct -> deviceId -> priority
    const warnAgyLower = makeGroup({
      id: "agy",
      providerKey: "google",
      source: "agy",
      hostId: "host-b",
      minRemainPct: 12,
      alertSeverity: "warn",
    });
    const warnTie = selectContextualStatusQuota({
      groups: [okClaude, warnOpenai, warnAgyLower],
      focusedAgent: null,
    });
    assert.equal(warnTie.primaryGroup?.id, "agy", "12% beats 16% within same warn tier");

    // Same severity & same minRemainPct -> prefers focused shell's deviceId
    const warnSamePctHostA = makeGroup({
      id: "copilot",
      providerKey: "copilot",
      source: "copilot",
      hostId: "host-a",
      minRemainPct: 14,
      alertSeverity: "warn",
    });
    const warnSamePctHostB = makeGroup({
      id: "claude",
      providerKey: "claude",
      source: "claude",
      hostId: "host-b",
      minRemainPct: 14,
      alertSeverity: "warn",
    });
    const deviceTie = selectContextualStatusQuota({
      groups: [warnSamePctHostB, warnSamePctHostA],
      focusedAgent: { key: "host-a/hc:sh", harness: "zsh", isShell: true, deviceId: "host-a" },
    });
    assert.equal(deviceTie.primaryGroup?.id, "copilot", "same severity & pct prefers matching deviceId");

    // Same severity, same pct, no deviceId -> STATUS_BAR_GROUP_PRIORITY (`claude` < `copilot`)
    const priTie = selectContextualStatusQuota({
      groups: [warnSamePctHostA, warnSamePctHostB],
      focusedAgent: null,
    });
    assert.equal(priTie.primaryGroup?.id, "claude");

    // 3. `hiddenAlertSeverity` is `null` when ONLY primary is alerting or NONE alerting
    const onlyPrimaryAlerting = selectContextualStatusQuota({
      groups: [okClaude, warnOpenai],
      focusedAgent: { key: "host-a/hc:c1", harness: "codex", deviceId: "host-a" },
    });
    assert.equal(onlyPrimaryAlerting.primaryGroup?.id, "openai");
    assert.equal(onlyPrimaryAlerting.hiddenAlertSeverity, null);

    const noneAlerting = selectContextualStatusQuota({
      groups: [okClaude],
      focusedAgent: null,
    });
    assert.equal(noneAlerting.hiddenAlertSeverity, null);

    // 4. `totalSubscriptions` & `otherCount` across live groups + deduplicated/extra accounts
    const dupClaudeAcct = makeAccount({
      id: "claude:cl***@example.com",
      provider: "anthropic",
      source: "claude",
      providerKey: "claude",
      account: "cl***@example.com",
      status: "ok",
      quotaCount: 2,
      hostId: "host-a",
      hostIds: ["host-a"],
    });
    const extraGeminiAcct = makeAccount({
      id: "gemini:ge***@example.com",
      provider: "google",
      source: "gemini",
      providerKey: "google",
      account: "ge***@example.com",
      status: "no_quota_api",
      hostId: "host-a",
      hostIds: ["host-a"],
    });
    const extraOpenRouterAcct = makeAccount({
      id: "openrouter:or***@example.com",
      provider: "openrouter",
      source: "openrouter",
      providerKey: "openrouter",
      account: "or***@example.com",
      status: "ok",
      balanceText: "$18.40",
      hostId: "host-b",
      hostIds: ["host-b"],
    });

    const counted = selectContextualStatusQuota({
      groups: [okClaude, warnOpenai],
      accounts: [dupClaudeAcct, extraGeminiAcct, extraOpenRouterAcct],
      focusedAgent: { key: "host-a/hc:cl", harness: "claude", deviceId: "host-a" },
    });
    // 2 live groups + 2 extra non-duplicate accounts (dupClaudeAcct is represented by okClaude) = 4 total
    assert.equal(counted.totalSubscriptions, 4);
    assert.equal(counted.otherCount, 3);
    assert.equal(counted.hiddenAlertSeverity, "warn");
  });

  test("structural guardrails: ShellWork passes focusedQuotaAgent, StatusQuotaStrip renders single chip + expand pill + current-window badge + alert dot, AgentsView omits duplicate composer-quota-pill", () => {
    const shellWorkSrc = readFileSync(path.join(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8");
    const stripSrc = readFileSync(path.join(DESKTOP_ROOT, "src/components/StatusQuotaStrip.tsx"), "utf8");
    const agentsViewSrc = readFileSync(path.join(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8");
    const shellCss = readFileSync(path.join(DESKTOP_ROOT, "src/styles/shell.css"), "utf8");
    const quotaSummarySrc = readFileSync(path.join(REPO_ROOT, "packages/protocol/src/quotaSummary.ts"), "utf8");

    assert.match(shellWorkSrc, /const focusedQuotaAgent = useMemo<FocusedQuotaAgentContext \| null>/);
    assert.match(shellWorkSrc, /ag\.isShell\s*\|\|\s*ag\.exitedToShell/);
    assert.match(shellWorkSrc, /<StatusQuotaStrip[^>]*focusedAgent=\{focusedQuotaAgent\}/);

    assert.match(stripSrc, /selectContextualStatusQuota\(/);
    assert.match(stripSrc, /data-testid="status-quota-chip"/);
    assert.match(stripSrc, /data-testid="status-quota-overflow"/);
    assert.match(stripSrc, /className="qov-current-badge">当前窗口<\/span>/);
    assert.match(stripSrc, /v3-quota-overflow-alert-dot/);
    // Ensure single-chip rendering (no `.map` generating multiple status-quota-chip buttons)
    const chipTestIdMatches = stripSrc.match(/data-testid="status-quota-chip"/g) ?? [];
    assert.equal(
      chipTestIdMatches.length,
      2,
      "StatusQuotaStrip should only have 2 mutually exclusive single-chip branches (primaryGroup vs primaryAccount)",
    );

    // ChatUI `.composer-foot` must NOT duplicate the contextual bottom status bar pill
    assert.equal(
      agentsViewSrc.includes('data-testid="composer-quota-pill"'),
      false,
      'AgentsView.tsx must NOT render duplicate data-testid="composer-quota-pill" in .composer-foot',
    );
    assert.match(agentsViewSrc, /className=\{`composer-hud-pill/);

    assert.match(shellCss, /\.qov-current-badge\s*\{/);
    assert.match(shellCss, /\.v3-quota-overflow-alert-dot\s*\{/);
    assert.match(shellCss, /\.v3-quota-overflow-alert-dot\.is-bad\s*\{/);
    assert.match(shellCss, /\.v3-quota-overflow-alert-dot\.is-warn\s*\{/);

    assert.equal(EMOJI_RE.test(stripSrc), false, "StatusQuotaStrip.tsx must contain zero emojis");
    assert.equal(EMOJI_RE.test(quotaSummarySrc), false, "quotaSummary.ts must contain zero emojis");
  });
});

// ============================================================================
// 3. V319S-ATTN-01 — Deterministic Attention Dismissal & Instant Re-Alert
// ============================================================================

describe("V319S-ATTN-01: deterministic attention dismissal, zero resurrection across 20 rounds & instant re-alert", () => {
  test("attentionIncidentSignature is deterministic, sensitive to incident fields & free of magic time windows under ±1y skew", () => {
    const base = makeAgent({
      key: "host-a/hc:t1",
      status: "blocked",
      statusKind: "question",
      statusSince: BASE_NOW_MS,
      statusNote: "Waiting for user decision",
      interaction: { kind: "question", prompt: "Choose strategy A or B", choices: [], multiSelect: false },
    });

    const sig1 = attentionIncidentSignature(base, "question");
    const sig2 = attentionIncidentSignature({ ...base, updatedAt: BASE_NOW_MS + YEAR_MS }, "question");
    const sig3 = attentionIncidentSignature({ ...base, updatedAt: BASE_NOW_MS - YEAR_MS }, "question");
    assert.equal(sig1, sig2);
    assert.equal(sig1, sig3);

    assert.notEqual(
      sig1,
      attentionIncidentSignature(
        { ...base, interaction: { kind: "question", prompt: "Choose strategy C or D", choices: [], multiSelect: false } },
        "question",
      ),
    );
    assert.notEqual(sig1, attentionIncidentSignature({ ...base, statusSince: BASE_NOW_MS + 1 }, "question"));
    assert.notEqual(sig1, attentionIncidentSignature({ ...base, statusKind: "permission" }, "approval"));
    assert.notEqual(sig1, attentionIncidentSignature({ ...base, errored: true }, "error"));
    assert.notEqual(sig1, attentionIncidentSignature({ ...base, statusNote: "Different note" }, "question"));
  });

  test("single-item dismissAttentionInTracker records exact signature and stays dismissed across 20 consecutive reconcileAttentionSnapshot rounds", () => {
    const tracker = createAttentionTracker();
    const agentApproval = makeAgent({
      key: "host-a/hc:a1",
      status: "blocked",
      statusKind: "permission",
      statusSince: BASE_NOW_MS - 10_000,
      interaction: { kind: "permission", prompt: "Allow running build script?", choices: [], multiSelect: false },
    });
    const agentQuestion = makeAgent({
      key: "host-a/hc:a2",
      status: "blocked",
      statusKind: "question",
      statusSince: BASE_NOW_MS - 5_000,
      interaction: { kind: "question", prompt: "Pick deployment target", choices: [], multiSelect: false },
    });

    // Seed with 1 agent first to test pure 0-item non-resurrection across 20 rounds
    const seededSingle = reconcileAttentionSnapshot(tracker, [], [agentApproval], new Set(), false, BASE_NOW_MS);
    assert.equal(seededSingle.items.length, 1);
    const targetId = seededSingle.items[0]!.id;

    let currentItems = dismissAttentionInTracker(tracker, seededSingle.items, targetId, [agentApproval]);
    assert.equal(currentItems.length, 0);
    assert.equal(
      tracker.dismissedSigByKey.get(agentApproval.key),
      attentionIncidentSignature(agentApproval, "approval"),
    );
    assert.equal(isAgentAttentionDismissed(tracker, agentApproval), true);

    const skewOffsets = [
      0, 1, 500, 1_000, 10_000, 60_000, 600_000, DAY_MS, 7 * DAY_MS, 30 * DAY_MS,
      YEAR_MS, -YEAR_MS, -30 * DAY_MS, -DAY_MS, -60_000, 123_456, 999_999, 2 * YEAR_MS, -2 * YEAR_MS, 42,
    ];
    assert.equal(skewOffsets.length, 20);

    for (let round = 0; round < 20; round += 1) {
      const now = BASE_NOW_MS + skewOffsets[round]!;
      const res = reconcileAttentionSnapshot(
        tracker,
        currentItems,
        [agentApproval],
        new Set(),
        round % 2 === 0,
        now,
      );
      assert.equal(res.items.length, 0, `round ${round}: dismissed item must not resurrect`);
      assert.equal(res.chimes.length, 0, `round ${round}: must emit 0 chimes`);
      assert.equal(res.systemAlerts.length, 0, `round ${round}: must emit 0 systemAlerts`);
      assert.equal(res.newPeek, null, `round ${round}: must emit null newPeek`);
      assert.equal(isAgentAttentionDismissed(tracker, agentApproval), true);
      currentItems = res.items;
    }

    // Also verify dismissing 1 of 2 agents keeps the other undismissed agent visible
    const tracker2 = createAttentionTracker();
    const seeded2 = reconcileAttentionSnapshot(
      tracker2,
      [],
      [agentApproval, agentQuestion],
      new Set(),
      false,
      BASE_NOW_MS,
    );
    assert.equal(seeded2.items.length, 2);
    const remaining = dismissAttentionInTracker(
      tracker2,
      seeded2.items,
      `${agentApproval.key}:approval`,
      [agentApproval, agentQuestion],
    );
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.agentKey, agentQuestion.key);
    assert.equal(isAgentAttentionDismissed(tracker2, agentApproval), true);
    assert.equal(isAgentAttentionDismissed(tracker2, agentQuestion), false);

    const afterReconcile = reconcileAttentionSnapshot(
      tracker2,
      remaining,
      [agentApproval, agentQuestion],
      new Set(),
      false,
      BASE_NOW_MS + DAY_MS,
    );
    assert.deepEqual(
      afterReconcile.items.map((i) => i.agentKey),
      [agentQuestion.key],
    );
    assert.equal(afterReconcile.chimes.length, 0);
    assert.equal(afterReconcile.systemAlerts.length, 0);
    assert.equal(afterReconcile.newPeek, null);
  });

  test("clearAllAttentionInTracker dismisses approval + question + error simultaneously and stays empty across 20 rounds", () => {
    const tracker = createAttentionTracker();
    const agents: Agent[] = [
      makeAgent({
        key: "host-a/hc:appr",
        status: "blocked",
        statusKind: "permission",
        statusSince: BASE_NOW_MS - 30_000,
        interaction: { kind: "permission", prompt: "Approve deploy?", choices: [], multiSelect: false },
      }),
      makeAgent({
        key: "host-a/hc:ques",
        status: "blocked",
        statusKind: "question",
        statusSince: BASE_NOW_MS - 20_000,
        interaction: { kind: "question", prompt: "Which branch?", choices: [], multiSelect: false },
      }),
      makeAgent({
        key: "host-a/hc:err",
        status: "idle",
        errored: true,
        statusSince: BASE_NOW_MS - 10_000,
        statusNote: "Process exited with code 1",
      }),
    ];

    const seeded = reconcileAttentionSnapshot(tracker, [], agents, new Set(), false, BASE_NOW_MS);
    assert.equal(seeded.items.length, 3);
    assert.deepEqual(
      seeded.items.map((i) => i.category),
      ["approval", "question", "error"],
    );

    let items = clearAllAttentionInTracker(tracker, seeded.items, agents);
    assert.deepEqual(items, []);
    for (const a of agents) {
      assert.equal(isAgentAttentionDismissed(tracker, a), true, `${a.key} must be marked dismissed`);
    }

    for (let round = 0; round < 20; round += 1) {
      const now = BASE_NOW_MS + (round % 2 === 0 ? 1 : -1) * (round + 1) * 30 * DAY_MS;
      const res = reconcileAttentionSnapshot(tracker, items, agents, new Set(), false, now);
      assert.equal(res.items.length, 0, `round ${round}: cleared queue must remain empty`);
      assert.equal(res.chimes.length, 0);
      assert.equal(res.systemAlerts.length, 0);
      assert.equal(res.newPeek, null);
      for (const a of agents) {
        assert.equal(isAgentAttentionDismissed(tracker, a), true);
      }
      items = res.items;
    }
  });

  test("new incident re-alerts IMMEDIATELY with zero cooldown (leave->reenter, prompt A->B, statusSince change, escalation to error)", () => {
    // Case A: blocked (dismissed) -> working -> blocked again (same timestamp, identical prompt)
    {
      const tracker = createAttentionTracker();
      const blockedA = makeAgent({
        key: "host-a/hc:re1",
        status: "blocked",
        statusKind: "question",
        statusSince: BASE_NOW_MS,
        interaction: { kind: "question", prompt: "Continue?", choices: [], multiSelect: false },
      });
      const seeded = reconcileAttentionSnapshot(tracker, [], [blockedA], new Set(), false, BASE_NOW_MS);
      let items = dismissAttentionInTracker(tracker, seeded.items, seeded.items[0]!.id, [blockedA]);
      assert.equal(isAgentAttentionDismissed(tracker, blockedA), true);

      // Leaves blocked -> working (clears dismissal)
      const workingA = makeAgent({ ...blockedA, status: "working", interaction: undefined });
      const mid = reconcileAttentionSnapshot(tracker, items, [workingA], new Set(), false, BASE_NOW_MS);
      assert.equal(mid.items.length, 0);
      assert.equal(tracker.dismissedSigByKey.has(blockedA.key), false);

      // Enters blocked again IMMEDIATELY (0ms elapsed)
      const reentered = reconcileAttentionSnapshot(tracker, mid.items, [blockedA], new Set(), false, BASE_NOW_MS);
      assert.equal(reentered.items.length, 1);
      assert.equal(reentered.chimes.length, 1);
      assert.equal(reentered.systemAlerts.length, 1);
      assert.equal(reentered.newPeek?.agentKey, blockedA.key);
      assert.equal(isAgentAttentionDismissed(tracker, blockedA), false);
    }

    // Case B: direct transition from question prompt A -> question prompt B (no working intermediate!)
    {
      const tracker = createAttentionTracker();
      const qA = makeAgent({
        key: "host-a/hc:re2",
        status: "blocked",
        statusKind: "question",
        statusSince: BASE_NOW_MS,
        interaction: { kind: "question", prompt: "Prompt A: approve schema?", choices: [], multiSelect: false },
      });
      const seeded = reconcileAttentionSnapshot(tracker, [], [qA], new Set(), false, BASE_NOW_MS);
      const items = clearAllAttentionInTracker(tracker, seeded.items, [qA]);
      assert.equal(isAgentAttentionDismissed(tracker, qA), true);

      const qB = makeAgent({
        ...qA,
        interaction: { kind: "question", prompt: "Prompt B: select region?", choices: [], multiSelect: false },
      });
      const res = reconcileAttentionSnapshot(tracker, items, [qB], new Set(), false, BASE_NOW_MS);
      assert.equal(res.items.length, 1);
      assert.equal(res.items[0]!.subtitle, "Prompt B: select region?");
      assert.equal(res.chimes.length, 1);
      assert.equal(res.systemAlerts.length, 1);
      assert.equal(res.newPeek?.subtitle, "Prompt B: select region?");
      assert.equal(isAgentAttentionDismissed(tracker, qB), false);
    }

    // Case C: direct `statusSince` change on blocked agent re-alerts immediately
    {
      const tracker = createAttentionTracker();
      const q1 = makeAgent({
        key: "host-a/hc:re3",
        status: "blocked",
        statusKind: "question",
        statusSince: BASE_NOW_MS,
        statusNote: "Needs input",
      });
      const seeded = reconcileAttentionSnapshot(tracker, [], [q1], new Set(), false, BASE_NOW_MS);
      const items = clearAllAttentionInTracker(tracker, seeded.items, [q1]);

      const q2 = makeAgent({ ...q1, statusSince: BASE_NOW_MS + 1 });
      const res = reconcileAttentionSnapshot(tracker, items, [q2], new Set(), false, BASE_NOW_MS + 1);
      assert.equal(res.items.length, 1);
      assert.equal(res.chimes.length, 1);
      assert.equal(res.systemAlerts.length, 1);
      assert.ok(res.newPeek !== null);
    }

    // Case D: direct escalation from dismissed `question` to `error` re-alerts immediately
    {
      const tracker = createAttentionTracker();
      const q = makeAgent({
        key: "host-a/hc:re4",
        status: "blocked",
        statusKind: "question",
        statusSince: BASE_NOW_MS,
        statusNote: "Waiting",
      });
      const seeded = reconcileAttentionSnapshot(tracker, [], [q], new Set(), false, BASE_NOW_MS);
      const items = clearAllAttentionInTracker(tracker, seeded.items, [q]);
      assert.equal(isAgentAttentionDismissed(tracker, q), true);

      const errAgent = makeAgent({
        key: "host-a/hc:re4",
        status: "idle",
        errored: true,
        statusSince: BASE_NOW_MS,
        statusNote: "Fatal crash",
      });
      const res = reconcileAttentionSnapshot(tracker, items, [errAgent], new Set(), false, BASE_NOW_MS);
      assert.equal(res.items.length, 1);
      assert.equal(res.items[0]!.category, "error");
      assert.equal(res.chimes.length, 1);
      assert.equal(res.systemAlerts.length, 1);
      assert.equal(res.newPeek?.category, "error");
    }
  });

  test("exited agents are pruned from dismissedSigByKey and tracker maps remain strictly bounded <= MAX_TRACKED_AGENTS (2000)", () => {
    assert.equal(MAX_TRACKED_AGENTS, 2_000);

    const tracker = createAttentionTracker();
    const a1 = makeAgent({ key: "host-a/hc:exit1", status: "blocked", statusKind: "permission" });
    const a2 = makeAgent({ key: "host-a/hc:stay1", status: "blocked", statusKind: "question" });

    const seeded = reconcileAttentionSnapshot(tracker, [], [a1, a2], new Set(), false, BASE_NOW_MS);
    const items = clearAllAttentionInTracker(tracker, seeded.items, [a1, a2]);
    assert.equal(tracker.dismissedSigByKey.size, 2);

    // a1 exits
    reconcileAttentionSnapshot(tracker, items, [a2], new Set(), false, BASE_NOW_MS + 1000);
    assert.equal(tracker.dismissedSigByKey.has(a1.key), false, "exited agent must be pruned");
    assert.equal(tracker.dismissedSigByKey.has(a2.key), true, "live dismissed agent stays recorded");

    // Stress cap: 2,500 blocked agents
    const hugeTracker = createAttentionTracker();
    const burstAgents: Agent[] = [];
    for (let i = 0; i < MAX_TRACKED_AGENTS + 500; i += 1) {
      burstAgents.push(
        makeAgent({
          key: `host-a/hc:burst-${i}`,
          status: "blocked",
          statusKind: "question",
          statusSince: BASE_NOW_MS + i,
        }),
      );
    }
    const seededBurst = reconcileAttentionSnapshot(hugeTracker, [], burstAgents, new Set(), false, BASE_NOW_MS);
    clearAllAttentionInTracker(hugeTracker, seededBurst.items, burstAgents);
    assert.ok(
      hugeTracker.dismissedSigByKey.size <= MAX_TRACKED_AGENTS,
      `dismissedSigByKey must stay <= ${MAX_TRACKED_AGENTS}, got ${hugeTracker.dismissedSigByKey.size}`,
    );
    reconcileAttentionSnapshot(hugeTracker, [], burstAgents, new Set(), false, BASE_NOW_MS + 5_000);
    assert.ok(hugeTracker.dismissedSigByKey.size <= MAX_TRACKED_AGENTS);
    assert.ok(hugeTracker.prevStatus.size <= MAX_TRACKED_AGENTS);
    assert.ok(hugeTracker.prevErrored.size <= MAX_TRACKED_AGENTS);
    assert.ok(hugeTracker.prevInteractionKind.size <= MAX_TRACKED_AGENTS);
    assert.ok(hugeTracker.workStartedAt.size <= MAX_TRACKED_AGENTS);

    resetAttentionRuntimeForTest();
  });

  test("structural guardrails: ShellWork subscribes to dismissSeq, filters blocked with !isRuntimeAgentAttentionDismissed & closes ovisOpen on clear-all", () => {
    const shellWorkSrc = readFileSync(path.join(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8");
    const dropletSrc = readFileSync(path.join(DESKTOP_ROOT, "src/components/PocketDroplet.tsx"), "utf8");
    const attentionSrc = readFileSync(path.join(DESKTOP_ROOT, "src/lib/attentionCenter.ts"), "utf8");

    assert.match(shellWorkSrc, /attentionStore\.use\(\(s\)\s*=>\s*s\.dismissSeq\)/);
    assert.match(shellWorkSrc, /!isRuntimeAgentAttentionDismissed\(\s*agent\s*\)/);
    assert.match(
      shellWorkSrc,
      /data-testid="ovis-clear-all"[\s\S]{0,220}clearAllAttentionItems\(\)[\s\S]{0,120}setOvisOpen\(false\)/,
    );

    assert.match(dropletSrc, /attentionStore\.use\(\(s\)\s*=>\s*s\.dismissSeq\)/);
    assert.match(dropletSrc, /isRuntimeAgentAttentionDismissed\(peekAgent\)/);
    assert.match(dropletSrc, /isRuntimeAgentAttentionDismissed\(agent\)/);

    assert.equal(EMOJI_RE.test(attentionSrc), false, "attentionCenter.ts must contain zero emojis");
    assert.equal(EMOJI_RE.test(dropletSrc), false, "PocketDroplet.tsx must contain zero emojis");
  });
});

// ============================================================================
// 4. V319S-PBT-01 — 3,000-Step Deterministic Mulberry32 Property-Based Suite
// ============================================================================

describe("V319S-PBT-01: 3,000-step deterministic Mulberry32 seeded property-based verification", () => {
  test("PBT-1 (1,000 steps): selectContextualStatusQuota invariants, hiddenAlertSeverity soundness & permutation determinism", () => {
    const rng = mulberry32(0x3195_0001);
    const providerCatalog = [
      { idBase: "claude", providerKey: "claude", source: "claude", brand: "claude" },
      { idBase: "openai", providerKey: "openai", source: "codex", brand: "openai" },
      { idBase: "agy", providerKey: "google", source: "agy", brand: "antigravity" },
      { idBase: "google", providerKey: "google", source: "gemini", brand: "google" },
      { idBase: "copilot", providerKey: "copilot", source: "copilot", brand: "copilot" },
      { idBase: "kimi", providerKey: "kimi", source: "kimi", brand: "kimi" },
      { idBase: "minimax", providerKey: "minimax", source: "minimax", brand: "minimax" },
      { idBase: "deepseek", providerKey: "deepseek", source: "deepseek", brand: "deepseek" },
    ] as const;
    const hostIds = ["host-a", "host-b", "host-c"] as const;
    const statuses: readonly HostSubscriptionAccountStatus[] = [
      "ok",
      "expired",
      "needs_cli_upgrade",
      "no_quota_api",
      "error",
    ];
    const harnesses = [
      "claude",
      "claude-code",
      "codex",
      "antigravity",
      "agy",
      "gemini",
      "omp",
      "copilot",
      "kimi",
      "deepseek",
      "zsh",
      "",
    ] as const;
    const models = [
      undefined,
      "claude-opus-4-6",
      "gpt-5.4",
      "gemini-2.5-pro",
      "antigravity/claude-opus-4-6",
      "deepseek-reasoner",
      "custom/unknown-model",
    ] as const;

    for (let step = 0; step < 1_000; step += 1) {
      const groupCount = pbtInt(rng, 0, providerCatalog.length);
      const chosenProviders = pbtShuffle(rng, providerCatalog).slice(0, groupCount);
      const groups: HostQuotaProviderGroup[] = chosenProviders.map((p, idx) => {
        const hostId = pbtPick(rng, hostIds);
        // Distinct minRemainPct across groups in each step for deterministic tie-free alert sorting
        const remainPct = Math.max(0, Math.min(100, pbtInt(rng, 0, 100) + idx * 0.01));
        const severity: QuotaAlertSeverity | null =
          remainPct <= 0.05 ? "exhausted" : remainPct <= 10 ? "critical" : remainPct <= 20 ? "warn" : null;
        return makeGroup({
          id: p.idBase,
          providerKey: p.providerKey,
          brandProvider: p.brand,
          source: p.source,
          account: `u${idx}***@example.com`,
          hostId,
          hostName: hostId,
          hostNames: [hostId],
          minRemainPct: remainPct,
          alertSeverity: severity,
        });
      });

      const accountCount = pbtInt(rng, 0, 6);
      const accounts: AggregatedSubscriptionAccount[] = [];
      for (let i = 0; i < accountCount; i += 1) {
        const p = pbtPick(rng, providerCatalog);
        const hostId = pbtPick(rng, hostIds);
        const reuseGroupAccount = rng() < 0.4 && groups.length > 0;
        const srcGroup = reuseGroupAccount ? pbtPick(rng, groups) : null;
        accounts.push(
          makeAccount({
            id: `${p.source}:${step}:${i}`,
            provider: srcGroup ? srcGroup.providerKey : p.providerKey,
            source: srcGroup?.source ?? (rng() < 0.2 ? "omp" : p.source),
            providerKey: srcGroup ? srcGroup.providerKey : p.providerKey,
            account: srcGroup?.account ?? `a${i}***@example.com`,
            status: pbtPick(rng, statuses),
            hostId: srcGroup?.hostId ?? hostId,
            hostIds: [srcGroup?.hostId ?? hostId],
            hostNames: [srcGroup?.hostId ?? hostId],
          }),
        );
      }

      const nullFocus = rng() < 0.25;
      const harness = pbtPick(rng, harnesses);
      const isShell = harness === "zsh" || rng() < 0.15;
      const focusedAgent: FocusedQuotaAgentContext | null = nullFocus
        ? null
        : {
            key: `host-a/hc:step-${step}`,
            ...(harness ? { harness } : {}),
            ...(pbtPick(rng, models) ? { model: pbtPick(rng, models) } : {}),
            deviceId: pbtPick(rng, hostIds),
            isShell,
          };

      const sel = selectContextualStatusQuota({ groups, accounts, focusedAgent });

      // Invariant 1: At most ONE primary item (primaryGroup and primaryAccount are mutually exclusive)
      assert.ok(
        !(sel.primaryGroup && sel.primaryAccount),
        `step ${step}: primaryGroup and primaryAccount cannot both be set`,
      );
      if (groups.length > 0 || accounts.length > 0) {
        assert.ok(sel.primaryGroup || sel.primaryAccount, `step ${step}: non-empty inputs must select 1 primary`);
      } else {
        assert.equal(sel.primaryGroup, null);
        assert.equal(sel.primaryAccount, null);
      }

      // Invariant 2: Subscription counts
      const primaryCount = sel.primaryGroup || sel.primaryAccount ? 1 : 0;
      assert.ok(sel.otherCount >= 0, `step ${step}: otherCount must be >= 0`);
      assert.ok(
        sel.totalSubscriptions >= primaryCount + sel.otherCount,
        `step ${step}: totalSubscriptions (${sel.totalSubscriptions}) >= primary (${primaryCount}) + other (${sel.otherCount})`,
      );

      // Invariant 3: Shell / null never reports matchedWindow
      if (!focusedAgent || focusedAgent.isShell) {
        assert.equal(sel.matchedWindow, false, `step ${step}: shell/null must have matchedWindow === false`);
      }

      // Invariant 4: hiddenAlertSeverity never misses an alerting non-primary group
      const expectedHidden = expectedWorstSeverity(groups, sel.primaryGroup?.id ?? null);
      assert.equal(
        sel.hiddenAlertSeverity,
        expectedHidden,
        `step ${step}: hiddenAlertSeverity mismatch (got ${sel.hiddenAlertSeverity}, expected ${expectedHidden})`,
      );

      // Invariant 5: Determinism under identical input & permutation invariance when primary is uniquely determined
      const selRepeat = selectContextualStatusQuota({ groups, accounts, focusedAgent });
      assert.equal(selRepeat.matchedWindow, sel.matchedWindow);
      assert.equal(selRepeat.primaryGroup?.id ?? null, sel.primaryGroup?.id ?? null);
      assert.equal(selRepeat.primaryAccount?.id ?? null, sel.primaryAccount?.id ?? null);
      assert.equal(selRepeat.totalSubscriptions, sel.totalSubscriptions);
      assert.equal(selRepeat.otherCount, sel.otherCount);
      assert.equal(selRepeat.hiddenAlertSeverity, sel.hiddenAlertSeverity);

      const shuffledGroups = pbtShuffle(rng, groups);
      const selShuffled = selectContextualStatusQuota({
        groups: shuffledGroups,
        accounts,
        focusedAgent,
      });
      assert.equal(selShuffled.totalSubscriptions, sel.totalSubscriptions);
      const anyAlerting = groups.some((g) => g.alertSeverity !== null);
      if (sel.matchedWindow && sel.primaryGroup) {
        // Unique provider groups: shuffling must preserve matched primary & hiddenAlertSeverity
        assert.equal(selShuffled.primaryGroup?.id, sel.primaryGroup.id);
        assert.equal(selShuffled.hiddenAlertSeverity, sel.hiddenAlertSeverity);
      } else if (!sel.matchedWindow && anyAlerting) {
        // Unique minRemainPct across alerting groups: fallback primary & hiddenAlertSeverity are permutation-invariant
        assert.equal(selShuffled.primaryGroup?.id, sel.primaryGroup?.id);
        assert.equal(selShuffled.hiddenAlertSeverity, sel.hiddenAlertSeverity);
      }
    }
  });

  test("PBT-2 (1,000 steps): attentionCenter state machine fuzzing under ±365d clock skew — zero resurrection, instant re-alert & bounded maps", () => {
    const rng = mulberry32(0x3195_0002);
    const tracker = createAttentionTracker();
    const keyPool = Array.from({ length: 12 }, (_, i) => `host-a/hc:pbt-${i}`);
    const prompts = ["Prompt Alpha", "Prompt Beta", "Prompt Gamma", "Approve command"] as const;

    const liveAgents = new Map<string, Agent>();
    const oracleDismissed = new Map<string, string>();
    let currentItems: AttentionItem[] = [];

    // Seed initial live agents
    for (let i = 0; i < 4; i += 1) {
      const key = keyPool[i]!;
      liveAgents.set(key, makeAgent({ key, status: "working", statusSince: BASE_NOW_MS }));
    }
    const initRes = reconcileAttentionSnapshot(tracker, [], [...liveAgents.values()], new Set(), false, BASE_NOW_MS);
    currentItems = initRes.items;

    for (let step = 0; step < 1_000; step += 1) {
      const now = BASE_NOW_MS + pbtInt(rng, -365, 365) * DAY_MS + step;

      // Mutate 1..3 agents in the pool
      const mutationCount = pbtInt(rng, 1, 3);
      for (let m = 0; m < mutationCount; m += 1) {
        const key = pbtPick(rng, keyPool);
        const roll = rng();
        if (roll < 0.14) {
          // Exit agent
          liveAgents.delete(key);
          oracleDismissed.delete(key);
        } else if (roll < 0.34) {
          // Blocked permission
          const existing = liveAgents.get(key);
          const keepSame = existing?.status === "blocked" && existing.statusKind === "permission" && rng() < 0.5;
          liveAgents.set(
            key,
            keepSame
              ? existing!
              : makeAgent({
                  key,
                  status: "blocked",
                  statusKind: "permission",
                  statusSince: BASE_NOW_MS + pbtInt(rng, 1, 4),
                  interaction: { kind: "permission", prompt: pbtPick(rng, prompts), choices: [], multiSelect: false },
                }),
          );
        } else if (roll < 0.56) {
          // Blocked question
          const existing = liveAgents.get(key);
          const keepSame = existing?.status === "blocked" && existing.statusKind === "question" && rng() < 0.5;
          liveAgents.set(
            key,
            keepSame
              ? existing!
              : makeAgent({
                  key,
                  status: "blocked",
                  statusKind: "question",
                  statusSince: BASE_NOW_MS + pbtInt(rng, 1, 4),
                  interaction: { kind: "question", prompt: pbtPick(rng, prompts), choices: [], multiSelect: false },
                }),
          );
        } else if (roll < 0.72) {
          // Error state
          const existing = liveAgents.get(key);
          const keepSame = Boolean(existing?.errored) && existing?.status === "idle" && rng() < 0.5;
          liveAgents.set(
            key,
            keepSame
              ? existing!
              : makeAgent({
                  key,
                  status: "idle",
                  errored: true,
                  statusSince: BASE_NOW_MS + pbtInt(rng, 1, 4),
                  statusNote: `Error code ${pbtInt(rng, 1, 3)}`,
                }),
          );
        } else if (roll < 0.88) {
          // Working
          liveAgents.set(key, makeAgent({ key, status: "working", statusSince: now }));
        } else {
          // Done
          liveAgents.set(key, makeAgent({ key, status: "done", statusSince: now }));
        }
      }

      const snapshotAgents = [...liveAgents.values()];
      const focusedKeys = new Set<string>();
      if (snapshotAgents.length > 0 && rng() < 0.3) {
        focusedKeys.add(pbtPick(rng, snapshotAgents).key);
      }
      const windowFocused = rng() < 0.5;

      // Update oracle for agents that left incident state or superseded their dismissed signature
      const shouldReSurface = new Set<string>();
      for (const a of snapshotAgents) {
        const cat = classifyAttentionCategory(a);
        const isInc = cat === "approval" || cat === "question" || cat === "error";
        if (!isInc) {
          oracleDismissed.delete(a.key);
        } else {
          const sig = attentionIncidentSignature(a, cat);
          const prevDismissed = oracleDismissed.get(a.key);
          if (prevDismissed !== undefined && prevDismissed !== sig) {
            oracleDismissed.delete(a.key);
            shouldReSurface.add(a.key);
          } else if (prevDismissed === undefined) {
            shouldReSurface.add(a.key);
          }
        }
      }

      const res = reconcileAttentionSnapshot(
        tracker,
        currentItems,
        snapshotAgents,
        focusedKeys,
        windowFocused,
        now,
      );
      currentItems = res.items;

      // Invariant 1: No dismissed identical signature EVER resurrects
      for (const a of snapshotAgents) {
        const cat = classifyAttentionCategory(a);
        if (cat === "approval" || cat === "question" || cat === "error") {
          const sig = attentionIncidentSignature(a, cat);
          const dismissedSig = oracleDismissed.get(a.key);
          if (dismissedSig === sig) {
            assert.equal(
              isAgentAttentionDismissed(tracker, a),
              true,
              `step ${step}: ${a.key} must stay dismissed`,
            );
            assert.equal(
              currentItems.some((it) => it.agentKey === a.key),
              false,
              `step ${step}: dismissed ${a.key} resurrected in items!`,
            );
            assert.notEqual(
              res.newPeek?.agentKey,
              a.key,
              `step ${step}: dismissed ${a.key} resurrected in newPeek!`,
            );
          } else if (shouldReSurface.has(a.key)) {
            // Invariant 2: Undismissed or signature-changed incident ALWAYS surfaces
            assert.equal(
              isAgentAttentionDismissed(tracker, a),
              false,
              `step ${step}: new/changed incident ${a.key} must not stay dismissed`,
            );
            assert.equal(
              currentItems.some((it) => it.agentKey === a.key),
              true,
              `step ${step}: new/changed incident ${a.key} must surface immediately`,
            );
          }
        }
      }

      // Invariant 3: All exited agents pruned and maps strictly bounded <= MAX_TRACKED_AGENTS
      assert.ok(tracker.dismissedSigByKey.size <= MAX_TRACKED_AGENTS);
      assert.ok(tracker.prevStatus.size <= MAX_TRACKED_AGENTS);
      for (const k of tracker.dismissedSigByKey.keys()) {
        assert.ok(liveAgents.has(k), `step ${step}: exited key ${k} leaked in dismissedSigByKey`);
      }

      // Randomly perform single dismiss or clear-all
      const actionRoll = rng();
      if (actionRoll < 0.25 && currentItems.length > 0) {
        const target = pbtPick(rng, currentItems);
        const targetAgent = liveAgents.get(target.agentKey);
        if (targetAgent) {
          const cat = classifyAttentionCategory(targetAgent);
          if (cat === "approval" || cat === "question" || cat === "error") {
            oracleDismissed.set(targetAgent.key, attentionIncidentSignature(targetAgent, cat));
          }
        }
        currentItems = dismissAttentionInTracker(tracker, currentItems, target.id, snapshotAgents);
      } else if (actionRoll < 0.40) {
        for (const a of snapshotAgents) {
          const cat = classifyAttentionCategory(a);
          if (cat === "approval" || cat === "question" || cat === "error") {
            oracleDismissed.set(a.key, attentionIncidentSignature(a, cat));
          }
        }
        currentItems = clearAllAttentionInTracker(tracker, currentItems, snapshotAgents);
        assert.equal(currentItems.length, 0);
      }
    }
  });

  test("PBT-3 (1,000 steps): parseAgyUsageJson (800 steps) + readAntigravityOAuthInfo (200 steps) fuzzing — zero throws, zero <2000 resetAt, zero leaks", () => {
    const rng = mulberry32(0x3195_0003);
    const secrets = makeSyntheticSecrets();
    const rawEmails = ["alice.fuzz@example.com", "bob.fuzz@corp.example", "carol.fuzz@demo.example"] as const;
    const badTimestamps: readonly unknown[] = [
      "1970-01-01T00:00:00Z",
      "1970-01-01T00:00:00.000Z",
      0,
      -1,
      -999_999,
      "1999-12-31T23:59:59Z",
      946_684_799,
      "not-a-date",
      null,
      undefined,
    ];
    const goodTimestamps: readonly unknown[] = [
      "2026-12-20T00:00:00Z",
      "2027-01-15T12:30:00Z",
      Date.UTC(2026, 11, 25),
      Math.floor(Date.UTC(2026, 11, 28) / 1000),
      MIN_VALID_RESET_MS,
    ];
    const groupNames = ["Gemini Models", "Claude and GPT Models", "Custom Group", "antigravity"] as const;
    const windows = ["5h", "five_hour", "7d", "weekly", "24h", "daily", "30d", "monthly", "custom"] as const;

    // 800 steps fuzzing `parseAgyUsageJson`
    for (let step = 0; step < 800; step += 1) {
      const mode = pbtInt(rng, 0, 5);
      let rawInput: string;
      const email = pbtPick(rng, rawEmails);
      if (mode === 0 || mode === 1) {
        // Structured `command.data.groups[].buckets[]`
        const bucketCount = pbtInt(rng, 1, 5);
        const buckets = Array.from({ length: bucketCount }, () => {
          const useBadTs = rng() < 0.5;
          const frac = rng() < 0.15 ? pbtPick(rng, [-0.5, 1.5, NaN, null]) : Math.round(rng() * 1000) / 1000;
          return {
            window: pbtPick(rng, windows),
            remaining_fraction: frac,
            reset_time: useBadTs ? pbtPick(rng, badTimestamps) : pbtPick(rng, goodTimestamps),
          };
        });
        rawInput = JSON.stringify({
          status: rng() < 0.1 ? "ERROR" : "SUCCESS",
          email: rng() < 0.2 ? secrets.ya29 : email,
          command: {
            data: {
              groups: [{ name: pbtPick(rng, groupNames), buckets }],
            },
          },
        });
      } else if (mode === 2) {
        // TSV `response` fallback
        const lines = Array.from({ length: pbtInt(rng, 1, 4) }, () => {
          const ts = rng() < 0.5 ? "1970-01-01T00:00:00Z" : "2026-12-22T00:00:00Z";
          const pct = `${pbtInt(rng, -20, 120)}%`;
          return `${pbtPick(rng, groupNames)}\t${pbtPick(rng, windows)} remaining\t${pct}\t${ts}`;
        });
        rawInput = JSON.stringify({
          status: "SUCCESS",
          id_token_email: email,
          response: lines.join("\n"),
        });
      } else if (mode === 3) {
        // Root `groups[]` with embedded tokens
        rawInput = JSON.stringify({
          account: secrets.bearer,
          groups: [
            {
              name: pbtPick(rng, groupNames),
              buckets: [
                {
                  window: "5h",
                  used_percent: pbtInt(rng, -50, 200),
                  reset_time: pbtPick(rng, [...badTimestamps, ...goodTimestamps]),
                },
              ],
            },
          ],
        });
      } else if (mode === 4) {
        // Malformed / truncated / garbage strings containing raw secrets & emails
        rawInput = pbtPick(rng, [
          "",
          "{",
          `{"email":"${email}","token":"${secrets.ya29}"`,
          "null",
          "[]",
          `"${secrets.jwt}"`,
          `{broken ${secrets.skKey} ${email}`,
        ]);
      } else {
        // Empty valid JSON object
        rawInput = JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } });
      }

      const bars = parseAgyUsageJson(rawInput);
      assert.ok(Array.isArray(bars), `step ${step}: must return array`);
      for (const bar of bars) {
        assert.equal(bar.source, "agy");
        assert.ok(Number.isFinite(bar.usedPct), `step ${step}: usedPct must be finite`);
        assert.ok(bar.usedPct >= 0 && bar.usedPct <= 100, `step ${step}: usedPct ${bar.usedPct} out of [0,100]`);
        if (bar.resetAt !== undefined) {
          assert.ok(
            bar.resetAt >= MIN_VALID_RESET_MS,
            `step ${step}: resetAt ${bar.resetAt} must be >= 2000-01-01 (never 1970!)`,
          );
        }
      }
      const dumped = JSON.stringify(bars);
      for (const e of rawEmails) {
        assert.equal(dumped.includes(e), false, `step ${step}: raw email ${e} leaked`);
      }
      for (const s of [secrets.ya29, secrets.bearer, secrets.skKey, secrets.gho, secrets.jwt]) {
        assert.equal(dumped.includes(s), false, `step ${step}: secret leaked`);
      }
    }

    // 200 steps fuzzing `readAntigravityOAuthInfo` on temp home dir
    const fuzzHome = makeTempDir("hp-v319s-pbt-agy-");
    try {
      const p1 = path.join(fuzzHome, ".gemini", "antigravity", "antigravity-oauth-token");
      const p2 = path.join(fuzzHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      const p3 = path.join(fuzzHome, ".pi", "agent", "auth.json");
      mkdirSync(path.dirname(p1), { recursive: true });
      mkdirSync(path.dirname(p2), { recursive: true });
      mkdirSync(path.dirname(p3), { recursive: true });

      for (let step = 0; step < 200; step += 1) {
        const email = pbtPick(rng, rawEmails);
        const jwtWithEmail = makeFakeJwt({ email, sub: `u-${step}` });
        const variant = pbtInt(rng, 0, 5);
        rmSync(p1, { force: true });
        rmSync(p2, { force: true });
        rmSync(p3, { force: true });

        if (variant === 0) {
          writeFileSync(
            p1,
            JSON.stringify({ id_token_email: email, token: { access_token: secrets.ya29, id_token: jwtWithEmail } }),
            "utf8",
          );
        } else if (variant === 1) {
          writeFileSync(p1, `${secrets.ya29}\n${email}\n`, "utf8");
        } else if (variant === 2) {
          writeFileSync(p2, JSON.stringify({ account: secrets.skKey, plan: secrets.bearer, id_token: jwtWithEmail }), "utf8");
        } else if (variant === 3) {
          writeFileSync(
            p3,
            JSON.stringify({
              "google-antigravity": {
                type: rng() < 0.7 ? "oauth" : "api_key",
                email,
                access: secrets.ya29,
              },
            }),
            "utf8",
          );
        } else if (variant === 4) {
          writeFileSync(p1, `{corrupt ${secrets.bearer} ${email}`, "utf8");
        }
        // variant === 5 leaves all absent

        const info = readAntigravityOAuthInfo(fuzzHome);
        assert.equal(typeof info.hasOAuth, "boolean");
        if (info.hasOAuth) {
          assert.ok(typeof info.plan === "string" && info.plan.length > 0);
        }
        const dumped = JSON.stringify(info);
        for (const e of rawEmails) {
          assert.equal(dumped.includes(e), false, `oauth fuzz step ${step}: raw email ${e} leaked`);
        }
        for (const s of [secrets.ya29, secrets.bearer, secrets.skKey, secrets.gho, secrets.jwt, jwtWithEmail]) {
          assert.equal(dumped.includes(s), false, `oauth fuzz step ${step}: secret leaked`);
        }
      }
    } finally {
      rmSync(fuzzHome, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 5. V319S-CHROME-01 — Real Headless Chrome E2E Verification (`?mock=1`)
// ============================================================================

describe("V319S-CHROME-01: real Headless Chrome E2E — contextual quota chip, attention non-resurrection & 5-width sidebar space geometry", () => {
  test("verifies contextual single-chip switching, popover overview, 全部已读 non-resurrection, and .v3-space geometry across 200-320px sidebar widths", async (t) => {
    const chromeBin = findSystemChrome();
    if (!chromeBin) {
      t.skip("No system Chrome/Chromium binary found on this runner");
      return;
    }
    if (!existsSync(path.join(DESKTOP_DIST_DIR, "index.html"))) {
      t.skip("apps/desktop/dist/index.html is not built on this runner");
      return;
    }

    const profileDir = makeTempDir("hp-v319s-chrome-");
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

    const closeChrome = async () => {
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
          inner: window.innerWidth + 'x' + window.innerHeight,
          chips: [...document.querySelectorAll('[data-testid="status-quota-chip"]')].map(e => ({
            provider: e.getAttribute('data-provider'),
            text: (e.textContent || '').trim(),
          })),
          overflow: (document.querySelector('[data-testid="status-quota-overflow"]')?.textContent || '').trim(),
          bellText: (document.querySelector('.v3-ovis-anchor > button.v3-status-btn')?.textContent || '').trim(),
          bellNeed: Boolean(document.querySelector('.v3-ovis-anchor > button.v3-status-btn.v3-status-need')),
          agents: [...document.querySelectorAll('.v3-agent .v3-agent-title')].map(e => (e.textContent || '').trim()),
          spaces: document.querySelectorAll('.v3-space').length,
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

      const clickPoint = async (x: number, y: number) => {
        await cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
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
        await clickPoint(pt.x, pt.y);
      };

      const clickSidebarAgentByTitle = async (titleSubstring: string) => {
        const pt = await evalVal<{ x: number; y: number } | null>(`(() => {
          const rows = [...document.querySelectorAll('.v3-agent')];
          const hit = rows.find(row => (row.textContent || '').includes(${JSON.stringify(titleSubstring)}));
          if (!hit) return null;
          hit.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          const r = hit.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return null;
          return { x: r.left + Math.min(r.width / 2, 60), y: r.top + r.height / 2 };
        })()`);
        assert.ok(pt, `Expected visible sidebar .v3-agent containing "${titleSubstring}"`);
        await clickPoint(pt.x, pt.y);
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
            sessionStorage.clear();
            if (!localStorage.getItem("herdr-pocket-client-session-v1")) {
              localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
                server: "demo://local",
                token: "demo-token",
                deviceId: "dev-viewer",
                deviceName: "ChromeV319Stable",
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

      // Wait for shell, sidebar spaces, agents, and contextual quota strip to mount
      await waitForExpr(
        `document.querySelectorAll('.v3-space').length >= 3 &&
         document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-chip"]').length === 1 &&
         document.querySelectorAll('[data-testid="status-quota-strip"] [data-testid="status-quota-overflow"]').length === 1`,
        10_000,
        "initial shell + single contextual quota chip + overflow pill",
      );
      await settleLayout();

      // ------------------------------------------------------------------
      // Part A: Contextual Smart Quota Bar + Dynamic Switching + Popover
      // ------------------------------------------------------------------
      const initialStrip = await evalVal<{
        chipCount: number;
        overflowCount: number;
        scrollWidth: number;
        clientWidth: number;
      }>(`(() => {
        const strip = document.querySelector('[data-testid="status-quota-strip"]');
        return {
          chipCount: strip ? strip.querySelectorAll('[data-testid="status-quota-chip"]').length : 0,
          overflowCount: strip ? strip.querySelectorAll('[data-testid="status-quota-overflow"]').length : 0,
          scrollWidth: strip ? strip.scrollWidth : 0,
          clientWidth: strip ? strip.clientWidth : 0,
        };
      })()`);
      assert.equal(initialStrip.chipCount, 1, "must render EXACTLY 1 contextual quota chip");
      assert.equal(initialStrip.overflowCount, 1, "must render EXACTLY 1 expand/overflow pill");
      assert.ok(
        initialStrip.scrollWidth <= initialStrip.clientWidth + 1,
        `quota strip 0 horizontal overflow (${initialStrip.scrollWidth} <= ${initialStrip.clientWidth + 1})`,
      );

      // Switch to Claude agent (`重构登录回调与权限校验`) -> chip must switch to `claude`
      await clickSidebarAgentByTitle("重构登录回调与权限校验");
      await waitForExpr(
        `document.querySelector('[data-testid="status-quota-chip"]')?.getAttribute('data-provider') === 'claude'`,
        5_000,
        "contextual chip switches to claude",
      );
      const claudeChip = await evalVal<{ count: number; provider: string | null; contextual: string | null; text: string }>(`(() => {
        const chips = document.querySelectorAll('[data-testid="status-quota-chip"]');
        const el = chips[0];
        return {
          count: chips.length,
          provider: el?.getAttribute('data-provider') ?? null,
          contextual: el?.getAttribute('data-contextual') ?? null,
          text: (el?.textContent || '').trim(),
        };
      })()`);
      assert.equal(claudeChip.count, 1);
      assert.equal(claudeChip.provider, "claude");
      assert.equal(claudeChip.contextual, "true");

      // Switch to Codex agent (`补充集成测试与 CI 检查`) -> chip must dynamically switch to `openai`
      await clickSidebarAgentByTitle("补充集成测试与 CI 检查");
      await waitForExpr(
        `document.querySelector('[data-testid="status-quota-chip"]')?.getAttribute('data-provider') === 'openai'`,
        5_000,
        "contextual chip switches to openai/codex",
      );
      const codexChip = await evalVal<{ count: number; provider: string | null; contextual: string | null; text: string }>(`(() => {
        const chips = document.querySelectorAll('[data-testid="status-quota-chip"]');
        const el = chips[0];
        return {
          count: chips.length,
          provider: el?.getAttribute('data-provider') ?? null,
          contextual: el?.getAttribute('data-contextual') ?? null,
          text: (el?.textContent || '').trim(),
        };
      })()`);
      assert.equal(codexChip.count, 1);
      assert.equal(codexChip.provider, "openai");
      assert.equal(codexChip.contextual, "true");
      assert.match(codexChip.text, /Codex/);

      // Switch to Antigravity agent (`动态思考等级与模型变体`) -> chip must dynamically switch to `agy`
      await clickSidebarAgentByTitle("动态思考等级与模型变体");
      await waitForExpr(
        `document.querySelector('[data-testid="status-quota-chip"]')?.getAttribute('data-provider') === 'agy'`,
        5_000,
        "contextual chip switches to agy",
      );
      const agyChip = await evalVal<{ count: number; provider: string | null; contextual: string | null; text: string }>(`(() => {
        const chips = document.querySelectorAll('[data-testid="status-quota-chip"]');
        const el = chips[0];
        return {
          count: chips.length,
          provider: el?.getAttribute('data-provider') ?? null,
          contextual: el?.getAttribute('data-contextual') ?? null,
          text: (el?.textContent || '').trim(),
        };
      })()`);
      assert.equal(agyChip.count, 1);
      assert.equal(agyChip.provider, "agy");
      assert.equal(agyChip.contextual, "true");
      assert.match(agyChip.text, /AGY/);

      // Click expand pill `[data-testid="status-quota-overflow"]` -> verify `<QuotaOverviewPopover>`
      await clickSelector('[data-testid="status-quota-overflow"]');
      await waitForExpr(
        `Boolean(document.querySelector('[data-testid="quota-overview-popover"]'))`,
        4_000,
        "quota overview popover opens",
      );
      await settleLayout();

      const popoverState = await evalVal<{
        cardCount: number;
        providers: string[];
        firstProvider: string | null;
        firstContextual: string | null;
        currentBadgeText: string;
        scrollWidth: number;
        clientWidth: number;
        rect: { left: number; top: number; right: number; bottom: number };
      }>(`(() => {
        const pop = document.querySelector('[data-testid="quota-overview-popover"]');
        const cards = [...pop.querySelectorAll('[data-testid="qov-provider-card"]')];
        const first = cards[0];
        const badge = first?.querySelector('.qov-current-badge');
        const r = pop.getBoundingClientRect();
        return {
          cardCount: cards.length,
          providers: cards.map(c => c.getAttribute('data-provider') || ''),
          firstProvider: first?.getAttribute('data-provider') ?? null,
          firstContextual: first?.getAttribute('data-contextual') ?? null,
          currentBadgeText: (badge?.textContent || '').trim(),
          scrollWidth: pop.scrollWidth,
          clientWidth: pop.clientWidth,
          rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom },
        };
      })()`);
      assert.ok(
        popoverState.cardCount >= 4,
        `popover must show all online-host live providers (>= 4), got ${popoverState.cardCount}: ${popoverState.providers.join(",")}`,
      );
      assert.equal(popoverState.firstProvider, "agy", "active window provider must be pinned first");
      assert.equal(popoverState.firstContextual, "true");
      assert.equal(popoverState.currentBadgeText, "当前窗口");
      assert.ok(
        popoverState.scrollWidth <= popoverState.clientWidth + 2,
        `popover 0 horizontal overflow (${popoverState.scrollWidth} <= ${popoverState.clientWidth + 2})`,
      );
      assert.ok(popoverState.rect.left >= 8 && popoverState.rect.right <= 1440 - 8);
      assert.ok(popoverState.rect.top >= 8 && popoverState.rect.bottom <= 900 - 8);

      await clickSelector('[data-testid="quota-overview-popover"] [aria-label="关闭额度总览"]');
      await waitForExpr(
        `!document.querySelector('[data-testid="quota-overview-popover"]')`,
        3_000,
        "quota overview popover closes cleanly",
      );

      // ------------------------------------------------------------------
      // Part A2: ChatUI `.composer-foot` zero duplicate quota pill, zero
      // overflow & 0px control overlap (normal width + 2-split narrow width)
      // + `.composer-hud-pill` opens `.usage-card`
      // ------------------------------------------------------------------
      const assertComposerFootClean = async (paneLabel: string, expectSplit: boolean) => {
        // Scope strictly to active tab layer (`.v3-tab-layer:not(.is-hidden)`) since inactive tabs use `visibility: hidden`
        await evalVal(`(() => {
          const layer = document.querySelector('.v3-tab-layer:not(.is-hidden)');
          if (!layer) return;
          const activePane = layer.querySelector('.v3-pane.is-focused') || layer.querySelector('.v3-pane');
          if (!activePane) return;
          const existingFoot = activePane.querySelector('.composer-foot');
          if (existingFoot && existingFoot.getBoundingClientRect().width > 0) return;
          const btn = activePane.querySelector('[aria-label="切换到对话视图"], [aria-label="对话模式"]');
          if (btn instanceof HTMLElement) btn.click();
        })()`);
        await waitForExpr(
          `(() => {
            const layer = document.querySelector('.v3-tab-layer:not(.is-hidden)');
            if (!layer) return false;
            const activePane = layer.querySelector('.v3-pane.is-focused') || layer.querySelector('.v3-pane');
            const foot = activePane?.querySelector('.composer-foot');
            return Boolean(foot && foot.getBoundingClientRect().width > 0);
          })()`,
          5_000,
          `${paneLabel}: visible .composer-foot in active tab layer`,
        );
        await settleLayout();

        const snap = await evalVal<{
          duplicateQuotaPillCount: number;
          visiblePaneCount: number;
          footScrollW: number;
          footClientW: number;
          controls: Array<{ name: string; left: number; top: number; right: number; bottom: number }>;
          overlaps: string[];
          hasHudPill: boolean;
        }>(`(() => {
          const dupCount = document.querySelectorAll('[data-testid="composer-quota-pill"]').length;
          const layer = document.querySelector('.v3-tab-layer:not(.is-hidden)');
          const visiblePanes = layer
            ? [...layer.querySelectorAll('.v3-pane')].filter(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })
            : [];
          const activePane = layer?.querySelector('.v3-pane.is-focused') || visiblePanes[0] || null;
          const foot = activePane?.querySelector('.composer-foot') || null;
          if (!foot) {
            return {
              duplicateQuotaPillCount: dupCount,
              visiblePaneCount: visiblePanes.length,
              footScrollW: 0,
              footClientW: 0,
              controls: [],
              overlaps: ['no visible .composer-foot in active pane'],
              hasHudPill: false,
            };
          }
          const defs = [
            ['model', '.composer-model-btn:not(.composer-effort-btn)'],
            ['effort', '.composer-effort-btn'],
            ['hud', '.composer-hud-pill'],
            ['action', '.composer-send, .composer-stop-btn'],
          ];
          const controls = [];
          for (const [name, sel] of defs) {
            const el = foot.querySelector(sel);
            if (!el) continue;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            controls.push({ name, left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          }
          const overlaps = [];
          for (let i = 0; i < controls.length; i += 1) {
            for (let j = i + 1; j < controls.length; j += 1) {
              const a = controls[i];
              const b = controls[j];
              const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
              const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
              if (ox > 0.5 && oy > 0.5) {
                overlaps.push(a.name + ' overlaps ' + b.name + ' by ' + ox.toFixed(1) + 'x' + oy.toFixed(1) + 'px');
              }
            }
          }
          return {
            duplicateQuotaPillCount: dupCount,
            visiblePaneCount: visiblePanes.length,
            footScrollW: foot.scrollWidth,
            footClientW: foot.clientWidth,
            controls,
            overlaps,
            hasHudPill: Boolean(foot.querySelector('.composer-hud-pill')),
          };
        })()`);

        assert.equal(
          snap.duplicateQuotaPillCount,
          0,
          `${paneLabel}: [data-testid="composer-quota-pill"] must be 0`,
        );
        if (expectSplit) {
          assert.ok(
            snap.visiblePaneCount >= 2,
            `${paneLabel}: expected 2-split narrow layout (>= 2 visible panes), got ${snap.visiblePaneCount}`,
          );
        }
        assert.ok(
          snap.footScrollW <= snap.footClientW + 2,
          `${paneLabel}: .composer-foot 0 horizontal overflow (${snap.footScrollW} <= ${snap.footClientW + 2})`,
        );
        assert.ok(
          snap.controls.length >= 2,
          `${paneLabel}: expected visible core composer-foot controls, got ${JSON.stringify(snap.controls)}`,
        );
        assert.deepEqual(
          snap.overlaps,
          [],
          `${paneLabel}: 0px physical overlap among .composer-foot controls`,
        );
        assert.equal(snap.hasHudPill, true, `${paneLabel}: .composer-hud-pill must be visible`);

        // Clicking `.composer-hud-pill` must still open `.usage-card`
        await evalVal(`(() => {
          const layer = document.querySelector('.v3-tab-layer:not(.is-hidden)');
          const activePane = layer?.querySelector('.v3-pane.is-focused') || layer?.querySelector('.v3-pane');
          const btn = activePane?.querySelector('.composer-hud-pill');
          if (btn instanceof HTMLElement) btn.click();
        })()`);
        await waitForExpr(
          `[...document.querySelectorAll('.usage-card')].some(el => {
            const st = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return st.visibility !== 'hidden' && st.display !== 'none' && r.width > 0 && r.height > 0;
          })`,
          4_000,
          `${paneLabel}: clicking .composer-hud-pill opens .usage-card`,
        );
        // Close `.usage-card` cleanly via toggle on `.composer-hud-pill`
        await evalVal(`(() => {
          const layer = document.querySelector('.v3-tab-layer:not(.is-hidden)');
          const activePane = layer?.querySelector('.v3-pane.is-focused') || layer?.querySelector('.v3-pane');
          const btn = activePane?.querySelector('.composer-hud-pill');
          if (btn instanceof HTMLElement) btn.click();
        })()`);
        await waitForExpr(
          `![...document.querySelectorAll('.usage-card')].some(el => {
            const st = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return st.visibility !== 'hidden' && st.display !== 'none' && r.width > 0 && r.height > 0;
          })`,
          3_000,
          `${paneLabel}: .usage-card closes cleanly`,
        );
        return snap.controls.length;
      };

      // 1. Normal-width ChatUI pane (Codex single-pane tab `tb2`)
      await clickSidebarAgentByTitle("补充集成测试与 CI 检查");
      await waitForExpr(
        `document.querySelector('[data-testid="status-quota-chip"]')?.getAttribute('data-provider') === 'openai'`,
        4_000,
        "switch to Codex single-pane ChatUI",
      );
      const normalComposerControls = await assertComposerFootClean("normal-width ChatUI", false);

      // 2. 2-split narrow-width ChatUI pane (Claude + Terminal split tab `tb1`)
      await clickSidebarAgentByTitle("重构登录回调与权限校验");
      await waitForExpr(
        `document.querySelector('[data-testid="status-quota-chip"]')?.getAttribute('data-provider') === 'claude'`,
        4_000,
        "switch to Claude 2-split narrow ChatUI",
      );
      const splitComposerControls = await assertComposerFootClean("2-split narrow ChatUI", true);

      // ------------------------------------------------------------------
      // Part B: Attention Queue 「全部已读」 Non-Resurrection
      // ------------------------------------------------------------------
      await waitForExpr(
        `Boolean(document.querySelector('.v3-ovis-anchor > button.v3-status-btn.v3-status-need'))`,
        5_000,
        "initial seeded blocked agent surfaces in bottom-left attention bell",
      );

      await clickSelector(".v3-ovis-anchor > button.v3-status-btn");
      await waitForExpr(
        `Boolean(document.querySelector('[data-testid="ovis-clear-all"]'))`,
        4_000,
        "ovis attention popover opens with 全部已读 button",
      );
      await settleLayout();

      await clickSelector('[data-testid="ovis-clear-all"]');
      await waitForExpr(
        `!document.querySelector('.v3-ovis-popover')`,
        3_000,
        "ovis popover closes automatically after 全部已读",
      );

      const assertBellClean = async (phaseLabel: string) => {
        const bell = await evalVal<{
          text: string;
          hasNeedClass: boolean;
          popoverOpen: boolean;
        }>(`(() => {
          const btn = document.querySelector('.v3-ovis-anchor > button.v3-status-btn');
          return {
            text: (btn?.querySelector('.truncate')?.textContent || btn?.textContent || '').trim(),
            hasNeedClass: Boolean(btn?.classList.contains('v3-status-need')),
            popoverOpen: Boolean(document.querySelector('.v3-ovis-popover')),
          };
        })()`);
        assert.equal(bell.popoverOpen, false, `${phaseLabel}: popover must remain closed`);
        assert.equal(bell.hasNeedClass, false, `${phaseLabel}: bell must NOT have .v3-status-need`);
        assert.equal(bell.text, "提醒", `${phaseLabel}: bell must read "提醒", got "${bell.text}"`);
      };

      await assertBellClean("immediately after 全部已读");

      // Wait ~1.5s across multiple animation/poll ticks and trigger store subscriptions by switching agents
      await new Promise((r) => setTimeout(r, 750));
      await clickSidebarAgentByTitle("重构登录回调与权限校验");
      await settleLayout();
      await new Promise((r) => setTimeout(r, 800));
      await clickSidebarAgentByTitle("补充集成测试与 CI 检查");
      await settleLayout();

      await assertBellClean("after 1.55s + agent switches (0 resurrection)");

      // ------------------------------------------------------------------
      // Part C: Sidebar Space Row Geometry across 5 Widths (200..320px)
      // ------------------------------------------------------------------
      const sidebarWidths = [200, 220, 256, 268, 320] as const;
      const widthDiagnostics: string[] = [];

      for (const w of sidebarWidths) {
        await evalVal(`(() => {
          const sb = document.querySelector('.v3-sidebar');
          const v3 = document.querySelector('.v3');
          if (sb) {
            sb.style.setProperty('--v3-sidebar-w', '${w}px');
            sb.style.width = '${w}px';
          }
          if (v3) {
            v3.style.setProperty('--v3-sidebar-effective', '${w}px');
          }
        })()`);
        await settleLayout();

        // Move pointer away from sidebar first so idle measurements are clean
        await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 900, y: 400 });
        await settleLayout();

        const geom = await evalVal<{
          sidebarW: number;
          rows: Array<{
            label: string;
            scrollWidth: number;
            clientWidth: number;
            rowRight: number;
            labelWidth: number;
            indicatorRight: number | null;
            indicatorClass: string | null;
            closeBtnPosition: string | null;
            hoverCenterX: number;
            hoverCenterY: number;
          }>;
        }>(`(() => {
          const sb = document.querySelector('.v3-sidebar');
          const sbW = sb ? Math.round(sb.getBoundingClientRect().width) : 0;
          const rows = [...document.querySelectorAll('.v3-space')]
            .filter(el => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            })
            .map(row => {
              const rowRect = row.getBoundingClientRect();
              const labelEl = row.querySelector(':scope > .v3-row-label');
              const labelRect = labelEl ? labelEl.getBoundingClientRect() : null;
              const indicators = [
                ...row.querySelectorAll('.v3-ring, .v3-spinner, .v3-dot, .v3-space-need-badge'),
              ].filter(ind => {
                const st = getComputedStyle(ind);
                const r = ind.getBoundingClientRect();
                return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
              });
              let rightmost = null;
              for (const ind of indicators) {
                const r = ind.getBoundingClientRect();
                if (!rightmost || r.right > rightmost.right) {
                  rightmost = { right: r.right, cls: ind.className };
                }
              }
              const closeBtn = row.querySelector('.v3-space-close-btn');
              return {
                label: (labelEl?.textContent || '').trim(),
                scrollWidth: row.scrollWidth,
                clientWidth: row.clientWidth,
                rowRight: rowRect.right,
                labelWidth: labelRect ? labelRect.width : 0,
                indicatorRight: rightmost ? rightmost.right : null,
                indicatorClass: rightmost ? rightmost.cls : null,
                closeBtnPosition: closeBtn ? getComputedStyle(closeBtn).position : null,
                hoverCenterX: rowRect.left + rowRect.width * 0.45,
                hoverCenterY: rowRect.top + rowRect.height / 2,
              };
            });
          return { sidebarW: sbW, rows };
        })()`);

        assert.equal(geom.sidebarW, w, `sidebar width must be ${w}px, got ${geom.sidebarW}px`);
        assert.ok(geom.rows.length >= 3, `expected >= 3 visible .v3-space rows at ${w}px`);

        let minLabelW = Infinity;
        for (const r of geom.rows) {
          assert.ok(
            r.scrollWidth <= r.clientWidth + 1,
            `width ${w}px row "${r.label}": 0 horizontal overflow (${r.scrollWidth} <= ${r.clientWidth + 1})`,
          );
          assert.ok(
            r.labelWidth >= 44,
            `width ${w}px row "${r.label}": .v3-row-label width >= 44px (got ${r.labelWidth.toFixed(1)}px)`,
          );
          if (r.labelWidth < minLabelW) minLabelW = r.labelWidth;
          assert.ok(
            r.indicatorRight !== null,
            `width ${w}px row "${r.label}": expected a visible status indicator`,
          );
          assert.ok(
            r.indicatorRight! <= r.rowRight - 2,
            `width ${w}px row "${r.label}": indicator (${r.indicatorClass}) right=${r.indicatorRight!.toFixed(1)} must be <= rowRight-2 (${(r.rowRight - 2).toFixed(1)})`,
          );
          if (r.closeBtnPosition !== null) {
            assert.equal(
              r.closeBtnPosition,
              "absolute",
              `width ${w}px row "${r.label}": .v3-space-close-btn must be position: absolute`,
            );
          }
        }

        // Hover dense first row (e.g. `backend` with pages pill + count + blocked badge) and verify 0px label shift
        const targetRow = geom.rows[0]!;
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x: targetRow.hoverCenterX,
          y: targetRow.hoverCenterY,
        });
        await settleLayout();

        const hoverLabelW = await evalVal<number>(`(() => {
          const rows = [...document.querySelectorAll('.v3-space')].filter(el => el.getBoundingClientRect().width > 0);
          const first = rows[0];
          const labelEl = first?.querySelector(':scope > .v3-row-label');
          return labelEl ? labelEl.getBoundingClientRect().width : -1;
        })()`);
        assert.ok(
          Math.abs(hoverLabelW - targetRow.labelWidth) <= 0.5,
          `width ${w}px hover must NOT shift .v3-row-label width (idle=${targetRow.labelWidth.toFixed(2)}, hover=${hoverLabelW.toFixed(2)})`,
        );

        widthDiagnostics.push(`${w}px(rows=${geom.rows.length},minLabel=${minLabelW.toFixed(1)}px)`);
      }

      t.diagnostic(
        `V319S Chrome E2E: chips(claude->openai->agy, popoverCards=${popoverState.cardCount}) | ` +
          `composerFoot(normal=${normalComposerControls}ctrls, split=${splitComposerControls}ctrls, dupQuotaPill=0, usageCard=ok) | ` +
          `ovisClearAll(0 resurrection @ 1.55s) | sidebar[${widthDiagnostics.join(", ")}]`,
      );

      assert.deepEqual(pageErrors, [], `Uncaught page errors detected: ${pageErrors.join("\n")}`);
      assert.deepEqual(consoleErrors, [], `Console errors detected: ${consoleErrors.join("\n")}`);
    } finally {
      await closeChrome();
    }
  });
});
