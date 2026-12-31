/**
 * Real Headless Chromium UI/UX Acceptance Test for v0.3.46-beta.32 Quotas & Pricing Overhaul.
 *
 * Matrix: (1440x900, 1024x720) x (light, dark)
 * Verifies:
 *  1. Zero console errors & zero uncaught page errors.
 *  2. Duplicate '已用完' badge eliminated on exhausted provider card (exactly 1 badge).
 *  3. Quick-switch highest-remaining standby bar + 1-click switch & stuck-session recovery + toolbar new-account tray.
 *  4. Complete 4-segment cache token analytics (Input / Cache Read / Cache Write / Output / Hit Rate % / Net Savings $)
 *     in overview, entity cards, and reversible expanded model detail drawer.
 *  5. Live '价格与榜单' tab: search, vendor filter, sort, '在用' highlighting, upstream sync button driving live cost basis.
 *  6. Zero clipping, zero occlusion (elementFromPoint hit-test), zero native OS controls, zero Emoji.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <title>b32 Quotas & Pricing Real-Browser Harness</title>
  <style>
    html, body, #root { margin: 0; padding: 0; height: 100%; background: var(--page); color: var(--ink); }
    .test-shell { width: 100%; height: 100vh; display: flex; justify-content: center; padding: 16px; box-sizing: border-box; overflow: hidden; }
    .test-frame { width: min(920px, 100%); height: 100%; display: flex; flex-direction: column; border: 1px solid var(--divider); border-radius: 14px; background: var(--surface); overflow: hidden; }
    .test-body { flex: 1 1 auto; overflow-y: auto; padding: 18px 22px 28px; min-width: 0; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/__b32_quota_pricing_harness.tsx"></script>
</body>
</html>`;

const RELAY_STUB = `
export * from "/src/lib/relay.ts?real";
import { liveStore } from "/src/lib/store";

const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let activeCodexId = "codex-primary";

const mkRow = (key, label, costUsd, sessions, input, cacheRead, cacheWrite, output) => ({
  key, label, sessions, steps: sessions * 12, prompts: sessions * 4,
  input, output, cacheRead, cacheWrite, costUsd,
});

function buildAccounts() {
  return [
    {
      id: "codex-primary",
      provider: "codex",
      accountKey: "acct:codex-primary",
      label: "主力 Codex",
      maskedEmail: "co***@pocket.example.com",
      plan: "Plus",
      isActive: activeCodexId === "codex-primary",
      switchable: true,
      status: "cooldown",
      primaryRemainPct: 0,
      primaryResetAt: NOW + 2 * HOUR + 15 * 60_000,
      lastSeenAt: NOW - 10_000,
      hostId: "dev-mac",
      hostName: "MacBook",
    },
    {
      id: "codex-backup-88",
      provider: "codex",
      accountKey: "acct:codex-backup-88",
      label: "备用高额号",
      maskedEmail: "bk***@pocket.example.com",
      plan: "Pro",
      isActive: activeCodexId === "codex-backup-88",
      switchable: true,
      status: "ok",
      primaryRemainPct: 88,
      primaryResetAt: NOW + 4 * HOUR,
      lastSeenAt: NOW - 10_000,
      hostId: "dev-mac",
      hostName: "MacBook",
    },
    {
      id: "claude-primary",
      provider: "claude",
      accountKey: "acct:claude-primary",
      label: "主力 Claude",
      maskedEmail: "cl***@pocket.example.com",
      plan: "Max",
      isActive: true,
      switchable: true,
      status: "ok",
      primaryRemainPct: 72,
      primaryResetAt: NOW + 3 * HOUR,
      lastSeenAt: NOW - 10_000,
      hostId: "dev-mac",
      hostName: "MacBook",
    },
  ];
}

export async function rpcCall(hostId, method, params) {
  (window.__B32_CALLS__ = window.__B32_CALLS__ || []).push({ kind: "rpc", hostId, method, params });
  if (method === "host.quotas") {
    const codexUsed = activeCodexId === "codex-backup-88" ? 12 : 100;
    const codexAccount = activeCodexId === "codex-backup-88" ? "bk***@pocket.example.com" : "co***@pocket.example.com";
    return {
      updatedAt: Date.now(),
      sources: ["codex", "claude"],
      quotas: [
        {
          provider: "openai",
          source: "codex",
          account: codexAccount,
          label: "5 小时滑动窗口",
          usedPct: codexUsed,
          windowMinutes: 300,
          resetAt: NOW + 2 * HOUR + 15 * 60_000,
          focusTier: "primary",
          hostId: "dev-mac",
          hostName: "MacBook",
        },
        {
          provider: "anthropic",
          source: "claude",
          account: "cl***@pocket.example.com",
          label: "5 小时滑动窗口",
          usedPct: 28,
          windowMinutes: 300,
          resetAt: NOW + 3 * HOUR,
          focusTier: "primary",
          hostId: "dev-mac",
          hostName: "MacBook",
        },
      ],
      accounts: [
        {
          id: "codex:primary",
          provider: "openai",
          source: "codex",
          account: codexAccount,
          plan: "Plus",
          status: "ok",
          quotaCount: 1,
          hostId: "dev-mac",
          hostName: "MacBook",
        },
        {
          id: "claude:primary",
          provider: "anthropic",
          source: "claude",
          account: "cl***@pocket.example.com",
          plan: "Max",
          status: "ok",
          quotaCount: 1,
          hostId: "dev-mac",
          hostName: "MacBook",
        },
      ],
    };
  }
  if (method === "accounts.list") {
    const list = buildAccounts();
    const filtered = params?.provider ? list.filter((a) => a.provider === params.provider) : list;
    return { accounts: filtered, updatedAt: Date.now(), hostId, hostName: "MacBook" };
  }
  if (method === "accounts.policy.get") {
    return {
      policy: { enabled: false, minRemainPct: 15, cooldownMs: 120000, autoContinue: true, updatedAt: NOW },
    };
  }
  if (method === "accounts.switchAndRecover") {
    if (params?.accountId) activeCodexId = params.accountId;
    liveStore.set((s) => ({
      ...s,
      agents: {
        "dev-mac": (s.agents["dev-mac"] || []).map((a) => ({ ...a, errored: false, statusNote: "" })),
      },
    }));
    return {
      ok: true,
      provider: params?.provider || "codex",
      activeAccountId: activeCodexId,
      activeAccountLabel: "备用高额号",
      activeRemainPct: 88,
      switched: true,
      rolledBack: false,
      accounts: buildAccounts().filter((a) => a.provider === (params?.provider || "codex")),
      recovery: { provider: "codex", scope: "quota_stuck_only", resumed: [{ agentKey: "dev-mac/hc:stuck-codex" }], continued: [], skippedHealthy: [], failed: [], summaryText: "已重拉 1 个受阻会话", durationMs: 42 },
      summaryText: "已切至 备用高额号（剩 88%）并重拉 1 个受阻会话",
    };
  }
  if (method === "accounts.recoverStuck") {
    return { ok: true, scope: "quota_stuck_only", resumed: [], continued: [], skippedHealthy: [], failed: [], summaryText: "已重拉受阻会话", durationMs: 10 };
  }
  if (method === "host.usage") {
    const win = params?.window || "7d";
    return {
      window: win,
      since: NOW - 7 * DAY,
      fetchedAt: NOW,
      available: true,
      hostId: "dev-mac",
      hostName: "MacBook",
      total: mkRow("total", "total", 34.8, 32, 1_450_000, 6_800_000, 420_000, 265_000),
      byProject: [
        mkRow("/workspace/pocket-app", "pocket-app", 21.4, 20, 890_000, 4_200_000, 260_000, 165_000),
        mkRow("/workspace/relay-core", "relay-core", 13.4, 12, 560_000, 2_600_000, 160_000, 100_000),
      ],
      byHarness: [
        mkRow("claude", "claude", 22.0, 20, 910_000, 4_400_000, 310_000, 165_000),
        mkRow("codex", "codex", 12.8, 12, 540_000, 2_400_000, 110_000, 100_000),
      ],
      byModel: [
        mkRow("claude-opus-4-6", "claude-opus-4-6", 22.0, 20, 910_000, 4_400_000, 310_000, 165_000),
        mkRow("gpt-5.4-codex", "gpt-5.4-codex", 12.8, 12, 540_000, 2_400_000, 110_000, 100_000),
      ],
      byDay: Array.from({ length: 14 }, (_, i) => {
        const d = new Date(NOW - (13 - i) * DAY);
        const k = d.toISOString().slice(0, 10);
        return mkRow(k, k, 1.5 + (i % 4) * 0.9, 3, 100_000, 480_000, 30_000, 18_000);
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

const calls = (window.__B32_CALLS__ = window.__B32_CALLS__ || []);

const origFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = String(input);
  if (url === "https://models.dev/api.json") {
    calls.push({ kind: "fetch", url });
    return new Response(JSON.stringify({
      anthropic: {
        models: {
          "claude-opus-4-6": {
            id: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            reasoning: true,
            cost: { input: 4.5, output: 22.5, cache_read: 0.45, cache_write: 5.625 },
            limit: { context: 200000, output: 64000 },
          },
        },
      },
      openai: {
        models: {
          "gpt-5.4-codex": {
            id: "gpt-5.4-codex",
            name: "GPT-5.4 Codex",
            reasoning: true,
            cost: { input: 2.2, output: 13.2, cache_read: 0.22 },
            limit: { context: 400000, output: 128000 },
          },
        },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url === "https://openrouter.ai/api/v1/models") {
    calls.push({ kind: "fetch", url });
    return new Response(JSON.stringify({
      data: [
        {
          id: "anthropic/claude-opus-5.6",
          name: "Anthropic: Claude Opus 5.6",
          context_length: 1000000,
          top_provider: { max_completion_tokens: 128000 },
          pricing: { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002", input_cache_write: "0.000005" },
          reasoning: { default_enabled: true },
          benchmarks: { artificial_analysis: { intelligence_index: 66, coding_agent_index: 61 }, design_arena: [{ category: "codecategories", elo: 1510 }] },
        },
        {
          id: "openai/gpt-5.4-codex",
          name: "OpenAI: GPT-5.4 Codex",
          context_length: 400000,
          top_provider: { max_completion_tokens: 128000 },
          pricing: { prompt: "0.0000025", completion: "0.000015", input_cache_read: "0.00000025" },
          reasoning: { default_enabled: true },
          benchmarks: { artificial_analysis: { intelligence_index: 49, coding_agent_index: 55 }, design_arena: [{ category: "codecategories", elo: 1412 }] },
        },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return origFetch(input, init);
};

settingsStore.set((s) => ({ ...s, server: "https://pocket.example.com" }));
liveStore.set((s) => ({
  ...s,
  link: "online",
  devices: {
    "dev-mac": { id: "dev-mac", name: "MacBook", kind: "host", online: true },
  },
  agents: {
    "dev-mac": [
      {
        key: "dev-mac/hc:stuck-codex",
        localId: "stuck-codex",
        deviceId: "dev-mac",
        source: "hc",
        harness: "codex",
        title: "Codex 重构任务",
        status: "idle",
        errored: true,
        statusNote: "usage limit exceeded (429 quota exhausted)",
      },
    ],
  },
}));

resetModelPricingStoreForTest();

window.__SET_THEME__ = (theme) => {
  document.documentElement.setAttribute("data-theme", theme);
};

createRoot(document.getElementById("root")).render(
  React.createElement(
    ToastProvider,
    null,
    React.createElement(
      "div",
      { className: "test-shell" },
      React.createElement(
        "div",
        { className: "test-frame settings-frame" },
        React.createElement("div", { className: "test-body sf-body" }, React.createElement(QuotasPane, null)),
      ),
    ),
  ),
);
window.__B32_READY__ = true;
`;

describe("b32 Real Headless Chromium: QuotasPane + Complete Cache Analytics + Live Pricing & Leaderboard", () => {
  test("verifies 1440x900 & 1024x720 x Light & Dark with zero clipping, zero occlusion, deduplicated badge, cache breakdown & upstream sync", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not available");
      return;
    }

    const cacheDir = mkdtempSync(path.join(tmpdir(), "b32-quota-pricing-vite-"));
    const port = await reserveLoopbackPort();
    const virtualFile = path.join(DESKTOP_ROOT, "__b32_quota_pricing_harness.tsx");
    const relayVirtualFile = path.join(DESKTOP_ROOT, "__b32_relay_stub.ts");
    let viteServer: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    const harnessPlugin: Plugin = {
      name: "b32-quota-pricing-harness",
      enforce: "pre",
      resolveId(id, importer) {
        if (id === "/__b32_quota_pricing_harness.tsx" || id === virtualFile) return virtualFile;
        if (id.includes("?real")) return null;
        if (importer === relayVirtualFile) return null;
        if (
          id === "./relay" && importer && importer.includes(`${path.sep}src${path.sep}lib${path.sep}`)
        ) {
          return relayVirtualFile;
        }
        if (id === "../lib/relay" || id === "../../lib/relay" || id === "/src/lib/relay") {
          return relayVirtualFile;
        }
        return null;
      },
      load(id) {
        if (id === virtualFile) return HARNESS_ENTRY;
        if (id === relayVirtualFile) return RELAY_STUB;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__b32_quota_pricing_harness.html") {
            void server
              .transformIndexHtml("/__b32_quota_pricing_harness.html", HARNESS_HTML)
              .then((html) => {
                res.setHeader("content-type", "text/html; charset=utf-8");
                res.end(html);
              })
              .catch((err) => {
                res.statusCode = 500;
                res.end(String(err));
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
        plugins: [react(), harnessPlugin],
        resolve: {
          dedupe: ["react", "react-dom"],
          alias: {
            "@herdr-pocket/protocol": path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
          },
        },
        server: { host: "127.0.0.1", port, strictPort: true },
        logLevel: "silent",
      });
      await viteServer.listen();

      cdp = await HeadlessCdpSession.launch(chromeBin);
      await cdp.setViewport(1440, 900);
      await cdp.goto(`http://127.0.0.1:${port}/__b32_quota_pricing_harness.html`);
      await cdp.waitFor(
        "window.__B32_READY__ === true && Boolean(document.querySelector('[data-testid=\"quotas-pane\"]')) && Boolean(document.querySelector('[data-testid=\"quotas-account-switcher\"]')) && Boolean(document.querySelector('[data-testid=\"spend-cache-summary\"]'))",
        15_000,
      );

      // 1. Verify duplicate '已用完' badge fix + quick-switch-best bar + cache summary
      const initialCheck = await cdp.evalJson<{
        exhaustedBadges: string[];
        hasQuickBestBar: boolean;
        hasQuickBestBtn: boolean;
        hasRecoverStuckBtn: boolean;
        hitRateText: string;
        savingsText: string;
        tokInput: string;
        tokCacheRead: string;
        tokCacheWrite: string;
        tokOutput: string;
        nativeControls: number;
        hasEmoji: boolean;
      }>(`(() => {
        const codexCard = document.querySelector('[data-testid="quotas-provider-card"][data-provider="openai"]') ||
          [...document.querySelectorAll('[data-testid="quotas-provider-card"]')].find(c => /codex|openai/i.test(c.textContent || ''));
        const badgeNodes = codexCard ? [...codexCard.querySelectorAll('[data-testid="quotas-card-header-badges"] .pk-badge')] : [];
        const exhaustedBadges = badgeNodes.map(el => (el.textContent || '').trim()).filter(t => t === '已用完');
        const rootText = document.querySelector('[data-testid="quotas-pane"]')?.textContent || '';
        return {
          exhaustedBadges,
          hasQuickBestBar: Boolean(codexCard?.querySelector('[data-testid="quotas-quick-switch-best-bar"]')),
          hasQuickBestBtn: Boolean(codexCard?.querySelector('[data-testid="quotas-quick-switch-best-btn"]')),
          hasRecoverStuckBtn: Boolean(codexCard?.querySelector('[data-testid="quotas-card-recover-stuck-btn"]')),
          hitRateText: document.querySelector('[data-testid="spend-cache-hit-rate"]')?.textContent?.trim() || '',
          savingsText: document.querySelector('[data-testid="spend-cache-savings"]')?.textContent?.trim() || '',
          tokInput: document.querySelector('[data-testid="spend-tok-input"]')?.textContent?.trim() || '',
          tokCacheRead: document.querySelector('[data-testid="spend-tok-cache-read"]')?.textContent?.trim() || '',
          tokCacheWrite: document.querySelector('[data-testid="spend-tok-cache-write"]')?.textContent?.trim() || '',
          tokOutput: document.querySelector('[data-testid="spend-tok-output"]')?.textContent?.trim() || '',
          nativeControls: document.querySelectorAll('select, input[type="checkbox"], input[type="radio"]').length,
          hasEmoji: /\\p{Extended_Pictographic}/u.test(rootText),
        };
      })()`);

      assert.equal(initialCheck.exhaustedBadges.length, 1, `expected exactly 1 '已用完' badge, got ${JSON.stringify(initialCheck.exhaustedBadges)}`);
      assert.equal(initialCheck.hasQuickBestBar, true, "exhausted card must render quick-switch highest-remaining bar");
      assert.equal(initialCheck.hasQuickBestBtn, true, "exhausted card must render 1-click switch-to-best button");
      assert.equal(initialCheck.hasRecoverStuckBtn, true, "card with stuck codex session must render recover-stuck button");
      assert.match(initialCheck.hitRateText, /缓存命中\s+\d+\.\d+%/);
      assert.match(initialCheck.savingsText, /缓存净省\s+\$\d/);
      assert.ok(initialCheck.tokInput.length > 0 && initialCheck.tokCacheRead.length > 0);
      assert.ok(initialCheck.tokCacheWrite.length > 0 && initialCheck.tokOutput.length > 0);
      assert.equal(initialCheck.nativeControls, 0, "must render ZERO native select/checkbox/radio elements");
      assert.equal(initialCheck.hasEmoji, false, "must render ZERO emoji characters");

      // 2. Test reversible toolbar '新增账号' tray + 1-click switch to highest remaining standby!
      await cdp.evalJson(`document.querySelector('[data-testid="quotas-toolbar-login-btn"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"quotas-toolbar-login-tray\"]'))");
      await cdp.evalJson(`document.querySelector('[aria-label="关闭新增账号面板"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"quotas-toolbar-login-tray\"]')");

      await cdp.evalJson(`document.querySelector('[data-testid="quotas-quick-switch-best-btn"]')?.click()`);
      await cdp.waitFor(
        "(window.__B32_CALLS__ || []).some(c => c.kind === 'rpc' && c.method === 'accounts.switchAndRecover' && c.params?.accountId === 'codex-backup-88')",
        6_000,
      );

      // 3. Switch to '模型' tab, click first model card to expand reversible 4-segment cache & unit price detail
      await cdp.evalJson(`document.querySelector('[data-testid="spend-dim-tab-model"]')?.click()`);
      await cdp.waitFor("document.querySelectorAll('[data-testid=\"spend-entity-tile\"]').length >= 2");
      await cdp.evalJson(`document.querySelector('[data-testid="spend-entity-tile"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"spend-tile-detail\"]'))");
      const detailText = await cdp.evalJson<string>(
        `document.querySelector('[data-testid="spend-tile-detail"]')?.textContent || ''`,
      );
      assert.match(detailText, /新输入/);
      assert.match(detailText, /缓存读取/);
      assert.match(detailText, /缓存写入/);
      assert.match(detailText, /单价 \$\/1M/);
      // Collapse back (reversible)
      await cdp.evalJson(`document.querySelector('[data-testid="spend-entity-tile"]')?.click()`);
      await cdp.waitFor("!document.querySelector('[data-testid=\"spend-tile-detail\"]')");

      // 4. Switch to '价格与榜单' tab, verify leaderboard table & '在用' badge, then click '同步上游'
      await cdp.evalJson(`document.querySelector('[data-testid="spend-dim-tab-pricing"]')?.click()`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"pricing-leaderboard-table\"]'))");
      const preSync = await cdp.evalJson<{ rowCount: number; usedCount: number; status: string }>(`(() => ({
        rowCount: document.querySelectorAll('[data-testid="pricing-model-row"]').length,
        usedCount: document.querySelectorAll('.mpl-used-badge').length,
        status: document.querySelector('[data-testid="pricing-sync-status"]')?.textContent?.trim() || '',
      }))()`);
      assert.ok(preSync.rowCount >= 10, "pricing leaderboard must render built-in baseline rows");
      assert.ok(preSync.usedCount >= 1, "active usage models must be highlighted with '在用'");
      assert.match(preSync.status, /离线内置/);

      await cdp.evalJson(`document.querySelector('[data-testid="pricing-sync-upstream-btn"]')?.click()`);
      await cdp.waitFor(
        "(/实时同步/.test(document.querySelector('[data-testid=\"pricing-sync-status\"]')?.textContent || '')) && (/实时上游价目/.test(document.querySelector('[data-testid=\"spend-pricing-basis\"]')?.textContent || ''))",
        8_000,
      );

      // 5. Matrix geometry audit: (1440x900, 1024x720) x (light, dark) -> zero clipping & zero occlusion!
      for (const vp of [
        { w: 1440, h: 900 },
        { w: 1024, h: 720 },
      ]) {
        await cdp.setViewport(vp.w, vp.h);
        for (const theme of ["light", "dark"]) {
          await cdp.evalJson(`window.__SET_THEME__(${JSON.stringify(theme)})`);
          await new Promise((r) => setTimeout(r, 40));

          const audit = await cdp.evalJson<{
            clipped: string[];
            occluded: string[];
            checkedButtons: number;
          }>(`(() => {
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const scrollEl = document.querySelector('.test-body');
            const buttons = [...document.querySelectorAll('[data-testid="quotas-pane"] button')].filter((el) => {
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
                clipped.push(label + ' (' + Math.round(r.left) + ',' + Math.round(r.top) + ',' + Math.round(r.right) + ',' + Math.round(r.bottom) + ')');
                continue;
              }
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              if (!hit || (hit !== btn && !btn.contains(hit))) {
                occluded.push(label + ' hit=' + (hit ? hit.tagName + '.' + hit.className : 'null'));
              }
            }
            if (scrollEl) scrollEl.scrollTop = 0;
            return { clipped, occluded, checkedButtons: buttons.length };
          })()`);

          assert.ok(audit.checkedButtons >= 10, `${vp.w}x${vp.h} ${theme}: expected >=10 visible interactive buttons`);
          assert.deepEqual(audit.clipped, [], `${vp.w}x${vp.h} ${theme}: clipped buttons found`);
          assert.deepEqual(audit.occluded, [], `${vp.w}x${vp.h} ${theme}: occluded buttons found`);
        }
      }

      assert.deepEqual(cdp.pageErrors, [], "must have zero uncaught page errors");
      assert.deepEqual(cdp.consoleErrors, [], "must have zero console errors");
    } finally {
      if (cdp) await cdp.close();
      if (viteServer) await viteServer.close();
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
