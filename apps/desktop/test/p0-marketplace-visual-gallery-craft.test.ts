/**
 * Permanent P0 Real Vite + Headless Chrome CDP acceptance suite for v0.3.46-beta.7:
 * Extension Marketplace Minimalist Visual Cover Gallery Redesign.
 *
 * ZERO `readFileSync`, ZERO `.tsx`/`.css` source-grep! Every assertion measures real
 * computed layout geometry, bounding boxes, dark-mode surface luminance, `elementFromPoint`
 * hit-testing, full-card clicks, 2-column detail rendering, keyboard back (`Alt+ArrowLeft` /
 * `Escape`), and focus restoration in Chromium.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;
const EXPECTED_PLUGINS_CANVAS_WIDTH_PX = 1152;
const EXPECTED_DETAIL_ASIDE_WIDTH_PX = 232;
const MAX_SAME_ROW_HEIGHT_DELTA_PX = 2;
const MIN_CARD_COVER_HEIGHT_PX = 100;
const MAX_DETAIL_BANNER_HEIGHT_PX = 224;
const MIN_SECTION_GAP_PX = 28;
const MIN_FOOTER_SLOT_GAP_PX = 6;
const DARK_SURFACE_MAX_CHANNEL = 90;

describe("P0 Beta.7: Extension Marketplace Minimalist Visual Cover Gallery Craft", () => {
  test("Real Chrome: 1152px wide canvas, 3-row header, 1/2/3/4-col equal-height cover gallery, 2-col detail, Alt+ArrowLeft focus restore, Light+Dark 0-clip/0-occlusion", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import * as Tooltip from "@radix-ui/react-tooltip";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import "./src/styles/settings-frame.css";
      import "./src/styles/theme-store.css";
      import "./src/styles/plugin-media.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { SettingsFrame } from "./src/views/settings/SettingsFrame";
      import { openSettingsFrame } from "./src/shell/shellStore";
      import { assistantStore } from "./src/lib/assistant";
      import { settingsStore } from "./src/lib/store";
      import { installBuiltInPluginPack } from "./src/lib/extensions";
      import { OFFICIAL_SOURCE_ID, refreshThemeSource } from "./src/lib/themes";
      import { ACTION_CHAIN_PLUGIN_PACK } from "@herdr-pocket/protocol";

      class DummySocket {
        readyState = 1;
        addEventListener() {}
        removeEventListener() {}
        close() {}
        send() {}
      }
      (window as unknown as Record<string, unknown>).WebSocket = DummySocket;

      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.includes("/v1/assistant/plugins/configs") && method === "GET") {
          return new Response(
            JSON.stringify({
              configs: {
                "image-gen": {
                  values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
                  secrets: { apiKey: { set: true, hint: "9001" } },
                  health: { ok: true, state: "ready", message: "接口已就绪" },
                },
              },
              health: {
                "image-gen": { ok: true, state: "ready", message: "接口已就绪" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("raw.githubusercontent.com") || url.includes("cdn.jsdelivr.net") || url.includes("gh-proxy")) {
          return new Response(
            JSON.stringify({
              schemaVersion: 1,
              store: { id: "official", name: "Official" },
              updatedAt: "2026-12-22T00:00:00Z",
              themes: [],
              iconThemes: [],
              plugins: [
                {
                  id: "feishu-group-bot",
                  kind: "plugin",
                  name: "Feishu Group Bot",
                  nameZh: "飞书群机器人",
                  version: "2.0.0",
                  author: { name: "Herdr Pocket" },
                  license: "MIT",
                  category: "webhook",
                  icon: "bell",
                  description: "Push assistant alerts to Feishu group chats.",
                  descriptionZh: "推送进度与提醒到飞书工作群",
                  tags: ["feishu", "webhook"],
                  platforms: ["desktop", "mobile"],
                  path: "plugins/feishu-group-bot/plugin.json",
                  sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/v1/assistant/settings")) {
          if ((method === "POST" || method === "PUT" || method === "PATCH") && init?.body) {
            const patch = JSON.parse(String(init.body));
            const merged = { ...assistantStore.get().settings, ...patch };
            return new Response(JSON.stringify(merged), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify(assistantStore.get().settings), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/v1/assistant/")) {
          return new Response(JSON.stringify(assistantStore.get().settings), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return origFetch(input, init);
      };

      settingsStore.set({
        server: "https://pocket.example.com",
        deviceId: "desktop-beta7-gallery-qa",
      });
      assistantStore.set({
        loaded: true,
        ready: true,
        settings: {
          confirm: "never",
          actionChainEnabled: true,
          actionChainBackend: {
            provider: "openai_json",
            baseUrl: "https://decision.example.com/v1",
            model: "decision-4b",
          },
          plugins: {
            herdr: true,
            uniflo: true,
            "image-gen": true,
            "sticker-studio": true,
            "diagram-craft": true,
          },
          pluginConfigs: {
            "image-gen": {
              values: { provider: "openai_compat", baseUrl: "https://api.example.com/v1", model: "gpt-image-1" },
              secrets: { apiKey: { set: true, hint: "9001" } },
              health: { ok: true, state: "ready", message: "接口已就绪" },
            },
          },
          webhooks: [],
        },
      });

      // Install Action-Chain + 3 notification templates so installed footer density & all sections render live.
      installBuiltInPluginPack(ACTION_CHAIN_PLUGIN_PACK, true);
      for (const pack of [
        {
          schemaVersion: 1 as const,
          kind: "plugin" as const,
          id: "feishu-group-bot",
          name: "Feishu Group Bot",
          nameZh: "飞书群机器人",
          version: "1.0.0",
          author: { name: "Herdr Pocket" },
          license: "MIT" as const,
          category: "webhook" as const,
          icon: "bell" as const,
          description: "Push assistant alerts to Feishu group chats.",
          descriptionZh: "推送进度与提醒到飞书工作群",
          tags: ["feishu", "webhook"],
          platforms: ["desktop" as const, "mobile" as const],
          webhookPreset: {
            defaultName: "飞书群机器人",
            description: "推送重要进度到飞书群",
            urlPlaceholder: "https://hooks.example.com/feishu",
          },
        },
        {
          schemaVersion: 1 as const,
          kind: "plugin" as const,
          id: "dingtalk-group-bot",
          name: "DingTalk Group Bot",
          nameZh: "钉钉群机器人",
          version: "1.0.0",
          author: { name: "Herdr Pocket" },
          license: "MIT" as const,
          category: "webhook" as const,
          icon: "bell" as const,
          description: "Push assistant alerts to DingTalk group chats.",
          descriptionZh: "推送关键结论到钉钉工作群",
          tags: ["dingtalk", "webhook"],
          platforms: ["desktop" as const, "mobile" as const],
          webhookPreset: {
            defaultName: "钉钉群机器人",
            description: "推送重要结论到钉钉群",
            urlPlaceholder: "https://hooks.example.com/dingtalk",
          },
        },
        {
          schemaVersion: 1 as const,
          kind: "plugin" as const,
          id: "bark-ios-push",
          name: "Bark iOS Push",
          nameZh: "Bark iOS 推送",
          version: "1.0.0",
          author: { name: "Herdr Pocket" },
          license: "MIT" as const,
          category: "webhook" as const,
          icon: "bell" as const,
          description: "Push urgent alerts to iPhone via Bark.",
          descriptionZh: "将紧急提醒即时推送到 iPhone",
          tags: ["bark", "webhook"],
          platforms: ["desktop" as const, "mobile" as const],
          webhookPreset: {
            defaultName: "Bark iOS 推送",
            description: "即时推送到 iPhone",
            urlPlaceholder: "https://hooks.example.com/bark",
          },
        },
      ]) {
        installBuiltInPluginPack(pack, true);
      }

      // Install a third-party command pack (no dedicated detail view) to verify zero dead "管理" button.
      installBuiltInPluginPack(
        {
          schemaVersion: 1 as const,
          kind: "plugin" as const,
          id: "custom-thirdparty-pack",
          name: "Custom Slash Pack",
          nameZh: "自定义命令包",
          version: "1.0.0",
          author: { name: "Community" },
          license: "MIT" as const,
          category: "commands" as const,
          icon: "code" as const,
          description: "Custom slash commands without dedicated detail view.",
          descriptionZh: "自定义快捷指令集合",
          tags: ["commands"],
          platforms: ["desktop" as const],
          commands: [{ name: "/ping", description: "快速探活", template: "请快速探活并汇报当前主机状态" }],
        },
        true,
      );

      // Populate official catalog through the real refreshThemeSource pipeline so feishu-group-bot v2.0.0 updateAvailable activates.
      void refreshThemeSource(OFFICIAL_SOURCE_ID, { staggerMs: 0, freshnessWindowMs: 0 });

      openSettingsFrame("plugins");

      function Beta7Harness() {
        return (
          <Tooltip.Provider>
            <ToastProvider>
              <SettingsFrame
                onPairPhone={() => undefined}
                onConnectRelay={() => undefined}
                onAddComputer={() => undefined}
                onReopenGuide={() => undefined}
              />
            </ToastProvider>
          </Tooltip.Provider>
        );
      }

      createRoot(document.getElementById("root")!).render(<Beta7Harness />);
      (window as unknown as Record<string, unknown>).__BETA7_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__beta7_gallery_craft_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-beta7-gallery-craft-harness",
      resolveId(id) {
        if (id === "/__beta7_gallery_craft_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__beta7_gallery_craft_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__beta7_gallery_craft_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__beta7_gallery_craft_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-beta7-gallery-"));
    let vite: ViteDevServer | null = null;
    let cdp: HeadlessCdpSession | null = null;

    t.after(async () => {
      await cdp?.close();
      vite?.httpServer?.closeAllConnections?.();
      await vite?.close();
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: CLEANUP_MAX_RETRIES,
        retryDelay: CLEANUP_RETRY_DELAY_MS,
      });
    });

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
    await cdp.setViewport(1440, 900);
    await cdp.goto(`http://127.0.0.1:${port}/__beta7_gallery_craft_harness.html`);
    await cdp.waitFor(
      "window.__BETA7_READY__ === true && document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15 && Boolean(document.querySelector('[data-testid=\"ext-plugin-update-btn-feishu-group-bot\"]'))",
    );
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    // 1. 1440x900 Light: 1152px wide canvas, 3-row header alignment, 4-col gallery, equal row heights, 0 pill badges, 0 footer collisions
    const wideAudit = await cdp.evalJson<{
      hasPluginsWide: boolean;
      sfPageW: number;
      assistantCols: number;
      sharedCols: number;
      workflowCols: number;
      nestedGroupHeads: number;
      sectionGapPx: number;
      row2SameLine: boolean;
      row2HeightDelta: number;
      row2TabsLeftOfSearch: boolean;
      row3IconCount: number;
      row3BorderRadius: string;
      row3ActiveUnderline: string;
      totalGalleryCards: number;
      badCoverCards: string[];
      sameRowMaxDeltaPx: number;
      footerIssues: string[];
      pkBadgesInCards: number;
      hasRetiredWord: boolean;
    }>(`(() => {
      const frame = document.querySelector('.settings-frame');
      const sfPage = document.querySelector('.settings-frame .sf-page');
      const stage = document.querySelector('[data-testid="marketplace-catalog-stage"]');
      const asstGrid = document.querySelector('[data-testid="mkt-section-assistant-sdk"] .mkt-gallery-grid');
      const sharedGrid = document.querySelector('[data-testid="mkt-section-shared"] .mkt-gallery-grid');
      const workflowGrid = document.querySelector('[data-testid="agent-workflow-plugins"]');
      const tabs = document.querySelector('.ext-mkt-tabs');
      const search = document.querySelector('[data-testid="marketplace-search-box"]');
      const tabsR = tabs.getBoundingClientRect();
      const searchR = search.getBoundingClientRect();
      const audPills = [...document.querySelectorAll('.mkt-audience-pill')];
      const audActiveCs = getComputedStyle(audPills[0]);

      const countCols = (el) => el ? getComputedStyle(el).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length : 0;

      const secs = [...document.querySelectorAll('[data-testid="marketplace-catalog-stage"] > .ext-mkt-sec')];
      let sectionGapPx = 0;
      if (secs.length >= 2) {
        sectionGapPx = Math.round(secs[1].getBoundingClientRect().top - secs[0].getBoundingClientRect().bottom);
      }

      const cards = [...document.querySelectorAll('.mkt-card')];
      const badCoverCards = [];
      const footerIssues = [];
      for (const card of cards) {
        const id = card.getAttribute('data-testid') || 'card';
        const cover = card.querySelector('.mkt-card-cover');
        const svg = cover?.querySelector('svg');
        const cr = cover?.getBoundingClientRect();
        if (!cover || !svg || !cr || cr.height < ${MIN_CARD_COVER_HEIGHT_PX}) {
          badCoverCards.push(id + ':coverH=' + Math.round(cr?.height || 0) + ':svg=' + Boolean(svg));
        }
        const foot = card.querySelector('.mkt-card-foot');
        const chip = foot?.querySelector('.mkt-cat-chip');
        const actions = foot?.querySelector('.mkt-card-actions');
        if (foot && chip && actions) {
          const fr = foot.getBoundingClientRect();
          const chR = chip.getBoundingClientRect();
          const acR = actions.getBoundingClientRect();
          if (acR.left - chR.right < ${MIN_FOOTER_SLOT_GAP_PX}) {
            footerIssues.push(id + ':gap=' + Math.round(acR.left - chR.right));
          }
          if (acR.right > fr.right + 1.5 || acR.height > 34) {
            footerIssues.push(id + ':overflow=' + Math.round(acR.right - fr.right) + ':h=' + Math.round(acR.height));
          }
        }
      }

      // Compute max height delta across all cards sharing the same visual row inside every gallery grid
      let sameRowMaxDeltaPx = 0;
      for (const grid of document.querySelectorAll('.mkt-gallery-grid')) {
        const rows = new Map();
        for (const card of grid.querySelectorAll(':scope > .mkt-card')) {
          const r = card.getBoundingClientRect();
          const rowKey = Math.round(r.top / 12);
          if (!rows.has(rowKey)) rows.set(rowKey, []);
          rows.get(rowKey).push(r.height);
        }
        for (const heights of rows.values()) {
          if (heights.length < 2) continue;
          const delta = Math.max(...heights) - Math.min(...heights);
          if (delta > sameRowMaxDeltaPx) sameRowMaxDeltaPx = delta;
        }
      }

      return {
        hasPluginsWide: Boolean(frame?.classList.contains('is-plugins-wide')),
        sfPageW: Math.round(sfPage?.getBoundingClientRect().width || 0),
        assistantCols: countCols(asstGrid),
        sharedCols: countCols(sharedGrid),
        workflowCols: countCols(workflowGrid),
        nestedGroupHeads: stage ? stage.querySelectorAll('.sdk-plugin-group-head').length : -1,
        sectionGapPx,
        row2SameLine: Math.abs(tabsR.top - searchR.top) <= 2,
        row2HeightDelta: Math.abs(Math.round(tabsR.height) - Math.round(searchR.height)),
        row2TabsLeftOfSearch: tabsR.right <= searchR.left + 1,
        row3IconCount: document.querySelectorAll('.mkt-audience-pill svg').length,
        row3BorderRadius: audActiveCs.borderRadius,
        row3ActiveUnderline: audActiveCs.borderBottomWidth,
        totalGalleryCards: cards.length,
        badCoverCards,
        sameRowMaxDeltaPx: Math.round(sameRowMaxDeltaPx * 10) / 10,
        footerIssues,
        pkBadgesInCards: document.querySelectorAll('.mkt-card .pk-badge').length,
        hasRetiredWord: /配置|工具箱|连接器/.test(document.querySelector('.ext-mkt')?.textContent || ''),
      };
    })()`);

    assert.equal(wideAudit.hasPluginsWide, true, "SettingsFrame must add .is-plugins-wide on section='plugins'");
    assert.ok(
      Math.abs(wideAudit.sfPageW - EXPECTED_PLUGINS_CANVAS_WIDTH_PX) <= 2,
      `Expected 1152px wide canvas at 1440x900, got ${wideAudit.sfPageW}px`,
    );
    assert.equal(wideAudit.assistantCols, 4, `Assistant gallery must be 4 cols at 1440x900, got ${wideAudit.assistantCols}`);
    assert.equal(wideAudit.sharedCols, 4, `Shared unified gallery must be 4 cols at 1440x900, got ${wideAudit.sharedCols}`);
    assert.equal(wideAudit.workflowCols, 4, `Agent workflow gallery must be 4 cols at 1440x900, got ${wideAudit.workflowCols}`);
    assert.equal(wideAudit.nestedGroupHeads, 0, "Gallery mode must omit nested .sdk-plugin-group-head headings");
    assert.ok(wideAudit.sectionGapPx >= MIN_SECTION_GAP_PX, `Section vertical breathing gap must be >= ${MIN_SECTION_GAP_PX}px, got ${wideAudit.sectionGapPx}px`);
    assert.equal(wideAudit.row2SameLine, true, "Row 2 segmented tabs and search box must sit on the same line at 1440px");
    assert.ok(wideAudit.row2HeightDelta <= 2, `Row 2 tabs and search box must share 36px height, delta=${wideAudit.row2HeightDelta}px`);
    assert.equal(wideAudit.row2TabsLeftOfSearch, true, "Row 2 segmented tabs must appear left of search box");
    assert.equal(wideAudit.row3IconCount, 4, "Row 3 must render leading 14px Lucide icon on all 4 audience tabs");
    assert.equal(wideAudit.row3BorderRadius, "0px", "Row 3 audience tabs must remain borderless 0px radius");
    assert.equal(wideAudit.row3ActiveUnderline, "2px", "Row 3 active audience tab must render 2px underline");
    assert.ok(wideAudit.totalGalleryCards >= 26, `Expected full visual gallery cards across all categories, got ${wideAudit.totalGalleryCards}`);
    assert.deepEqual(wideAudit.badCoverCards, [], "Every gallery card must render a >=100px tall 16:10 cover with <svg>");
    assert.ok(
      wideAudit.sameRowMaxDeltaPx <= MAX_SAME_ROW_HEIGHT_DELTA_PX,
      `Same-row card height delta must be <= ${MAX_SAME_ROW_HEIGHT_DELTA_PX}px, got ${wideAudit.sameRowMaxDeltaPx}px`,
    );
    assert.deepEqual(wideAudit.footerIssues, [], "Zero footer crowding, wrap, or slot collision on 4-col cards (including installed action-chain)");
    assert.equal(wideAudit.pkBadgesInCards, 0, "Gallery cards must have ZERO .pk-badge pills");
    assert.equal(wideAudit.hasRetiredWord, false, "Gallery copy must stay 100% free of retired wording");

    // 2. Verify full-card click opens 2-column detail view (minmax(0,1fr) 232px), hides Row 1-3 header,
    //    protects Alt+ArrowLeft while focused inside <input>, then returns & restores focus on Alt+ArrowLeft!
    await cdp.evalJson(`(() => {
      const card = document.querySelector('[data-testid="sdk-plugin-card-sticker-studio"]');
      const cover = card?.querySelector('.mkt-card-cover');
      const r = cover.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      if (hit instanceof HTMLElement) hit.click();
    })()`);
    await cdp.waitFor("document.querySelector('[data-testid=\"sdk-plugin-detail-page\"]')?.getAttribute('data-plugin-detail') === 'sticker-studio'");
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    const detailAudit = await cdp.evalJson<{
      headerHidden: boolean;
      mainW: number;
      asideW: number;
      sideBySide: boolean;
      bannerH: number;
      testBtnCount: number;
      hasInfoRows: boolean;
    }>(`(() => {
      const page = document.querySelector('[data-testid="sdk-plugin-detail-page"]');
      const main = page?.querySelector('.sdk-detail-body');
      const aside = page?.querySelector('[data-testid="sdk-plugin-detail-aside"]');
      const banner = page?.querySelector('.sdk-detail-cover-banner');
      const mr = main?.getBoundingClientRect();
      const ar = aside?.getBoundingClientRect();
      const br = banner?.getBoundingClientRect();
      return {
        headerHidden: !document.querySelector('[data-testid="marketplace-header"]'),
        mainW: Math.round(mr?.width || 0),
        asideW: Math.round(ar?.width || 0),
        sideBySide: Boolean(mr && ar && Math.abs(mr.top - ar.top) < 8 && ar.left >= mr.right - 1),
        bannerH: Math.round(br?.height || 0),
        testBtnCount: [...(page?.querySelectorAll('button') || [])].filter((b) => (b.textContent || '').trim() === '测试连接').length,
        hasInfoRows: (aside?.querySelectorAll('.sdk-detail-info-row').length || 0) === 6,
      };
    })()`);

    assert.equal(detailAudit.headerHidden, true, "Row 1-3 header must auto-hide when detail view is active");
    assert.equal(detailAudit.sideBySide, true, "Wide detail page must render 2-column side-by-side layout");
    assert.ok(
      Math.abs(detailAudit.asideW - EXPECTED_DETAIL_ASIDE_WIDTH_PX) <= 2,
      `Right info card must be ${EXPECTED_DETAIL_ASIDE_WIDTH_PX}px wide, got ${detailAudit.asideW}px`,
    );
    assert.ok(detailAudit.bannerH > 0 && detailAudit.bannerH <= MAX_DETAIL_BANNER_HEIGHT_PX, `Cover banner height ${detailAudit.bannerH}px out of bounds`);
    assert.equal(detailAudit.testBtnCount, 1, "Detail view must expose exactly 1 测试连接 button");
    assert.equal(detailAudit.hasInfoRows, true, "Right info card must display all 6 metadata rows");

    // Typing inside input + Alt+ArrowLeft must NOT leave detail view
    await cdp.evalJson(`(() => {
      const input = document.querySelector('[data-testid="sdk-plugin-detail-page"] input');
      if (input instanceof HTMLElement) {
        input.focus();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
      }
    })()`);
    const stayedInDetail = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="sdk-plugin-detail-page"]'))`,
    );
    assert.equal(stayedInDetail, true, "Alt+ArrowLeft while focused inside <input> must NOT exit detail view");

    // P1-1a: When SettingsFrame is suspended by a higher modal ([data-modal-suspended="true"]), capture-phase shortcuts MUST NOT close detail view
    await cdp.evalJson(`(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const frame = document.querySelector('.settings-frame');
      frame?.setAttribute('data-modal-suspended', 'true');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', metaKey: true, bubbles: true, cancelable: true }));
      frame?.removeAttribute('data-modal-suspended');
    })()`);
    const stayedWhileSuspended = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="sdk-plugin-detail-page"]'))`,
    );
    assert.equal(stayedWhileSuspended, true, "Shortcuts must be ignored while SettingsFrame has data-modal-suspended='true'");

    // P1-1b: When a nested popup/dropdown is open inside detail view, Alt+ArrowLeft & Meta+[ MUST NOT close detail view
    await cdp.evalJson(`(() => {
      const selectBtn = document.querySelector('[data-testid="sdk-plugin-detail-page"] [role="combobox"]');
      if (selectBtn instanceof HTMLElement) selectBtn.click();
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-radix-popper-content-wrapper], [role="listbox"][data-state="open"]'))`);
    await cdp.evalJson(`(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', metaKey: true, bubbles: true, cancelable: true }));
    })()`);
    const stayedWhilePopupOpen = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="sdk-plugin-detail-page"]'))`,
    );
    assert.equal(stayedWhilePopupOpen, true, "Alt+ArrowLeft and Meta+[ must NOT close detail view while a nested Radix dropdown is open");
    // Close the Radix dropdown via Escape first (detail view must still stay open because popup was open!)
    await cdp.evalJson(`(() => {
      const selectBtn = document.querySelector('[data-testid="sdk-plugin-detail-page"] [role="combobox"]');
      if (selectBtn instanceof HTMLElement) {
        selectBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      }
    })()`);
    await cdp.waitFor(`!document.querySelector('[data-radix-popper-content-wrapper]')`);

    // Blur & press Alt+ArrowLeft -> returns to gallery list AND restores focus to sticker-studio card!
    await cdp.evalJson(`(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }));
    })()`);
    await cdp.waitFor("document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    const focusRestoredToCard = await cdp.evalJson<boolean>(`(() => {
      const active = document.activeElement;
      return Boolean(active && active.closest('[data-testid="sdk-plugin-card-sticker-studio"]'));
    })()`);
    assert.equal(focusRestoredToCard, true, "Returning via Alt+ArrowLeft must restore focus to the previously clicked card");

    // 2b. Clicking right-slot switch on installed action-chain card toggles switch WITHOUT accidentally opening detail view
    await cdp.evalJson(`(() => {
      const sw = document.querySelector('[data-testid="action-chain-card-switch"]');
      if (sw instanceof HTMLElement) sw.click();
    })()`);
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const switchIsolated = await cdp.evalJson<{ stayedOnList: boolean; checkedAfter: string | null }>(`(() => ({
      stayedOnList: !document.querySelector('[data-testid="ext-detail-action-chain"]') && Boolean(document.querySelector('[data-testid="marketplace-header"]')),
      checkedAfter: document.querySelector('[data-testid="action-chain-card-switch"]')?.getAttribute('data-state') || null,
    }))()`);
    assert.equal(switchIsolated.stayedOnList, true, "Clicking card right-slot switch must NOT trigger full-card detail navigation");
    assert.equal(switchIsolated.checkedAfter, "unchecked", "Clicking action-chain switch must toggle its state cleanly");
    // Toggle it back on so subsequent assertions see installed+enabled state
    await cdp.evalJson(`document.querySelector('[data-testid="action-chain-card-switch"]')?.click()`);
    await cdp.waitFor(`document.querySelector('[data-testid="action-chain-card-switch"]')?.getAttribute('data-state') === 'checked'`);

    // 2c. Clicking OpenCU card opens OpenCU inline detail (with MIT attribution) and Meta+[ returns + restores focus
    await cdp.evalJson(`(() => {
      const card = document.querySelector('[data-testid="ext-plugin-card-computer-use"]');
      const trigger = card?.querySelector('.mkt-card-open-hit');
      if (trigger instanceof HTMLElement) trigger.click();
    })()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="ext-detail-computer-use"]'))`);
    const cuDetailText = await cdp.evalJson<string>(
      `document.querySelector('[data-testid="ext-detail-computer-use"]')?.textContent || ''`,
    );
    assert.match(cuDetailText, /Daily-AC\/opencu/, "OpenCU detail page must preserve explicit upstream attribution");
    await cdp.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', metaKey: true, bubbles: true, cancelable: true }))`);
    await cdp.waitFor(`!document.querySelector('[data-testid="ext-detail-computer-use"]') && Boolean(document.querySelector('[data-testid="marketplace-header"]'))`);
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const cuFocusRestored = await cdp.evalJson<boolean>(`(() => {
      const active = document.activeElement;
      return Boolean(active && active.closest('[data-testid="ext-plugin-card-computer-use"]'));
    })()`);
    assert.equal(cuFocusRestored, true, "Returning via Meta+[ must restore focus to the OpenCU card");

    // 2d. P1-2: Verify 3-tier pack anatomy + updateAvailable button + Webhook template auto-apply/expand + third-party no dead 管理
    const packTierAudit = await cdp.evalJson<{
      hasUpdateBtn: boolean;
      updateTitle: string;
      hasWebhookUseBtn: boolean;
      thirdPartyHasManageBtn: boolean;
      thirdPartyHasOpenHit: boolean;
      installedBadgeCount: number;
    }>(`(() => {
      const updateBtn = document.querySelector('[data-testid="ext-plugin-update-btn-feishu-group-bot"]');
      const useBtn = document.querySelector('[data-testid="webhook-template-use-btn-feishu-group-bot"]');
      const thirdCard = document.querySelector('[data-testid="ext-plugin-card-custom-thirdparty-pack"]');
      const thirdManage = [...(thirdCard?.querySelectorAll('button') || [])].some((b) => (b.textContent || '').trim() === '管理');
      const installedTab = [...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find((b) => (b.textContent || '').trim() === '已安装');
      return {
        hasUpdateBtn: Boolean(updateBtn),
        updateTitle: updateBtn?.getAttribute('title') || '',
        hasWebhookUseBtn: Boolean(useBtn),
        thirdPartyHasManageBtn: thirdManage,
        thirdPartyHasOpenHit: Boolean(thirdCard?.querySelector('.mkt-card-open-hit')),
        installedBadgeCount: Number(installedTab?.getAttribute('data-count') || '0'),
      };
    })()`);
    assert.equal(packTierAudit.hasUpdateBtn, true, "Installed pack with newer store version must render compact update icon button");
    assert.match(packTierAudit.updateTitle, /2\.0\.0/, "Update icon button title must show target version");
    assert.equal(packTierAudit.hasWebhookUseBtn, true, "Installed webhook template must render 使用模板 button");
    assert.equal(packTierAudit.thirdPartyHasManageBtn, false, "Third-party pack without dedicated detail page must NOT render a dead 管理 button");
    assert.equal(packTierAudit.thirdPartyHasOpenHit, false, "Third-party pack without dedicated detail page must NOT attach dead full-card trigger");

    // P2-1: Verify 已安装 tab corner badge count strictly matches rendered card count inside 已安装 tab!
    await cdp.evalJson(`([...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find((b) => (b.textContent || '').trim() === '已安装'))?.click()`);
    await cdp.waitFor(`([...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find((b) => (b.textContent || '').trim() === '已安装'))?.getAttribute('aria-selected') === 'true'`);
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const installedCardCount = await cdp.evalJson<number>(`document.querySelectorAll('.mkt-card').length`);
    assert.equal(
      packTierAudit.installedBadgeCount,
      installedCardCount,
      `已安装 tab badge (${packTierAudit.installedBadgeCount}) must match rendered card count (${installedCardCount})`,
    );

    // Return to tab="all" and click Webhook template 使用模板 -> switches to plugins tab, opens webhook form prefilled with 飞书群机器人!
    await cdp.evalJson(`([...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find((b) => (b.textContent || '').trim() === '全部'))?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="webhook-template-use-btn-feishu-group-bot"]'))`);
    await cdp.evalJson(`document.querySelector('[data-testid="webhook-template-use-btn-feishu-group-bot"]')?.click()`);
    await cdp.waitFor(`Boolean(document.querySelector('[data-testid="marketplace-webhook-form"]'))`);
    const webhookFormAudit = await cdp.evalJson<{ pluginsTabActive: boolean; nameValue: string }>(`(() => {
      const pluginsTab = [...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find((b) => (b.textContent || '').trim() === '插件');
      const nameInput = document.querySelector('[data-testid="marketplace-webhook-name-input"]');
      return {
        pluginsTabActive: pluginsTab?.getAttribute('aria-selected') === 'true',
        nameValue: nameInput instanceof HTMLInputElement ? nameInput.value : '',
      };
    })()`);
    assert.equal(webhookFormAudit.pluginsTabActive, true, "Clicking webhook 使用模板 must switch to 插件 tab");
    assert.equal(webhookFormAudit.nameValue, "飞书群机器人", "Clicking webhook 使用模板 must prefill preset name in expanded webhook form");

    // Return to tab="all" for subsequent viewport & theme audits
    await cdp.evalJson(`([...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find((b) => (b.textContent || '').trim() === '全部'))?.click()`);
    await cdp.waitFor(`document.querySelectorAll('[data-testid^="sdk-plugin-card-"]').length === 15`);

    // 3. Narrow 960x780 check: 2-3 cols + Row 2 search wraps cleanly to its own row + 0 overflow
    await cdp.setViewport(960, 780);
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const narrowAudit = await cdp.evalJson<{
      cols: number;
      searchWrappedBelowTabs: boolean;
      overflowX: boolean;
    }>(`(() => {
      const grid = document.querySelector('[data-testid="mkt-section-assistant-sdk"] .mkt-gallery-grid');
      const tabs = document.querySelector('.ext-mkt-tabs');
      const search = document.querySelector('[data-testid="marketplace-search-box"]');
      const body = document.querySelector('.settings-frame .sf-body');
      const cols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length;
      return {
        cols,
        searchWrappedBelowTabs: search.getBoundingClientRect().top >= tabs.getBoundingClientRect().bottom - 1,
        overflowX: body.scrollWidth > body.clientWidth + 2,
      };
    })()`);
    assert.ok(narrowAudit.cols >= 2 && narrowAudit.cols <= 3, `960x780 gallery must collapse to 2-3 cols, got ${narrowAudit.cols}`);
    assert.equal(narrowAudit.searchWrappedBelowTabs, true, "Narrow <760px plugin-list must wrap search box below segmented tabs");
    assert.equal(narrowAudit.overflowX, false, "960x780 gallery must have 0 horizontal overflow");

    // 4. Ultrawide 2560x1080 check: 1152px centered canvas + 4 cols
    await cdp.setViewport(2560, 1080);
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const ultraAudit = await cdp.evalJson<{ sfPageW: number; cols: number }>(`(() => {
      const sfPage = document.querySelector('.settings-frame .sf-page');
      const grid = document.querySelector('[data-testid="mkt-section-assistant-sdk"] .mkt-gallery-grid');
      return {
        sfPageW: Math.round(sfPage.getBoundingClientRect().width),
        cols: getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length,
      };
    })()`);
    assert.ok(
      Math.abs(ultraAudit.sfPageW - EXPECTED_PLUGINS_CANVAS_WIDTH_PX) <= 2,
      `2560x1080 canvas must stay centered at ${EXPECTED_PLUGINS_CANVAS_WIDTH_PX}px, got ${ultraAudit.sfPageW}px`,
    );
    assert.equal(ultraAudit.cols, 4, `2560x1080 gallery must stay 4 cols, got ${ultraAudit.cols}`);

    // 5. Light & Dark Theme Geometry + Zero Clipping + Zero Occlusion + Dark Cover Surface Craft
    for (const theme of ["light", "dark"] as const) {
      await cdp.evalJson(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
      for (const [vw, vh] of [
        [1440, 900],
        [960, 780],
      ] as const) {
        await cdp.setViewport(vw, vh);
        await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
        const geom = await cdp.evalJson<{
          clipped: string[];
          occluded: string[];
          overflowX: boolean;
          darkCoverRectRgb: number[] | null;
        }>(`(() => {
          const body = document.querySelector('.settings-frame .sf-body');
          const br = body.getBoundingClientRect();
          const clipped = [];
          const occluded = [];
          const controls = [
            ...document.querySelectorAll('.mkt-page-header button, .ext-mkt-tabs button, .mkt-audience-pill, .mkt-card-actions button, .mkt-card-actions [role="switch"]'),
          ];
          for (const el of controls) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.left < -1 || r.right > window.innerWidth + 1) {
              clipped.push((el.getAttribute('data-testid') || el.textContent || '').trim().slice(0, 28));
            }
            if (r.top >= Math.max(0, br.top) + 1 && r.bottom <= Math.min(window.innerHeight, br.bottom) - 1) {
              const cx = Math.min(window.innerWidth - 1, Math.max(1, r.left + r.width / 2));
              const cy = Math.min(window.innerHeight - 1, Math.max(1, r.top + r.height / 2));
              const hit = document.elementFromPoint(cx, cy);
              if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
                occluded.push((el.getAttribute('data-testid') || el.textContent || '').trim().slice(0, 28));
              }
            }
          }
          const rect = document.querySelector('[data-testid="sdk-plugin-card-image-gen"] .mkt-cover-svg rect');
          let darkCoverRectRgb = null;
          if (rect) {
            const fill = getComputedStyle(rect).fill;
            const m = fill.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/);
            if (m) darkCoverRectRgb = [Number(m[1]), Number(m[2]), Number(m[3])];
          }
          return {
            clipped,
            occluded,
            overflowX: body.scrollWidth > body.clientWidth + 2,
            darkCoverRectRgb,
          };
        })()`);

        assert.deepEqual(geom.clipped, [], `Clipped controls in ${theme} ${vw}x${vh}`);
        assert.deepEqual(geom.occluded, [], `Occluded controls in ${theme} ${vw}x${vh}`);
        assert.equal(geom.overflowX, false, `Horizontal overflow in ${theme} ${vw}x${vh}`);
        if (theme === "dark" && geom.darkCoverRectRgb) {
          assert.ok(
            Math.max(...geom.darkCoverRectRgb) <= DARK_SURFACE_MAX_CHANNEL,
            `Dark mode cover wireframe surface must not render glaring pure white, got rgb(${geom.darkCoverRectRgb.join(",")})`,
          );
        }
      }
    }

    // 6. Verify "+ 添加扩展源" button switches cleanly to sources tab
    await cdp.evalJson(`document.querySelector('[data-testid="marketplace-add-source-btn"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('.ts-sources-stack'))");

    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
  });
});
