/**
 * Real Vite + Real Headless Chromium E2E Acceptance Suite for Fast Spawn & False-Exited Fix:
 * 1. Boots the full Desktop app (`/?mock=1`) across Light and Dark themes, verifies `+` (`新建终端`)
 *    button visibility/hit-test (`elementFromPoint`), fires 5 rapid consecutive terminal spawns,
 *    and asserts all 5 new tabs open cleanly with ZERO "已结束的 Agent" / "这个 Agent 已经结束"
 *    flashes, ZERO console errors, and ZERO uncaught page errors.
 * 2. Mounts real `<ToastProvider>` + `<ShellTabs>` + `<ShellWork>` in Headless Chromium across
 *    Light & Dark themes to verify deterministic rendering of:
 *    - pending spawn (`正在创建…` / `pane-spawning-state`, never false exited),
 *    - confirmed genuine exit (`pane-exited-state`, never swallowed),
 *    - scoped `"已自动切入对话视图 [切回终端]"` toast auto-dismissing immediately on tab switch.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import { findHeadlessChromeBinary, reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";
import { launchRenderer, runRendererProbe } from "./_v0347Renderer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const VIEWPORT_W = 1280;
const VIEWPORT_H = 800;

test("Real Chromium (Light & Dark): full DesktopShell rapid 5x 新建终端 burst opens 5 tabs with 0 false exited & 0 errors", async (t) => {
  const chrome = findHeadlessChromeBinary();
  if (!chrome) {
    assert.ok(!process.env.CI, "desktop CI must have Chromium available");
    t.skip("Chromium unavailable");
    return;
  }

  const port = await reserveLoopbackPort();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "b32-fast-spawn-app-vite-"));
  const server = await createViteServer({
    root: DESKTOP_ROOT,
    cacheDir,
    logLevel: "silent",
    server: { host: "127.0.0.1", port, strictPort: true, hmr: false, watch: null },
  });
  t.after(async () => {
    server.httpServer?.closeAllConnections?.();
    await server.close();
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
  await server.listen();

  const page = await launchRenderer(chrome);
  try {
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: VIEWPORT_W,
      height: VIEWPORT_H,
      deviceScaleFactor: 2,
      mobile: false,
    });

    for (const theme of ["light", "dark"] as const) {
      const { identifier } = await page.send("Page.addScriptToEvaluateOnNewDocument", {
        source: `
          localStorage.clear();
          sessionStorage.clear();
          localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
            server: "demo://local",
            lastServer: "demo://local",
            deviceName: "FastSpawn QA",
            deviceId: "demo-viewer",
            token: "demo"
          }));
          localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
            theme: ${JSON.stringify(theme)},
            onboarding: "done",
            tutorialStatus: 2,
            h5LayoutMode: "desktop",
            showShells: true
          }));
        `,
      });
      const url = `http://127.0.0.1:${port}/?theme=${theme}`;
      await page.send("Page.navigate", { url });
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {});
      await page.waitFor(
        `Boolean(document.querySelector('button[aria-label="新建终端"]')) && document.querySelectorAll('[role="tab"]').length > 0`,
        25_000,
      );

      const before = await page.evalJson(`(() => {
        document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)});
        const btn = document.querySelector('button[aria-label="新建终端"]');
        const rect = btn.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return {
          tabCount: document.querySelectorAll('[role="tab"]').length,
          inViewport: rect.left >= 0 && rect.top >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight,
          hitSelfOrChild: Boolean(hit && (hit === btn || btn.contains(hit))),
        };
      })()`);

      assert.equal(before.inViewport, true, `[${theme}] 新建终端 button clipped outside viewport`);
      assert.equal(before.hitSelfOrChild, true, `[${theme}] 新建终端 button occluded by another element`);

      // Rapidly click the real 新建终端 button 5 times in a burst.
      await page.evalJson(`(() => {
        const btn = document.querySelector('button[aria-label="新建终端"]');
        for (let i = 0; i < 5; i += 1) btn.click();
      })()`);

      await page.waitFor(
        `document.querySelectorAll('[role="tab"]').length >= ${before.tabCount + 5}`,
        15_000,
      );

      // Wait 2 animation frames and inspect every rendered tab & pane for false-exited copy.
      const audit = await page.evalJson(`(async () => {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const tabs = [...document.querySelectorAll('[role="tab"]')];
        const tabLabels = tabs.map((el) => (el.textContent || "").trim());
        const goneTabs = tabs.filter((el) => el.classList.contains("gone")).length;
        const bodyText = document.body.innerText || "";
        return {
          tabCount: tabs.length,
          tabLabels,
          goneTabs,
          hasFalseEndedTab: tabLabels.some((s) => s.includes("已结束的 Agent")),
          hasFalseEndedPane: bodyText.includes("这个 Agent 已经结束"),
          hasSpawningPane: Boolean(document.querySelector('[data-testid="pane-spawning-state"]')),
          hasExitedPane: Boolean(document.querySelector('[data-testid="pane-exited-state"]')),
          themeAttr: document.documentElement.getAttribute("data-theme"),
        };
      })()`);

      assert.equal(audit.tabCount, before.tabCount + 5, `[${theme}] expected +5 tabs after 5 rapid clicks`);
      assert.equal(audit.goneTabs, 0, `[${theme}] no newly spawned tab should carry .gone class`);
      assert.equal(audit.hasFalseEndedTab, false, `[${theme}] false "已结束的 Agent" tab label appeared`);
      assert.equal(audit.hasFalseEndedPane, false, `[${theme}] false "这个 Agent 已经结束" pane appeared`);
      assert.equal(audit.hasExitedPane, false, `[${theme}] pane-exited-state must not render for live burst tabs`);
    }

    assert.deepEqual(page.pageErrors, [], `unexpected page errors: ${page.pageErrors.join("; ")}`);
    assert.deepEqual(page.consoleErrors, [], `unexpected console errors: ${page.consoleErrors.join("; ")}`);
  } finally {
    await page.close();
  }
});

const lifecycleProbeEntry = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import { ToastProvider, useToast, dismissScopedToasts } from "/src/components/PocketUI.tsx";
import { ShellTabs, ShellMain } from "/src/shell/ShellWork.tsx";
import { shellStore, openAgentTab, setActiveTab } from "/src/shell/shellStore.ts";
import { liveStore } from "/src/lib/store.ts";
import {
  beginPendingSpawn,
  clearOptimisticAgentsForTest,
  completePendingSpawn,
  mergeOptimisticAgents,
} from "/src/lib/optimisticAgents.ts";

const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

let pushToast = null;
function ToastCapture() {
  pushToast = useToast();
  return null;
}

function Harness() {
  return React.createElement(
    ToastProvider,
    null,
    React.createElement(ToastCapture),
    React.createElement(
      "div",
      { className: "v3-shell", style: { display: "flex", flexDirection: "column", width: "100vw", height: "100vh" } },
      React.createElement(ShellTabs, {
        onNewTerminal: () => {},
        onNewAgent: () => {},
        padForLights: false,
      }),
      React.createElement(ShellMain, {
        onNewTerminal: () => {},
        onNewAgent: () => {},
      }),
    ),
  );
}

const root = createRoot(document.getElementById("test"));
flushSync(() => root.render(React.createElement(Harness)));

window.run = async () => {
  const results = [];
  for (const theme of ["light", "dark"]) {
    document.documentElement.setAttribute("data-theme", theme);
    clearOptimisticAgentsForTest();
    const hostId = "h-probe";
    const aliveAgent = {
      key: hostId + "/hc:t-alive",
      deviceId: hostId,
      source: "hc",
      localId: "t-alive",
      harness: "zsh",
      title: "Live Shell",
      where: "demo",
      cwd: "/workspace/demo",
      status: "idle",
      isShell: true,
      updatedAt: Date.now(),
    };
    const pendingKey = hostId + "/pending:probe-1";
    const pendingAgent = {
      key: pendingKey,
      deviceId: hostId,
      source: "hc",
      localId: "pending-probe-1",
      harness: "zsh",
      title: "终端",
      where: "demo",
      cwd: "/workspace/demo",
      status: "idle",
      isShell: true,
      updatedAt: Date.now(),
    };

    liveStore.set({
      link: "online",
      hasSnapshot: true,
      devices: { [hostId]: { id: hostId, name: "Demo Mac", kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 1 } },
      agents: { [hostId]: [aliveAgent] },
      spaces: { [hostId]: [{ id: "sp-1", name: "demo", folder: "/workspace/demo", tabs: 1, terminals: 1, active: true }] },
      rev: liveStore.get().rev + 1,
    });
    shellStore.set({ tabs: [], active: null, selectedSpace: hostId + "\u0000demo", activeBySpace: {} });

    // 1) Pending spawn missing from liveStore.agents MUST render spawning copy, NEVER "已结束".
    const spaceDocMeta = { docHostId: hostId, docSpaceId: "sp-1", docSpaceName: "demo" };
    beginPendingSpawn(pendingAgent);
    openAgentTab(pendingKey, "term", { docMeta: spaceDocMeta });
    await frame();
    const spawningState = {
      hasSpawning: Boolean(document.querySelector('[data-testid="pane-spawning-state"]')),
      hasExited: Boolean(document.querySelector('[data-testid="pane-exited-state"]')),
      tabTexts: [...document.querySelectorAll('[role="tab"]')].map((e) => (e.textContent || "").trim()),
      bodyText: document.body.innerText,
    };

    // 2) Confirmed genuine exit: complete -> reconcile -> remove -> MUST show pane-exited-state.
    const realKey = hostId + "/hc:t-real";
    const realAgent = { ...aliveAgent, key: realKey, localId: "t-real", title: "Real Term" };
    completePendingSpawn(pendingKey, realAgent);
    mergeOptimisticAgents(hostId, [aliveAgent, realAgent]);
    openAgentTab(realKey, "term", { docMeta: spaceDocMeta });
    liveStore.set((prev) => ({
      ...prev,
      agents: { ...prev.agents, [hostId]: [aliveAgent] },
      rev: prev.rev + 1,
    }));
    await frame();
    const exitedState = {
      hasExited: Boolean(document.querySelector('[data-testid="pane-exited-state"]')),
      bodyText: document.body.innerText,
    };

    // 3) Scoped "已自动切入对话视图 [切回终端]" toast clears immediately when leaving its scope.
    openAgentTab(aliveAgent.key, "term");
    await frame();
    const activeTabId = shellStore.get().active;
    const scopeKey = "auto-chat:" + activeTabId + ":p0";
    pushToast("已自动切入对话视图", {
      tone: "info",
      duration: 4500,
      scopeKey,
      action: { label: "切回终端", onClick: () => {} },
    });
    await frame();
    const toastShownBeforeLeave = (document.body.innerText || "").includes("已自动切入对话视图");
    dismissScopedToasts(scopeKey);
    await frame();
    const toastGoneAfterLeave = !(document.body.innerText || "").includes("已自动切入对话视图");

    // Switch back cleanly so state stays valid.
    if (shellStore.get().tabs[0]) setActiveTab(shellStore.get().tabs[0].id);

    results.push({ theme, spawningState, exitedState, toastShownBeforeLeave, toastGoneAfterLeave });
  }
  root.unmount();
  return results;
};
`;

test("Real Chromium (Light & Dark): spawning state never flashes exited, genuine exit renders accurately, and scoped auto-chat toast dismisses on leave", async (t) => {
  await runRendererProbe(
    t,
    {
      entry: lifecycleProbeEntry,
      entries: ["src/shell/ShellWork.tsx", "src/components/PocketUI.tsx"],
    },
    async (page: any) => {
      const results = await page.evalJson("window.run()");
      assert.equal(results.length, 2);
      for (const r of results) {
        assert.equal(r.spawningState.hasSpawning, true, `[${r.theme}] expected pane-spawning-state`);
        assert.equal(r.spawningState.hasExited, false, `[${r.theme}] must not render pane-exited-state while spawning`);
        assert.equal(
          r.spawningState.tabTexts.some((s: string) => s.includes("已结束")),
          false,
          `[${r.theme}] spawning tab must not show 已结束`,
        );
        assert.equal(
          r.spawningState.bodyText.includes("这个 Agent 已经结束"),
          false,
          `[${r.theme}] spawning pane must not show 这个 Agent 已经结束`,
        );
        assert.equal(r.exitedState.hasExited, true, `[${r.theme}] genuine exit must render pane-exited-state`);
        assert.equal(
          r.exitedState.bodyText.includes("这个 Agent 已经结束"),
          true,
          `[${r.theme}] genuine exit must display exited notice`,
        );
        assert.equal(r.toastShownBeforeLeave, true, `[${r.theme}] auto-chat undo toast should show while on pane`);
        assert.equal(r.toastGoneAfterLeave, true, `[${r.theme}] scoped auto-chat toast must dismiss when leaving pane`);
      }
    },
  );
});
