/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite (Track 9):
 * Mounts the REAL `<TaskDetailDrawer />` + `<GovernanceAuditBadge />` with real Desktop
 * stylesheets (`tokens.css`, `app.css`, `task-board.css`) in Headless Chrome across
 * Light + Dark themes and wide (1280x800) + narrow (640x760) viewports:
 * 1. Verifies PASS, STALE, and CIRCUIT_BROKEN state rendering & transitions
 * 2. Verifies real click interactions (expand/collapse details + refresh verdict)
 * 3. Verifies zero viewport clipping, zero `elementFromPoint` occlusion, zero console/page errors
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");

const CHROME_BOOT_TIMEOUT_MS = 20_000;
const CDP_STEP_TIMEOUT_MS = 30_000;
const CDP_POLL_INTERVAL_MS = 40;
const CHROME_CLOSE_GRACE_MS = 1_500;
const RM_MAX_RETRIES = 15;
const RM_RETRY_DELAY_MS = 100;

const HARNESS_HTML_PATH = "/__p0_governance_badge_harness.html";
const HARNESS_ENTRY_URL = "/src/__p0_governance_badge_harness.tsx";
const HARNESS_VIRTUAL_FILE = path.join(DESKTOP_ROOT, "src", "__p0_governance_badge_harness.tsx");

const HARNESS_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>GovernanceAuditBadge Real Browser Acceptance</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="${HARNESS_ENTRY_URL}"></script>
  </body>
</html>`;

const HARNESS_TSX = `
import React, { useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/task-board.css";
import type { GovernanceItemSummary } from "@herdr-pocket/protocol";
import { ToastProvider } from "./components/PocketUI";
import { TaskDetailDrawer } from "./components/taskboard/TaskDetailDrawer";
import { createTaskCard, taskBoardStore, type TaskCard } from "./lib/taskBoardStore";
import { createDetailDraft, deriveTaskTraceSyncState } from "./lib/taskSyncUi";

const NOW_TS = Date.parse("2026-12-25T10:00:00+08:00");

const SUMMARIES: Record<"PASS" | "STALE" | "CIRCUIT_BROKEN", GovernanceItemSummary> = {
  PASS: {
    itemId: "TICK-B17-GOV",
    qaStatus: "PASS",
    qaFreshness: "FRESH",
    strictLeaderStatus: "PASS",
    strictLeaderFreshness: "FRESH",
    mergeAllowed: true,
    roundNumber: 1,
    maxReviewRounds: 3,
    triggerPremiseAttack: false,
    circuitBroken: false,
    violationCount: 0,
    unverifiedTailEdit: false,
    unreportedCommandFailures: 0,
    committedPatchId: "abcdef1234567890abcdef1234567890abcdef12",
    dirtyTreeHash: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    blockingReasons: [],
    updatedAt: NOW_TS,
  },
  STALE: {
    itemId: "TICK-B17-GOV",
    qaStatus: "PASS",
    qaFreshness: "STALE",
    strictLeaderStatus: "PASS",
    strictLeaderFreshness: "STALE",
    mergeAllowed: false,
    roundNumber: 2,
    maxReviewRounds: 3,
    triggerPremiseAttack: true,
    circuitBroken: false,
    violationCount: 1,
    unverifiedTailEdit: true,
    unreportedCommandFailures: 0,
    committedPatchId: "abcdef1234567890abcdef1234567890abcdef12",
    dirtyTreeHash: "9999999999abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    blockingReasons: ["QA 验票指纹已过期", "最后一次改码后尚未重跑验证"],
    updatedAt: NOW_TS,
  },
  CIRCUIT_BROKEN: {
    itemId: "TICK-B17-GOV",
    qaStatus: "FAIL",
    qaFreshness: "FRESH",
    strictLeaderStatus: "INCONCLUSIVE",
    strictLeaderFreshness: "FRESH",
    mergeAllowed: false,
    roundNumber: 3,
    maxReviewRounds: 3,
    triggerPremiseAttack: true,
    circuitBroken: true,
    circuitBreakReason: "max_review_rounds",
    violationCount: 2,
    unverifiedTailEdit: false,
    unreportedCommandFailures: 1,
    committedPatchId: "deadbeef1234567890abcdef1234567890abcdef",
    dirtyTreeHash: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
    blockingReasons: ["已达 3 轮评审上限，触发熔断保护"],
    updatedAt: NOW_TS,
  },
};

function HarnessApp() {
  const tasks = taskBoardStore.use((s) => s.tasks);
  const [activeId] = useState<string>(() => {
    const t = createTaskCard({
      title: "跨引擎不可篡改证据账本与合入锁",
      goal: "双指纹双票门禁全绿后方可合入",
      notes: "涵盖 QA 票、监督官票与三轮熔断告警展示",
      dateKey: "2026-12-25",
      priority: "p0",
      source: "manual",
    });
    return t.id;
  });
  const [mode, setMode] = useState<"PASS" | "STALE" | "CIRCUIT_BROKEN">("PASS");
  const [refreshClicks, setRefreshClicks] = useState(0);

  const task: TaskCard | null = useMemo(() => tasks.find((t) => t.id === activeId) ?? null, [tasks, activeId]);
  const draft = useMemo(() => (task ? createDetailDraft(task) : null), [task]);
  const traceUi = useMemo(() => (task ? deriveTaskTraceSyncState({ task, isDemo: false }) : null), [task]);

  (window as unknown as Record<string, unknown>).__GOV_HARNESS__ = {
    setMode: (next: "PASS" | "STALE" | "CIRCUIT_BROKEN") => setMode(next),
    getRefreshClicks: () => refreshClicks,
  };

  return (
    <ToastProvider>
      <div className="tb-root" style={{ minHeight: "100vh", background: "var(--bg)" }}>
        <TaskDetailDrawer
          task={task}
          todayKey="2026-12-25"
          draft={draft}
          isDemo={false}
          syncBusy={false}
          traceUi={traceUi}
          onlineAgents={[]}
          devicesMap={{}}
          dispatchAgentKey=""
          dispatchBusy={false}
          scheduleBlock={null}
          governanceSummary={SUMMARIES[mode]}
          onRefreshGovernance={() => setRefreshClicks((c) => c + 1)}
          onClose={() => {}}
          onUpdateTask={() => {}}
          onReschedule={() => {}}
          onFieldChange={() => {}}
          onAdoptRemoteField={() => {}}
          onSaveEdits={() => true}
          onDiscardDraft={() => {}}
          onDeleteTask={() => {}}
          onOpenAgentSession={() => {}}
          onDispatchAgentChange={() => {}}
          onDispatchHrp={() => {}}
          onResolveConflict={() => {}}
          onManualSync={() => {}}
        />
      </div>
    </ToastProvider>
  );
}

createRoot(document.getElementById("root")!).render(<HarnessApp />);
`;

function createHarnessPlugin(): Plugin {
  return {
    name: "p0-governance-badge-harness",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if ((req.url ?? "").split("?")[0] === HARNESS_HTML_PATH) {
          server
            .transformIndexHtml(HARNESS_HTML_PATH, HARNESS_HTML)
            .then((html) => {
              res.statusCode = 200;
              res.setHeader("Content-Type", "text/html; charset=utf-8");
              res.end(html);
            })
            .catch(next);
          return;
        }
        next();
      });
    },
    resolveId(id) {
      if (id === HARNESS_ENTRY_URL || id === HARNESS_VIRTUAL_FILE) return HARNESS_VIRTUAL_FILE;
      return null;
    },
    load(id) {
      if (id === HARNESS_VIRTUAL_FILE) return HARNESS_TSX;
      return null;
    },
  };
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") { srv.close(() => reject(new Error("no port"))); return; }
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
  });
}

function findHeadlessChromeBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable");
  const home = os.homedir();
  for (const root of [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(home, "Library/Caches/ms-playwright"), path.join(home, ".cache/ms-playwright")].filter((p): p is string => Boolean(p))) {
    if (!fs.existsSync(root)) continue;
    for (const entry of fs.readdirSync(root)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(
          path.join(root, entry, "chrome-headless-shell-mac-arm64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-mac-x64/chrome-headless-shell"),
          path.join(root, entry, "chrome-headless-shell-linux64/chrome-headless-shell"),
        );
      } else if (entry.startsWith("chromium-")) {
        candidates.push(
          path.join(root, entry, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
          path.join(root, entry, "chrome-mac/Chromium.app/Contents/MacOS/Chromium"),
          path.join(root, entry, "chrome-linux/chrome"),
        );
      }
    }
  }
  candidates.push("/Applications/Chromium.app/Contents/MacOS/Chromium", "/usr/bin/chromium", "/usr/bin/chromium-browser");
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

class HeadlessCdpSession {
  private proc: ChildProcess;
  private ws: WebSocket;
  private userDataDir: string;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly pageErrors: string[] = [];
  readonly consoleErrors: string[] = [];

  private constructor(proc: ChildProcess, ws: WebSocket, userDataDir: string) {
    this.proc = proc;
    this.ws = ws;
    this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) {
          this.pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(msg.error.message || "CDP error"));
          else slot.resolve(msg.result);
        }
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
        this.pageErrors.push(details?.exception?.description || details?.text || "Uncaught page exception");
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const args = Array.isArray(msg.params.args) ? (msg.params.args as Array<{ value?: unknown; description?: string }>).map((a) => String(a.value ?? a.description ?? "")).join(" ") : "console.error";
        this.consoleErrors.push(args);
      }
    });
  }

  static async launch(bin: string): Promise<HeadlessCdpSession> {
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-gov-badge-cdp-"));
    const isHeadlessShell = path.basename(bin).includes("headless-shell");
    const proc = spawn(
      bin,
      [
        isHeadlessShell ? "--headless" : "--headless=new",
        "--disable-gpu", "--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
        "--mute-audio", "--disable-background-networking", "--disable-component-update", "--disable-sync",
        "--disable-extensions", "--remote-debugging-port=0", `--user-data-dir=${userDataDir}`, "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let settled = false;
        let stderr = "";
        const finish = (err: Error | null, value?: number) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearInterval(poll);
          if (err) reject(err); else resolve(value!);
        };
        const timer = setTimeout(() => finish(new Error(`Chrome DevTools timeout: ${stderr.slice(0, 300)}`)), CHROME_BOOT_TIMEOUT_MS);
        const poll = setInterval(() => {
          const f = path.join(userDataDir, "DevToolsActivePort");
          if (!fs.existsSync(f)) return;
          const p = Number(fs.readFileSync(f, "utf8").split(/\r?\n/)[0]?.trim());
          if (Number.isInteger(p) && p > 0) finish(null, p);
        }, CDP_POLL_INTERVAL_MS);
        proc.stderr?.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
          const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
          if (m?.[1]) finish(null, Number(m[1]));
        });
        proc.on("error", (e) => finish(e));
        proc.on("exit", (c) => finish(new Error(`Chrome exited (${c})`)));
      });

      let pageWs: string | undefined;
      const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(CDP_STEP_TIMEOUT_MS) })).json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          pageWs = (list.find((t) => t.type === "page" && t.webSocketDebuggerUrl) ?? list[0])?.webSocketDebuggerUrl;
          if (pageWs) break;
        } catch { /* retry */ }
        await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
      }
      assert.ok(pageWs, "no CDP page target");
      const ws = new WebSocket(pageWs);
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("CDP WS timeout")), CDP_STEP_TIMEOUT_MS);
        ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
        ws.addEventListener("error", () => { clearTimeout(t); reject(new Error("CDP WS error")); }, { once: true });
      });
      const session = new HeadlessCdpSession(proc, ws, userDataDir);
      await session.send("Page.enable");
      await session.send("Runtime.enable");
      await session.send("Emulation.setFocusEmulationEnabled", { enabled: true });
      return session;
    } catch (err) {
      try { proc.kill("SIGKILL"); } catch { /* ignore */ }
      try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
      throw err;
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, CDP_STEP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T>(expr: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression: `(${expr})`, returnByValue: true, awaitPromise: true })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || "Runtime.evaluate exception");
    return res.result?.value as T;
  }

  async waitFor(expr: string, label: string): Promise<void> {
    const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (await this.evalJson<boolean>(`Boolean(${expr})`)) return;
      await new Promise((r) => setTimeout(r, CDP_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out waiting for ${label} (pageErrors=${JSON.stringify(this.pageErrors)}, consoleErrors=${JSON.stringify(this.consoleErrors)})`);
  }

  async close(): Promise<void> {
    try { this.ws.close(); } catch { /* ignore */ }
    try {
      this.proc.stderr?.removeAllListeners();
      this.proc.stderr?.destroy();
      this.proc.stdout?.removeAllListeners();
      this.proc.stdout?.destroy();
    } catch { /* ignore */ }
    const waitExit = () =>
      new Promise<void>((resolve) => {
        if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
        const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS);
        t.unref?.();
        this.proc.once("exit", () => { clearTimeout(t); resolve(); });
      });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await waitExit();
    if (this.proc.exitCode === null) {
      try { this.proc.kill("SIGKILL"); } catch { /* ignore */ }
      await waitExit();
    }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
  }
}

describe("P0 Track 9 Desktop UI: Real <TaskDetailDrawer /> + <GovernanceAuditBadge /> Light/Dark & Wide/Narrow Browser Acceptance", () => {
  test("renders PASS, STALE, and CIRCUIT_BROKEN states with zero clipping, zero occlusion (elementFromPoint), working clicks, and 0 console/page errors", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary must be available for real-browser acceptance");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-gov-badge-vite-"));
    const port = await getFreePort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      server: { host: "127.0.0.1", port, strictPort: true },
      logLevel: "silent",
      plugins: [createHarnessPlugin()],
    });
    await vite.listen();
    const cdp = await HeadlessCdpSession.launch(chromeBin);
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${HARNESS_HTML_PATH}` });
      await cdp.waitFor('document.querySelector(\'[data-testid="governance-audit-badge"]\')', "GovernanceAuditBadge mount");

      // 1. PASS state + real click interactions (expand -> collapse + refresh)
      const passState = await cdp.evalJson<{ state: string; overall: string; qa: string; leader: string; detailsBefore: boolean }>(`(() => {
        const badge = document.querySelector('[data-testid="governance-audit-badge"]');
        return {
          state: badge.getAttribute('data-governance-state'),
          overall: document.querySelector('[data-testid="governance-overall-badge"]').textContent.trim(),
          qa: document.querySelector('[data-testid="governance-qa-chip"]').textContent.trim(),
          leader: document.querySelector('[data-testid="governance-leader-chip"]').textContent.trim(),
          detailsBefore: Boolean(document.querySelector('[data-testid="governance-details-panel"]')),
        };
      })()`);
      assert.equal(passState.state, "PASS");
      assert.equal(passState.overall, "双票放行");
      assert.match(passState.qa, /已通过/);
      assert.match(passState.leader, /已通过/);
      assert.equal(passState.detailsBefore, false);

      // Click toggle -> expand -> verify hashes -> click toggle again -> collapse (bidirectional).
      await cdp.evalJson(`document.querySelector('[data-testid="governance-details-toggle"]').click()`);
      await cdp.waitFor('document.querySelector(\'[data-testid="governance-details-panel"]\')', "details panel expand");
      const expandedText = await cdp.evalJson<string>(`document.querySelector('[data-testid="governance-details-panel"]').textContent`);
      assert.match(expandedText, /abcdef1234/);
      assert.match(expandedText, /四项合入门禁全部通过/);

      await cdp.evalJson(`document.querySelector('[data-testid="governance-refresh-btn"]').click()`);
      const clicks = await cdp.evalJson<number>(`window.__GOV_HARNESS__.getRefreshClicks()`);
      assert.equal(clicks, 1);

      await cdp.evalJson(`document.querySelector('[data-testid="governance-details-toggle"]').click()`);
      await cdp.waitFor('!document.querySelector(\'[data-testid="governance-details-panel"]\')', "details panel collapse");

      // 2. Check all 3 modes across Light + Dark themes and Wide (1280x800) + Narrow (640x760) viewports.
      const combos: Array<{ theme: "light" | "dark"; width: number; height: number; mode: "PASS" | "STALE" | "CIRCUIT_BROKEN" }> = [
        { theme: "light", width: 1280, height: 800, mode: "PASS" },
        { theme: "dark", width: 1280, height: 800, mode: "STALE" },
        { theme: "light", width: 640, height: 760, mode: "CIRCUIT_BROKEN" },
        { theme: "dark", width: 640, height: 760, mode: "CIRCUIT_BROKEN" },
      ];

      for (const c of combos) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: c.width, height: c.height, deviceScaleFactor: 2, mobile: false });
        await cdp.evalJson(`(() => { document.documentElement.setAttribute('data-theme', '${c.theme}'); window.__GOV_HARNESS__.setMode('${c.mode}'); })()`);
        await cdp.waitFor(`document.querySelector('[data-testid="governance-audit-badge"]').getAttribute('data-governance-state') === '${c.mode}'`, `mode ${c.mode}`);
        await cdp.evalJson(`document.querySelector('[data-testid="governance-audit-badge"]').scrollIntoView({ block: 'center', inline: 'nearest' })`);

        const check = await cdp.evalJson<{
          state: string;
          clipped: boolean;
          overflowX: boolean;
          toggleHitOk: boolean;
          refreshHitOk: boolean;
          hasCircuitAlert: boolean;
          hasAuditWarn: boolean;
          bgColor: string;
          textColor: string;
        }>(`(() => {
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const badge = document.querySelector('[data-testid="governance-audit-badge"]');
          const br = badge.getBoundingClientRect();
          const clipped = br.left < -0.5 || br.right > vw + 0.5 || br.top < -0.5 || br.bottom > vh + 0.5;
          const overflowX = badge.scrollWidth > badge.clientWidth + 1;
          const checkHit = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return Boolean(hit && (hit === el || el.contains(hit)));
          };
          const cs = getComputedStyle(badge);
          return {
            state: badge.getAttribute('data-governance-state'),
            clipped,
            overflowX,
            toggleHitOk: checkHit('[data-testid="governance-details-toggle"]'),
            refreshHitOk: checkHit('[data-testid="governance-refresh-btn"]'),
            hasCircuitAlert: Boolean(document.querySelector('[data-testid="governance-circuit-alert"]')),
            hasAuditWarn: Boolean(document.querySelector('[data-testid="governance-audit-warn"]')),
            bgColor: cs.backgroundColor,
            textColor: cs.color,
          };
        })()`);

        assert.equal(check.state, c.mode);
        assert.equal(check.clipped, false, `Badge clipped in ${c.theme} ${c.width}x${c.height} ${c.mode}`);
        assert.equal(check.overflowX, false, `Badge horizontal overflow in ${c.theme} ${c.width}x${c.height} ${c.mode}`);
        assert.equal(check.toggleHitOk, true, `Details toggle occluded in ${c.theme} ${c.width}x${c.height} ${c.mode}`);
        assert.equal(check.refreshHitOk, true, `Refresh button occluded in ${c.theme} ${c.width}x${c.height} ${c.mode}`);
        assert.notEqual(check.bgColor, check.textColor, "Foreground and background colors must contrast");
        if (c.mode === "STALE") assert.equal(check.hasAuditWarn, true);
        if (c.mode === "CIRCUIT_BROKEN") assert.equal(check.hasCircuitAlert, true);
      }

      assert.deepEqual(cdp.pageErrors, [], `Uncaught page errors: ${cdp.pageErrors.join("; ")}`);
      assert.deepEqual(cdp.consoleErrors, [], `Console errors: ${cdp.consoleErrors.join("; ")}`);
    } finally {
      await cdp.close();
      await vite.close();
      try { fs.rmSync(cacheDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});
