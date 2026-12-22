/**
 * Permanent real-Chrome regression test for Part 4:
 * `设置 › 订阅与额度 › API 花费与分布` must NEVER jump/clamp `.sf-body.scrollTop` upwards
 * when switching windows (`30天 -> 今日` with in-flight empty loading snapshot),
 * switching dimensions (`项目` 8 tiles / 4 rows -> `工具` 3 tiles / 2 rows -> `模型` 2 tiles / 1 row),
 * or clicking heat-grid cells / tiles while scrolled to the bottom of `.sf-body`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import {
  findHeadlessChromeBinary,
  HeadlessCdpSession,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");

test("SpendOverviewPanel inside bottom-scrolled .sf-body keeps |ΔscrollTop| <= 1px across window loading, dimension switch, and heat-cell clicks", async (t) => {
  const chromeBin = findHeadlessChromeBinary();
  if (!chromeBin) {
    t.skip("Headless Chromium binary unavailable in this environment");
    return;
  }

  const harnessEntry = `
    import React, { useState } from "react";
    import { createRoot } from "react-dom/client";
    import "./src/styles/tokens.css";
    import "./src/styles/app.css";
    import "./src/styles/settings-frame.css";
    import { SpendOverviewPanel } from "./src/components/SpendOverviewPanel";
    import type { AggregatedHostUsage } from "./src/lib/hostUsageStore";
    import type { HostUsageWindow } from "@herdr-pocket/protocol";

    function makeDays(count: number, scale: number) {
      return Array.from({ length: count }, (_, idx) => ({
        key: "2026-12-" + String((idx % 28) + 1).padStart(2, "0"),
        label: "Day " + (idx + 1),
        costUsd: Number(((idx % 5) * 2.4 * scale + 0.8).toFixed(2)),
        sessions: 2 + (idx % 4),
        input: 120_000 * (idx + 1),
        output: 42_000 * (idx + 1),
        cacheRead: 30_000 * (idx + 1),
        cacheWrite: 0,
      }));
    }

    const USAGE_30D: AggregatedHostUsage = {
      window: "30d",
      available: true,
      loading: false,
      anyLoaded: true,
      updatedAt: 1,
      total: { costUsd: 184.6, sessions: 96, prompts: 0, steps: 0, key: "total", label: "total", input: 12_400_000, output: 3_900_000, cacheRead: 2_100_000, cacheWrite: 0 },
      byDay: makeDays(28, 1),
      byProject: Array.from({ length: 8 }, (_, i) => ({
        key: "proj-" + i,
        label: "project-alpha-" + (i + 1),
        costUsd: Number((38 - i * 3.5).toFixed(2)),
        sessions: 14 - i,
        prompts: 0,
        steps: 0,
        input: 1_200_000,
        output: 380_000,
        cacheRead: 200_000,
        cacheWrite: 0,
      })),
      byHarness: [
        { key: "claude", label: "Claude", costUsd: 112.4, sessions: 56, prompts: 0, steps: 0, input: 8_000_000, output: 2_400_000, cacheRead: 1_500_000, cacheWrite: 0 },
        { key: "codex", label: "Codex", costUsd: 52.2, sessions: 28, prompts: 0, steps: 0, input: 3_200_000, output: 1_100_000, cacheRead: 400_000, cacheWrite: 0 },
        { key: "gemini", label: "Gemini", costUsd: 20.0, sessions: 12, prompts: 0, steps: 0, input: 1_200_000, output: 400_000, cacheRead: 200_000, cacheWrite: 0 },
      ],
      byModel: [
        { key: "claude-opus-4-6", label: "claude-opus-4-6", costUsd: 132.4, sessions: 64, prompts: 0, steps: 0, input: 9_100_000, output: 2_800_000, cacheRead: 1_700_000, cacheWrite: 0 },
        { key: "gpt-5.3-codex", label: "gpt-5.3-codex", costUsd: 52.2, sessions: 32, prompts: 0, steps: 0, input: 3_300_000, output: 1_100_000, cacheRead: 400_000, cacheWrite: 0 },
      ],
    };

    // Exact Frame-0 state returned by aggregateMultiHostUsage before useEffect dispatches RPC.
    const USAGE_FRAME0_UNCACHED: AggregatedHostUsage = {
      window: "24h",
      available: false,
      loading: false,
      anyLoaded: false,
      updatedAt: 0,
      total: { key: "total", label: "total", costUsd: 0, sessions: 0, prompts: 0, steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      byDay: [],
      byProject: [],
      byHarness: [],
      byModel: [],
    };

    const USAGE_LOADING_EMPTY: AggregatedHostUsage = {
      ...USAGE_FRAME0_UNCACHED,
      loading: true,
    };

    const USAGE_24H: AggregatedHostUsage = {
      window: "24h",
      available: true,
      loading: false,
      anyLoaded: true,
      updatedAt: 2,
      total: { key: "total", label: "total", costUsd: 8.4, sessions: 5, prompts: 0, steps: 0, input: 420_000, output: 110_000, cacheRead: 80_000, cacheWrite: 0 },
      byDay: makeDays(1, 0.5),
      byProject: [
        { key: "proj-0", label: "herdr-pocket", costUsd: 6.2, sessions: 4, prompts: 0, steps: 0, input: 300_000, output: 80_000, cacheRead: 60_000, cacheWrite: 0 },
        { key: "proj-1", label: "relay-ops", costUsd: 2.2, sessions: 1, prompts: 0, steps: 0, input: 120_000, output: 30_000, cacheRead: 20_000, cacheWrite: 0 },
      ],
      byHarness: [
        { key: "claude", label: "Claude", costUsd: 8.4, sessions: 5, prompts: 0, steps: 0, input: 420_000, output: 110_000, cacheRead: 80_000, cacheWrite: 0 },
      ],
      byModel: [
        { key: "claude-opus-4-6", label: "claude-opus-4-6", costUsd: 8.4, sessions: 5, prompts: 0, steps: 0, input: 420_000, output: 110_000, cacheRead: 80_000, cacheWrite: 0 },
      ],
    };

    function Harness() {
      const [win, setWin] = useState<HostUsageWindow>("30d");
      const [usage, setUsage] = useState<AggregatedHostUsage>(USAGE_30D);

      const handleWindowChange = (next: HostUsageWindow) => {
        setWin(next);
        if (next === "24h") {
          // Stage 1: Frame-0 before RPC begins (available:false, loading:false, anyLoaded:false)
          setUsage(USAGE_FRAME0_UNCACHED);
          // Stage 2: In-flight RPC loading state
          window.setTimeout(() => setUsage(USAGE_LOADING_EMPTY), 60);
          // Stage 3: RPC resolved
          window.setTimeout(() => setUsage(USAGE_24H), 140);
        } else {
          setUsage(USAGE_30D);
        }
      };

      return (
        <div className="settings-frame" style={{ position: "relative", top: 0, left: 0, transform: "none", width: 820, height: 680 }}>
          <div className="sf-main">
            <div className="sf-body" data-testid="sf-body-scroll">
              <div className="sf-page" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                <div style={{ height: 520, borderRadius: 12, border: "1px solid var(--divider)", background: "var(--surface-2)", padding: 16 }}>
                  订阅额度占位卡片（确保 API 花费与分布位于滚屏底部）
                </div>
                <SpendOverviewPanel
                  usage={usage}
                  window={win}
                  onWindowChange={handleWindowChange}
                />
              </div>
            </div>
          </div>
        </div>
      );
    }

    createRoot(document.getElementById("root")!).render(<Harness />);
    (window as unknown as Record<string, unknown>).__SPEND_READY__ = true;
  `;

  const virtualFile = path.join(DESKTOP_ROOT, "__p0_spend_zero_jump_harness.tsx");
  const virtualPlugin: Plugin = {
    name: "hp-spend-zero-jump-harness",
    resolveId(id) {
      if (id === "/__p0_spend_zero_jump_harness.tsx" || id === virtualFile) return virtualFile;
      return null;
    },
    load(id) {
      if (id === virtualFile) return harnessEntry;
      return null;
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/__p0_spend_zero_jump_harness.html") {
          const rawHtml =
            '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__p0_spend_zero_jump_harness.tsx"></script></body></html>';
          void server
            .transformIndexHtml("/__p0_spend_zero_jump_harness.html", rawHtml)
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

  const port = await reserveLoopbackPort();
  const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-spend-jump-"));
  let vite: ViteDevServer | null = null;
  let cdp: HeadlessCdpSession | null = null;

  try {
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      plugins: [react(), virtualPlugin],
      resolve: {
        dedupe: ["react", "react-dom"],
        alias: {
          "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts"),
        },
      },
      server: { host: "127.0.0.1", port, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();

    cdp = await HeadlessCdpSession.launch(chromeBin);
    await cdp.setViewport(1024, 760);
    await cdp.goto(`http://127.0.0.1:${port}/__p0_spend_zero_jump_harness.html`);
    await cdp.waitFor("window.__SPEND_READY__ === true && Boolean(document.querySelector('[data-testid=\"spend-heat-grid\"]'))");

    // Scroll `.sf-body` all the way to the bottom.
    const beforeScrollTop = await cdp.evalJson<number>(`(() => {
      const el = document.querySelector('[data-testid="sf-body-scroll"]');
      el.scrollTop = el.scrollHeight;
      return el.scrollTop;
    })()`);
    assert.ok(beforeScrollTop > 100, `Expected non-trivial bottom scrollTop, got ${beforeScrollTop}`);

    // 1. Click `今日` -> check Frame-0 (available:false, loading:false, anyLoaded:false), then mid-loading, then resolved!
    await cdp.evalJson(`(() => {
      const btn = [...document.querySelectorAll('.spend-seg-btn')].find(b => b.textContent?.trim() === '今日');
      btn?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      btn?.click();
    })()`);
    await new Promise((r) => setTimeout(r, 15));
    const frame0 = await cdp.evalJson<{ scrollTop: number; hasHeat: boolean; isRefreshing: boolean }>(`(() => ({
      scrollTop: document.querySelector('[data-testid="sf-body-scroll"]').scrollTop,
      hasHeat: Boolean(document.querySelector('[data-testid="spend-heat-grid"]')),
      isRefreshing: document.querySelector('[data-testid="quotas-spend-panel"]').classList.contains('is-refreshing'),
    }))()`);
    assert.equal(frame0.hasHeat, true, "Frame-0 (!anyLoaded, !loading) must keep heat grid mounted without flashing empty");
    assert.equal(frame0.isRefreshing, true, "Frame-0 must enter refreshing state");
    assert.ok(
      Math.abs(frame0.scrollTop - beforeScrollTop) <= 1,
      `Scroll jumped on Frame-0: before=${beforeScrollTop}, frame0=${frame0.scrollTop}`,
    );

    await new Promise((r) => setTimeout(r, 70));
    const midLoading = await cdp.evalJson<{ scrollTop: number; hasHeat: boolean; isRefreshing: boolean }>(`(() => ({
      scrollTop: document.querySelector('[data-testid="sf-body-scroll"]').scrollTop,
      hasHeat: Boolean(document.querySelector('[data-testid="spend-heat-grid"]')),
      isRefreshing: document.querySelector('[data-testid="quotas-spend-panel"]').classList.contains('is-refreshing'),
    }))()`);
    assert.equal(midLoading.hasHeat, true, "Heat grid must stay mounted during window RPC fetch");
    assert.equal(midLoading.isRefreshing, true, "Refreshing visual indicator should be active");
    assert.ok(
      Math.abs(midLoading.scrollTop - beforeScrollTop) <= 1,
      `Scroll jumped during loading: before=${beforeScrollTop}, during=${midLoading.scrollTop}`,
    );

    await cdp.waitFor("document.querySelector('[data-testid=\"spend-total-usd\"]')?.textContent?.trim() === '$8.40'");
    const after24h = await cdp.evalJson<number>(`document.querySelector('[data-testid="sf-body-scroll"]').scrollTop`);
    assert.ok(
      Math.abs(after24h - beforeScrollTop) <= 1,
      `Scroll jumped after 24h resolved: before=${beforeScrollTop}, after=${after24h}`,
    );

    // Switch back to 30天 and verify dimension switches (`工具`, `模型`, `项目`) keep |ΔscrollTop| <= 1.
    for (const label of ["30天", "工具", "模型", "项目"]) {
      const selector = label === "30天" ? ".spend-seg-btn" : ".spend-dim-btn";
      await cdp.evalJson(`(() => {
        const btn = [...document.querySelectorAll(${JSON.stringify(selector)})].find(b => b.textContent?.trim() === ${JSON.stringify(label)});
        btn?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        btn?.click();
      })()`);
      await new Promise((r) => setTimeout(r, 30));
      const curTop = await cdp.evalJson<number>(`document.querySelector('[data-testid="sf-body-scroll"]').scrollTop`);
      assert.ok(
        Math.abs(curTop - beforeScrollTop) <= 1,
        `Scroll jumped on clicking "${label}": before=${beforeScrollTop}, after=${curTop}`,
      );
    }

    // Click several heat-grid cells and tiles -> |ΔscrollTop| <= 1.
    for (const idx of [0, 7, 13, 27]) {
      await cdp.evalJson(`(() => {
        const cell = document.querySelectorAll('.spend-heat-cell')[${idx}];
        cell?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        cell?.click();
      })()`);
      await new Promise((r) => setTimeout(r, 20));
      const curTop = await cdp.evalJson<number>(`document.querySelector('[data-testid="sf-body-scroll"]').scrollTop`);
      assert.ok(
        Math.abs(curTop - beforeScrollTop) <= 1,
        `Scroll jumped on clicking heat cell #${idx}: before=${beforeScrollTop}, after=${curTop}`,
      );
    }

    assert.deepEqual(cdp.pageErrors, []);
    assert.deepEqual(cdp.consoleErrors, []);
  } finally {
    if (cdp) await cdp.close();
    if (vite) await vite.close();
    fs.rmSync(viteCacheDir, { recursive: true, force: true });
  }
});
