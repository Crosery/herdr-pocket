/**
 * Permanent P0 Real Vite + Headless Chrome CDP Regression Suite (`TICK-B8-RENAME-TRIM`):
 * Full Cross-Surface Rename Verification (`茶话会 → 伙伴`, `社交账号 → 连接`) — ZERO Residue.
 *
 * ZERO `readFileSync` on `.tsx`/`.jsx`/`.css`. Boots real Desktop UI surfaces in Headless Chromium
 * across Light & Dark themes:
 * 1. Three desktop tabs -> phone ear -> accessible `伙伴` tab and real partner page, 0 retired wording.
 * 2. Companion Side Card (`AssistantDotCompanionCard`) -> `连接` & `伙伴`, 0 `data-compat-label`.
 * 3. Abilities / Plugins / Tools drawers + phone account management (`PureAssistantStage`) -> `连接`, `前往扩展市场`, 0 `社交账号`.
 * 4. Tea House Full Stage (`TeaHouseFullStage` — both empty-shell init & ready states) + `TeaHouseModals`
 *    + `TeaHouseFriendConfirmModal` (both `收到伙伴邀请` enable guide & `确认添加好友` confirmation).
 * 5. Experimental Settings (`ExperimentalPane`) -> `伙伴（实验性）`, 0 `data-compat-label`.
 * 6. Mobile H5 Narrow Shell (`MobileAppShell` at 390×844) -> `伙伴`, 0 `茶会`/`茶话会`.
 * 7. Zero retired words (`茶话会`/`茶友`/`茶桌`/`社交账号`/`连接器`/`工具箱`/`配置`), zero `data-compat-label`,
 *    zero console/page errors.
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

const RETIRED_VISIBLE_RE = /\u8336\u8bdd\u4f1a|\u8336\u53cb|\u8336\u684c|\u793e\u4ea4\u8d26\u53f7|\u8fde\u63a5\u5668|\u5b9a\u65f6\u4e0e\u8fde\u63a5|\u5de5\u5177\u7bb1|\u914d\u7f6e/u;

describe("P0 TICK-B8: Desktop Rename Partner & Connections Zero Residue (Real Chrome)", () => {
  test("all 7 desktop/H5 surfaces render 伙伴 & 连接 with 0 retired wording and 0 data-compat-label in Light and Dark", async (t) => {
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
      import "./src/styles/shell.css";
      import "./src/styles/app.css";
      import "./src/styles/settings-frame.css";
      import "./src/styles/tea-house.css";
      import "./src/styles/assistant-phone.css";
      import "./src/styles/ui-flagship-polish.css";
      import "./src/styles/radio-tokens.css";
      import "./src/styles/radio-phone.css";
      import "./src/styles/radio-hud.css";
      import "./src/styles/radio-command.css";
      import "./src/styles/radio-pages.css";
      import "./src/styles/plugin-media.css";
      import { ToastProvider } from "./src/components/PocketUI";
      import { AssistantHeader, PureAssistantStage } from "./src/components/PureAssistantStage";
      import { AssistantDotCompanionCard } from "./src/components/AssistantInlineWorkspace";
      import { TeaHouseFullStage, TeaHouseFriendConfirmModal } from "./src/components/TeaHouseSurface";
      import { ExperimentalPane } from "./src/views/settings/ExperimentalPane";
      import { MobileAppShell } from "./src/mobile/MobileAppShell";
      import { assistantStore, assistantConfigStore, updateAssistantSettings } from "./src/lib/assistant";
      import { settingsStore } from "./src/lib/store";
      import { DEMO_URL } from "./src/lib/mock";
      import { teaHouseStore, ensureTeaHouseStarted } from "./src/lib/teaHouse";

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
        if (url.includes("/v1/assistant/web-search")) {
          return new Response(JSON.stringify({ providers: [], activeProvider: "duckduckgo", keys: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/v1/assistant/config")) {
          return new Response(JSON.stringify({ rev: 1, connectors: [], prompts: {}, models: {} }), {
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

      settingsStore.set({ server: DEMO_URL, deviceId: "desktop-b8-rename-qa" });
      await updateAssistantSettings({
        confirm: "never",
        teaHouseEnabled: true,
        plugins: { herdr: true, uniflo: true, "image-gen": true, "sticker-studio": true },
      });
      assistantConfigStore.set({
        loaded: true,
        config: {
          rev: 1,
          connectors: [],
        } as never,
      });

      let setSurfaceGlobal: ((s: string) => void) | null = null;
      (window as unknown as Record<string, unknown>).__SET_SURFACE__ = (s: string) => {
        setSurfaceGlobal?.(s);
      };
      (window as unknown as Record<string, unknown>).__SET_TEA_MODAL_STATE__ = async (mode: "enable" | "confirm" | "locked" | "ready") => {
        if (mode === "enable") {
          teaHouseStore.set((prev) => ({
            ...prev,
            confirmInvite: null,
            inviteEnablePromptUrl: "herdrpocket://tea/invite/t_demo_enable_1234#k=demoSecretKey12345",
          }));
        } else if (mode === "confirm") {
          teaHouseStore.set((prev) => ({
            ...prev,
            inviteEnablePromptUrl: null,
            confirmInvite: {
              token: "t_demo_confirm_1234",
              handshakeKey: "demoSecretKey12345",
              preview: {
                kind: "dm",
                expiresAt: Date.now() + 600_000,
                creator: {
                  identityId: "tea_creator_demo",
                  displayName: "知夏",
                  avatarId: "xiaoyang-color",
                  specialties: ["设计评审"],
                  bio: "",
                },
              },
            },
          }));
        } else if (mode === "locked") {
          teaHouseStore.set((prev) => ({
            ...prev,
            ready: false,
            vaultLocked: true,
            vaultMeta: {
              exists: true,
              hasSocialData: false,
              peerCount: 0,
              roomCount: 0,
              groupCount: 0,
              messageCount: 0,
              boundDeviceNames: [],
              counts: { peers: 0, rooms: 0, messages: 0, invites: 0, consults: 0 },
            },
            confirmInvite: null,
            inviteEnablePromptUrl: null,
          }));
        } else {
          // Undo the locked fixture even if the live engine is already ready and won't emit another snapshot.
          const engine = await ensureTeaHouseStarted();
          if (!engine) throw new Error("Missing demo partner engine");
          const { ready, vaultLocked, vaultMeta } = engine.getSnapshot();
          teaHouseStore.set((prev) => ({
            ...prev,
            ready,
            vaultLocked,
            vaultMeta,
            confirmInvite: null,
            inviteEnablePromptUrl: null,
          }));
        }
      };

      void ensureTeaHouseStarted();

      function RenameHarness() {
        const [surface, setSurface] = useState<string>("stage");
        setSurfaceGlobal = setSurface;
        return (
          <Tooltip.Provider>
            <ToastProvider>
              <div data-testid="b8-rename-root" data-surface={surface} style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
                {surface === "stage" ? (
                  <div className="v3">
                    <div className="v3-work"><div className="v3-stage-surface is-assistant-enter"><PureAssistantStage /></div></div>
                  </div>
                ) : surface === "card" ? (
                  <>
                    <AssistantHeader
                      drawer={null}
                      showCard
                      toggleCard={() => undefined}
                      selectSpace={() => undefined}
                      openTasks={() => undefined}
                      onCall={() => undefined}
                    />
                    <AssistantDotCompanionCard
                      motionPhase="open"
                      onClose={() => undefined}
                      onCall={() => undefined}
                      onSelectSpace={() => undefined}
                    />
                  </>
                ) : surface === "tea-full" ? (
                  <TeaHouseFullStage onClose={() => undefined} />
                ) : surface === "experimental" ? (
                  <ExperimentalPane />
                ) : surface === "h5" ? (
                  <MobileAppShell
                    tab="assistant"
                    onTab={() => undefined}
                    selectedAgentKey={null}
                    onSelectAgent={() => undefined}
                    workbenchAgent={null}
                    onOpenWorkbench={() => undefined}
                    onPairPhone={() => undefined}
                    onConnectRelay={() => undefined}
                    banner={null}
                    overlays={null}
                    fontSize="14px"
                  />
                ) : null}
                <TeaHouseFriendConfirmModal />
              </div>
            </ToastProvider>
          </Tooltip.Provider>
        );
      }

      createRoot(document.getElementById("root")!).render(<RenameHarness />);
      (window as unknown as Record<string, unknown>).__B8_RENAME_READY__ = true;
    `;

    const virtualHarnessFile = path.join(DESKTOP_ROOT, "__b8_rename_zero_residue_harness.tsx");
    const virtualPlugin: Plugin = {
      name: "hp-b8-rename-zero-residue-harness",
      resolveId(id) {
        if (id === "/__b8_rename_zero_residue_harness.tsx" || id === virtualHarnessFile) return virtualHarnessFile;
        return null;
      },
      load(id) {
        if (id === virtualHarnessFile) return harnessEntry;
        return null;
      },
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          if (req.url === "/__b8_rename_zero_residue_harness.html") {
            const rawHtml = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="root"></div><script type="module" src="/__b8_rename_zero_residue_harness.tsx"></script></body></html>`;
            void server
              .transformIndexHtml("/__b8_rename_zero_residue_harness.html", rawHtml)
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
    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-vite-b8-rename-"));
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
    await cdp.goto(`http://127.0.0.1:${port}/__b8_rename_zero_residue_harness.html`);
    await cdp.waitFor("window.__B8_RENAME_READY__ === true");

    const auditDomClean = async (label: string) => {
      await cdp!.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
      const snap = await cdp!.evalJson<{
        text: string;
        attrs: string;
        compatCount: number;
      }>(`(() => {
        const text = (document.body.innerText || '').trim();
        const ariaAttrs = [...document.querySelectorAll('[aria-label], [placeholder], [title]')]
          .map((el) => [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('title')].filter(Boolean).join(' '))
          .join(' ');
        const compatCount = document.querySelectorAll('[data-compat-label]').length;
        return { text, attrs: ariaAttrs, compatCount };
      })()`);
      assert.equal(snap.compatCount, 0, `${label}: legacy data-compat-label must be 0`);
      assert.doesNotMatch(snap.text, RETIRED_VISIBLE_RE, `${label}: visible text leaked retired wording: ${snap.text.slice(0, 300)}`);
      assert.doesNotMatch(snap.attrs, RETIRED_VISIBLE_RE, `${label}: accessible attributes leaked retired wording`);
      return snap;
    };

    for (const theme of ["light", "dark"] as const) {
      await cdp.evalJson(`document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)})`);

      // Surface 1 & 3: real toolbar, phone and abilities. Exercise the public
      // controls rather than injecting a route or synthesizing a keyboard event.
      await cdp.setViewport(1440, 900);
      await cdp.evalJson(`window.__SET_SURFACE__('stage'); window.__SET_TEA_MODAL_STATE__('ready');`);
      const session = cdp;
      const capture = async (label: string) => {
        const dir = process.env.P0_TEA_SCREENSHOT_DIR;
        if (!dir) return;
        const { data } = await session.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(dir, `phone-${label}-${theme}.png`), Buffer.from(data, "base64"));
      };
      const byId = (id: string) => `[data-testid="${id}"]`;
      const shell = byId("assistant-phone-shell");
      const locate = async (id: string) => {
        const selector = byId(id);
        await session.waitFor(`document.querySelector('${selector}:not(:disabled)')?.getClientRects().length`);
        const target = await session.evalJson<{ x: number; y: number; ready: boolean }>(`(async () => {
          const btn = document.querySelector('${selector}');
          await document.fonts.ready;
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          for (let el = btn; el; el = el.parentElement) {
            await Promise.allSettled(el.getAnimations().filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime)).map(a => a.finished));
          }
          // Only the abilities list needs to scroll; never displace an enclosing phone shell.
          if (btn.closest('[data-testid="assistant-abilities-space"]')) {
            btn.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
          }
          await new Promise(r => requestAnimationFrame(r));
          const r = btn.getBoundingClientRect();
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          const hit = document.elementFromPoint(x, y);
          return { x, y, width:r.width, height:r.height, hit:hit?.dataset.testid || hit?.className,
            phone:btn.closest(".ap-shell")?.getBoundingClientRect().toJSON(),
            ready: btn.contains(hit) && r.width > 0 && r.height > 0 &&
              r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight };
        })()`);
        assert.equal(target.ready, true, `${theme}/${id}: must be visible and clickable ${JSON.stringify(target)}`);
        return target;
      };
      const click = async (id: string, accessibleName?: string) => {
        const selector = byId(id);
        const target = await locate(id);
        if (accessibleName) {
          const { root } = await session.send("DOM.getDocument");
          const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector });
          const { nodes } = await session.send("Accessibility.getPartialAXTree", { nodeId, fetchRelatives: false });
          assert.equal(nodes[0].role.value, "button");
          assert.equal(nodes[0].name.value, accessibleName);
          assert.equal(await session.evalJson(`document.querySelector('${selector}').innerText.trim()`), accessibleName);
        }
        for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
          await session.send("Input.dispatchMouseEvent", { type, x: target.x, y: target.y, button: "left", clickCount: 1 });
        }
      };
      await cdp.waitFor(`document.querySelector('${byId("assistant-phone-ear")}')`);
      await auditDomClean(`${theme}/stage`);
      assert.deepEqual(await cdp.evalJson(`[...document.querySelectorAll('.v3-asst-switcher button')].map(b => [b.ariaLabel, b.title])`),
        ["对话", "备忘录", "能力"].map(label => [label, label]));
      assert.equal(await cdp.evalJson(`document.querySelectorAll('[data-testid="assistant-teahouse-btn"]').length`), 0);
      await click("assistant-phone-ear");
      await cdp.waitFor(`document.querySelector('${shell} ${byId("assistant-phone-tab-messages")}[aria-current="page"]')`);
      await click("assistant-phone-tab-partners", "伙伴");
      await cdp.waitFor(`document.querySelector('${shell} [data-testid="assistant-phone-partners"] [data-testid="phone-self-card"]')`);
      const phoneSnap = await auditDomClean(`${theme}/partner-phone`);
      assert.ok(phoneSnap.text.includes("伙伴"), `${theme}/stage: phone must show 伙伴`);
      assert.equal(await cdp.evalJson(`document.querySelector('[data-testid="assistant-phone-tab-partners"][aria-current="page"]')?.innerText.trim()`), "伙伴");
      await capture("partners");
      await click("assistant-phone-collapse-btn");
      await cdp.waitFor(`!document.querySelector('${shell}') && document.querySelector('${byId("assistant-phone-ear")}')`);

      await click("assistant-abilities-btn");
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-abilities-space\"]'))");
      const abSnap = await auditDomClean(`${theme}/abilities`);
      assert.ok(abSnap.text.includes("连接"), `${theme}/abilities: abilities drawer must show 连接`);

      await click("assistant-plugins-open-btn");
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-plugins-space\"]'))");
      const plSnap = await auditDomClean(`${theme}/assistant-plugins`);
      assert.ok(plSnap.text.includes("前往扩展市场"), `${theme}/assistant-plugins: footer must show concise 前往扩展市场`);
      assert.equal(plSnap.text.includes("共 15 个官方标准插件"), false, `${theme}/assistant-plugins: tutorial banner must be deleted`);

      await click("assistant-drawer-back-btn");
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-tools-open-btn\"]'))");
      await click("assistant-tools-open-btn");
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-tools-panel\"]'))");
      await auditDomClean(`${theme}/tools`);

      await click("assistant-drawer-back-btn");
      await click("assistant-space-tab-connectors");
      const hub = `${shell} ${byId("phone-source-hub")}`;
      await cdp.waitFor(`document.querySelector('${hub}') && document.querySelector('${shell} ${byId("assistant-phone-tab-sources")}[aria-current="page"]')`);
      const sources = await auditDomClean(`${theme}/phone-sources`);
      assert.ok(sources.text.includes("连接"), `${theme}/sources: phone must show 连接`);
      await click("phone-add-connection");
      await cdp.waitFor(`document.querySelector('${shell} ${byId("assistant-connector-space")}')`);
      assert.equal(await cdp.evalJson(`document.querySelectorAll('${byId("assistant-connector-space")}').length`), 1);
      const socialSnap = await auditDomClean(`${theme}/phone-connection`);
      await capture("connections");
      assert.ok(socialSnap.text.includes("连接"), `${theme}/social: phone must show 连接`);
      await click("phone-source-setup-back");
      await cdp.waitFor(`document.querySelector('${hub}') && !document.querySelector('${byId("assistant-connector-space")}')`);
      await click("phone-command-back");
      await cdp.waitFor(`!document.querySelector('${shell}') && document.querySelector('${byId("assistant-abilities-space")}')`);

      // Repeat the handoff through both profile shortcuts. A long form may
      // scroll inside the screen, but no control may spill outside the phone.
      await click("assistant-profile-toggle");
      const profile = byId("assistant-dot-companion-card");
      await cdp.waitFor(`document.querySelector('${profile}[data-motion="open"]')`);
      if (!await cdp.evalJson(`Boolean(document.querySelector('${profile} details.rc-tools')?.open)`)) {
        await click("dot-utility-toggle");
      }
      await locate("dot-desktop-notify-toggle");
      await capture("profile");
      for (const [shortcut, add, form] of [
        ["dot-subscriptions-btn", "phone-add-subscription", "assistant-add-source-inline"],
        ["dot-connectors-btn", "phone-add-connection", "social-account-inline-form"],
      ]) {
        await click(shortcut);
        await cdp.waitFor(`document.querySelector('${hub}:not([hidden])') && document.querySelector('${profile} ${byId(shortcut)}[aria-current="page"]')`);
        await click(add);
        if (form === "social-account-inline-form") await click("social-account-add-btn");
        const formSelector = byId(form);
        await cdp.waitFor(`document.querySelector('${shell} .ap-screen ${formSelector}')?.getClientRects().length`);
        await capture(form);
        const audit = await cdp.evalJson(`(async()=>{
          const form = document.querySelector('${formSelector}');
          const screen = form.closest(".ap-screen");
          const bounds = screen.getBoundingClientRect();
          const controls = [...form.querySelectorAll("input,button,textarea")];
          const misses = [];
          for (const control of controls) {
            control.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
            await new Promise(r => requestAnimationFrame(r));
            const r = control.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left+r.width/2, r.top+r.height/2);
            if (!r.width || !r.height || r.top<bounds.top || r.bottom>bounds.bottom ||
                r.left<bounds.left || r.right>bounds.right || (!control.disabled && !control.contains(hit))) {
              misses.push({control:control.dataset.testid || control.tagName, rect:r.toJSON(),hit:hit?.className});
            }
          }
          return {count:document.querySelectorAll('${formSelector}').length,
            dialogs:document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open]').length,
            fields:form.querySelectorAll("input").length,misses};
        })()`);
        assert.equal(audit.count, 1, form);
        assert.equal(audit.dialogs, 0, form);
        assert.ok(audit.fields > 0, form);
        assert.deepEqual(audit.misses, [], form);
        await click("phone-source-setup-back");
        await cdp.waitFor(`document.querySelector('${hub}:not([hidden])') && !document.querySelector('${formSelector}')`);
        await click("phone-command-back");
        await cdp.waitFor(`!document.querySelector('${shell}') && document.querySelector('${profile}[data-motion="open"]')`);
      }
      await locate("dot-desktop-notify-toggle");

      // Surface 2: Companion Side Card
      await cdp.evalJson(`window.__SET_SURFACE__('card')`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"assistant-dot-companion-card\"]'))");
      if (!await cdp.evalJson(`Boolean(document.querySelector('[data-testid="assistant-dot-companion-card"] details.rc-tools')?.open)`)) {
        await click("dot-utility-toggle");
      }
      const cardSnap = await auditDomClean(`${theme}/side-card`);
      assert.ok(cardSnap.text.includes("伙伴"), `${theme}/side-card: must show 伙伴`);
      assert.ok(cardSnap.text.includes("连接"), `${theme}/side-card: must show 连接`);

      // Surface 4: Full-Stage Tea House (locked empty shell + ready + enable prompt + confirm friend modal)
      await cdp.evalJson(`window.__SET_SURFACE__('tea-full'); window.__SET_TEA_MODAL_STATE__('locked');`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"tea-full-stage\"]'))");
      const lockedSnap = await auditDomClean(`${theme}/tea-full-locked`);
      assert.ok(lockedSnap.text.includes("正在自动同步加密钥匙…"), `${theme}/tea-full-locked: must show calm auto-sync copy`);
      assert.ok(lockedSnap.text.includes("同步与安全设置"), `${theme}/tea-full-locked: must show 同步与安全设置`);
      assert.equal(lockedSnap.text.includes("一键初始化伙伴"), false, `${theme}/tea-full-locked: removed 一键初始化伙伴 must not render`);

      await cdp.evalJson(`window.__SET_TEA_MODAL_STATE__('enable')`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"tea-invite-enable-prompt-modal\"]'))");
      const enableSnap = await auditDomClean(`${theme}/tea-enable-modal`);
      assert.ok(enableSnap.text.includes("收到伙伴邀请"), `${theme}/tea-enable-modal: must show 收到伙伴邀请`);
      assert.ok(enableSnap.text.includes("尚未开启伙伴"), `${theme}/tea-enable-modal: must show 尚未开启伙伴`);
      assert.ok(enableSnap.text.includes("开启伙伴并查看邀请"), `${theme}/tea-enable-modal: must show 开启伙伴并查看邀请`);

      await cdp.evalJson(`window.__SET_TEA_MODAL_STATE__('confirm')`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"tea-confirm-invite-modal\"]'))");
      const confirmSnap = await auditDomClean(`${theme}/tea-confirm-modal`);
      assert.ok(confirmSnap.text.includes("伙伴空间即时互通"), `${theme}/tea-confirm-modal: must show 伙伴空间即时互通`);

      // Surface 5: Experimental Pane
      await cdp.evalJson(`window.__SET_TEA_MODAL_STATE__('ready').then(() => window.__SET_SURFACE__('experimental'));`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"experimental-settings-pane\"]'))");
      const expSnap = await auditDomClean(`${theme}/experimental`);
      assert.ok(expSnap.text.includes("伙伴（实验性）"), `${theme}/experimental: must show 伙伴（实验性）`);

      // Surface 6: Narrow H5 Shell (390×844)
      await cdp.setViewport(390, 844);
      await cdp.evalJson(`window.__SET_SURFACE__('h5')`);
      await cdp.waitFor("Boolean(document.querySelector('[data-testid=\"harmony-assistant-teahouse-tab\"]'))");
      const h5Snap = await auditDomClean(`${theme}/h5-390`);
      assert.ok(h5Snap.text.includes("伙伴"), `${theme}/h5-390: narrow shell tab must show 伙伴`);
    }

    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
    assert.deepEqual(cdp.consoleErrors, [], `Unexpected console errors: ${JSON.stringify(cdp.consoleErrors)}`);
  });
});
