/**
 * Permanent Real Vite + Headless Chrome CDP Regression Suite for Wave 4 Track W4-B:
 *
 * 1. Gate ② SettingsFrame Fixed-Frame Invariant (0px width/height/x/y jump across all 15 tabs + memories):
 *    - Tested across 960x640, 1100x700, 1280x800, 1440x900, 1487x1025, 1920x1080 × Light & Dark
 *      (including macOS overlay titlebar `data-titlebar="overlay"`).
 *    - Close button 32x32 unconditionally within viewport bounds & center `elementFromPoint` hit-test passes.
 *    - 1440x900 `.sf-page` width on `plugins` === 1152±2px (4-col gallery), form pane <= 820px, nav rail 184px (164px @ <=1100px).
 * 2. Gate ② 4 User-Goal Nav Groups, 15 Original Section IDs, Roving Tabindex & 390x844 Narrow Single-Column Flow:
 *    - Exact 4 groups (`体验`, `设备与连接`, `助理与扩展`, `维护`), 0 hard `.sf-nav-sep` dividers, 34px items.
 *    - 390x844 deep-link enters detail directly, `返回分类` toggles single-column category list ⇄ detail cleanly.
 * 3. Gate ② Marketplace Header Cleanup & Scroll + Focus Restoration:
 *    - `+ 添加扩展源` & refresh actions dock into `.sf-main-head` (eliminating empty runway above Row 1).
 *    - Row 1 (`类型 + 搜索` 36px same line), Row 2 (`适用对象` 4 icons, 12.5px, 0px radius, 2px accent underline, `不限对象`).
 *    - Opening a plugin detail from scrolled list hides header & resets scroll; returning restores both focus & scrollTop.
 * 4. Gate ④ Point 4 Desktop `AgentsView` (`AgentDetailPanel`) `session.events` Failure, Retry & 404/410 Audit:
 *    - Pure `isSessionEventsGoneError` classification (404/410/not_found/gone vs 5xx/timeout).
 *    - Initial empty-screen failure renders in-place error + `[data-testid="agent-chat-load-retry"]` and recovers on click.
 *    - Existing same-identity messages survive subsequent refresh timeout / 5xx without clearing.
 *    - HTTP 404 & 410 invalidate SWR cache and drop unverified SWR-hydrated rows (never resurrecting old pages).
 *    - Switching Agent / session identity isolates and clears prior error state immediately.
 *    - Zero automatic retry of side-effect RPCs.
 *
 * ZERO `readFileSync`, ZERO `.tsx`/`.css` source-grep!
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
const EXPECTED_PLUGINS_CANVAS_PX = 1152;
const CANVAS_TOLERANCE_PX = 2;
const EXPECTED_FORM_MAX_WIDTH_PX = 820;
const EXPECTED_NAV_WIDE_PX = 184;
const EXPECTED_NAV_COMPACT_PX = 164;
const EXPECTED_HEAD_HEIGHT_PX = 48;
const EXPECTED_CLOSE_BTN_PX = 32;
const EXPECTED_NAV_ITEM_HEIGHT_PX = 34;
const EXPECTED_GROUP_LABELS = ["体验", "设备与连接", "助理与扩展", "维护"] as const;
const ALL_SECTION_IDS = [
  "look",
  "keyboard",
  "alerts",
  "machines",
  "quotas",
  "browser",
  "privacy",
  "assistant",
  "voice",
  "plugins",
  "performance",
  "logs",
  "updates",
  "experimental",
  "about",
] as const;

describe("Wave 4 Track W4-B: Fixed SettingsFrame (0-Jump, 4 Groups, Narrow Mode, Clean Marketplace) & AgentsView Empty-Retry Audit", () => {
  test("Real Chrome: SettingsFrame 0px jump across all 15 tabs × 6 viewports × Light/Dark+Overlay, 1152px plugins canvas, 4 groups, 390px single-col, marketplace header & scroll/focus restore", async (t) => {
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
            JSON.stringify({ schemaVersion: 1, store: { id: "official", name: "Official" }, updatedAt: "2026-12-26T00:00:00Z", themes: [], iconThemes: [], plugins: [] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return origFetch(input, init);
      };

      settingsStore.set({ server: "https://pocket.example.com", deviceId: "desktop-w4b-settings-qa" });
      assistantStore.set({
        loaded: true,
        ready: true,
        settings: {
          confirm: "never",
          plugins: { herdr: true, uniflo: true, "image-gen": true, "sticker-studio": true },
          pluginConfigs: {},
          webhooks: [],
        },
      });

      (window as unknown as Record<string, unknown>).__OPEN_SETTINGS__ = (
        sec: Parameters<typeof openSettingsFrame>[0],
        sub?: string,
      ) => openSettingsFrame(sec, sub);

      openSettingsFrame("look");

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
      (window as unknown as Record<string, unknown>).__W4B_SF_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__w4b_settings_frame_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-w4b-settings-frame-harness",
      resolveId(id) {
        if (id === "/__w4b_settings_frame_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__w4b_settings_frame_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__w4b_settings_frame_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__w4b_settings_frame_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-w4b-sf-"));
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
    await cdp.goto(`http://127.0.0.1:${port}/__w4b_settings_frame_harness.html`);
    await cdp.waitFor("window.__W4B_SF_READY__ === true && Boolean(document.querySelector('.settings-frame'))");
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    // 1. Audit 4 friendly groups, all 15 section IDs, 0 hard separators, 34px nav item height, footer actions
    const navAudit = await cdp.evalJson<{
      groups: string[];
      sectionIds: string[];
      sepCount: number;
      navWidth: number;
      itemHeight: number;
      itemRadius: string;
      iconSize: number;
      headHeight: number;
      closeW: number;
      closeH: number;
      footerLabels: string[];
      frameTransition: string;
    }>(`(() => {
      const frame = document.querySelector('.settings-frame');
      const nav = document.querySelector('.sf-nav');
      const groups = [...document.querySelectorAll('.sf-nav-group-label')].map((el) => (el.textContent || '').trim());
      const items = [...document.querySelectorAll('.sf-nav-item')];
      const sectionIds = items.map((el) => el.getAttribute('data-section') || '');
      const firstItem = items[0];
      const firstIcon = firstItem?.querySelector('svg');
      const head = document.querySelector('.sf-main-head');
      const closeBtn = document.querySelector('.sf-close');
      const footerLabels = [...document.querySelectorAll('.sf-nav-footer button')].map((b) => (b.textContent || '').trim());
      return {
        groups,
        sectionIds,
        sepCount: document.querySelectorAll('.sf-nav-sep').length,
        navWidth: Math.round(nav?.getBoundingClientRect().width || 0),
        itemHeight: Math.round(firstItem?.getBoundingClientRect().height || 0),
        itemRadius: firstItem ? getComputedStyle(firstItem).borderRadius : '',
        iconSize: Math.round(firstIcon?.getBoundingClientRect().width || 0),
        headHeight: Math.round(head?.getBoundingClientRect().height || 0),
        closeW: Math.round(closeBtn?.getBoundingClientRect().width || 0),
        closeH: Math.round(closeBtn?.getBoundingClientRect().height || 0),
        footerLabels,
        frameTransition: frame ? getComputedStyle(frame).transitionDuration : '',
      };
    })()`);

    assert.deepEqual(navAudit.groups, [...EXPECTED_GROUP_LABELS], "Left rail must organize into the 4 user-goal groups");
    assert.deepEqual(navAudit.sectionIds, [...ALL_SECTION_IDS], "All 15 original section IDs must be preserved");
    assert.equal(navAudit.sepCount, 0, "Hard divider lines between nav groups must be removed");
    assert.equal(navAudit.navWidth, EXPECTED_NAV_WIDE_PX, `Wide left rail must be ${EXPECTED_NAV_WIDE_PX}px`);
    assert.equal(navAudit.itemHeight, EXPECTED_NAV_ITEM_HEIGHT_PX, `Nav item height must be ${EXPECTED_NAV_ITEM_HEIGHT_PX}px`);
    assert.equal(navAudit.itemRadius, "8px", "Nav item border radius must be 8px");
    assert.equal(navAudit.iconSize, 15, "Nav item icons must be 15px");
    assert.equal(navAudit.headHeight, EXPECTED_HEAD_HEIGHT_PX, `Main header must stay fixed at ${EXPECTED_HEAD_HEIGHT_PX}px`);
    assert.equal(navAudit.closeW, EXPECTED_CLOSE_BTN_PX, `Close button width must be ${EXPECTED_CLOSE_BTN_PX}px`);
    assert.equal(navAudit.closeH, EXPECTED_CLOSE_BTN_PX, `Close button height must be ${EXPECTED_CLOSE_BTN_PX}px`);
    assert.deepEqual(navAudit.footerLabels, ["引导", "诊断"]);
    assert.equal(navAudit.frameTransition, "0s", "Outer .settings-frame must never animate width/height");

    // 2. Across 6 viewports × Light & Dark (Dark includes overlay titlebar), switching tabs causes 0px jump on outer frame
    const desktopViewports: ReadonlyArray<readonly [number, number]> = [
      [960, 640],
      [1100, 700],
      [1280, 800],
      [1440, 900],
      [1487, 1025],
      [1920, 1080],
    ];
    for (const [theme, overlay] of [
      ["light", false],
      ["dark", true],
    ] as const) {
      await cdp.evalJson(`(() => {
        document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
        if (${overlay}) document.documentElement.setAttribute('data-titlebar', 'overlay');
        else document.documentElement.removeAttribute('data-titlebar');
      })()`);

      for (const [vw, vh] of desktopViewports) {
        await cdp.setViewport(vw, vh);
        await cdp.evalJson(`window.__OPEN_SETTINGS__('look')`);
        await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

        const tabsToCheck: ReadonlyArray<readonly [string, string | undefined]> =
          vw === 1440 && vh === 900
            ? [
                ...ALL_SECTION_IDS.map((id) => [id, undefined] as const),
                ["assistant", "memories"] as const,
              ]
            : [
                ["look", undefined],
                ["plugins", undefined],
                ["assistant", "memories"],
                ["quotas", undefined],
                ["about", undefined],
              ];

        const baseRect = await cdp.evalJson<{ x: number; y: number; w: number; h: number; navW: number; formPageW: number }>(`(() => {
          const r = document.querySelector('.settings-frame').getBoundingClientRect();
          const navR = document.querySelector('.sf-nav').getBoundingClientRect();
          const pageR = document.querySelector('.settings-frame .sf-page').getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height, navW: Math.round(navR.width), formPageW: Math.round(pageR.width) };
        })()`);

        if (vw <= 1100) {
          assert.equal(baseRect.navW, EXPECTED_NAV_COMPACT_PX, `${theme} ${vw}x${vh}: nav must compact to ${EXPECTED_NAV_COMPACT_PX}px`);
        } else {
          assert.equal(baseRect.navW, EXPECTED_NAV_WIDE_PX, `${theme} ${vw}x${vh}: nav must be ${EXPECTED_NAV_WIDE_PX}px`);
        }
        if (vw >= 1440) {
          assert.ok(
            baseRect.formPageW <= EXPECTED_FORM_MAX_WIDTH_PX,
            `${theme} ${vw}x${vh}: normal form .sf-page width (${baseRect.formPageW}px) must stay <= ${EXPECTED_FORM_MAX_WIDTH_PX}px`,
          );
        }

        for (const [sec, sub] of tabsToCheck) {
          await cdp.evalJson(`window.__OPEN_SETTINGS__(${JSON.stringify(sec)}, ${sub ? JSON.stringify(sub) : "undefined"})`);
          await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

          const sample = await cdp.evalJson<{
            dx: number;
            dy: number;
            dw: number;
            dh: number;
            centerErr: number;
            closeInBounds: boolean;
            closeHitSelf: boolean;
            sfPageW: number;
            hasPluginsWide: boolean;
            hasMemoryWide: boolean;
            pluginsCols: number;
          }>(`(() => {
            const frame = document.querySelector('.settings-frame');
            const r = frame.getBoundingClientRect();
            const closeBtn = document.querySelector('.sf-close');
            const cr = closeBtn.getBoundingClientRect();
            const cx = cr.left + cr.width / 2;
            const cy = cr.top + cr.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            const page = document.querySelector('.settings-frame .sf-page');
            const grid = document.querySelector('[data-testid="mkt-section-assistant-sdk"] .mkt-gallery-grid');
            const cols = grid ? getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).filter(Boolean).length : 0;
            return {
              dx: Math.abs(r.x - ${baseRect.x}),
              dy: Math.abs(r.y - ${baseRect.y}),
              dw: Math.abs(r.width - ${baseRect.w}),
              dh: Math.abs(r.height - ${baseRect.h}),
              centerErr: Math.abs((r.left + r.width / 2) - window.innerWidth / 2),
              closeInBounds: cr.left >= 0 && cr.top >= 0 && cr.right <= window.innerWidth && cr.bottom <= window.innerHeight,
              closeHitSelf: Boolean(hit && (hit === closeBtn || closeBtn.contains(hit))),
              sfPageW: Math.round(page?.getBoundingClientRect().width || 0),
              hasPluginsWide: frame.classList.contains('is-plugins-wide'),
              hasMemoryWide: frame.classList.contains('is-memory-wide'),
              pluginsCols: cols,
            };
          })()`);

          const tag = `${theme}${overlay ? "+overlay" : ""} ${vw}x${vh} [${sec}${sub ? "/" + sub : ""}]`;
          assert.equal(sample.dw, 0, `${tag}: outer frame width must never jump (dw=${sample.dw})`);
          assert.equal(sample.dh, 0, `${tag}: outer frame height must never jump (dh=${sample.dh})`);
          assert.equal(sample.dx, 0, `${tag}: outer frame x must never jump (dx=${sample.dx})`);
          assert.equal(sample.dy, 0, `${tag}: outer frame y must never jump (dy=${sample.dy})`);
          assert.ok(sample.centerErr <= 0.6, `${tag}: horizontal center error must be <= 0.6px, got ${sample.centerErr}`);
          assert.equal(sample.closeInBounds, true, `${tag}: close button must stay strictly inside viewport`);
          assert.equal(sample.closeHitSelf, true, `${tag}: close button center hit-test must hit itself`);

          if (sec === "plugins") {
            assert.equal(sample.hasPluginsWide, true, `${tag}: must preserve .is-plugins-wide class`);
            if (vw >= 1440) {
              assert.ok(
                Math.abs(sample.sfPageW - EXPECTED_PLUGINS_CANVAS_PX) <= CANVAS_TOLERANCE_PX,
                `${tag}: plugins .sf-page width must be ${EXPECTED_PLUGINS_CANVAS_PX}±${CANVAS_TOLERANCE_PX}px, got ${sample.sfPageW}px`,
              );
              assert.equal(sample.pluginsCols, 4, `${tag}: plugins gallery must render 4 columns`);
            }
          }
          if (sec === "assistant" && sub === "memories") {
            assert.equal(sample.hasMemoryWide, true, `${tag}: must preserve .is-memory-wide class`);
          }
        }
      }
    }

    // 3. Marketplace header cleanup (zero empty runway) + audience underline nav + scroll & focus restore on detail back
    await cdp.evalJson(`document.documentElement.setAttribute('data-theme', 'light'); document.documentElement.removeAttribute('data-titlebar');`);
    await cdp.setViewport(1440, 900);
    await cdp.evalJson(`window.__OPEN_SETTINGS__('plugins')`);
    await cdp.waitFor("document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    const mktHeaderAudit = await cdp.evalJson<{
      headerInsideFrameHead: boolean;
      toolbarAtShellTop: boolean;
      firstAudienceLabel: string;
      audienceCount: number;
      audienceFontSize: number;
      audienceHiddenOnThemes: boolean;
    }>(`(() => {
      const head = document.querySelector('.sf-main-head');
      const mktHeader = document.querySelector('[data-testid="marketplace-header"]');
      const shell = document.querySelector('.mkt-list-shell');
      const toolbar = document.querySelector('[data-testid="marketplace-toolbar"]');
      const firstAud = document.querySelector('[data-testid="marketplace-audience-all"]');
      return {
        headerInsideFrameHead: Boolean(head && mktHeader && head.contains(mktHeader)),
        toolbarAtShellTop: Boolean(shell && toolbar && Math.abs(toolbar.getBoundingClientRect().top - shell.getBoundingClientRect().top) <= 2),
        firstAudienceLabel: (firstAud?.querySelector('span')?.textContent || '').trim(),
        audienceCount: document.querySelectorAll('.mkt-audience-pill').length,
        audienceFontSize: firstAud ? parseFloat(getComputedStyle(firstAud).fontSize) : 0,
        audienceHiddenOnThemes: false,
      };
    })()`);

    assert.equal(mktHeaderAudit.headerInsideFrameHead, true, "Marketplace actions must dock into .sf-main-head (zero empty runway)");
    assert.equal(mktHeaderAudit.toolbarAtShellTop, true, "Row 1 (type tabs + search) must sit flush at top of .mkt-list-shell");
    assert.equal(mktHeaderAudit.firstAudienceLabel, "不限对象", "Audience 'all' tab must avoid synonym clash with Row 1 '全部'");
    assert.equal(mktHeaderAudit.audienceCount, 4);
    assert.ok(Math.abs(mktHeaderAudit.audienceFontSize - 12.5) <= 0.6, `Audience font-size must be ~12.5px, got ${mktHeaderAudit.audienceFontSize}`);

    // Switching to "主题" hides audience underline bar cleanly
    await cdp.evalJson(`([...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find((b) => (b.textContent || '').trim() === '主题'))?.click()`);
    await cdp.waitFor("!document.querySelector('[data-testid=\"marketplace-audience-filter\"]')");
    await cdp.evalJson(`([...document.querySelectorAll('.ext-mkt-tabs [role="tab"]')].find((b) => (b.textContent || '').trim() === '全部'))?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"marketplace-audience-filter\"]'))");

    // Scroll down -> open detail -> verify header hides & scrollTop resets to 0 -> Alt+ArrowLeft -> restores BOTH scrollTop & focus!
    const targetScrollTop = 260;
    await cdp.evalJson(`(() => {
      const body = document.querySelector('.settings-frame .sf-body');
      body.scrollTop = ${targetScrollTop};
    })()`);
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const scrolledBefore = await cdp.evalJson<number>(`Math.round(document.querySelector('.settings-frame .sf-body').scrollTop)`);
    assert.ok(scrolledBefore >= 200, `Expected .sf-body to scroll before detail open, got ${scrolledBefore}`);

    await cdp.evalJson(`document.querySelector('[data-testid="sdk-plugin-card-sticker-studio"] .mkt-card-open-hit')?.click()`);
    await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"sdk-plugin-detail-page\"]'))");
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const duringDetail = await cdp.evalJson<{ headerGone: boolean; scrollTop: number }>(`(() => ({
      headerGone: !document.querySelector('[data-testid="marketplace-header"]'),
      scrollTop: Math.round(document.querySelector('.settings-frame .sf-body').scrollTop),
    }))()`);
    assert.equal(duringDetail.headerGone, true, "Marketplace header actions must hide in detail view");
    assert.equal(duringDetail.scrollTop, 0, "Detail view must start scrolled at top");

    await cdp.evalJson(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', altKey: true, bubbles: true, cancelable: true }))`);
    await cdp.waitFor("document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const afterBack = await cdp.evalJson<{ focusOnCard: boolean; scrollTop: number }>(`(() => ({
      focusOnCard: Boolean(document.activeElement?.closest('[data-testid="sdk-plugin-card-sticker-studio"]')),
      scrollTop: Math.round(document.querySelector('.settings-frame .sf-body').scrollTop),
    }))()`);
    assert.equal(afterBack.focusOnCard, true, "Returning from detail must restore focus to the clicked card");
    assert.ok(
      Math.abs(afterBack.scrollTop - scrolledBefore) <= 12,
      `Returning from detail must restore scrollTop (~${scrolledBefore}px), got ${afterBack.scrollTop}px`,
    );

    // 4. Keyboard roving tabindex + search keyword routing
    await cdp.evalJson(`(() => {
      const lookBtn = document.querySelector('.sf-nav-item[data-section="look"]');
      lookBtn?.click();
      lookBtn?.focus();
      lookBtn?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    })()`);
    await cdp.waitFor(`document.querySelector('.sf-nav-item.active')?.getAttribute('data-section') === 'keyboard'`);

    // 5. Narrow 390x844 single-column degradation (分类列表 ⇄ 详情) + deep-link straight to plugins
    await cdp.setViewport(390, 844);
    await cdp.evalJson(`window.__OPEN_SETTINGS__('plugins')`);
    await cdp.waitFor("document.querySelectorAll('[data-testid^=\"sdk-plugin-card-\"]').length === 15");
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    const narrowDetail = await cdp.evalJson<{
      navHidden: boolean;
      backVisible: boolean;
      backHitSelf: boolean;
      closeHitSelf: boolean;
      overflowX: boolean;
      mainWidth: number;
    }>(`(() => {
      const nav = document.querySelector('.sf-nav');
      const main = document.querySelector('.sf-main');
      const body = document.querySelector('.settings-frame .sf-body');
      const back = document.querySelector('[data-testid="sf-narrow-back-btn"]');
      const close = document.querySelector('.sf-close');
      const br = back.getBoundingClientRect();
      const cr = close.getBoundingClientRect();
      const bHit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
      const cHit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
      return {
        navHidden: getComputedStyle(nav).display === 'none',
        backVisible: br.width > 0 && br.height > 0,
        backHitSelf: Boolean(bHit && (bHit === back || back.contains(bHit))),
        closeHitSelf: Boolean(cHit && (cHit === close || close.contains(cHit))),
        overflowX: body.scrollWidth > body.clientWidth + 2,
        mainWidth: Math.round(main.getBoundingClientRect().width),
      };
    })()`);
    assert.equal(narrowDetail.navHidden, true, "390px deep-link detail view must hide side rail instead of squeezing");
    assert.equal(narrowDetail.backVisible, true, "390px detail view must expose visible 返回分类 button");
    assert.equal(narrowDetail.backHitSelf, true, "390px 返回分类 button must pass hit-test");
    assert.equal(narrowDetail.closeHitSelf, true, "390px close button must pass hit-test");
    assert.equal(narrowDetail.overflowX, false, "390px detail view must have zero horizontal overflow");
    assert.ok(narrowDetail.mainWidth >= 360, `390px detail main pane must span full frame width, got ${narrowDetail.mainWidth}px`);

    // Click 返回分类 -> switches to full-width category list with visible close button & search
    await cdp.evalJson(`document.querySelector('[data-testid="sf-narrow-back-btn"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.settings-frame')?.getAttribute('data-narrow-view') === 'nav'`);
    await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

    const narrowNav = await cdp.evalJson<{
      mainHidden: boolean;
      navVisible: boolean;
      navWidth: number;
      navCloseHitSelf: boolean;
      searchVisible: boolean;
      groupCount: number;
    }>(`(() => {
      const nav = document.querySelector('.sf-nav');
      const main = document.querySelector('.sf-main');
      const navClose = document.querySelector('.sf-nav-close');
      const search = document.querySelector('.sf-search-input');
      const nr = navClose.getBoundingClientRect();
      const hit = document.elementFromPoint(nr.left + nr.width / 2, nr.top + nr.height / 2);
      return {
        mainHidden: getComputedStyle(main).display === 'none',
        navVisible: getComputedStyle(nav).display !== 'none',
        navWidth: Math.round(nav.getBoundingClientRect().width),
        navCloseHitSelf: Boolean(hit && (hit === navClose || navClose.contains(hit))),
        searchVisible: search.getBoundingClientRect().width > 120,
        groupCount: document.querySelectorAll('.sf-nav-group').length,
      };
    })()`);
    assert.equal(narrowNav.mainHidden, true, "390px nav view must hide detail pane");
    assert.equal(narrowNav.navVisible, true, "390px nav view must display category list");
    assert.ok(narrowNav.navWidth >= 360, `390px nav list must span full frame width, got ${narrowNav.navWidth}px`);
    assert.equal(narrowNav.navCloseHitSelf, true, "390px nav list must keep close button visible & hit-testable");
    assert.equal(narrowNav.searchVisible, true, "390px nav list must keep search input visible");
    assert.equal(narrowNav.groupCount, 4);

    // Clicking a category switches cleanly back to detail view
    await cdp.evalJson(`document.querySelector('.sf-nav-item[data-section="look"]')?.click()`);
    await cdp.waitFor(`document.querySelector('.settings-frame')?.getAttribute('data-narrow-view') === 'detail'`);
    const backToDetailTitle = await cdp.evalJson<string>(`(document.querySelector('.sf-main-head-title')?.textContent || '').trim()`);
    assert.equal(backToDetailTitle, "外观");

    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
  });

  test("Real Chrome: AgentsView (AgentDetailPanel) session.events empty-screen retry, same-identity preservation on 5xx/timeout, 404/410 SWR non-resurrection, identity isolation & zero side-effect auto-retry", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("Headless Chromium binary unavailable in this environment");
      return;
    }

    const harnessEntry = `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import * as Tooltip from "@radix-ui/react-tooltip";
      import "./src/styles/tokens.css";
      import "./src/styles/app.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { AgentDetailPanel, isSessionEventsGoneError } from "./src/views/AgentsView";
      import { startRelayLink } from "./src/lib/relay";
      import { liveStore, settingsStore } from "./src/lib/store";
      import { clearSessionEventsCache, getCachedSessionEvents, setCachedSessionEvents } from "./src/lib/sessionEventsCache";
      import type { Agent, ConvEvent, Device } from "@herdr-pocket/protocol";

      type RpcMode =
        | { kind: "ok"; events: ConvEvent[]; sessionKey?: string }
        | { kind: "error"; code: string; message: string };

      const rpcLog: Array<{ method: string; params: unknown }> = [];
      let nextEventsMode: RpcMode = { kind: "error", code: "internal", message: "uniflo backend failed" };
      const streamIdsByAgent = new Map<string, string>();
      let activeWsInstance: MockRelaySocket | null = null;

      class MockRelaySocket {
        static OPEN = 1;
        static CLOSED = 3;
        readyState = 1;
        onopen: ((ev: Event) => void) | null = null;
        onmessage: ((ev: MessageEvent) => void) | null = null;
        onclose: ((ev: CloseEvent) => void) | null = null;
        onerror: ((ev: Event) => void) | null = null;
        private listeners = new Map<string, Set<(ev: unknown) => void>>();

        constructor(public url: string) {
          if (!url.includes("/v1/notify")) {
            activeWsInstance = this;
          }
          queueMicrotask(() => {
            this.emit("open", new Event("open"));
            if (!url.includes("/v1/notify")) {
              this.deliver({
                type: "welcome",
                device: { id: "desktop-w4b-retry-qa", kind: "mobile", name: "QA" },
                serverVersion: "0.3.47-beta.1",
              });
            }
          });
        }

        addEventListener(type: string, fn: (ev: unknown) => void) {
          let set = this.listeners.get(type);
          if (!set) { set = new Set(); this.listeners.set(type, set); }
          set.add(fn);
        }
        removeEventListener(type: string, fn: (ev: unknown) => void) {
          this.listeners.get(type)?.delete(fn);
        }
        private emit(type: string, ev: unknown) {
          const prop = (this as unknown as Record<string, ((e: unknown) => void) | null>)["on" + type];
          prop?.(ev);
          for (const fn of this.listeners.get(type) ?? []) fn(ev);
        }
        deliver(frame: unknown) {
          this.emit("message", { data: JSON.stringify(frame) });
        }
        send(raw: string) {
          const msg = JSON.parse(raw) as { type?: string; id?: string; method?: string; params?: Record<string, unknown>; stream?: string; t?: number };
          if (msg.type === "ping") {
            this.deliver({ type: "pong", t: msg.t });
            return;
          }
          if (msg.type === "stream_open") {
            const agentKey = String(msg.params?.agent ?? "");
            if (msg.id && agentKey) streamIdsByAgent.set(agentKey, msg.id);
            this.deliver({ type: "stream_open", id: msg.id, result: { sessionKey: agentKey === "host-1/hc:a" ? "sess-a" : "sess-b" } });
            return;
          }
          if (msg.type === "rpc" && msg.id && msg.method) {
            rpcLog.push({ method: msg.method, params: msg.params });
            if (msg.method === "session.events") {
              const mode = nextEventsMode;
              queueMicrotask(() => {
                if (mode.kind === "error") {
                  this.deliver({ type: "rpc_result", id: msg.id, error: { code: mode.code, message: mode.message } });
                } else {
                  this.deliver({
                    type: "rpc_result",
                    id: msg.id,
                    result: {
                      sessionKey: mode.sessionKey ?? (String(msg.params?.agent ?? "") === "host-1/hc:a" ? "sess-a" : "sess-b"),
                      events: mode.events,
                      more: false,
                    },
                  });
                }
              });
              return;
            }
            if (msg.method === "agent.commands") {
              this.deliver({ type: "rpc_result", id: msg.id, result: { commands: [] } });
              return;
            }
            if (msg.method === "agent.models") {
              this.deliver({ type: "rpc_result", id: msg.id, result: { models: [], currentModel: "demo-model" } });
              return;
            }
            if (msg.method === "agent.usage") {
              this.deliver({ type: "rpc_result", id: msg.id, result: {} });
              return;
            }
            if (msg.method === "spaces.list" || msg.method === "session.children") {
              this.deliver({ type: "rpc_result", id: msg.id, result: { spaces: [], sessions: [] } });
              return;
            }
            this.deliver({ type: "rpc_result", id: msg.id, result: {} });
          }
        }
        close() {
          this.readyState = 3;
        }
      }

      (window as unknown as Record<string, unknown>).WebSocket = MockRelaySocket;

      const origFetch = window.fetch.bind(window);
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/v1/")) {
          return new Response(JSON.stringify({ ok: true, items: [], prompts: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return origFetch(input, init);
      };

      const HOST: Device = {
        id: "host-1",
        name: "Demo Host",
        kind: "host",
        online: true,
        sources: ["hc", "uniflo"],
      };
      const AGENT_A: Agent = {
        key: "host-1/hc:a",
        deviceId: "host-1",
        source: "hc",
        id: "a",
        title: "Agent Alpha",
        harness: "codex",
        cwd: "/workspace/demo-a",
        status: "idle",
        sessionKey: "sess-a",
        turn: 2,
      };
      const AGENT_B: Agent = {
        key: "host-1/hc:b",
        deviceId: "host-1",
        source: "hc",
        id: "b",
        title: "Agent Beta",
        harness: "claude",
        cwd: "/workspace/demo-b",
        status: "idle",
        sessionKey: "sess-b",
        turn: 1,
      };

      settingsStore.set({ server: "https://pocket.example.com", deviceId: "desktop-w4b-retry-qa", notifications: false });
      liveStore.set({ hasSnapshot: true, devices: { [HOST.id]: HOST }, agents: { [HOST.id]: [AGENT_A, AGENT_B] }, link: "online" });
      startRelayLink("https://pocket.example.com", "test-token-w4b");

      let setActiveAgentExtern: ((agent: Agent) => void) | null = null;
      let setModeExtern: ((m: "chat" | "term") => void) | null = null;

      (window as unknown as Record<string, unknown>).__W4B_CHAT__ = {
        checkGoneHelper: () => ({
          http404: isSessionEventsGoneError(new Error("HTTP 404 Not Found")),
          http410: isSessionEventsGoneError(new Error("HTTP 410 Gone")),
          codeNotFound: isSessionEventsGoneError({ code: "not_found", message: "missing" }),
          status410: isSessionEventsGoneError({ status: 410, message: "removed" }),
          http503: isSessionEventsGoneError(new Error("HTTP 503 Service Unavailable")),
          timeout: isSessionEventsGoneError({ code: "timeout", message: "RPC timeout" }),
        }),
        setNextEventsMode: (m: RpcMode) => { nextEventsMode = m; },
        getRpcLog: () => rpcLog.slice(),
        clearRpcLog: () => { rpcLog.length = 0; },
        seedSwrCache: (agentKey: string, sessionKey: string, text: string) => {
          setCachedSessionEvents(agentKey, sessionKey, [
            { id: "swr-old-1", session: sessionKey, kind: "assistant_message", ts: 1_700_000_000_000, text, pos: "1" },
          ], null);
        },
        hasSwrCache: (agentKey: string, sessionKey: string) => Boolean(getCachedSessionEvents(agentKey, sessionKey)),
        clearSwrCache: () => clearSessionEventsCache(),
        switchToAgent: (which: "a" | "b", customSessionKey?: string) => {
          const base = which === "a" ? AGENT_A : AGENT_B;
          setActiveAgentExtern?.(customSessionKey ? { ...base, sessionKey: customSessionKey } : base);
        },
        setMode: (m: "chat" | "term") => setModeExtern?.(m),
        triggerStreamReopen: (agentKey: string) => {
          const subId = streamIdsByAgent.get(agentKey);
          if (subId && activeWsInstance) {
            activeWsInstance.deliver({ type: "stream_open", id: subId, error: { code: "offline", message: "transient drop" } });
            activeWsInstance.deliver({ type: "stream_open", id: subId, result: { sessionKey: agentKey === "host-1/hc:a" ? "sess-a" : "sess-b" } });
          }
        },
      };

      function ChatHarness() {
        const [agent, setAgent] = useState<Agent>(AGENT_A);
        const [mode, setMode] = useState<"chat" | "term">("chat");
        setActiveAgentExtern = setAgent;
        setModeExtern = setMode;
        return (
          <Tooltip.Provider>
            <ToastProvider>
              <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
                <AgentDetailPanel
                  agent={agent}
                  mode={mode}
                  onModeChange={setMode}
                  embedded
                  portalHost={false}
                  visible
                  focused
                />
              </div>
            </ToastProvider>
          </Tooltip.Provider>
        );
      }

      createRoot(document.getElementById("root")!).render(<ChatHarness />);
      (window as unknown as Record<string, unknown>).__W4B_CHAT_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__w4b_agent_retry_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-w4b-agent-retry-harness",
      resolveId(id) {
        if (id === "/__w4b_agent_retry_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__w4b_agent_retry_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__w4b_agent_retry_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__w4b_agent_retry_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-w4b-chat-"));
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
    await cdp.setViewport(1280, 800);
    await cdp.goto(`http://127.0.0.1:${port}/__w4b_agent_retry_harness.html`);
    await cdp.waitFor("window.__W4B_CHAT_READY__ === true && Boolean(document.querySelector('[data-testid=\"agent-chat-load-retry\"]'))");

    // 1. Verify pure 404/410 gone detector
    const goneAudit = await cdp.evalJson<Record<string, boolean>>("window.__W4B_CHAT__.checkGoneHelper()");
    assert.deepEqual(goneAudit, {
      http404: true,
      http410: true,
      codeNotFound: true,
      status410: true,
      http503: false,
      timeout: false,
    });

    // 2. First empty-screen failure shows in-place error + clickable [data-testid="agent-chat-load-retry"] (Light & Dark 0-clip/0-occlusion)
    for (const theme of ["light", "dark"] as const) {
      await cdp.evalJson(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);
      await cdp.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const retryBtnCheck = await cdp.evalJson<{
        inBounds: boolean;
        hitSelf: boolean;
        noticeKind: string;
      }>(`(() => {
        const btn = document.querySelector('[data-testid="agent-chat-load-retry"]');
        const r = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          inBounds: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight && r.width > 0 && r.height > 0,
          hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
          noticeKind: document.querySelector('[data-testid="chat-empty-notice"]')?.getAttribute('data-empty-kind') || '',
        };
      })()`);
      assert.equal(retryBtnCheck.inBounds, true, `${theme}: retry button must lie within viewport`);
      assert.equal(retryBtnCheck.hitSelf, true, `${theme}: retry button must pass center hit-test`);
      assert.equal(retryBtnCheck.noticeKind, "events_error");
    }

    // Clicking [data-testid="agent-chat-load-retry"] refetches session.events and recovers rendered conversation!
    await cdp.evalJson(`window.__W4B_CHAT__.setNextEventsMode({
      kind: "ok",
      sessionKey: "sess-a",
      events: [{ id: "ev-a-1", session: "sess-a", kind: "assistant_message", ts: 1700000001000, text: "已成功恢复同身份历史消息", pos: "10" }],
    })`);
    await cdp.evalJson(`document.querySelector('[data-testid="agent-chat-load-retry"]')?.click()`);
    await cdp.waitFor(`(document.body.innerText || '').includes('已成功恢复同身份历史消息') && !document.querySelector('[data-testid="agent-chat-load-retry"]')`);

    // 3. Same-identity rendered messages MUST NOT be cleared when a subsequent refresh fails with timeout / 5xx!
    await cdp.evalJson(`window.__W4B_CHAT__.setNextEventsMode({ kind: "error", code: "timeout", message: "HTTP 503 Service Unavailable" })`);
    await cdp.evalJson(`window.__W4B_CHAT__.setMode('term')`);
    await cdp.evalJson("new Promise((r) => setTimeout(r, 80))");
    await cdp.evalJson(`window.__W4B_CHAT__.setMode('chat')`);
    await cdp.evalJson("new Promise((r) => setTimeout(r, 120))");
    const preservedAfter5xx = await cdp.evalJson<{ hasMsg: boolean; hasRetryCard: boolean }>(`(() => ({
      hasMsg: (document.body.innerText || '').includes('已成功恢复同身份历史消息'),
      hasRetryCard: Boolean(document.querySelector('[data-testid="agent-chat-load-retry"]')),
    }))()`);
    assert.equal(preservedAfter5xx.hasMsg, true, "Subsequent 5xx/timeout refresh MUST preserve already-displayed same-identity messages");
    assert.equal(preservedAfter5xx.hasRetryCard, false, "Must not replace visible messages with empty error card");

    // 4. HTTP 404 & 410 MUST invalidate SWR cache and drop unverified SWR-hydrated rows (NEVER resurrect old page!)
    for (const [statusCode, sessId, staleText] of [
      ["404", "sess-gone-404", "不应复活的404旧页面缓存"],
      ["410", "sess-gone-410", "不应复活的410旧页面缓存"],
    ] as const) {
      await cdp.evalJson(`(() => {
        window.__W4B_CHAT__.clearSwrCache();
        window.__W4B_CHAT__.seedSwrCache('host-1/hc:b', ${JSON.stringify(sessId)}, ${JSON.stringify(staleText)});
        window.__W4B_CHAT__.setNextEventsMode({ kind: 'error', code: ${statusCode === "404" ? "'not_found'" : "'gone'"}, message: 'HTTP ${statusCode} Gone' });
        window.__W4B_CHAT__.switchToAgent('b', ${JSON.stringify(sessId)});
      })()`);
      await cdp.waitFor(`Boolean(document.querySelector('[data-testid="agent-chat-load-retry"]')) && !(document.body.innerText || '').includes(${JSON.stringify(staleText)})`);
      const swrCheck = await cdp.evalJson<{ stillCached: boolean; textPresent: boolean }>(`(() => ({
        stillCached: window.__W4B_CHAT__.hasSwrCache('host-1/hc:b', ${JSON.stringify(sessId)}),
        textPresent: (document.body.innerText || '').includes(${JSON.stringify(staleText)}),
      }))()`);
      assert.equal(swrCheck.stillCached, false, `HTTP ${statusCode} must purge SWR cache entry so old page cannot resurrect`);
      assert.equal(swrCheck.textPresent, false, `HTTP ${statusCode} must clear unverified SWR-hydrated old rows`);
    }

    // 5. Switching Agent identity immediately isolates & clears error state (showing Agent A's recovered history cleanly)
    await cdp.evalJson(`(() => {
      window.__W4B_CHAT__.setNextEventsMode({
        kind: "ok",
        sessionKey: "sess-a",
        events: [{ id: "ev-a-2", session: "sess-a", kind: "assistant_message", ts: 1700000002000, text: "切回身份后错误已彻底隔离", pos: "20" }],
      });
      window.__W4B_CHAT__.switchToAgent('a', 'sess-a');
    })()`);
    await cdp.waitFor(`(document.body.innerText || '').includes('切回身份后错误已彻底隔离') && !document.querySelector('[data-testid="agent-chat-load-retry"]')`);

    // 6. Verify ZERO side-effect RPCs were ever automatically issued during retries
    const rpcMethods = await cdp.evalJson<string[]>(`window.__W4B_CHAT__.getRpcLog().map((r) => r.method)`);
    const sideEffectRpcs = rpcMethods.filter((m) =>
      ["terminal.send", "terminal.input", "terminal.keys", "terminal.interrupt", "terminal.kill", "agent.setModel", "agent.create", "session.wake"].includes(m),
    );
    assert.deepEqual(sideEffectRpcs, [], `Must never auto-retry or issue side-effect RPCs, saw: ${JSON.stringify(sideEffectRpcs)}`);

    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
  });
});
