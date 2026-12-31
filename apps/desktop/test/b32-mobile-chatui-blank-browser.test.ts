/**
 * Real Headless Chromium (`390x844`, Light & Dark) verification suite for `#355`:
 * 1. Reproduces the exact React Native Yoga / CSS Flexbox collapse of `@shopify/flash-list` v2
 *    (`flex: 1; overflow: hidden`) inside the pre-fix `PocketMobileComposerShell` row wrapper
 *    (`height === 0px`, blank screen) vs `resolveComposerShellLayout` (`height >= 500px`, visible).
 * 2. Boots the real H5 `MobileAppShell` + `MobileAgentDetail` + `AgentDetailPanel` (demo mode)
 *    via Vite in Headless Chromium at `390x844` across Light & Dark themes and verifies ChatUI
 *    renders non-blank (`height > 260px`), messages appear, composer is clickable via
 *    `elementFromPoint`, and zero console/page errors occur.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveComposerShellLayout } from "../../mobile/src/lib/mobileComposerShellLogic.ts";
import { findHeadlessChromeBinary, HeadlessCdpSession, reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) return localPkg;
  try {
    const dotGit = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGit) && statSync(dotGit).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRoot, "apps/desktop/node_modules"))) return mainPkg;
      }
    }
  } catch {
    // ignore
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const vite = desktopRequire("vite") as typeof import("vite");
const desktopNodeModules = path.join(path.dirname(DESKTOP_PKG_PATH), "node_modules");

function rnStyleToCss(style: Record<string, unknown> | null): string {
  if (!style) return "";
  const mapKey = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  return Object.entries(style)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => {
      if (k === "flex") return `flex: ${v} 1 0px`;
      if (typeof v === "number" && (k === "minHeight" || k === "minWidth" || k === "height" || k === "width")) {
        return `${mapKey(k)}: ${v}px`;
      }
      return `${mapKey(k)}: ${v}`;
    })
    .join("; ");
}

describe("Real Headless Chromium Mobile ChatUI non-blank verification (390x844 Light & Dark)", () => {
  test("1. Flexbox physics proof: pre-fix horizontal wrapper collapses FlashList to 0px vs resolveComposerShellLayout restores full height", async (t) => {
    const chrome = findHeadlessChromeBinary();
    assert.ok(chrome, "Headless Chromium binary must be available for real layout verification");

    const cdp = await HeadlessCdpSession.launch(chrome);
    t.after(async () => {
      await cdp.close();
    });
    await cdp.setViewport(390, 844);

    const fixedNoAux = resolveComposerShellLayout({ fill: true, hasAuxiliary: false });
    const fixedImplicit = resolveComposerShellLayout({ style: { flex: 1 }, hasAuxiliary: false });
    const fixedWithAux = resolveComposerShellLayout({ fill: true, hasAuxiliary: true });

    const html = `<!doctype html>
<html><head><meta charset="utf-8" /><style>
  html, body { margin: 0; padding: 0; width: 390px; }
  .rn-view { display: flex; flex-direction: column; box-sizing: border-box; }
  .chat-host { width: 390px; height: 640px; }
  .flashlist { display: flex; flex-direction: column; flex: 1 1 0px; overflow: hidden; }
  .msg { padding: 12px; margin: 8px; border-radius: 12px; background: #fce7f3; color: #18121e; }
</style></head><body>
  <!-- Pre-fix buggy PocketMobileComposerShell layout (flexDirection: row, alignItems: flex-end, no flex:1) -->
  <div class="rn-view chat-host" id="buggy-host">
    <div class="rn-view" style="flex-shrink: 0; flex: 1 1 0px;">
      <div class="rn-view" style="flex-direction: row; align-items: flex-end;">
        <div class="rn-view" style="flex: 1 1 0px; min-width: 0px;">
          <div class="flashlist" id="buggy-flashlist"><div class="msg" id="buggy-msg">Message inside collapsed FlashList</div></div>
        </div>
      </div>
    </div>
  </div>

  <!-- Fixed explicit fill layout -->
  <div class="rn-view chat-host" id="fixed-host">
    <div class="rn-view" style="${rnStyleToCss(fixedNoAux.outerBaseStyle)}; flex: 1 1 0px; min-height: 0px;">
      <div class="rn-view" style="${rnStyleToCss(fixedNoAux.contentStyle)};">
        <div class="flashlist" id="fixed-flashlist"><div class="msg" id="fixed-msg">Visible message after fix</div></div>
      </div>
    </div>
  </div>

  <!-- Fixed implicit style={{ flex: 1 }} layout -->
  <div class="rn-view chat-host" id="implicit-host">
    <div class="rn-view" style="${rnStyleToCss(fixedImplicit.outerBaseStyle)}; flex: 1 1 0px;">
      <div class="rn-view" style="${rnStyleToCss(fixedImplicit.contentStyle)};">
        <div class="flashlist" id="implicit-flashlist"><div class="msg">Implicit flex:1 message</div></div>
      </div>
    </div>
  </div>

  <!-- Fixed fill + auxiliaryLeading layout -->
  <div class="rn-view chat-host" id="aux-host">
    <div class="rn-view" style="${rnStyleToCss(fixedWithAux.outerBaseStyle)}; flex: 1 1 0px;">
      <div class="rn-view" style="${rnStyleToCss(fixedWithAux.rowStyle)};">
        <div class="rn-view" style="width: 36px; flex-shrink: 0;"></div>
        <div class="rn-view" style="${rnStyleToCss(fixedWithAux.contentStyle)};">
          <div class="flashlist" id="aux-flashlist"><div class="msg">Aux + fill message</div></div>
        </div>
      </div>
    </div>
  </div>
</body></html>`;

    await cdp.goto(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    const metrics = (await cdp.evalJson(`(() => {
      const rect = (id) => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        return { width: Math.round(r.width), height: Math.round(r.height) };
      };
      const fixedMsg = document.getElementById("fixed-msg");
      const mr = fixedMsg.getBoundingClientRect();
      const hit = document.elementFromPoint(mr.left + mr.width / 2, mr.top + mr.height / 2);
      return {
        buggy: rect("buggy-flashlist"),
        fixed: rect("fixed-flashlist"),
        implicit: rect("implicit-flashlist"),
        aux: rect("aux-flashlist"),
        fixedMsgVisible: mr.height > 20 && (hit === fixedMsg || fixedMsg.contains(hit)),
      };
    })()`)) as {
      buggy: { width: number; height: number };
      fixed: { width: number; height: number };
      implicit: { width: number; height: number };
      aux: { width: number; height: number };
      fixedMsgVisible: boolean;
    };

    assert.equal(metrics.buggy.height, 0, "pre-fix horizontal row wrapper MUST reproduce 0px FlashList collapse");
    assert.equal(metrics.fixed.height, 640, "fixed fill layout must propagate full 640px height to FlashList");
    assert.equal(metrics.implicit.height, 640, "implicit style={{ flex: 1 }} must propagate full 640px height");
    assert.equal(metrics.aux.height, 640, "fill + auxiliaryLeading must propagate full 640px height");
    assert.equal(metrics.fixedMsgVisible, true, "chat bubble inside fixed FlashList must be visible and hit-testable");
    assert.deepEqual(cdp.pageErrors, []);
    assert.deepEqual(cdp.consoleErrors, []);
  });

  test("2. Real H5 MobileAppShell -> MobileAgentDetail ChatUI renders visible messages with height > 260px in 390x844 Light & Dark", async (t) => {
    const chrome = findHeadlessChromeBinary();
    assert.ok(chrome, "Headless Chromium binary must be available");

    const vitePort = await reserveLoopbackPort();
    const viteCacheDir = mkdtempSync(path.join(tmpdir(), "hp-vite-mobile-chatui-"));
    t.after(() => {
      rmSync(viteCacheDir, { recursive: true, force: true });
    });

    const harnessVirtualUrl = "/__b32_mobile_chatui_harness__.tsx";
    const harnessResolvedId = path.join(DESKTOP_ROOT, "__b32_mobile_chatui_harness__.tsx");
    const harnessCode = `
      import React, { useEffect, useState } from "react";
      import { createRoot } from "react-dom/client";
      import "/src/styles/tokens.css";
      import "/src/styles/app.css";
      import "/src/styles/mobile-parity.css";
      import { ToastProvider } from "/src/components/PocketUI";
      import { DEMO_URL, mockApi } from "/src/lib/mock";
      import { allAgents, liveStore, updateSettings } from "/src/lib/store";
      import { MobileAppShell } from "/src/mobile/MobileAppShell";

      function Harness() {
        const [tab, setTab] = useState("agents");
        const [selectedKey, setSelectedKey] = useState(null);
        const agentsMap = liveStore.use((s) => s.agents);
        useEffect(() => {
          updateSettings({ server: DEMO_URL, mobileUiV3: true, theme: "light" });
          mockApi.connect();
        }, []);
        useEffect(() => {
          if (selectedKey) return;
          const firstChat = allAgents(agentsMap).find((a) => !a.isShell && a.sessionKey);
          if (firstChat) setSelectedKey(firstChat.key);
        }, [agentsMap, selectedKey]);
        return (
          <ToastProvider>
            <div style={{ width: "390px", height: "844px", display: "flex", flexDirection: "column", overflow: "hidden" }}>
              <MobileAppShell
                tab={tab}
                onTab={setTab}
                selectedAgentKey={selectedKey}
                onSelectAgent={setSelectedKey}
                workbenchAgent={null}
                onOpenWorkbench={() => {}}
                onPairPhone={() => {}}
                onConnectRelay={() => {}}
                banner={null}
                overlays={null}
                fontSize="14px"
              />
            </div>
          </ToastProvider>
        );
      }

      window.__setTheme = (theme) => {
        document.documentElement.setAttribute("data-theme", theme);
        updateSettings({ theme });
      };
      createRoot(document.getElementById("root")).render(<Harness />);
    `;

    const viteServer = await vite.createServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      configFile: false,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      resolve: {
        alias: {
          "@herdr-pocket/protocol": path.resolve(REPO_ROOT, "packages/protocol/src/index.ts"),
          "@herdr-pocket/update": path.resolve(REPO_ROOT, "packages/update/src/index.ts"),
          react: path.join(desktopNodeModules, "react"),
          "react-dom": path.join(desktopNodeModules, "react-dom"),
          "lucide-react": path.join(desktopNodeModules, "lucide-react"),
        },
      },
      server: {
        host: "127.0.0.1",
        port: vitePort,
        strictPort: true,
        fs: { allow: [REPO_ROOT, path.dirname(DESKTOP_PKG_PATH)] },
      },
      plugins: [
        {
          name: "b32-mobile-chatui-harness",
          enforce: "pre",
          resolveId(id) {
            if (id === harnessVirtualUrl || id === harnessResolvedId) return harnessResolvedId;
            return null;
          },
          load(id) {
            if (id === harnessResolvedId) return harnessCode;
            return null;
          },
          configureServer(server) {
            server.middlewares.use("/__mobile_chatui__.html", async (_req, res) => {
              const rawHtml = `<!doctype html>
<html data-theme="light"><head><meta charset="utf-8" /><style>html,body,#root{margin:0;padding:0;width:390px;height:844px;overflow:hidden;}</style></head>
<body><div id="root"></div><script type="module" src="${harnessVirtualUrl}"></script></body></html>`;
              const html = await server.transformIndexHtml("/__mobile_chatui__.html", rawHtml);
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(html);
            });
          },
        },
      ],
    });
    await viteServer.listen();
    t.after(async () => {
      await viteServer.close();
    });

    const addr = viteServer.httpServer!.address() as AddressInfo;
    const cdp = await HeadlessCdpSession.launch(chrome);
    t.after(async () => {
      await cdp.close();
    });
    await cdp.setViewport(390, 844);
    await cdp.goto(`http://127.0.0.1:${addr.port}/__mobile_chatui__.html`);

    await cdp.waitFor(`Boolean(document.querySelector('.mp-detail-root .chat-scroll') && document.querySelector('.mp-detail-root .chat-scroll').textContent.trim().length > 10)`, 20_000);

    for (const theme of ["light", "dark"] as const) {
      await cdp.evalJson(`window.__setTheme(${JSON.stringify(theme)})`);
      await new Promise((r) => setTimeout(r, 80));
      const check = (await cdp.evalJson(`(() => {
        const root = document.querySelector('.mp-detail-root');
        const body = document.querySelector('.mp-detail-body');
        const pane = document.querySelector('.mp-detail-body .chat-pane-layer.is-active');
        const scroll = document.querySelector('.mp-detail-body .chat-scroll');
        const textarea = document.querySelector('.mp-detail-body textarea');
        const rRoot = root?.getBoundingClientRect();
        const rBody = body?.getBoundingClientRect();
        const rPane = pane?.getBoundingClientRect();
        const rScroll = scroll?.getBoundingClientRect();
        const rTa = textarea?.getBoundingClientRect();
        const hitTa = rTa ? document.elementFromPoint(rTa.left + rTa.width / 2, rTa.top + rTa.height / 2) : null;
        return {
          rootH: Math.round(rRoot?.height ?? 0),
          bodyH: Math.round(rBody?.height ?? 0),
          paneH: Math.round(rPane?.height ?? 0),
          scrollW: Math.round(rScroll?.width ?? 0),
          scrollH: Math.round(rScroll?.height ?? 0),
          textLen: (scroll?.textContent ?? '').trim().length,
          taInViewport: Boolean(rTa && rTa.left >= 0 && rTa.right <= 390.5 && rTa.top >= 0 && rTa.bottom <= 844.5),
          taHitOk: Boolean(textarea && hitTa && (hitTa === textarea || textarea.contains(hitTa))),
        };
      })()`)) as {
        rootH: number;
        bodyH: number;
        paneH: number;
        scrollW: number;
        scrollH: number;
        textLen: number;
        taInViewport: boolean;
        taHitOk: boolean;
      };

      assert.ok(check.rootH >= 800, `${theme}: .mp-detail-root height=${check.rootH}`);
      assert.ok(check.bodyH >= 500, `${theme}: .mp-detail-body height=${check.bodyH}`);
      assert.ok(check.paneH >= 500, `${theme}: .chat-pane-layer.is-active height=${check.paneH}`);
      assert.ok(check.scrollW >= 340 && check.scrollH >= 260, `${theme}: .chat-scroll collapsed (${check.scrollW}x${check.scrollH})`);
      assert.ok(check.textLen > 10, `${theme}: H5 ChatUI must render visible message text`);
      assert.equal(check.taInViewport, true, `${theme}: composer textarea must stay inside 390x844 viewport`);
      assert.equal(check.taHitOk, true, `${theme}: composer textarea must not be occluded`);
    }

    assert.deepEqual(cdp.pageErrors, []);
    assert.deepEqual(cdp.consoleErrors, []);
  });
});
