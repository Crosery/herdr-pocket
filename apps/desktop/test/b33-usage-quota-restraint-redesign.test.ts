/**
 * Real Headless Chromium Visual Restraint & Regression Test for b33 Usage, Pricing & Quotas Redesign.
 *
 * Matrix: (1440x900 wide, 390x844 narrow) x (light, dark) + expanded account-pool drawer state.
 * Set B33_CAPTURE_DIR=/tmp/b33-usage-quota-shots to save PNG screenshots for pixel inspection.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const CAPTURE_DIR = process.env.B33_CAPTURE_DIR || "";

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <title>b33 Usage & Quotas Restraint Redesign</title>
  <style>
    html, body, #root { margin: 0; padding: 0; height: 100%; background: var(--page); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .b33-shell { width: 100%; min-height: 100vh; display: flex; justify-content: center; padding: 14px; box-sizing: border-box; background: var(--page); }
    .b33-frame { width: min(1040px, 100%); border: 1px solid var(--divider); border-radius: 14px; background: var(--surface); overflow: visible; }
    .b33-body { padding: 18px 22px 26px; min-width: 0; }
    @media (max-width: 520px) {
      .b33-shell { padding: 0; }
      .b33-frame { border-radius: 0; border-left: 0; border-right: 0; }
      .b33-body { padding: 12px; }
    }
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/__b33_restraint_harness.tsx"></script>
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
  if (method === "host.quotas") {
    if (hostId === "host-home") {
      return {
        updatedAt: NOW,
        sources: ["codex", "agy", "claude"],
        quotas: [
          { provider: "openai", source: "codex", account: "cr***@pocket.example.com", label: "周额度", usedPct: 6, windowMinutes: 10080, resetAt: NOW + 6 * DAY + 23 * HOUR, focusTier: "primary", hostId, hostName: "家里的 Mac" },
          { provider: "google-antigravity", source: "agy", originProvider: "antigravity", account: "cr***@pocket.example.com", label: "5h · Gemini", usedPct: 0.1, windowMinutes: 300, resetAt: NOW + 2 * HOUR + 21 * 60_000, focusTier: "primary", hostId, hostName: "家里的 Mac" },
          { provider: "google-antigravity", source: "agy", originProvider: "antigravity", account: "cr***@pocket.example.com", label: "7d · Gemini", usedPct: 100, windowMinutes: 10080, resetAt: NOW + HOUR + 19 * 60_000, focusTier: "primary", hostId, hostName: "家里的 Mac" },
          { provider: "antigravity-claude", source: "agy", originProvider: "antigravity", account: "cr***@pocket.example.com", label: "7d · Claude/GPT", usedPct: 35, windowMinutes: 10080, resetAt: NOW + 4 * DAY, focusTier: "secondary", hostId, hostName: "家里的 Mac" },
          { provider: "anthropic", source: "claude", account: "cr***@pocket.example.com", label: "5h 窗口", usedPct: 28, windowMinutes: 300, resetAt: NOW + 3 * HOUR, focusTier: "primary", hostId, hostName: "家里的 Mac" },
        ],
        accounts: [
          { id: "codex:home", provider: "openai", source: "codex", account: "cr***@pocket.example.com", plan: "Pro", status: "ok", quotaCount: 1, hostId, hostName: "家里的 Mac" },
          { id: "agy:home", provider: "google-antigravity", source: "agy", account: "cr***@pocket.example.com", plan: "Ultra", status: "ok", quotaCount: 2, hostId, hostName: "家里的 Mac" },
          { id: "claude:home", provider: "anthropic", source: "claude", account: "cr***@pocket.example.com", plan: "Max", status: "ok", quotaCount: 1, hostId, hostName: "家里的 Mac" },
        ],
      };
    }
    return {
      updatedAt: NOW,
      sources: ["codex", "deepseek"],
      quotas: [
        { provider: "openai", source: "codex", account: "cr***@pocket.example.com", label: "周额度", usedPct: 6, windowMinutes: 10080, resetAt: NOW + 6 * DAY + 23 * HOUR, focusTier: "primary", hostId, hostName: "Crosery 的 MacBook" },
        { provider: "deepseek", source: "deepseek", account: "dev***@pocket.example.com", label: "月度配额", usedPct: 88, windowMinutes: 43200, resetAt: NOW + 5 * DAY, focusTier: "primary", hostId, hostName: "Crosery 的 MacBook" },
      ],
      accounts: [
        { id: "codex:mbp", provider: "openai", source: "codex", account: "cr***@pocket.example.com", plan: "Pro", status: "ok", quotaCount: 1, hostId, hostName: "Crosery 的 MacBook" },
        { id: "ds:mbp", provider: "deepseek", source: "deepseek", account: "dev***@pocket.example.com", plan: "API", status: "ok", quotaCount: 1, hostId, hostName: "Crosery 的 MacBook" },
      ],
    };
  }
  if (method === "accounts.list") {
    if (hostId === "host-home") {
      return {
        updatedAt: NOW, hostId, hostName: "家里的 Mac",
        accounts: [
          { id: "codex-h1", provider: "codex", accountKey: "acct:h1", label: "cr***@pocket.example.com", maskedEmail: "cr***@pocket.example.com", plan: "pro", isActive: true, switchable: true, status: "ok", primaryRemainPct: 94, primaryResetAt: NOW + 6 * DAY + 23 * HOUR, lastSeenAt: NOW, hostId, hostName: "家里的 Mac" },
          { id: "claude-h1", provider: "claude", accountKey: "acct:c1", label: "主力 Claude", maskedEmail: "cr***@pocket.example.com", plan: "max", isActive: true, switchable: true, status: "ok", primaryRemainPct: 72, primaryResetAt: NOW + 3 * HOUR, lastSeenAt: NOW, hostId, hostName: "家里的 Mac" },
        ],
      };
    }
    return {
      updatedAt: NOW, hostId, hostName: "Crosery 的 MacBook",
      accounts: [
        { id: "codex-m1", provider: "codex", accountKey: "acct:m1", label: "cr***@pocket.example.com", maskedEmail: "cr***@pocket.example.com", plan: "pro", isActive: true, switchable: true, status: "ok", primaryRemainPct: 94, primaryResetAt: NOW + 6 * DAY + 23 * HOUR, lastSeenAt: NOW, hostId, hostName: "Crosery 的 MacBook" },
      ],
    };
  }
  if (method === "accounts.policy.get") {
    return { policy: { enabled: false, minRemainPct: 15, cooldownMs: 120000, autoContinue: true, updatedAt: NOW } };
  }
  if (method === "host.usage") {
    return {
      window: params?.window || "7d", since: NOW - 7 * DAY, fetchedAt: NOW, available: true, hostId, hostName: "Mac",
      total: hostId === "host-home"
        ? mkRow("total", "total", 14558, 1656, 910_000_000, 32_270_000_000, 0, 128_200_000)
        : mkRow("total", "total", 8000, 1000, 600_000_000, 20_000_000_000, 0, 100_000_000),
      byProject: [mkRow("/workspace/demo", "demo", 12000, 1200, 750_000_000, 26_000_000_000, 0, 110_000_000)],
      byHarness: [mkRow("codex", "codex", 12000, 1200, 750_000_000, 26_000_000_000, 0, 110_000_000)],
      byModel: [mkRow("gpt-6.3-astra", "gpt-6.3-astra", 12000, 1200, 750_000_000, 26_000_000_000, 0, 110_000_000)],
      byDay: Array.from({ length: 14 }, (_, i) => {
        const k = new Date(NOW - (13 - i) * DAY).toISOString().slice(0, 10);
        return mkRow(k, k, 500 + (i % 4) * 400, 100, 50_000_000, 1_500_000_000, 0, 8_000_000);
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
import { SpendOverviewPanel } from "/src/components/SpendOverviewPanel";
import { liveStore, settingsStore } from "/src/lib/store";
import { resetModelPricingStoreForTest } from "/src/lib/modelPricingStore";

const NOW = Date.now();
const DAY = 86_400_000;
settingsStore.set((s) => ({ ...s, server: "https://pocket.example.com" }));
liveStore.set((s) => ({
  ...s,
  link: "online",
  devices: {
    "host-home": { id: "host-home", name: "家里的 Mac", kind: "host", online: true },
    "host-mbp": { id: "host-mbp", name: "Crosery 的 MacBook", kind: "host", online: true },
  },
  agents: {},
}));
resetModelPricingStoreForTest();

const SPEND_USAGE = {
  window: "7d",
  available: true,
  loading: false,
  anyLoaded: true,
  hostCount: 2,
  total: { key: "total", label: "total", sessions: 2656, steps: 26560, prompts: 7968, input: 1_510_000_000, cacheRead: 52_270_000_000, cacheWrite: 0, output: 228_200_000, costUsd: 22558 },
  byProject: [
    { key: "/workspace/pocket", label: "pocket", sessions: 1800, steps: 18000, prompts: 5400, input: 1_000_000_000, cacheRead: 36_000_000_000, cacheWrite: 0, output: 150_000_000, costUsd: 15500 },
    { key: "/workspace/relay", label: "relay", sessions: 856, steps: 8560, prompts: 2568, input: 510_000_000, cacheRead: 16_270_000_000, cacheWrite: 0, output: 78_200_000, costUsd: 7058 },
  ],
  byHarness: [
    { key: "codex", label: "codex", sessions: 1900, steps: 19000, prompts: 5700, input: 1_100_000_000, cacheRead: 38_000_000_000, cacheWrite: 0, output: 160_000_000, costUsd: 16000 },
    { key: "claude", label: "claude", sessions: 756, steps: 7560, prompts: 2268, input: 410_000_000, cacheRead: 14_270_000_000, cacheWrite: 0, output: 68_200_000, costUsd: 6558 },
  ],
  byModel: [
    { key: "gpt-6.3-astra", label: "gpt-6.3-astra", sessions: 1400, steps: 14000, prompts: 4200, input: 900_000_000, cacheRead: 31_000_000_000, cacheWrite: 0, output: 120_000_000, costUsd: 13200 },
    { key: "claude-opus-5.6", label: "claude-opus-5.6", sessions: 1256, steps: 12560, prompts: 3768, input: 610_000_000, cacheRead: 21_270_000_000, cacheWrite: 0, output: 108_200_000, costUsd: 9358 },
  ],
  byDay: Array.from({ length: 14 }, (_, i) => ({
    key: new Date(NOW - (13 - i) * DAY).toISOString().slice(0, 10),
    label: "", sessions: 180, steps: 1800, prompts: 540,
    input: 100_000_000, cacheRead: 3_700_000_000, cacheWrite: 0, output: 16_000_000, costUsd: 1000 + (i % 4) * 500,
  })),
};

const root = createRoot(document.getElementById("root"));
window.__RENDER_MODE__ = (mode) => {
  root.render(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(
        "div",
        { className: "b33-shell" },
        React.createElement(
          "div",
          { className: "b33-frame settings-frame" },
          React.createElement(
            "div",
            { className: "b33-body sf-body sf-page" },
            mode === "spend"
              ? React.createElement(SpendOverviewPanel, { usage: SPEND_USAGE, window: "7d", onWindowChange: () => {} })
              : React.createElement(QuotasPane, null),
          ),
        ),
      ),
    ),
  );
};
window.__SET_THEME__ = (t) => document.documentElement.setAttribute("data-theme", t);
window.__RENDER_MODE__("spend");
window.__B33_READY__ = true;
`;

describe("b33 Real Headless Chromium: Usage, Pricing & Quotas Restraint Redesign", () => {
  test("verifies visual restraint, baseline alignment, attention-first partitioning, de-nested pool toggle, zero clipping/occlusion & optional captures", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not available");
      return;
    }

    const cacheDir = mkdtempSync(path.join(tmpdir(), "b33-restraint-vite-"));
    const port = await reserveLoopbackPort();
    const virtualFile = path.join(DESKTOP_ROOT, "__b33_restraint_harness.tsx");
    const relayVirtualFile = path.join(DESKTOP_ROOT, "__b33_relay_stub.ts");
    let viteServer: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    if (CAPTURE_DIR) mkdirSync(CAPTURE_DIR, { recursive: true });
    const saveShot = async (name: string) => {
      if (!CAPTURE_DIR || !cdp) return;
      const res = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
      writeFileSync(path.join(CAPTURE_DIR, name), Buffer.from(res.data, "base64"));
    };

    const plugin: Plugin = {
      name: "b33-restraint-harness",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "/__b33_restraint_harness.tsx" || id === virtualFile) return virtualFile;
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
          if (req.url === "/__b33_restraint_harness.html") {
            void server
              .transformIndexHtml("/__b33_restraint_harness.html", HARNESS_HTML)
              .then((html) => {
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
        cdp!.evalJson<boolean>(
          "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))",
        );
      await cdp.setViewport(1440, 900);
      await cdp.goto(`http://127.0.0.1:${port}/__b33_restraint_harness.html`);
      await cdp.waitFor("window.__B33_READY__ === true && Boolean(document.querySelector('[data-testid=\"spend-cache-summary\"]'))");

      // Screen 1: switch to 价格与榜单
      await cdp.evalJson(`document.querySelector('[data-testid="spend-dim-tab-pricing"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"pricing-leaderboard-table\"]'))");
      await waitPaint();

      const s1 = await cdp.evalJson<{
        tabHeights: number[];
        tabTops: number[];
        tabWraps: boolean;
        vendorText: string;
        vendorEllipsis: boolean;
        rowBuiltinCount: number;
        footStatus: string;
        bentoCols: number;
      }>(`(() => {
        const tabs = [...document.querySelectorAll('.spend-dim-btn')];
        const rects = tabs.map(t => t.getBoundingClientRect());
        const trigger = document.querySelector('.mpl-vendor-wrap .pk-select-trigger');
        const valueSpan = trigger?.querySelector('span');
        const tbodyText = document.querySelector('[data-testid="pricing-leaderboard-table"] tbody')?.textContent || '';
        const strip = document.querySelector('.spend-bento-strip');
        const cols = strip ? getComputedStyle(strip).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
        return {
          tabHeights: rects.map(r => Math.round(r.height)),
          tabTops: rects.map(r => Math.round(r.top)),
          tabWraps: rects.some(r => r.height > 32),
          vendorText: (trigger?.textContent || '').trim(),
          vendorEllipsis: valueSpan ? valueSpan.scrollWidth > valueSpan.clientWidth + 1 : false,
          rowBuiltinCount: (tbodyText.match(/内置基线/g) || []).length,
          footStatus: document.querySelector('[data-testid="pricing-sync-status"]')?.textContent?.trim() || '',
          bentoCols: cols,
        };
      })()`);

      assert.equal(s1.bentoCols, 2, "desktop KPI strip must be a 2-column Bento grid");
      assert.equal(s1.tabWraps, false, "all dimension tabs must stay single-line");
      assert.ok(Math.max(...s1.tabHeights) - Math.min(...s1.tabHeights) <= 1, `tabs must share identical height: ${s1.tabHeights}`);
      assert.ok(Math.max(...s1.tabTops) - Math.min(...s1.tabTops) <= 1, `tabs must share horizontal baseline: ${s1.tabTops}`);
      assert.equal(s1.rowBuiltinCount, 0, "repetitive '内置基线' badge must NOT repeat inside table rows");
      assert.match(s1.footStatus, /离线内置/);
      assert.equal(s1.vendorEllipsis, false, `vendor dropdown '${s1.vendorText}' must NOT truncate with ellipsis`);

      await saveShot("screen1-pricing-light-1440.png");
      await cdp.evalJson(`window.__SET_THEME__('dark')`);
      await cdp.waitFor("document.documentElement.getAttribute('data-theme') === 'dark'");
      await waitPaint();
      await saveShot("screen1-pricing-dark-1440.png");
      await cdp.evalJson(`window.__SET_THEME__('light')`);
      await cdp.setViewport(390, 844);
      await cdp.waitFor("document.documentElement.getAttribute('data-theme') === 'light' && window.innerWidth === 390");
      await waitPaint();
      await saveShot("screen1-pricing-light-390.png");

      // Screen 2: QuotasPane
      await cdp.setViewport(1440, 900);
      await cdp.evalJson(`window.__RENDER_MODE__('quotas')`);
      await cdp.waitFor("window.innerWidth === 1440 && Boolean(document.querySelector('[data-testid=\"quotas-section-attention\"]')) && Boolean(document.querySelector('[data-testid=\"quotas-section-healthy\"]'))", 10_000);
      await waitPaint();

      const s2 = await cdp.evalJson<{
        attentionCount: number;
        healthyCount: number;
        healthyGridCols: number;
        codexPoolCollapsed: boolean;
        codexPoolLabel: string;
        headerCaptureBtns: number;
        hasAttentionPill: boolean;
        clipped: string[];
      }>(`(() => {
        const attn = document.querySelector('[data-testid="quotas-section-attention"]');
        const healthy = document.querySelector('[data-testid="quotas-section-healthy"]');
        const healthyGrid = healthy?.querySelector('.sf-quotas-bento-grid');
        const cols = healthyGrid ? getComputedStyle(healthyGrid).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
        const codexCard = [...document.querySelectorAll('[data-testid="quotas-provider-card"]')].find(c => /Codex/i.test(c.textContent || ''));
        const poolToggle = codexCard?.querySelector('[data-testid="quotas-pool-toggle"]');
        const headerCaptureBtns = document.querySelectorAll('.sf-quota-card-head [data-testid="quotas-provider-capture-btn"]').length;
        const vw = window.innerWidth;
        const clipped = [...document.querySelectorAll('[data-testid="quotas-pane"] button')].filter(b => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && (r.left < -1 || r.right > vw + 1);
        }).map(b => (b.textContent || b.getAttribute('aria-label') || '').trim());
        return {
          attentionCount: attn?.querySelectorAll('[data-testid="quotas-provider-card"]').length || 0,
          healthyCount: healthy?.querySelectorAll('[data-testid="quotas-provider-card"]').length || 0,
          healthyGridCols: cols,
          codexPoolCollapsed: poolToggle?.getAttribute('aria-expanded') === 'false',
          codexPoolLabel: (poolToggle?.textContent || '').trim(),
          headerCaptureBtns,
          hasAttentionPill: Boolean(document.querySelector('[data-testid="quotas-attention-filter-pill"]')),
          clipped,
        };
      })()`);

      assert.ok(s2.attentionCount >= 1, "exhausted/low-quota providers must surface in '需要关注' section");
      assert.ok(s2.healthyCount >= 2, "healthy providers must appear in '运行正常' section");
      assert.equal(s2.healthyGridCols, 2, "desktop healthy grid must be 2-column Bento");
      assert.equal(s2.codexPoolCollapsed, true, "healthy Codex account pool must be collapsed by default");
      assert.match(s2.codexPoolLabel, /本机账号池/);
      assert.equal(s2.headerCaptureBtns, 0, "per-host registration buttons must live inside '⋯' overflow menu, not clutter card headers");
      assert.equal(s2.hasAttentionPill, true, "'需要关注' scope filter pill must appear when issues exist");
      assert.deepEqual(s2.clipped, [], "zero buttons clipped horizontally at 1440px");

      await saveShot("screen2-quotas-light-1440.png");
      await cdp.evalJson(`window.__SET_THEME__('dark')`);
      await cdp.waitFor("document.documentElement.getAttribute('data-theme') === 'dark'");
      await waitPaint();
      await saveShot("screen2-quotas-dark-1440.png");

      // Expanded account-pool drawer state
      await cdp.evalJson(`window.__SET_THEME__('light')`);
      await cdp.waitFor("document.documentElement.getAttribute('data-theme') === 'light'");
      await cdp.evalJson(`(() => {
        const codexCard = [...document.querySelectorAll('[data-testid="quotas-provider-card"]')].find(c => /Codex/i.test(c.textContent || ''));
        codexCard?.querySelector('[data-testid="quotas-pool-toggle"]')?.click();
      })()`);
      await cdp.waitFor("(() => { const c = [...document.querySelectorAll('[data-testid=\"quotas-provider-card\"]')].find(x => /Codex/i.test(x.textContent || '')); return Boolean(c?.querySelector('[data-testid=\"quotas-account-switcher\"]')); })()");
      await waitPaint();
      await saveShot("screen2-quotas-expanded-light-1440.png");

      // Narrow mobile viewport (390px)
      await cdp.setViewport(390, 844);
      await cdp.waitFor("window.innerWidth === 390");
      await waitPaint();
      const narrowCheck = await cdp.evalJson<{ cols: number; overflow: boolean }>(`(() => {
        const g = document.querySelector('[data-testid="quotas-section-healthy"] .sf-quotas-bento-grid');
        const cols = g ? getComputedStyle(g).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
        return { cols, overflow: document.documentElement.scrollWidth > window.innerWidth + 1 };
      })()`);
      assert.equal(narrowCheck.cols, 1, "narrow 390px viewport must collapse Bento grid to 1 column");
      assert.equal(narrowCheck.overflow, false, "narrow 390px viewport must have zero horizontal page overflow");
      await saveShot("screen2-quotas-light-390.png");

      assert.deepEqual(cdp.pageErrors, [], "zero uncaught page errors");
      assert.deepEqual(cdp.consoleErrors, [], "zero console errors");
    } finally {
      if (cdp) await cdp.close();
      if (viteServer) await viteServer.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
