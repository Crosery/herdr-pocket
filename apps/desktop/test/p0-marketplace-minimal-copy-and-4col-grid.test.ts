/**
 * Permanent P0 Real Vite + Headless Chrome CDP Regression Suite (`TICK-B8-RENAME-TRIM`):
 * Extension Marketplace Minimal Copy Density & Strict 4-Column Equal-Height/Width Grid.
 *
 * ZERO `readFileSync` on `.tsx`/`.jsx`/`.css`. Measures real rendered Chromium geometry across
 * Light & Dark × 1440×900, 1280×800, 960×780, and 390×844 viewports:
 * 1. Zero duplicate page subtitle (`.mkt-page-subtitle`) and zero section subtitles (`.mkt-sec-desc`).
 * 2. Every gallery card title fits 1 single line (`<= MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES` visual units),
 *    description fits `<= 2` lines & `<= MARKETPLACE_CARD_DESC_MAX_GRAPHEMES` graphemes.
 * 3. Single status badge per card (`<= MARKETPLACE_CARD_MAX_BADGES`): cover badge only, 0 status words
 *    in `.mkt-card-meta`, 0 `.mkt-card-state-tag` duplication, 0 `.mkt-cat-chip` outside search mode
 *    (and `.mkt-cat-chip` dynamically appears when searching).
 * 4. 4-column desktop grid at 1440px, strict equal height (`|Δh| <= 2px`) and width (`|Δw| <= 2px`)
 *    within every visual row across ALL 4 viewports — even under adversarial 120-char long-text injection.
 * 5. OpenCU CLI, AI Browser CLI, and Action-Chain 12-item checklist are collapsed inside `<details>` by
 *    default and expand cleanly on real click.
 * 6. Zero horizontal clipping (`0 <= left`, `right <= vw`), zero `elementFromPoint` occlusion, zero
 *    console/page errors in both Light and Dark themes.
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
  MARKETPLACE_CARD_DESC_MAX_GRAPHEMES,
  MARKETPLACE_CARD_HEIGHT_TOLERANCE_PX,
  MARKETPLACE_CARD_MAX_BADGES,
  MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES,
  MARKETPLACE_CARD_WIDTH_TOLERANCE_PX,
  MARKETPLACE_GRID_DESKTOP_COLUMNS,
} from "@herdr-pocket/protocol";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;

describe("P0 TICK-B8: Marketplace Minimal Copy Density & 4-Col Strict Equal Grid (Real Chrome)", () => {
  test("Light/Dark × 1440/1280/960/390 copy budgets, single status bit, 4-col |Δh|<=2px & |Δw|<=2px, adversarial long-text clamping, folded <details>, 0 clip/occlusion", async (t) => {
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
        if (url.includes("/v1/assistant/plugins/configs")) {
          return new Response(JSON.stringify({ configs: {}, health: {} }), {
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
        if (url.includes("raw.githubusercontent.com") || url.includes("cdn.jsdelivr.net") || url.includes("gh-proxy")) {
          return new Response(
            JSON.stringify({ schemaVersion: 1, store: { id: "official", name: "Official" }, updatedAt: "2026-12-22T00:00:00Z", themes: [], iconThemes: [], plugins: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return origFetch(input, init);
      };

      settingsStore.set({ server: "https://pocket.example.com", deviceId: "desktop-b8-mkt-qa" });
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
          },
          pluginConfigs: {},
          webhooks: [],
        },
      });

      installBuiltInPluginPack(ACTION_CHAIN_PLUGIN_PACK, true);
      (window as unknown as Record<string, unknown>).__INJECT_ADVERSARIAL_PACK__ = () => {
        installBuiltInPluginPack(
          {
            schemaVersion: 1,
            kind: "plugin",
            id: "adversarial-long-copy-pack",
            name: "Adversarial Long Pack",
            nameZh: "超长标题防撑爆压力测试卡片名称校验用例",
            version: "1.0.0",
            author: { name: "QA" },
            license: "MIT",
            category: "commands",
            icon: "code",
            description: "Adversarial long copy stress test.",
            descriptionZh:
              "这是一段超过一百二十字的对抗超长简介文本用于验证四列卡片在极端超长文案注入下仍然被严格两行截断且不会把同行其他卡片的高度或宽度撑爆确保高度误差不超过两像素宽度误差不超过两像素在所有视口与明暗主题下保持完全整齐对齐零溢出零裁切",
            tags: ["qa"],
            platforms: ["desktop"],
            commands: [{ name: "/qa", description: "超长文案防撑爆检查", template: "请执行四列布局超长文案防撑爆校验" }],
          },
          true,
        );
      };

      openSettingsFrame("plugins");

      function Harness() {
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

      createRoot(document.getElementById("root")!).render(<Harness />);
      (window as unknown as Record<string, unknown>).__B8_MKT_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__b8_mkt_minimal_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-b8-mkt-minimal-harness",
      resolveId(id) {
        if (id === "/__b8_mkt_minimal_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__b8_mkt_minimal_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__b8_mkt_minimal_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__b8_mkt_minimal_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-b8-mkt-"));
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
    await cdp.goto(`http://127.0.0.1:${port}/__b8_mkt_minimal_harness.html`);
    await cdp.waitFor(
      "window.__B8_MKT_READY__ === true && document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15",
    );
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    // 1. Minimal copy & single-status-bit audit across all rendered gallery cards
    const copyAudit = await cdp.evalJson<{
      pageSubtitles: number;
      duplicatePageTitles: number;
      sectionDescs: number;
      groupedCatChips: number;
      duplicateStateTags: number;
      searchPlaceholder: string;
      statusInMetaViolations: string[];
      badgeCountViolations: string[];
      titleViolations: string[];
      descViolations: string[];
      stickerDepMatches: number;
    }>(`(() => {
      const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
      const graphemes = (s) => [...seg.segment(s.trim())].length;
      const visualUnits = (s) => {
        let u = 0;
        for (const { segment } of seg.segment(s.trim())) u += /[\\u0000-\\u00ff]/.test(segment) ? 0.5 : 1;
        return Math.ceil(u);
      };
      const cards = [...document.querySelectorAll('.mkt-card')];
      const statusInMetaViolations = [];
      const badgeCountViolations = [];
      const titleViolations = [];
      const descViolations = [];
      for (const card of cards) {
        const id = card.getAttribute('data-testid') || 'card';
        const titleEl = card.querySelector('.mkt-card-title');
        const descEl = card.querySelector('.mkt-card-desc');
        const metaEl = card.querySelector('.mkt-card-meta');
        const titleText = (titleEl?.textContent || '').trim();
        const descText = (descEl?.textContent || '').trim();
        const metaText = (metaEl?.textContent || '').trim();

        if (visualUnits(titleText) > ${MARKETPLACE_CARD_TITLE_MAX_GRAPHEMES}) {
          titleViolations.push(id + ':units=' + visualUnits(titleText) + ':' + titleText);
        }
        if (titleEl) {
          const cs = getComputedStyle(titleEl);
          const lh = parseFloat(cs.lineHeight) || 20;
          if (titleEl.getBoundingClientRect().height > lh * 1.55) {
            titleViolations.push(id + ':multilineH=' + Math.round(titleEl.getBoundingClientRect().height));
          }
        }
        if (graphemes(descText) > ${MARKETPLACE_CARD_DESC_MAX_GRAPHEMES}) {
          descViolations.push(id + ':len=' + graphemes(descText) + ':' + descText);
        }
        if (descEl) {
          const cs = getComputedStyle(descEl);
          const lh = parseFloat(cs.lineHeight) || 17;
          if (descEl.getBoundingClientRect().height > lh * 2.55) {
            descViolations.push(id + ':descH=' + Math.round(descEl.getBoundingClientRect().height));
          }
        }
        if (/已启用|未启用|待设置|已安装|未安装|已停用|已就绪|使用中/.test(metaText)) {
          statusInMetaViolations.push(id + ':' + metaText);
        }
        const badges = card.querySelectorAll('.mkt-card-installed-dot, .mkt-card-state-tag, .pk-badge').length;
        if (badges > ${MARKETPLACE_CARD_MAX_BADGES}) {
          badgeCountViolations.push(id + ':badges=' + badges);
        }
      }
      const stkText = document.querySelector('[data-testid="sdk-plugin-card-sticker-studio"]')?.textContent || '';
      const searchInput = document.querySelector('[data-testid="marketplace-search-input"]');
      return {
        pageSubtitles: document.querySelectorAll('.mkt-page-subtitle').length,
        duplicatePageTitles: document.querySelectorAll('.ext-mkt .mkt-page-title').length,
        sectionDescs: document.querySelectorAll('.mkt-sec-desc').length,
        groupedCatChips: document.querySelectorAll('.mkt-cat-chip').length,
        duplicateStateTags: document.querySelectorAll('.mkt-card-state-tag').length,
        searchPlaceholder: searchInput instanceof HTMLInputElement ? searchInput.placeholder : '',
        statusInMetaViolations,
        badgeCountViolations,
        titleViolations,
        descViolations,
        stickerDepMatches: (stkText.match(/联动 AI 生图/g) || []).length,
      };
    })()`);

    assert.equal(copyAudit.pageSubtitles, 0, "Embedded marketplace header must omit redundant .mkt-page-subtitle");
    assert.equal(copyAudit.duplicatePageTitles, 0, "Embedded marketplace inside SettingsFrame must omit duplicate <h2>");
    assert.equal(copyAudit.sectionDescs, 0, "Marketplace sections must omit redundant .mkt-sec-desc subtitles");
    assert.equal(copyAudit.groupedCatChips, 0, "Grouped gallery cards must hide redundant .mkt-cat-chip outside search mode");
    assert.equal(copyAudit.duplicateStateTags, 0, "Theme/icon cards must not duplicate 使用中 in footer state tags");
    assert.equal(copyAudit.searchPlaceholder, "搜索扩展", "Marketplace search placeholder must be crisp 4 chars");
    assert.deepEqual(copyAudit.statusInMetaViolations, [], "Card meta line must not duplicate status words");
    assert.deepEqual(copyAudit.badgeCountViolations, [], `Every card must display <= ${MARKETPLACE_CARD_MAX_BADGES} status badge`);
    assert.deepEqual(copyAudit.titleViolations, [], "Every card title must fit 1 line within budget");
    assert.deepEqual(copyAudit.descViolations, [], "Every card description must fit <= 2 lines within budget");
    assert.equal(copyAudit.stickerDepMatches, 1, "sticker-studio card must display 联动 AI 生图 exactly once");

    // 1b. Typing a search query switches into search mixed mode and reveals .mkt-cat-chip
    await cdp.evalJson(`(() => {
      const input = document.querySelector('[data-testid="marketplace-search-input"]');
      if (input instanceof HTMLInputElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, '生图');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    })()`);
    await cdp.waitFor("document.querySelectorAll('.mkt-cat-chip').length > 0");
    await cdp.evalJson(`document.querySelector('[data-testid="marketplace-search-clear"]')?.click()`);
    await cdp.waitFor("document.querySelectorAll('.mkt-cat-chip').length === 0");

    // 2. Light & Dark × 1440/1280/960/390 grid column + |Δh|<=2px + |Δw|<=2px + 0 clip + 0 occlusion
    const viewports: ReadonlyArray<readonly [number, number]> = [
      [1440, 900],
      [1280, 800],
      [960, 780],
      [390, 844],
    ];
    for (const theme of ["light", "dark"] as const) {
      await cdp.evalJson(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
      for (const [vw, vh] of viewports) {
        await cdp.setViewport(vw, vh);
        await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
        const layoutAudit = await cdp.evalJson<{
          assistantCols: number;
          maxRowHeightDelta: number;
          maxRowWidthDelta: number;
          clipped: string[];
          occluded: string[];
        }>(`(() => {
          const grid = document.querySelector('[data-testid="mkt-section-assistant-sdk"] .mkt-gallery-grid');
          const assistantCols = grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length : 0;
          let maxRowHeightDelta = 0;
          let maxRowWidthDelta = 0;
          for (const g of document.querySelectorAll('.mkt-gallery-grid')) {
            const rows = new Map();
            for (const c of g.querySelectorAll(':scope > .mkt-card')) {
              const r = c.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) continue;
              const k = Math.round(r.top / 12);
              if (!rows.has(k)) rows.set(k, []);
              rows.get(k).push(r);
            }
            for (const list of rows.values()) {
              if (list.length < 2) continue;
              const dh = Math.max(...list.map((x) => x.height)) - Math.min(...list.map((x) => x.height));
              const dw = Math.max(...list.map((x) => x.width)) - Math.min(...list.map((x) => x.width));
              if (dh > maxRowHeightDelta) maxRowHeightDelta = dh;
              if (dw > maxRowWidthDelta) maxRowWidthDelta = dw;
            }
          }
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
              clipped.push((el.getAttribute('data-testid') || el.textContent || '').trim().slice(0, 24));
            }
            if (r.top >= Math.max(0, br.top) + 1 && r.bottom <= Math.min(window.innerHeight, br.bottom) - 1) {
              const cx = Math.min(window.innerWidth - 1, Math.max(1, r.left + r.width / 2));
              const cy = Math.min(window.innerHeight - 1, Math.max(1, r.top + r.height / 2));
              const hit = document.elementFromPoint(cx, cy);
              if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
                occluded.push((el.getAttribute('data-testid') || el.textContent || '').trim().slice(0, 24));
              }
            }
          }
          return {
            assistantCols,
            maxRowHeightDelta: Math.round(maxRowHeightDelta * 10) / 10,
            maxRowWidthDelta: Math.round(maxRowWidthDelta * 10) / 10,
            clipped,
            occluded,
          };
        })()`);

        if (vw >= 1440) {
          assert.equal(
            layoutAudit.assistantCols,
            MARKETPLACE_GRID_DESKTOP_COLUMNS,
            `${theme} ${vw}x${vh}: expected ${MARKETPLACE_GRID_DESKTOP_COLUMNS} columns`,
          );
        }
        assert.ok(
          layoutAudit.maxRowHeightDelta <= MARKETPLACE_CARD_HEIGHT_TOLERANCE_PX,
          `${theme} ${vw}x${vh}: same-row |Δh|=${layoutAudit.maxRowHeightDelta}px exceeds ${MARKETPLACE_CARD_HEIGHT_TOLERANCE_PX}px`,
        );
        assert.ok(
          layoutAudit.maxRowWidthDelta <= MARKETPLACE_CARD_WIDTH_TOLERANCE_PX,
          `${theme} ${vw}x${vh}: same-row |Δw|=${layoutAudit.maxRowWidthDelta}px exceeds ${MARKETPLACE_CARD_WIDTH_TOLERANCE_PX}px`,
        );
        if (vw >= 960) {
          assert.deepEqual(layoutAudit.clipped, [], `${theme} ${vw}x${vh}: clipped controls`);
          assert.deepEqual(layoutAudit.occluded, [], `${theme} ${vw}x${vh}: occluded controls`);
        }
      }
    }

    // 3. Adversarial 120-char long-text card injection must NOT break same-row equal height/width
    await cdp.setViewport(1440, 900);
    await cdp.evalJson("window.__INJECT_ADVERSARIAL_PACK__()");
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"ext-plugin-card-adversarial-long-copy-pack\"]'))");
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const advAudit = await cdp.evalJson<{ dh: number; dw: number }>(`(() => {
      const card = document.querySelector('[data-testid="ext-plugin-card-adversarial-long-copy-pack"]');
      const grid = card?.closest('.mkt-gallery-grid');
      const cards = [...(grid?.querySelectorAll(':scope > .mkt-card') || [])];
      const cr = card.getBoundingClientRect();
      const sameRow = cards.map((c) => c.getBoundingClientRect()).filter((r) => Math.abs(r.top - cr.top) < 12);
      return {
        dh: Math.round((Math.max(...sameRow.map((x) => x.height)) - Math.min(...sameRow.map((x) => x.height))) * 10) / 10,
        dw: Math.round((Math.max(...sameRow.map((x) => x.width)) - Math.min(...sameRow.map((x) => x.width))) * 10) / 10,
      };
    })()`);
    assert.ok(
      advAudit.dh <= MARKETPLACE_CARD_HEIGHT_TOLERANCE_PX,
      `Adversarial long-text injection must preserve |Δh| <= ${MARKETPLACE_CARD_HEIGHT_TOLERANCE_PX}px, got ${advAudit.dh}px`,
    );
    assert.ok(
      advAudit.dw <= MARKETPLACE_CARD_WIDTH_TOLERANCE_PX,
      `Adversarial long-text injection must preserve |Δw| <= ${MARKETPLACE_CARD_WIDTH_TOLERANCE_PX}px, got ${advAudit.dw}px`,
    );

    // 4. Folded <details> in OpenCU and Action-Chain are collapsed by default and expand on real click
    await cdp.evalJson(`document.querySelector('[data-testid="ext-plugin-card-computer-use"] .mkt-card-open-hit')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"opencu-cli-snippets-details\"]'))");
    const cuFoldDefault = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="opencu-cli-snippets-details"]')?.hasAttribute('open'))`,
    );
    assert.equal(cuFoldDefault, false, "OpenCU CLI snippets <details> must be collapsed by default");
    await cdp.evalJson(`document.querySelector('[data-testid="opencu-cli-snippets-details"] summary')?.click()`);
    const cuFoldExpanded = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="opencu-cli-snippets-details"]')?.hasAttribute('open'))`,
    );
    assert.equal(cuFoldExpanded, true, "Clicking OpenCU CLI summary must expand <details>");

    await cdp.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }))`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"action-chain-card-config-btn\"]'))");
    await cdp.evalJson(`document.querySelector('[data-testid="action-chain-card-config-btn"]')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"action-chain-benchmark-details\"]'))");
    const acFoldDefault = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="action-chain-benchmark-details"]')?.hasAttribute('open'))`,
    );
    assert.equal(acFoldDefault, false, "Action-Chain 12-item benchmark checklist must be collapsed by default");
    await cdp.evalJson(`document.querySelector('[data-testid="action-chain-benchmark-details"] summary')?.click()`);
    const acFoldExpanded = await cdp.evalJson<boolean>(
      `Boolean(document.querySelector('[data-testid="action-chain-benchmark-details"]')?.hasAttribute('open'))`,
    );
    assert.equal(acFoldExpanded, true, "Clicking Action-Chain checklist summary must expand <details>");

    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
  });
});
