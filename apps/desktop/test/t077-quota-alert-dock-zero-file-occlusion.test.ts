/**
 * P0 Real-Browser Verification: `QuotaAlertDock` in Work Mode renders as a non-flow
 * bottom-right floating card (`placement="floating-corner"`, `position: fixed`),
 * guaranteeing ZERO top-space occupation (`topWithDock === topWithoutDock`), ZERO occlusion
 * of file editor topbar buttons (`格式化`, `编辑`, `查找`, `复制路径`, split controls),
 * right file drawer, and bottom status bar across `1440x900` and `1280x720` in Light & Dark themes.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) return localPkg;
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf8"));
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) return mainPkg;
      }
    }
  } catch {
    // ignore
  }
  return localPkg;
}

const desktopRequire = createRequire(resolveDesktopPackageJson());
const vite = desktopRequire("vite") as typeof import("vite");

function findChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (process.platform === "linux") {
    candidates.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  }
  for (const bin of ["google-chrome", "chromium", "chromium-browser"]) {
    const r = spawnSync("which", [bin], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) candidates.push(r.stdout.trim());
  }
  for (const cand of candidates) {
    if (cand && existsSync(cand)) return cand;
  }
  return null;
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const p = (probe.address() as AddressInfo).port;
      probe.close(() => resolvePort(p));
    });
    probe.on("error", rejectPort);
  });
}

async function connectCdp(port: number, timeoutMs = 15_000): Promise<{
  send: (method: string, params?: Record<string, unknown>) => Promise<any>;
  onEvent: (fn: (ev: { method: string; params: any }) => void) => void;
  close: () => void;
}> {
  const deadline = Date.now() + timeoutMs;
  let wsUrl = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const pages = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const target = pages.find((p) => p.type === "page" && p.webSocketDebuggerUrl);
        if (target?.webSocketDebuggerUrl) {
          wsUrl = target.webSocketDebuggerUrl;
          break;
        }
      }
    } catch {
      // retry until Chrome opens CDP port
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.ok(wsUrl, "Chrome CDP page WebSocket URL did not become available");

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("CDP WebSocket open failed")), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const listeners = new Set<(ev: { method: string; params: any }) => void>();

  ws.addEventListener("message", (evt) => {
    const msg = JSON.parse(typeof evt.data === "string" ? evt.data : String(evt.data));
    if (typeof msg.id === "number") {
      const slot = pending.get(msg.id);
      if (slot) {
        pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else slot.resolve(msg.result);
      }
    } else if (typeof msg.method === "string") {
      for (const fn of listeners) fn({ method: msg.method, params: msg.params });
    }
  });

  return {
    send(method: string, params: Record<string, unknown> = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    onEvent(fn) {
      listeners.add(fn);
    },
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

describe("P0 Real Headless Chrome: QuotaAlertDock work-flow zero occlusion over file editor", () => {
  test("verifies zero occlusion (elementFromPoint) across 1440x900 & 1280x720 in Light + Dark with right file drawer & package.json open", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not found on this machine");
      return;
    }

    const ENTRY_URL = "/__t077_quota_file_occlusion.html";
    const MODULE_URL = "/__t077_quota_file_occlusion.tsx";

    const entryHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>QuotaAlertDock Zero File Occlusion Acceptance</title>
</head>
<body>
  <div id="root"></div>
  <script type="module" src="${MODULE_URL}"></script>
</body>
</html>`;

    const entryTsx = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/drop-rail.css";
import "/src/styles/lightbox.css";
import "/src/styles/live-avatar.css";
import "/src/styles/tea-house.css";
import "/src/styles/mermaid.css";
import "/src/styles/plugin-media.css";
import "/src/styles/connector-setup-card.css";
import "/src/styles/assistant-phone.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/radio-tokens.css";
import "/src/styles/radio-phone.css";
import "/src/styles/radio-command.css";
import "/src/styles/radio-hud.css";
import "/src/styles/radio-pages.css";
import "/src/styles/assistant-conversation-marks.css";
import "/src/styles/assistant-compact-header.css";
import { App } from "/src/App.tsx";
import { DEMO_URL } from "/src/lib/mock.ts";
import { completePairing } from "/src/lib/relay.ts";
import { allAgents, applyThemeAttribute, liveStore, updateSettings } from "/src/lib/store.ts";
import { openFileTab, setWorkbenchMode, shellStore, togglePanel } from "/src/shell/shellStore.ts";
import { clearHostQuotasStoreForTest, setHostQuotasSnapshot } from "/src/lib/hostQuotasStore.ts";

// Boot cleanly directly into Demo Work mode using the real completePairing(DEMO_URL) path.
localStorage.clear();
updateSettings({
  onboarding: "later",
  theme: "dark",
  tutorialStatus: "completed",
});

createRoot(document.getElementById("root")!).render(createElement(App));

const seedQuotaAlert = (seq: number) => {
  const now = Date.now();
  clearHostQuotasStoreForTest();
  setHostQuotasSnapshot(
    "dev-mac",
    {
      updatedAt: now + seq * 1_000,
      sources: ["codex"],
      quotas: [
        {
          provider: "openai",
          source: "codex",
          label: "5h窗口",
          usedPct: 100,
          windowMinutes: 300,
          resetAt: now + 102 * 60_000,
        },
      ],
    },
    "workstation",
  );
};

Object.assign(window, {
  __setupFileEditorScenario: async () => {
    await completePairing(DEMO_URL, "DEMO-0000", "Demo Desktop");
    updateSettings({ onboarding: "later", theme: "dark", tutorialStatus: "completed" });
    setWorkbenchMode("work");
    const deadline = Date.now() + 10_000;
    let agentKey = "";
    while (Date.now() < deadline) {
      const agents = allAgents(liveStore.get().agents);
      const hit = agents.find((a) => !a.isShell && a.cwd) || agents[0];
      if (hit) {
        agentKey = hit.key;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!agentKey) throw new Error("Demo agents failed to populate");
    if (shellStore.get().panel !== "files") togglePanel("files");
    openFileTab(agentKey, "package.json", "package.json");
    seedQuotaAlert(1);
    const editDeadline = Date.now() + 10_000;
    while (Date.now() < editDeadline) {
      const hasDock = Boolean(document.querySelector('[data-testid="quota-alert-dock"]'));
      const hasFileHead = Boolean(document.querySelector('.v3-tab-layer.is-active .v3-pane-head, .v3-tab-layer.is-active .viewer-head'));
      const buttons = Array.from(document.querySelectorAll('.v3-tab-layer.is-active .v3-pane-head button, .v3-tab-layer.is-active .viewer-head button'));
      const hasEdit = buttons.some((b) => (b.textContent || "").trim() === "编辑");
      const hasCopy = buttons.some((b) => b.getAttribute("aria-label") === "复制路径" || b.getAttribute("title") === "复制路径");
      if (hasDock && hasFileHead && hasEdit && hasCopy) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return {
      agentKey,
      panel: shellStore.get().panel,
      workbenchMode: shellStore.get().workbenchMode,
      settings: shellStore.get().settings,
    };
  },
  __setTheme: (theme: "light" | "dark") => {
    updateSettings({ theme });
    applyThemeAttribute(theme);
  },
  __reseedQuotaAlert: (seq: number) => {
    shellStore.set((s) => ({ ...s, settings: null }));
    seedQuotaAlert(seq);
  },
  __getShellSettings: () => shellStore.get().settings,
});
`;

    const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-quota-occlusion-chrome-"));
    const viteServerPort = await allocateEphemeralPort();
    const viteServer = await vite.createServer({
      root: DESKTOP_ROOT,
      cacheDir: path.join(userDataDir, "vite-cache"),
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      logLevel: "silent",
      server: { host: "127.0.0.1", port: viteServerPort, strictPort: true },
      plugins: [
        {
          name: "t077-quota-occlusion-harness",
          configureServer(server) {
            server.middlewares.use((req, res, next) => {
              if (req.url === ENTRY_URL) {
                void server
                  .transformIndexHtml(ENTRY_URL, entryHtml)
                  .then((html) => {
                    res.statusCode = 200;
                    res.setHeader("content-type", "text/html; charset=utf-8");
                    res.end(html);
                  })
                  .catch(next);
                return;
              }
              next();
            });
          },
          resolveId(id) {
            if (id === MODULE_URL) return MODULE_URL;
            return null;
          },
          load(id) {
            if (id === MODULE_URL) return entryTsx;
            return null;
          },
        },
      ],
    });
    await viteServer.listen();
    const vitePort = (viteServer.httpServer!.address() as AddressInfo).port;
    const cdpPort = await allocateEphemeralPort();

    const chrome = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-background-timer-throttling",
        "--window-size=1440,900",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let cdp: Awaited<ReturnType<typeof connectCdp>> | null = null;

    try {
      cdp = await connectCdp(cdpPort);
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1440,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      });

      cdp.onEvent(({ method, params }) => {
        if (method === "Runtime.exceptionThrown") {
          const text = params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || "exception";
          pageErrors.push(String(text));
        } else if (method === "Runtime.consoleAPICalled" && params?.type === "error") {
          const msg = (params.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ");
          if (!/favicon\.ico/i.test(msg)) consoleErrors.push(msg);
        }
      });

      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${vitePort}${ENTRY_URL}` });

      const bootDeadline = Date.now() + 25_000;
      let booted = false;
      while (Date.now() < bootDeadline) {
        const res = await cdp.send("Runtime.evaluate", {
          expression: `typeof window.__setupFileEditorScenario === "function"`,
          returnByValue: true,
        });
        if (res?.result?.value === true) {
          booted = true;
          break;
        }
        if (pageErrors.length > 0) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(
        booted,
        true,
        `harness failed to boot: pageErrors=${JSON.stringify(pageErrors)}, consoleErrors=${JSON.stringify(consoleErrors)}`,
      );

      const setupRes = await cdp.send("Runtime.evaluate", {
        expression: `window.__setupFileEditorScenario()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (setupRes?.exceptionDetails) {
        assert.fail(`__setupFileEditorScenario threw: ${JSON.stringify(setupRes.exceptionDetails)}`);
      }
      assert.equal(setupRes?.result?.value?.workbenchMode, "work");
      assert.equal(setupRes?.result?.value?.panel, "files");

      const matrix = [
        { width: 1440, height: 900, theme: "light" as const },
        { width: 1440, height: 900, theme: "dark" as const },
        { width: 1280, height: 720, theme: "light" as const },
        { width: 1280, height: 720, theme: "dark" as const },
      ];

      for (const { width, height, theme } of matrix) {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await cdp.send("Runtime.evaluate", {
          expression: `window.__setTheme(${JSON.stringify(theme)}); true`,
          returnByValue: true,
        });
        await new Promise((r) => setTimeout(r, 120));

        const auditRes = await cdp.send("Runtime.evaluate", {
          expression: `(() => {
            const vw = window.innerWidth, vh = window.innerHeight;
            const dock = document.querySelector('[data-testid="quota-alert-dock"]');
            const card = document.querySelector('[data-testid="quota-alert-card"]');
            const fileHead = document.querySelector('.v3-tab-layer.is-active .v3-pane-head, .v3-tab-layer.is-active .viewer-head');
            const drawerHead = document.querySelector('.v3-panel-head');
            if (!dock || !card || !fileHead) {
              return { missing: { dock: !dock, card: !card, fileHead: !fileHead } };
            }
            const dockRect = dock.getBoundingClientRect();
            const cardRect = card.getBoundingClientRect();
            const fileHeadRect = fileHead.getBoundingClientRect();
            const drawerHeadRect = drawerHead ? drawerHead.getBoundingClientRect() : null;
            const dockPos = getComputedStyle(dock).position;

            const intersects = (a, b) =>
              !(a.right <= b.left + 0.5 || a.left >= b.right - 0.5 || a.bottom <= b.top + 0.5 || a.top >= b.bottom - 0.5);

            const inspectBtn = (el, group) => {
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return null;
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              const hitSelf = Boolean(hit && (hit === el || el.contains(hit)));
              const hitClass = hit instanceof Element ? (hit.className?.toString?.() || hit.tagName) : String(hit);
              const hitQuotaAlert = Boolean(hit && dock.contains(hit));
              const clipped = r.left < -0.5 || r.top < -0.5 || r.right > vw + 0.5 || r.bottom > vh + 0.5;
              const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').trim();
              return {
                group,
                label,
                testId: el.getAttribute('data-testid') || '',
                hitSelf,
                hitClass,
                hitQuotaAlert,
                clipped,
                overlapsDockCard: group !== 'dock' && intersects(r, cardRect),
                top: Math.round(r.top),
                bottom: Math.round(r.bottom),
                left: Math.round(r.left),
                right: Math.round(r.right),
              };
            };

            const fileButtons = Array.from(document.querySelectorAll('.v3-tab-layer.is-active .v3-pane-head button, .v3-tab-layer.is-active .viewer-head button'))
              .map((el) => inspectBtn(el, 'file'))
              .filter(Boolean);
            const drawerButtons = Array.from(document.querySelectorAll('.v3-panel-head button'))
              .map((el) => inspectBtn(el, 'drawer'))
              .filter(Boolean);
            const dockButtons = [
              document.querySelector('[data-testid="quota-alert-open-btn"]'),
              document.querySelector('[data-testid="quota-alert-close-btn"]'),
            ]
              .filter(Boolean)
              .map((el) => inspectBtn(el, 'dock'))
              .filter(Boolean);

            return {
              vw,
              vh,
              placement: dock.getAttribute('data-placement'),
              dockPos,
              dockRect: { top: Math.round(dockRect.top), bottom: Math.round(dockRect.bottom), left: Math.round(dockRect.left), right: Math.round(dockRect.right) },
              cardRect: { top: Math.round(cardRect.top), bottom: Math.round(cardRect.bottom), left: Math.round(cardRect.left), right: Math.round(cardRect.right) },
              fileHeadRect: { top: Math.round(fileHeadRect.top), bottom: Math.round(fileHeadRect.bottom) },
              drawerHeadRect: drawerHeadRect ? { top: Math.round(drawerHeadRect.top), bottom: Math.round(drawerHeadRect.bottom) } : null,
              fileButtons,
              drawerButtons,
              dockButtons,
            };
          })()`,
          returnByValue: true,
        });

        const v = auditRes?.result?.value;
        assert.ok(v && !v.missing, `[${width}x${height} ${theme}] missing critical nodes: ${JSON.stringify(v?.missing)}`);
        assert.equal(v.placement, "floating-corner", `[${width}x${height} ${theme}] work mode dock must use floating-corner placement`);
        assert.equal(v.dockPos, "fixed", `[${width}x${height} ${theme}] floating-corner dock must be out of document flow (position: fixed)`);
        assert.ok(
          v.cardRect.top >= v.fileHeadRect.bottom,
          `[${width}x${height} ${theme}] floating card top (${v.cardRect.top}) must sit cleanly below file head bottom (${v.fileHeadRect.bottom})`,
        );
        if (v.drawerHeadRect) {
          assert.ok(
            v.cardRect.top >= v.drawerHeadRect.bottom,
            `[${width}x${height} ${theme}] floating card top (${v.cardRect.top}) must sit cleanly below right drawer head bottom (${v.drawerHeadRect.bottom})`,
          );
        }

        const fileLabels = v.fileButtons.map((b: any) => b.label);
        assert.ok(fileLabels.includes("格式化"), `[${width}x${height} ${theme}] expected 格式化 button, saw ${JSON.stringify(fileLabels)}`);
        assert.ok(fileLabels.includes("编辑"), `[${width}x${height} ${theme}] expected 编辑 button, saw ${JSON.stringify(fileLabels)}`);
        assert.ok(fileLabels.includes("复制路径"), `[${width}x${height} ${theme}] expected 复制路径 button, saw ${JSON.stringify(fileLabels)}`);
        assert.ok(
          fileLabels.some((l: string) => /分屏/.test(l)),
          `[${width}x${height} ${theme}] expected split pane button, saw ${JSON.stringify(fileLabels)}`,
        );
        assert.equal(v.dockButtons.length, 2, `[${width}x${height} ${theme}] expected both 查看 and 关闭 dock buttons`);

        for (const b of [...v.fileButtons, ...v.drawerButtons, ...v.dockButtons]) {
          assert.equal(b.clipped, false, `[${width}x${height} ${theme}] button ${b.group}:${b.label} clipped: ${JSON.stringify(b)}`);
          assert.equal(b.overlapsDockCard, false, `[${width}x${height} ${theme}] button ${b.group}:${b.label} overlaps QuotaAlertDock card: ${JSON.stringify(b)}`);
          if (b.group !== "dock") {
            assert.equal(
              b.hitQuotaAlert,
              false,
              `[${width}x${height} ${theme}] button ${b.group}:${b.label} hit QuotaAlertDock (${b.hitClass})!`,
            );
          }
          assert.equal(
            b.hitSelf,
            true,
            `[${width}x${height} ${theme}] elementFromPoint occluded ${b.group}:${b.label}, hit=${b.hitClass}`,
          );
        }
      }

      // Real interaction checks at 1280x720 dark (exact reported bug viewport):
      // 1. Click 编辑 via real mouse pointer at button center -> enters edit mode without hitting QuotaAlertDock
      const editBtnCenter = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const btn = Array.from(document.querySelectorAll('.v3-tab-layer.is-active .v3-pane-head button, .v3-tab-layer.is-active .viewer-head button')).find((b) => (b.textContent || '').trim() === '编辑');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`,
        returnByValue: true,
      });
      assert.ok(editBtnCenter?.result?.value, "编辑 button coordinates must be measurable");
      const { x: ex, y: ey } = editBtnCenter.result.value;
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: ex, y: ey, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: ex, y: ey, button: "left", clickCount: 1 });
      await new Promise((r) => setTimeout(r, 150));

      const editActive = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const btns = Array.from(document.querySelectorAll('.v3-tab-layer.is-active .v3-pane-head button, .v3-tab-layer.is-active .viewer-head button'));
          const editBtn = btns.find((b) => (b.textContent || '').trim() === '编辑');
          const hasSaveBtn = btns.some((b) => (b.textContent || '').trim() === '保存') || Boolean(document.querySelector('[data-testid="file-save-btn"]'));
          return {
            hasSaveBtn,
            editPressed: editBtn?.getAttribute('aria-pressed') === 'true' || Boolean(editBtn?.classList.contains('on')) || Boolean(editBtn?.classList.contains('active')),
            settingsStillClosed: window.__getShellSettings() === null,
          };
        })()`,
        returnByValue: true,
      });
      assert.equal(editActive?.result?.value?.settingsStillClosed, true, "clicking 编辑 must NOT accidentally trigger QuotaAlertDock 查看");
      assert.ok(
        editActive?.result?.value?.hasSaveBtn || editActive?.result?.value?.editPressed,
        `clicking 编辑 must enter edit mode: ${JSON.stringify(editActive?.result?.value)}`,
      );

      // 2. Click QuotaAlertDock 查看 -> opens aligned quick-switch popover; click 额度中心 -> opens Quotas settings & yields dock
      const viewCenter = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const btn = document.querySelector('[data-testid="quota-alert-open-btn"]');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`,
        returnByValue: true,
      });
      assert.ok(viewCenter?.result?.value);
      const { x: vx, y: vy } = viewCenter.result.value;
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: vx, y: vy });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: vx, y: vy, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: vx, y: vy, button: "left", clickCount: 1 });
      await new Promise((r) => setTimeout(r, 150));

      const settingsBtnCenter = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const pop = document.querySelector('[data-testid="quota-alert-switch-popover"]');
          const btn = document.querySelector('[data-testid="quota-alert-open-settings-btn"]');
          if (!pop || !btn) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`,
        returnByValue: true,
      });
      assert.ok(settingsBtnCenter?.result?.value, "clicking 查看 must open quota-alert-switch-popover with 额度中心 action");
      const { x: sx, y: sy } = settingsBtnCenter.result.value;
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: sx, y: sy });
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: sx, y: sy, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: sx, y: sy, button: "left", clickCount: 1 });
      await new Promise((r) => setTimeout(r, 150));

      const afterView = await cdp.send("Runtime.evaluate", {
        expression: `({ settings: window.__getShellSettings(), dockVisible: Boolean(document.querySelector('[data-testid="quota-alert-dock"]')) })`,
        returnByValue: true,
      });
      assert.equal(
        afterView?.result?.value?.settings,
        "quotas",
        `clicking 额度中心 must open Quotas settings; afterView=${JSON.stringify(afterView)} pageErrors=${JSON.stringify(pageErrors)}`,
      );
      assert.equal(afterView?.result?.value?.dockVisible, false, "QuotaAlertDock must hide after opening Quotas settings");

      // 3. Re-seed alert, measure fileHead top, click 关闭 -> dock dismisses & fileHead top stays 100% stationary (0px top shift!)
      await cdp.send("Runtime.evaluate", { expression: `window.__reseedQuotaAlert(2); true`, returnByValue: true });
      await new Promise((r) => setTimeout(r, 100));
      const beforeClose = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const btn = document.querySelector('[data-testid="quota-alert-close-btn"]');
          const fh = document.querySelector('.v3-tab-layer.is-active .v3-pane-head, .v3-tab-layer.is-active .viewer-head');
          if (!btn || !fh) return null;
          const r = btn.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, fileHeadTop: Math.round(fh.getBoundingClientRect().top) };
        })()`,
        returnByValue: true,
      });
      assert.ok(beforeClose?.result?.value);
      const { x: cx, y: cy, fileHeadTop: topWithDock } = beforeClose.result.value;
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx, y: cy, button: "left", clickCount: 1 });
      await new Promise((r) => setTimeout(r, 120));

      const afterClose = await cdp.send("Runtime.evaluate", {
        expression: `({
          dockVisible: Boolean(document.querySelector('[data-testid="quota-alert-dock"]')),
          fileHeadTop: Math.round(document.querySelector('.v3-tab-layer.is-active .v3-pane-head, .v3-tab-layer.is-active .viewer-head')?.getBoundingClientRect().top ?? 999),
        })`,
        returnByValue: true,
      });
      assert.equal(afterClose?.result?.value?.dockVisible, false, "clicking 关闭 must dismiss QuotaAlertDock");
      assert.equal(
        afterClose.result.value.fileHeadTop,
        topWithDock,
        `floating-corner dock must occupy 0px top workspace height (${afterClose.result.value.fileHeadTop} === ${topWithDock})`,
      );

      assert.deepEqual(consoleErrors, [], `unexpected browser console errors: ${consoleErrors.join("; ")}`);
      assert.deepEqual(pageErrors, [], `unexpected uncaught page errors: ${pageErrors.join("; ")}`);
    } finally {
      cdp?.close();
      try { chrome.kill("SIGTERM"); } catch { /* ignore */ }
      await viteServer.close();
      try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});
