/**
 * Regression & Real Headless Chromium E2E Acceptance Suite for v0.3.46-beta.34:
 * - 3-Tab `订阅与额度` architecture (`用量总览` / `账号与订阅` / `模型动态`)
 * - Shift-Left truthful account health (`classifyAccountHealthState`) & pool summaries
 *   (0% active accounts NEVER render green dot or "均正常")
 * - Zero blank grid voids (align-items: stretch + trailing odd full-span + same-family coalescing)
 * - Non-truncating standby remaining % pill (`剩 100%`) at 960x720 & 1440x900
 * - Upgraded inline `AccountRegistrationModal` with crisp `<ModelBrandIcon />` SVGs and
 *   WCAG AA+ Light-mode dark backing for OpenRouter
 * - Zero clipping, zero `elementFromPoint` occlusion, zero native controls, zero Emoji
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import type { HostQuotaProviderGroup, RegisteredAccountView } from "@herdr-pocket/protocol";
import {
  classifyAccountHealthState,
} from "../src/lib/accountRecoveryClient.ts";
import {
  resolveProviderPoolHealth,
} from "../src/lib/quotaPoolHelpers.ts";
import {
  formatAccountPoolSummary,
  groupQuotaCardsByProviderFamily,
} from "../src/components/quotas/quotaPaneHelpers.ts";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const NOW_MS = Date.UTC(2027, 0, 2, 12, 0, 0);
const HOUR_MS = 3_600_000;

function makeAcct(overrides: Partial<RegisteredAccountView> & { id: string }): RegisteredAccountView {
  return {
    provider: "codex",
    accountKey: `acct:${overrides.id}`,
    label: `acct-${overrides.id}`,
    isActive: false,
    switchable: true,
    status: "ok",
    lastSeenAt: NOW_MS - 10_000,
    hostId: "host-home",
    hostName: "家里的 Mac",
    ...overrides,
  };
}

function parseRgb(raw: string): [number, number, number] | null {
  const m = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/.exec(raw);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

describe("b34 Unit: Shift-Left Truthful Health, Pool Summary & Provider-Family Coalescing", () => {
  test("classifyAccountHealthState decouples active role from live health (0% active is exhausted, never healthy)", () => {
    assert.equal(
      classifyAccountHealthState(makeAcct({ id: "a1", isActive: true, primaryRemainPct: 0, status: "ok" }), NOW_MS),
      "exhausted",
    );
    assert.equal(
      classifyAccountHealthState(
        makeAcct({ id: "a2", isActive: true, primaryRemainPct: 0, status: "cooldown", primaryResetAt: NOW_MS + HOUR_MS }),
        NOW_MS,
      ),
      "exhausted",
    );
    assert.equal(
      classifyAccountHealthState(
        makeAcct({ id: "s1", isActive: false, primaryRemainPct: 0, status: "cooldown", primaryResetAt: NOW_MS + HOUR_MS }),
        NOW_MS,
      ),
      "cooldown",
    );
    assert.equal(
      classifyAccountHealthState(makeAcct({ id: "a3", isActive: true, primaryRemainPct: 12, status: "ok" }), NOW_MS, 20),
      "low",
    );
    assert.equal(
      classifyAccountHealthState(makeAcct({ id: "a4", isActive: true, primaryRemainPct: 86, status: "ok" }), NOW_MS, 20),
      "healthy",
    );
    assert.equal(
      classifyAccountHealthState(makeAcct({ id: "a5", isActive: true, status: "expired", primaryRemainPct: 50 }), NOW_MS),
      "expired",
    );
    assert.equal(
      classifyAccountHealthState(makeAcct({ id: "a6", isActive: false, status: "signed_out" }), NOW_MS),
      "signed_out",
    );
  });

  test("resolveProviderPoolHealth & formatAccountPoolSummary report truthful exhausted/mixed states and never claim '均正常' at 0%", () => {
    const bothExhausted: RegisteredAccountView[] = [
      makeAcct({ id: "c-home", isActive: true, status: "ok", primaryRemainPct: 0, hostId: "host-home", hostName: "家里的 Mac" }),
      makeAcct({ id: "c-mbp", isActive: true, status: "cooldown", primaryRemainPct: 0, primaryResetAt: NOW_MS + 2 * HOUR_MS, hostId: "host-mbp", hostName: "MacBook" }),
    ];
    const exhaustedHealth = resolveProviderPoolHealth(bothExhausted, { provider: "codex", nowMs: NOW_MS });
    assert.equal(exhaustedHealth.availableCount, 0);
    assert.equal(exhaustedHealth.exhaustedCount, 2);
    const exhaustedSummary = formatAccountPoolSummary({ accountCount: 2, hostCount: 2, poolHealth: exhaustedHealth });
    assert.equal(exhaustedSummary, "本机账号池（2 台设备 · 均已用完）");
    assert.equal(exhaustedSummary.includes("均正常"), false);

    const mixed: RegisteredAccountView[] = [
      makeAcct({ id: "c-act", isActive: true, primaryRemainPct: 0 }),
      makeAcct({ id: "c-bk", isActive: false, primaryRemainPct: 100 }),
    ];
    const mixedHealth = resolveProviderPoolHealth(mixed, { provider: "codex", nowMs: NOW_MS });
    assert.equal(mixedHealth.availableCount, 1);
    assert.equal(mixedHealth.exhaustedCount, 1);
    assert.equal(mixedHealth.bestStandby?.id, "c-bk");
    assert.equal(
      formatAccountPoolSummary({ accountCount: 2, hostCount: 1, poolHealth: mixedHealth }),
      "本机账号池（2 个账号 · 1 可用 · 1 已用完）",
    );

    const healthy: RegisteredAccountView[] = [
      makeAcct({ id: "c-h1", isActive: true, primaryRemainPct: 80 }),
      makeAcct({ id: "c-h2", isActive: false, primaryRemainPct: 95 }),
    ];
    const healthySummary = formatAccountPoolSummary({
      accountCount: 2,
      hostCount: 1,
      poolHealth: resolveProviderPoolHealth(healthy, { provider: "codex", nowMs: NOW_MS }),
    });
    assert.equal(healthySummary, "本机账号池（2 个账号 · 均正常）");
  });

  test("groupQuotaCardsByProviderFamily coalesces fragmented Antigravity cards across hosts into one card", () => {
    const groups: HostQuotaProviderGroup[] = [
      {
        id: "agy:home",
        providerKey: "agy",
        brandProvider: "google",
        title: "Antigravity",
        source: "agy",
        hostId: "host-home",
        hostName: "家里的 Mac",
        hostIds: ["host-home"],
        hostNames: ["家里的 Mac"],
        minRemainPct: 100,
        tone: "ok",
        alertSeverity: null,
        bars: [{ label: "5h · Gemini", usedPct: 0, remainPct: 100, remainText: "100%", tone: "ok" }],
      },
      {
        id: "agy:mbp",
        providerKey: "google-antigravity",
        brandProvider: "google",
        title: "Antigravity",
        source: "agy",
        account: "lu***@pocket.example.com",
        hostId: "host-mbp",
        hostName: "MacBook",
        hostIds: ["host-mbp"],
        hostNames: ["MacBook"],
        minRemainPct: 0,
        tone: "bad",
        alertSeverity: "exhausted",
        bars: [{ label: "5h · Gemini", usedPct: 100, remainPct: 0, remainText: "0%", tone: "bad", alertSeverity: "exhausted" }],
      },
    ];
    const coalesced = groupQuotaCardsByProviderFamily(groups);
    assert.equal(coalesced.length, 1, "two same-family Antigravity cards must coalesce into one");
    assert.deepEqual(coalesced[0]!.hostNames, ["家里的 Mac", "MacBook"]);
    assert.equal(coalesced[0]!.account, "lu***@pocket.example.com");
    assert.equal(coalesced[0]!.alertSeverity, "exhausted");
    assert.equal(coalesced[0]!.bars.length, 2);
  });
});

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <title>b34 Quotas 3-Tab & Truthful Pools Harness</title>
  <style>
    html, body, #root { margin: 0; padding: 0; height: 100%; background: var(--page); color: var(--ink); }
    .b34-shell { width: 100%; height: 100vh; display: flex; justify-content: center; padding: 14px; box-sizing: border-box; overflow: hidden; }
    .b34-frame { width: min(980px, 100%); height: 100%; display: flex; flex-direction: column; border: 1px solid var(--divider); border-radius: 14px; background: var(--surface); overflow: hidden; }
    .b34-body { flex: 1 1 auto; overflow-y: auto; padding: 18px 22px 28px; min-width: 0; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/__b34_quotas_harness.tsx"></script>
</body>
</html>`;

const RELAY_STUB = `
export * from "/src/lib/relay.ts?real";
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const mkRow = (key, label, costUsd, sessions, input, cacheRead, cacheWrite, output) => ({
  key, label, sessions, steps: sessions * 10, prompts: sessions * 3,
  input, output, cacheRead, cacheWrite, costUsd,
});

export async function rpcCall(hostId, method, params) {
  (window.__B34_CALLS__ = window.__B34_CALLS__ || []).push({ hostId, method, params });
  if (method === "host.quotas") {
    if (hostId === "host-home") {
      return {
        updatedAt: NOW,
        sources: ["codex", "agy", "claude", "deepseek"],
        quotas: [
          { provider: "openai", source: "codex", account: "wo***@pocket.example.com", label: "5h 窗口", usedPct: 100, windowMinutes: 300, resetAt: NOW + 2 * HOUR, focusTier: "primary", hostId, hostName: "家里的 Mac" },
          { provider: "google-antigravity", source: "agy", originProvider: "antigravity", label: "5h · Gemini", usedPct: 0, windowMinutes: 300, resetAt: NOW + 3 * HOUR, focusTier: "primary", hostId, hostName: "家里的 Mac" },
          { provider: "anthropic", source: "claude", account: "cl***@pocket.example.com", label: "5h 窗口", usedPct: 24, windowMinutes: 300, resetAt: NOW + 3 * HOUR, focusTier: "primary", hostId, hostName: "家里的 Mac" },
          { provider: "deepseek", source: "deepseek", account: "ds***@pocket.example.com", label: "月度配额", usedPct: 18, windowMinutes: 43200, resetAt: NOW + 12 * DAY, focusTier: "primary", hostId, hostName: "家里的 Mac" },
        ],
        accounts: [
          { id: "codex:home", provider: "openai", source: "codex", account: "wo***@pocket.example.com", plan: "Plus", status: "ok", quotaCount: 1, hostId, hostName: "家里的 Mac" },
          { id: "agy:home", provider: "google-antigravity", source: "agy", plan: "Pro", status: "ok", quotaCount: 1, hostId, hostName: "家里的 Mac" },
          { id: "claude:home", provider: "anthropic", source: "claude", account: "cl***@pocket.example.com", plan: "Max", status: "ok", quotaCount: 1, hostId, hostName: "家里的 Mac" },
          { id: "or:home", provider: "openrouter", source: "openrouter", account: "or***@pocket.example.com", plan: "API", status: "ok", balanceText: "剩 $18.40", quotaCount: 0, hostId, hostName: "家里的 Mac" },
        ],
      };
    }
    return {
      updatedAt: NOW,
      sources: ["codex", "agy", "kimi"],
      quotas: [
        { provider: "openai", source: "codex", account: "wo***@pocket.example.com", label: "5h 窗口", usedPct: 100, windowMinutes: 300, resetAt: NOW + 2 * HOUR, focusTier: "primary", hostId, hostName: "工作 MacBook" },
        { provider: "google-antigravity", source: "agy", originProvider: "antigravity", account: "lu***@pocket.example.com", label: "5h · Gemini", usedPct: 96, windowMinutes: 300, resetAt: NOW + 90 * 60_000, focusTier: "primary", hostId, hostName: "工作 MacBook" },
        { provider: "kimi", source: "kimi", account: "km***@pocket.example.com", label: "周额度", usedPct: 15, windowMinutes: 10080, resetAt: NOW + 5 * DAY, focusTier: "primary", hostId, hostName: "工作 MacBook" },
      ],
      accounts: [
        { id: "codex:mbp", provider: "openai", source: "codex", account: "wo***@pocket.example.com", plan: "Plus", status: "ok", quotaCount: 1, hostId, hostName: "工作 MacBook" },
        { id: "agy:mbp", provider: "google-antigravity", source: "agy", account: "lu***@pocket.example.com", plan: "Ultra", status: "ok", quotaCount: 1, hostId, hostName: "工作 MacBook" },
        { id: "kimi:mbp", provider: "kimi", source: "kimi", account: "km***@pocket.example.com", plan: "Code", status: "ok", quotaCount: 1, hostId, hostName: "工作 MacBook" },
      ],
    };
  }
  if (method === "accounts.list") {
    if (hostId === "host-home") {
      return {
        updatedAt: NOW, hostId, hostName: "家里的 Mac",
        accounts: [
          { id: "codex-home-0", provider: "codex", accountKey: "acct:c-home", label: "主力 Codex", maskedEmail: "wo***@pocket.example.com", plan: "Plus", isActive: true, switchable: true, status: "ok", primaryRemainPct: 0, primaryResetAt: NOW + 2 * HOUR, lastSeenAt: NOW, hostId, hostName: "家里的 Mac" },
          { id: "google-home-100", provider: "google", accountKey: "acct:g-home", label: "very-long-standby-backup-account@pocket.example.com", maskedEmail: "ve***@pocket.example.com", plan: "Pro", isActive: false, switchable: true, status: "ok", primaryRemainPct: 100, primaryResetAt: NOW + 4 * HOUR, lastSeenAt: NOW, hostId, hostName: "家里的 Mac" },
          { id: "claude-home-76", provider: "claude", accountKey: "acct:cl-home", label: "主力 Claude", maskedEmail: "cl***@pocket.example.com", plan: "Max", isActive: true, switchable: true, status: "ok", primaryRemainPct: 76, primaryResetAt: NOW + 3 * HOUR, lastSeenAt: NOW, hostId, hostName: "家里的 Mac" },
        ],
      };
    }
    return {
      updatedAt: NOW, hostId, hostName: "工作 MacBook",
      accounts: [
        { id: "codex-mbp-0", provider: "codex", accountKey: "acct:c-mbp", label: "办公 Codex", maskedEmail: "wo***@pocket.example.com", plan: "Plus", isActive: true, switchable: true, status: "cooldown", primaryRemainPct: 0, primaryResetAt: NOW + 2 * HOUR, lastSeenAt: NOW, hostId, hostName: "工作 MacBook" },
        { id: "google-mbp-4", provider: "google", accountKey: "acct:g-mbp", label: "办公 Antigravity", maskedEmail: "lu***@pocket.example.com", plan: "Ultra", isActive: true, switchable: true, status: "ok", primaryRemainPct: 4, primaryResetAt: NOW + 90 * 60_000, lastSeenAt: NOW, hostId, hostName: "工作 MacBook" },
      ],
    };
  }
  if (method === "accounts.policy.get") {
    return { policy: { enabled: false, minRemainPct: 15, cooldownMs: 120000, autoContinue: true, updatedAt: NOW } };
  }
  if (method === "host.usage") {
    return {
      window: params?.window || "7d", since: NOW - 7 * DAY, fetchedAt: NOW, available: true, hostId, hostName: "Mac",
      total: mkRow("total", "total", 24.5, 18, 900_000, 4_500_000, 210_000, 140_000),
      byProject: [mkRow("/workspace/demo", "demo", 24.5, 18, 900_000, 4_500_000, 210_000, 140_000)],
      byHarness: [mkRow("claude", "claude", 24.5, 18, 900_000, 4_500_000, 210_000, 140_000)],
      byModel: [mkRow("claude-opus-5.6", "claude-opus-5.6", 24.5, 18, 900_000, 4_500_000, 210_000, 140_000)],
      byDay: Array.from({ length: 7 }, (_, i) => {
        const k = new Date(NOW - (6 - i) * DAY).toISOString().slice(0, 10);
        return mkRow(k, k, 3.5, 3, 120_000, 600_000, 30_000, 20_000);
      }),
    };
  }
  return {};
}
`;

const HARNESS_ENTRY = `
import React from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/settings-frame.css";
import "/src/styles/quotas-pricing.css";
import { ToastProvider } from "/src/components/PocketUI";
import { QuotasPane } from "/src/views/settings/QuotasPane";
import { liveStore, settingsStore } from "/src/lib/store";
import { resetModelPricingStoreForTest } from "/src/lib/modelPricingStore";

settingsStore.set((s) => ({ ...s, server: "https://pocket.example.com" }));
liveStore.set((s) => ({
  ...s,
  link: "online",
  devices: {
    "host-home": { id: "host-home", name: "家里的 Mac", kind: "host", online: true },
    "host-mbp": { id: "host-mbp", name: "工作 MacBook", kind: "host", online: true },
  },
  agents: {},
}));
resetModelPricingStoreForTest();
window.__SET_THEME__ = (t) => document.documentElement.setAttribute("data-theme", t);

createRoot(document.getElementById("root")).render(
  React.createElement(
    ToastProvider,
    null,
    React.createElement(
      "div",
      { className: "b34-shell" },
      React.createElement(
        "div",
        { className: "b34-frame settings-frame" },
        React.createElement("div", { className: "b34-body sf-body" }, React.createElement(QuotasPane, null)),
      ),
    ),
  ),
);
window.__B34_READY__ = true;
`;

describe("b34 Real Headless Chromium: 3-Tab Quotas, Zero-Void Grid, Truthful 0% Pools & OpenRouter Contrast", () => {
  test("verifies all 3 tabs + AccountRegistrationModal across (1440x900, 960x720) x (Light, Dark)", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not available");
      return;
    }

    const cacheDir = mkdtempSync(path.join(tmpdir(), "b34-quotas-vite-"));
    const port = await reserveLoopbackPort();
    const virtualFile = path.join(DESKTOP_ROOT, "__b34_quotas_harness.tsx");
    const relayVirtualFile = path.join(DESKTOP_ROOT, "__b34_relay_stub.ts");
    let viteServer: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    const plugin: Plugin = {
      name: "b34-quotas-harness",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "/__b34_quotas_harness.tsx" || id === virtualFile) return virtualFile;
        if (id.includes("?real")) return null;
        if (importer === relayVirtualFile) return null;
        if (id === "./relay" && importer?.includes(`${path.sep}src${path.sep}lib${path.sep}`)) return relayVirtualFile;
        if (id === "../lib/relay" || id === "../../lib/relay" || id === "/src/lib/relay") return relayVirtualFile;
        return null;
      },
      load(id) {
        if (id === virtualFile) return HARNESS_ENTRY;
        if (id === relayVirtualFile) return RELAY_STUB;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__b34_quotas_harness.html") {
            void server.transformIndexHtml("/__b34_quotas_harness.html", HARNESS_HTML).then((html) => {
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(html);
            });
            return;
          }
          next();
        });
      },
    };

    try {
      viteServer = await createViteServer({
        root: DESKTOP_ROOT,
        cacheDir,
        configFile: false,
        plugins: [react(), plugin],
        resolve: {
          dedupe: ["react", "react-dom"],
          alias: { "@herdr-pocket/protocol": path.resolve(REPO_ROOT, "packages/protocol/src/index.ts") },
        },
        server: { host: "127.0.0.1", port, strictPort: true },
        logLevel: "silent",
      });
      await viteServer.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      const waitPaint = () =>
        cdp!.evalJson<boolean>("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");

      await cdp.setViewport(1440, 900);
      await cdp.goto(`http://127.0.0.1:${port}/__b34_quotas_harness.html`);
      await cdp.waitFor(
        "window.__B34_READY__ === true && Boolean(document.querySelector('[data-testid=\"quotas-main-tabs\"]')) && Boolean(document.querySelector('[data-testid=\"quotas-section-attention\"]')) && Boolean(document.querySelector('[data-testid=\"quotas-section-healthy\"]'))",
        15_000,
      );
      await waitPaint();

      // 1. Tab 1 Overview: coalesced Antigravity card, zero-void odd full-span, truthful Codex 0% pool, non-truncating standby % pill
      const tab1 = await cdp.evalJson<{
        agyCardCount: number;
        agyPoolCollapsed: boolean;
        codexPoolText: string;
        codexPoolCollapsed: boolean;
        kpiSpanW: number;
        healthyCount: number;
        healthyGridW: number;
        healthyCardRects: Array<{ w: number; h: number }>;
        attnCardRects: Array<{ w: number; h: number }>;
        standbyText: string;
        standbyTruncated: boolean;
      }>(`(() => {
        const cards = [...document.querySelectorAll('[data-testid="quotas-provider-card"]')];
        const agyCards = cards.filter(c => /Antigravity/i.test(c.textContent || ''));
        const agyToggle = agyCards[0]?.querySelector('[data-testid="quotas-pool-toggle"]');
        const codexCard = cards.find(c => /Codex/i.test(c.textContent || ''));
        const codexToggle = codexCard?.querySelector('[data-testid="quotas-pool-toggle"]');
        const kpiLine = document.querySelector('[data-testid="quotas-kpi-grid"]');
        const kpiKids = [...(kpiLine?.children || [])].map(el => el.getBoundingClientRect()).filter(r => r.width > 0);
        const kpiSpanW = kpiKids.length > 0 ? Math.round(Math.max(...kpiKids.map(r => r.right)) - Math.min(...kpiKids.map(r => r.left))) : 0;
        const healthyGrid = document.querySelector('[data-testid="quotas-section-healthy"] .sf-quotas-bento-grid');
        const healthyCards = [...(healthyGrid?.querySelectorAll('[data-testid="quotas-provider-card"]') || [])];
        const attnCards = [...document.querySelectorAll('[data-testid="quotas-section-attention"] [data-testid="quotas-provider-card"]')];
        const standbyPill = document.querySelector('[data-testid="quotas-standby-remain-pill"]');
        return {
          agyCardCount: agyCards.length,
          agyPoolCollapsed: agyToggle?.getAttribute('aria-expanded') === 'false',
          codexPoolText: (codexToggle?.textContent || '').trim(),
          codexPoolCollapsed: codexToggle?.getAttribute('aria-expanded') === 'false',
          kpiSpanW,
          healthyCount: healthyCards.length,
          healthyGridW: healthyGrid ? Math.round(healthyGrid.getBoundingClientRect().width) : 0,
          healthyCardRects: healthyCards.map(c => ({ w: Math.round(c.getBoundingClientRect().width), h: Math.round(c.getBoundingClientRect().height) })),
          attnCardRects: attnCards.map(c => ({ w: Math.round(c.getBoundingClientRect().width), h: Math.round(c.getBoundingClientRect().height) })),
          standbyText: (standbyPill?.textContent || '').trim(),
          standbyTruncated: standbyPill ? standbyPill.scrollWidth > standbyPill.clientWidth + 1 : true,
        };
      })()`);

      assert.equal(tab1.agyCardCount, 1, "two same-provider Antigravity cards must coalesce into 1");
      assert.equal(tab1.agyPoolCollapsed, true, "multi-card overview row must keep Antigravity pool collapsed by default (zero hollow sibling stretch)");
      assert.match(tab1.codexPoolText, /均已用完/, `0% Codex pool must say '均已用完', got: ${tab1.codexPoolText}`);
      assert.equal(tab1.codexPoolText.includes("均正常"), false, "0% Codex pool must NEVER say '均正常'");
      assert.equal(tab1.codexPoolCollapsed, true, "0%-only Codex pool with no standby must stay collapsed by default on Tab 1");
      assert.ok(tab1.kpiSpanW > 0 && tab1.kpiSpanW <= 560, `KPI summary strip must stay tightly left-aligned, not stretched across full width (got ${tab1.kpiSpanW}px)`);
      assert.ok(tab1.attnCardRects[0]!.h <= 320 && tab1.attnCardRects[1]!.h <= 320, `attention cards must stay compact with zero hollow stretch (got ${JSON.stringify(tab1.attnCardRects)})`);
      assert.equal(tab1.healthyCount, 3, "healthy section must have 3 cards to test odd trailing full-span");
      assert.ok(
        tab1.healthyCardRects[2]!.w >= tab1.healthyGridW - 4,
        `3rd odd card must span full row width (card=${tab1.healthyCardRects[2]!.w}, grid=${tab1.healthyGridW})`,
      );
      assert.ok(
        Math.abs(tab1.healthyCardRects[0]!.h - tab1.healthyCardRects[1]!.h) <= 2,
        `row-1 healthy sibling cards must stretch to identical height (${tab1.healthyCardRects[0]!.h} vs ${tab1.healthyCardRects[1]!.h})`,
      );
      assert.ok(
        Math.abs(tab1.attnCardRects[0]!.h - tab1.attnCardRects[1]!.h) <= 2,
        `attention sibling cards must stretch to identical height with zero void (${tab1.attnCardRects[0]!.h} vs ${tab1.attnCardRects[1]!.h})`,
      );
      assert.equal(tab1.standbyText, "剩 100%");
      assert.equal(tab1.standbyTruncated, false, "standby % pill must NEVER truncate at 1440px");

      // Expand Codex pool toggle on Tab 1 and verify 0% active rows have blush-red health dot + separate '当前' pill
      await cdp.evalJson(`(() => {
        const c = [...document.querySelectorAll('[data-testid="quotas-provider-card"]')].find(x => /Codex/i.test(x.textContent || ''));
        c?.querySelector('[data-testid="quotas-pool-toggle"]')?.click();
      })()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-managed-provider=\"codex\"] [data-testid=\"quotas-account-health-dot\"]'))");
      await waitPaint();

      const codexDots = await cdp.evalJson<Array<{ health: string; bg: string; hasActivePill: boolean }>>(`(() => {
        const rows = [...document.querySelectorAll('[data-managed-provider="codex"] [data-testid="quotas-switch-account-row"]')];
        return rows.map(r => {
          const dot = r.querySelector('[data-testid="quotas-account-health-dot"]');
          return {
            health: dot?.getAttribute('data-health') || '',
            bg: dot ? getComputedStyle(dot).backgroundColor : '',
            hasActivePill: Boolean(r.querySelector('[data-testid="quotas-account-active-pill"]')),
          };
        });
      })()`);
      assert.equal(codexDots.length, 2);
      for (const d of codexDots) {
        assert.equal(d.health, "exhausted", "0% active Codex account must have exhausted health state");
        assert.equal(d.hasActivePill, true, "active row must display separate '当前' pill");
        const rgb = parseRgb(d.bg);
        assert.ok(rgb && rgb[0] > rgb[1], `0% active health dot must be blush-red, never green (got ${d.bg})`);
      }

      // 2. Open AccountRegistrationModal and verify crisp vendor icons + OpenRouter Light-mode dark backing
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-toolbar-login-btn"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-toolbar-login-tray\"]'))");
      await waitPaint();

      const modalCheck = await cdp.evalJson<{
        managedSvgCount: number;
        apiSvgCount: number;
        hasScanBtn: boolean;
        hasHostSelect: boolean;
        openRouterBg: string;
      }>(`(() => {
        const tray = document.querySelector('[data-testid="quotas-toolbar-login-tray"]');
        const orChip = tray?.querySelector('[data-testid="quotas-api-vendor-openrouter"] .sf-vendor-icon-chip[data-brand="openrouter"]');
        return {
          managedSvgCount: tray?.querySelectorAll('.sf-reg-managed-grid svg.model-brand-icon').length || 0,
          apiSvgCount: tray?.querySelectorAll('.sf-reg-api-grid svg.model-brand-icon').length || 0,
          hasScanBtn: Boolean(tray?.querySelector('[data-testid="quotas-modal-scan-cli-btn"]')),
          hasHostSelect: Boolean(tray?.querySelector('.sf-reg-host-select [role="combobox"]')),
          openRouterBg: orChip ? getComputedStyle(orChip).backgroundColor : '',
        };
      })()`);
      assert.equal(modalCheck.managedSvgCount, 3, "all 3 managed OAuth tiles must render crisp ModelBrandIcon SVGs");
      assert.ok(modalCheck.apiSvgCount >= 8, `API quick grid must render crisp vendor SVGs (got ${modalCheck.apiSvgCount})`);
      assert.equal(modalCheck.hasScanBtn, true);
      assert.equal(modalCheck.hasHostSelect, true, "multi-host setup must show target device PocketSelect");
      const orRgb = parseRgb(modalCheck.openRouterBg);
      assert.ok(
        orRgb && relativeLuminance(orRgb) < 0.05,
        `OpenRouter icon chip in Light mode must use dark neutral backing for WCAG AA contrast (got ${modalCheck.openRouterBg})`,
      );
      await cdp.evalJson(`document.querySelector('[aria-label="关闭新增账号面板"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"quotas-toolbar-login-tray\"]')");

      // 3. Switch to Tab 2 (`账号与订阅`) and verify unified provider-family grouping + truthful Codex summary
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-tab-accounts"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-accounts-tab\"]'))");
      await waitPaint();
      const tab2 = await cdp.evalJson<{
        families: string[];
        codexSummary: string;
        googleRowCount: number;
      }>(`(() => ({
        families: [...document.querySelectorAll('[data-testid="quotas-accounts-provider-group"]')].map(e => e.getAttribute('data-provider-family') || ''),
        codexSummary: document.querySelector('[data-testid="quotas-accounts-summary-codex"]')?.textContent?.trim() || '',
        googleRowCount: document.querySelectorAll('[data-provider-family="google"] [data-testid="quotas-switch-account-row"]').length,
      }))()`);
      assert.deepEqual(tab2.families, ["google", "codex", "claude"]);
      assert.match(tab2.codexSummary, /均已用完/);
      assert.equal(tab2.googleRowCount, 2, "all Antigravity accounts across both devices must group into ONE provider card");

      // 4. Switch to Tab 3 (`模型动态`) and verify recent releases, '最新发布' sort & vendor icon pills
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-tab-models"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-models-tab\"]'))");
      await waitPaint();
      const tab3 = await cdp.evalJson<{
        releaseCount: number;
        hasLatestSort: boolean;
        vendorIconCount: number;
        usedBadgeCount: number;
      }>(`(() => ({
        releaseCount: document.querySelectorAll('[data-testid="quotas-release-card"]').length,
        hasLatestSort: Boolean(document.querySelector('[data-testid="pricing-sort-latest"]')),
        vendorIconCount: document.querySelectorAll('[data-testid="quotas-models-vendor-pills"] svg.model-brand-icon').length,
        usedBadgeCount: document.querySelectorAll('[data-testid="quotas-models-tab"] .mpl-used-badge').length,
      }))()`);
      assert.equal(tab3.releaseCount, 6);
      assert.equal(tab3.hasLatestSort, true);
      assert.ok(tab3.vendorIconCount >= 6);
      assert.ok(tab3.usedBadgeCount >= 1, "active 7d model must carry '在用' / '近7天在用' badge");
      await cdp.evalJson(`document.querySelector('[data-testid="pricing-sort-latest"]')?.click()`);
      await waitPaint();

      // 5. Geometry matrix: (1440x900, 960x720) x (light, dark) across all 3 tabs -> zero clipping, occlusion, native controls, emoji
      for (const vp of [
        { w: 1440, h: 900 },
        { w: 960, h: 720 },
      ]) {
        await cdp.setViewport(vp.w, vp.h);
        for (const theme of ["light", "dark"]) {
          await cdp.evalJson(`window.__SET_THEME__(${JSON.stringify(theme)})`);
          for (const tabId of ["overview", "accounts", "models"] as const) {
            await cdp.evalJson(`document.querySelector('[data-testid="quotas-tab-${tabId}"]')?.click()`);
            await waitPaint();

            const audit = await cdp.evalJson<{
              clipped: string[];
              occluded: string[];
              nativeControls: number;
              hasEmoji: boolean;
              standbyTruncated: boolean;
            }>(`(() => {
              const vw = window.innerWidth;
              const vh = window.innerHeight;
              const pane = document.querySelector('[data-testid="quotas-pane"]');
              const scroller = document.querySelector('.b34-body');
              const buttons = [...(pane?.querySelectorAll('button') || [])].filter(el => {
                const r = el.getBoundingClientRect();
                const cs = getComputedStyle(el);
                return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
              });
              const clipped = [];
              const occluded = [];
              for (const btn of buttons) {
                btn.scrollIntoView({ block: 'center', inline: 'nearest' });
                const r = btn.getBoundingClientRect();
                const label = btn.getAttribute('data-testid') || btn.getAttribute('aria-label') || (btn.textContent || '').trim().slice(0, 24);
                if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
                  clipped.push(label);
                  continue;
                }
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                if (!hit || (hit !== btn && !btn.contains(hit))) {
                  occluded.push(label);
                }
              }
              const pill = document.querySelector('[data-testid="quotas-standby-remain-pill"]');
              const standbyTruncated = pill ? pill.scrollWidth > pill.clientWidth + 1 : false;
              if (scroller) scroller.scrollTop = 0;
              return {
                clipped,
                occluded,
                nativeControls: pane ? pane.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length : 0,
                hasEmoji: /\\p{Extended_Pictographic}/u.test(pane?.textContent || ''),
                standbyTruncated,
              };
            })()`);

            assert.deepEqual(audit.clipped, [], `${vp.w}x${vp.h} ${theme} ${tabId}: zero clipped buttons`);
            assert.deepEqual(audit.occluded, [], `${vp.w}x${vp.h} ${theme} ${tabId}: zero occluded buttons`);
            assert.equal(audit.nativeControls, 0, `${vp.w}x${vp.h} ${theme} ${tabId}: zero native OS controls`);
            assert.equal(audit.hasEmoji, false, `${vp.w}x${vp.h} ${theme} ${tabId}: zero emoji`);
            if (tabId === "overview") {
              assert.equal(audit.standbyTruncated, false, `${vp.w}x${vp.h} ${theme}: standby % pill must never truncate`);
            }
          }
        }
      }

      assert.deepEqual(cdp.pageErrors, [], "zero uncaught page errors");
      assert.deepEqual(cdp.consoleErrors, [], "zero console errors");
    } finally {
      if (cdp) await cdp.close();
      if (viteServer) await viteServer.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
