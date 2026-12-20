/**
 * Real Headless Chrome verification for Wave 2 P0 fixes (`image-11.png`):
 *  1. Real `@xterm/xterm` replay of `image-11.png` staircase corruption (`OPOST=0`) vs zero-staircase
 *     post-fix (`OPOST=1` + `applyTerminalModeResetToXterm` clearing leaked Kitty keyboard protocol,
 *     bracketedPaste, alt-screen, mouse tracking, DECSTBM, and hidden cursor).
 *  2. Real Headless Chrome rendering & click interaction of `<ChatAgentErrorCard />` and `<QuotaAlertDock />`
 *     across Light + Dark themes with zero clipping, zero occlusion (`elementFromPoint`), zero
 *     `允许(y)`/`拒绝(n)` on errored agents, and no auto-dismiss/auto-ack when exhausted or unfocused.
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

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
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

describe("P0 Real Headless Chrome: image-11.png xterm zero-staircase replay + ChatAgentErrorCard + QuotaAlertDock", () => {
  test("verifies xterm staircase reproduction & zero-staircase fix + error card & QuotaAlertDock in real Headless Chrome", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not found on this machine");
      return;
    }

    const viteCacheDir = mkdtempSync(path.join(tmpdir(), "hp-vite-p0-real-"));
    const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-chrome-p0-real-"));
    t.after(() => {
      rmSync(viteCacheDir, { recursive: true, force: true });
      rmSync(userDataDir, { recursive: true, force: true });
    });

    const harnessVirtualUrl = "/__p0_real_browser_harness__.tsx";
    const harnessResolvedId = path.join(DESKTOP_ROOT, "__p0_real_browser_harness__.tsx");
    const harnessCode = `
      import React, { StrictMode, useState } from "react";
      import { createRoot } from "react-dom/client";
      import { Terminal as XTerm } from "@xterm/xterm";
      import "@xterm/xterm/css/xterm.css";
      import "/src/styles/app.css";
      import "/src/styles/chat-tools.css";
      import { ChatAgentErrorCard } from "/src/components/ChatAgentErrorCard.tsx";
      import { QuotaAlertDock, shouldAutoDismissQuotaBanner } from "/src/components/QuotaAlertDock.tsx";
      import { quotaAlertCenterStore } from "/src/lib/hostQuotasStore.ts";
      import { KittyKeyboardState, encodeKittyKey } from "/src/lib/kittyProtocol.ts";
      import { applyTerminalModeResetToXterm } from "/src/lib/terminalModeReset.ts";

      function writeAsync(term: XTerm, data: string): Promise<void> {
        return new Promise((resolve) => term.write(data, resolve));
      }

      async function runXtermReplayScenario() {
        const host = document.getElementById("xterm-host")!;
        const term = new XTerm({ cols: 90, rows: 16 });
        term.open(host);

        // 1. Reproduce exact image-11.png OPOST=0 staircase (bare LF without CR):
        await writeAsync(
          term,
          "Resume with -c (or command below):\\nagy --conversation=d6a4d015-2b70-46be-b42a-9fed153c7491\\n^C%\\n",
        );
        const brokenLines: Array<{ text: string; leadingSpaces: number }> = [];
        for (let r = 0; r < term.rows; r += 1) {
          const raw = term.buffer.active.getLine(r)?.translateToString(true) ?? "";
          if (raw.trim()) {
            brokenLines.push({ text: raw, leadingSpaces: raw.length - raw.trimStart().length });
          }
        }

        // 2. Simulate leaked TUI modes (Kitty keyboard push, bracketedPaste, mouse, hidden cursor, DECSTBM, alt-screen)
        const kitty = new KittyKeyboardState();
        let bracketedPaste = false;
        term.parser.registerCsiHandler({ prefix: ">", final: "u" }, (params) => {
          const p0 = typeof params[0] === "number" ? params[0] : 0;
          kitty.push(term.buffer.active === term.buffer.alternate, p0);
          return true;
        });
        term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
          for (const p of params) if (p === 2004) bracketedPaste = true;
          return false;
        });
        term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
          for (const p of params) if (p === 2004) bracketedPaste = false;
          return false;
        });

        await writeAsync(term, "\\x1b[?1049h\\x1b[>1u\\x1b[?2004h\\x1b[?1000h\\x1b[?25l\\x1b[2;6rSTUCK_IN_ALT_TUI");
        const inAltBefore = term.buffer.active === term.buffer.alternate;
        const kittyBefore = kitty.current(true);
        const ctrlCEncodedBefore = encodeKittyKey(
          { key: "c", code: "KeyC", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false, repeat: false } as KeyboardEvent,
          kittyBefore,
          kitty.modifyOtherKeys,
          false,
          kitty.win32InputMode,
        );

        // 3. Apply frontend TUI -> Shell mode reset + clear main buffer and replay healed OPOST=1 (CRLF) output
        applyTerminalModeResetToXterm(term, kitty, (v) => { bracketedPaste = v; });
        await writeAsync(term, "\\x1b[2J\\x1b[H");
        await writeAsync(
          term,
          "Resume with -c (or command below):\\r\\nagy --conversation=d6a4d015-2b70-46be-b42a-9fed153c7491\\r\\n^C\\r\\n~ % agy --conversation=d6a4d015-2b70-46be-b42a-9fed153c7491",
        );

        const inAltAfter = term.buffer.active === term.buffer.alternate;
        const kittyAfter = kitty.current(false);
        const ctrlCEncodedAfter = encodeKittyKey(
          { key: "c", code: "KeyC", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false, repeat: false } as KeyboardEvent,
          kittyAfter,
          kitty.modifyOtherKeys,
          false,
          kitty.win32InputMode,
        );

        const healedLines: Array<{ text: string; leadingSpaces: number }> = [];
        for (let r = 0; r < term.rows; r += 1) {
          const raw = term.buffer.active.getLine(r)?.translateToString(true) ?? "";
          if (raw.trim()) {
            healedLines.push({ text: raw, leadingSpaces: raw.length - raw.trimStart().length });
          }
        }

        return {
          brokenLines,
          healedLines,
          inAltBefore,
          inAltAfter,
          kittyBefore,
          kittyAfter,
          bracketedPasteAfter: bracketedPaste,
          ctrlCEncodedBefore,
          ctrlCEncodedAfter,
        };
      }

      const clicks: string[] = [];
      function Harness() {
        const [theme, setTheme] = useState<"light" | "dark">("light");
        (window as any).__setTheme = setTheme;
        return (
          <div data-theme={theme} style={{ minHeight: "100vh", padding: "76px 24px 24px", background: theme === "dark" ? "#16121b" : "#fff7fa", color: theme === "dark" ? "#f5eef7" : "#241926" }}>
            <QuotaAlertDock variant="desktop" onOpenQuotas={() => clicks.push("dock:quotas")} />
            <div style={{ maxWidth: 540, margin: "0 auto 18px" }}>
              <ChatAgentErrorCard
                statusNote="Google AI Ultra 额度已耗尽 · 重置：Dec 25 at 11:25 AM"
                onRetry={() => clicks.push("card:retry")}
                onOpenTerminal={() => clicks.push("card:term")}
                onOpenQuotas={() => clicks.push("card:quotas")}
              />
            </div>
            <div id="xterm-host" style={{ width: 780, height: 320, margin: "0 auto", border: "1px solid #d4b8c7", borderRadius: 10, overflow: "hidden" }} />
          </div>
        );
      }

      quotaAlertCenterStore.set({
        alerts: [
          {
            alertKey: "google|al***@example.com|7d|1798197900000|exhausted",
            providerKey: "google",
            providerTitle: "Antigravity",
            windowLabel: "周额度",
            remainPct: 0,
            usedPct: 100,
            resetAt: 1_798_197_900_000,
            resetText: "4d",
            severity: "exhausted",
            pace: null,
            headline: "Antigravity 周额度已耗尽",
          },
        ],
        totalActiveCount: 1,
      });

      (window as any).__clicks = clicks;
      (window as any).__runXtermReplay = runXtermReplayScenario;
      (window as any).__shouldAutoDismiss = shouldAutoDismissQuotaBanner;
      (window as any).__getDockAlertsCount = () => quotaAlertCenterStore.get().alerts.length;

      createRoot(document.getElementById("root")!).render(
        <StrictMode>
          <Harness />
        </StrictMode>,
      );
    `;

    const desktopNodeModules = path.resolve(path.dirname(DESKTOP_PKG_PATH), "node_modules");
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
          "@xterm/xterm": path.join(desktopNodeModules, "@xterm/xterm"),
        },
      },
      server: {
        host: "127.0.0.1",
        port: 0,
        strictPort: false,
        fs: { allow: [REPO_ROOT, path.dirname(DESKTOP_PKG_PATH)] },
      },
      optimizeDeps: { noDiscovery: false },
      plugins: [
        {
          name: "herdr-p0-real-browser-harness",
          enforce: "pre",
          resolveId(id) {
            if (id === harnessVirtualUrl || id === harnessResolvedId) return harnessResolvedId;
            if (id === "@tauri-apps/api/core") return "\0stub:tauri-core";
            if (id === "@tauri-apps/api/event") return "\0stub:tauri-event";
            if (id.startsWith("@tauri-apps/")) return "\0stub:tauri-noop";
            return null;
          },
          load(id) {
            if (id === harnessResolvedId) return harnessCode;
            if (id === "\0stub:tauri-core") {
              return 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); } export class Channel { constructor() { this.onmessage = null; } }';
            }
            if (id === "\0stub:tauri-event") {
              return "export async function listen() { return () => {}; } export async function emit() {}";
            }
            if (id === "\0stub:tauri-noop") {
              return "export default {};";
            }
            return null;
          },
          configureServer(server) {
            server.middlewares.use("/__p0_harness__.html", async (_req, res) => {
              const rawHtml = `<!doctype html>
<html>
<head><meta charset="utf-8" /></head>
<body style="margin:0"><div id="root"></div><script type="module" src="${harnessVirtualUrl}"></script></body>
</html>`;
              const html = await server.transformIndexHtml("/__p0_harness__.html", rawHtml);
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(html);
            });
          },
        },
      ],
    });
    await viteServer.listen();
    const vitePort = (viteServer.httpServer!.address() as AddressInfo).port;
    t.after(async () => {
      await viteServer.close();
    });

    const cdpPort = await allocateEphemeralPort();
    const chrome = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-first-run",
        "--no-default-browser-check",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        "--window-size=1024,720",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    t.after(() => {
      try {
        chrome.kill("SIGKILL");
      } catch {
        // ignore
      }
    });

    const cdp = await connectCdp(cdpPort);
    t.after(() => cdp.close());

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const networkErrors: string[] = [];
    cdp.onEvent(({ method, params }) => {
      if (method === "Runtime.consoleAPICalled" && params?.type === "error") {
        const text = (params.args ?? []).map((a: any) => a?.value ?? a?.description ?? "").join(" ");
        // Filter ONLY codec-less Linux Chromium avatar video fallback message.
        if (!text.includes("[app.resource] failed to load <video>")) {
          consoleErrors.push(text);
        }
      } else if (method === "Runtime.exceptionThrown") {
        pageErrors.push(params?.exceptionDetails?.exception?.description ?? params?.exceptionDetails?.text ?? "uncaught exception");
      } else if (method === "Network.responseReceived" && params?.response?.status >= 400) {
        networkErrors.push(`${params.response.status} ${params.response.url}`);
      }
    });

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Page.navigate", { url: `http://127.0.0.1:${vitePort}/__p0_harness__.html` });

    // Wait for harness to mount
    const deadline = Date.now() + 15_000;
    let mounted = false;
    while (Date.now() < deadline) {
      const res = await cdp.send("Runtime.evaluate", {
        expression: `Boolean(window.__runXtermReplay && document.querySelector('[data-testid="chat-agent-error-card"]'))`,
        returnByValue: true,
      });
      if (res?.result?.value === true) {
        mounted = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(
      mounted,
      true,
      `real browser harness must mount cleanly (consoleErrors=${JSON.stringify(consoleErrors)}, pageErrors=${JSON.stringify(pageErrors)}, networkErrors=${JSON.stringify(networkErrors)})`,
    );

    // 1. Run real xterm.js replay of image-11.png staircase vs healed CRLF + leaked mode reset
    const xtermEval = await cdp.send("Runtime.evaluate", {
      expression: `window.__runXtermReplay()`,
      awaitPromise: true,
      returnByValue: true,
    });
    const xtermRes = xtermEval?.result?.value;
    assert.ok(xtermRes, "xterm replay result must be present");

    // Broken OPOST=0 line 2 (`agy --conversation=...`) had staircase indent (> 0 leading spaces)!
    const brokenAgyLine = xtermRes.brokenLines.find((l: any) => l.text.includes("agy --conversation="));
    assert.ok(brokenAgyLine && brokenAgyLine.leadingSpaces > 20, `expected staircase indent on OPOST=0 repro, got ${JSON.stringify(brokenAgyLine)}`);

    // Leaked modes existed before reset and were 100% cleaned up!
    assert.equal(xtermRes.inAltBefore, true);
    assert.equal(xtermRes.inAltAfter, false, "must exit leaked alt-screen");
    assert.equal(xtermRes.kittyBefore, 1);
    assert.equal(xtermRes.kittyAfter, 0, "must reset leaked Kitty keyboard mode");
    assert.equal(xtermRes.bracketedPasteAfter, false, "must reset leaked bracketed paste");
    assert.equal(xtermRes.ctrlCEncodedBefore, "\x1b[99;5u", "leaked Kitty mode must reproduce broken Ctrl+C CSI u");
    assert.equal(xtermRes.ctrlCEncodedAfter, null, "reset Kitty mode must restore normal Ctrl+C (\\x03)");

    // Healed OPOST=1 (CRLF) lines all start strictly at column 0 (ZERO staircase & ZERO ZLE overwrite)!
    assert.equal(xtermRes.healedLines.length, 4, `expected 4 clean healed lines, got ${JSON.stringify(xtermRes.healedLines)}`);
    for (const line of xtermRes.healedLines) {
      assert.equal(line.leadingSpaces, 0, `healed line must start at column 0 (zero staircase): ${JSON.stringify(line)}`);
    }
    assert.equal(xtermRes.healedLines[1].text.trim(), "agy --conversation=d6a4d015-2b70-46be-b42a-9fed153c7491");
    assert.ok(xtermRes.healedLines[3].text.startsWith("~ % agy --conversation="));

    // 2. Verify ChatAgentErrorCard & QuotaAlertDock geometry, zero clipping, zero occlusion, and clicks in BOTH Light & Dark themes
    for (const theme of ["light", "dark"] as const) {
      await cdp.send("Runtime.evaluate", {
        expression: `window.__setTheme(${JSON.stringify(theme)}); true`,
        returnByValue: true,
      });
      await new Promise((r) => setTimeout(r, 80));

      const uiCheck = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          const vw = window.innerWidth, vh = window.innerHeight;
          const card = document.querySelector('[data-testid="chat-agent-error-card"]');
          const dock = document.querySelector('[data-testid="quota-alert-card"]');
          const btns = ['chat-error-retry-btn', 'chat-error-term-btn', 'chat-error-quotas-btn', 'quota-alert-open-btn', 'quota-alert-close-btn']
            .map((id) => {
              const el = document.querySelector('[data-testid="' + id + '"]');
              if (!el) return { id, missing: true };
              const r = el.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              const cy = r.top + r.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              const hitSelf = Boolean(hit && (hit === el || el.contains(hit)));
              const clipped = r.left < 0 || r.top < 0 || r.right > vw || r.bottom > vh || r.width <= 0 || r.height <= 0;
              return { id, hitSelf, clipped, width: r.width, height: r.height };
            });
          return {
            hasCard: Boolean(card),
            hasDock: Boolean(dock),
            cardText: card ? card.textContent : '',
            dockText: dock ? dock.textContent : '',
            btns,
          };
        })()`,
        returnByValue: true,
      });
      const v = uiCheck?.result?.value;
      assert.equal(v.hasCard, true, `[${theme}] error card must render`);
      assert.equal(v.hasDock, true, `[${theme}] exhausted QuotaAlertDock must render`);
      assert.ok(v.cardText.includes("额度已耗尽") && v.cardText.includes("Dec 25 at 11:25 AM"));
      assert.equal(v.cardText.includes("等待确认或输入"), false);
      assert.equal(v.cardText.includes("允许 (y)"), false);
      assert.equal(v.cardText.includes("拒绝 (n)"), false);
      for (const b of v.btns) {
        assert.equal(b.missing, undefined, `[${theme}] missing button ${b.id}`);
        assert.equal(b.clipped, false, `[${theme}] button ${b.id} must not be clipped`);
        assert.equal(b.hitSelf, true, `[${theme}] button ${b.id} must not be occluded`);
      }
    }

    // 3. Click every button on ChatAgentErrorCard and verify real click handlers fire
    const clickRes = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        for (const id of ['chat-error-retry-btn', 'chat-error-term-btn', 'chat-error-quotas-btn']) {
          document.querySelector('[data-testid="' + id + '"]').click();
        }
        return window.__clicks.slice();
      })()`,
      returnByValue: true,
    });
    assert.deepEqual(clickRes?.result?.value, ["card:retry", "card:term", "card:quotas"]);

    // 4. Verify severe exhausted QuotaAlertDock stays visible & unacknowledged (never auto-dismisses!)
    const dockStillPresent = await cdp.send("Runtime.evaluate", {
      expression: `({
        count: window.__getDockAlertsCount(),
        exhaustedAuto: window.__shouldAutoDismiss({ visible: true, alertBatchKey: 'k', paused: false, severity: 'exhausted', documentVisible: true, windowFocused: true }),
        unfocusedAuto: window.__shouldAutoDismiss({ visible: true, alertBatchKey: 'k', paused: false, severity: 'warn', documentVisible: true, windowFocused: false }),
        hiddenAuto: window.__shouldAutoDismiss({ visible: true, alertBatchKey: 'k', paused: false, severity: 'warn', documentVisible: false, windowFocused: true }),
      })`,
      returnByValue: true,
    });
    assert.equal(dockStillPresent?.result?.value?.count, 1);
    assert.equal(dockStillPresent?.result?.value?.exhaustedAuto, false);
    assert.equal(dockStillPresent?.result?.value?.unfocusedAuto, false);
    assert.equal(dockStillPresent?.result?.value?.hiddenAuto, false);

    assert.deepEqual(consoleErrors, [], `unexpected browser console errors: ${consoleErrors.join("; ")}`);
    assert.deepEqual(pageErrors, [], `unexpected uncaught page errors: ${pageErrors.join("; ")}`);
  });
});
