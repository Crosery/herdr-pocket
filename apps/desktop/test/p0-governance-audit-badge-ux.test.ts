/**
 * Permanent P0 Real Vite + Real Headless Chrome Acceptance Suite (Track 9 · Round-2):
 * Mounts the REAL `<TaskDetailDrawer />` + `<GovernanceAuditBadge />` with real Desktop
 * stylesheets (`tokens.css`, `app.css`, `task-board.css`) in Headless Chrome across:
 * 1. `null` summary (personal/manual task): ZERO badge DOM footprint & zero layout clutter
 * 2. Live `PASS`, `STALE` (代码已变更 · 需重审), `FAILED` (验票未通过), and `CIRCUIT_BROKEN` states
 * 3. Zero raw English jargon tokens in visible UI (`STALE`/`CIRCUIT_BROKEN`/`INCONCLUSIVE`/`dirtyTreeHash`/`max_review_rounds`/`exit_code=0`)
 * 4. Light + Dark themes across wide (`1280x800`) AND narrow (`400x820`) viewports with details expanded:
 *    zero viewport clipping, zero horizontal overflow, zero `elementFromPoint` occlusion, 0 console/page errors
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

type Mode = "NULL" | "PASS" | "STALE" | "FAILED" | "CIRCUIT_BROKEN";

const SUMMARIES: Record<Exclude<Mode, "NULL">, GovernanceItemSummary> = {
  PASS: {
    itemId: "TICK-B17-GOV",
    qaStatus: "PASS", qaFreshness: "FRESH",
    strictLeaderStatus: "PASS", strictLeaderFreshness: "FRESH",
    mergeAllowed: true, roundNumber: 1, maxReviewRounds: 3,
    triggerPremiseAttack: false, circuitBroken: false,
    violationCount: 0, unverifiedTailEdit: false, unreportedCommandFailures: 0,
    committedPatchId: "abcdef1234567890abcdef1234567890abcdef12",
    dirtyTreeHash: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    blockingReasons: [], updatedAt: NOW_TS,
  },
  STALE: {
    itemId: "TICK-B17-GOV",
    qaStatus: "PASS", qaFreshness: "STALE",
    strictLeaderStatus: "PASS", strictLeaderFreshness: "STALE",
    mergeAllowed: false, roundNumber: 2, maxReviewRounds: 3,
    triggerPremiseAttack: true, circuitBroken: false,
    violationCount: 1, unverifiedTailEdit: true, unreportedCommandFailures: 0,
    committedPatchId: "abcdef1234567890abcdef1234567890abcdef12",
    dirtyTreeHash: "9999999999abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    blockingReasons: ["代码已变更，质检验收验票已失效，需重新核验", "最后一次改码后尚未重跑真实验证"],
    updatedAt: NOW_TS,
  },
  FAILED: {
    itemId: "TICK-B17-GOV",
    qaStatus: "FAIL", qaFreshness: "FRESH",
    strictLeaderStatus: "PASS", strictLeaderFreshness: "FRESH",
    mergeAllowed: false, roundNumber: 1, maxReviewRounds: 3,
    triggerPremiseAttack: false, circuitBroken: false,
    violationCount: 0, unverifiedTailEdit: false, unreportedCommandFailures: 1,
    committedPatchId: "abcdef1234567890abcdef1234567890abcdef12",
    dirtyTreeHash: "7777777777abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
    blockingReasons: ["质检验收验票未通过（未通过）"],
    updatedAt: NOW_TS,
  },
  CIRCUIT_BROKEN: {
    itemId: "TICK-B17-GOV",
    qaStatus: "FAIL", qaFreshness: "FRESH",
    strictLeaderStatus: "INCONCLUSIVE", strictLeaderFreshness: "FRESH",
    mergeAllowed: false, roundNumber: 3, maxReviewRounds: 3,
    triggerPremiseAttack: true, circuitBroken: true, circuitBreakReason: "max_review_rounds",
    violationCount: 2, unverifiedTailEdit: false, unreportedCommandFailures: 1,
    committedPatchId: "deadbeef1234567890abcdef1234567890abcdef",
    dirtyTreeHash: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
    blockingReasons: ["已达三轮评审上限，已触发熔断锁，需人工拍板"],
    updatedAt: NOW_TS,
  },
};

function HarnessApp() {
  const tasks = taskBoardStore.use((s) => s.tasks);
  const [activeId] = useState<string>(() => {
    const t = createTaskCard({
      title: "跨引擎不可篡改证据账本与合入锁",
      goal: "双指纹双票门禁全绿后方可合入",
      notes: "涵盖质检验收、监督复核与三轮熔断告警展示",
      dateKey: "2026-12-25", priority: "p0", source: "manual",
    });
    return t.id;
  });
  const [mode, setMode] = useState<Mode>("NULL");
  const [refreshClicks, setRefreshClicks] = useState(0);

  const task: TaskCard | null = useMemo(() => tasks.find((t) => t.id === activeId) ?? null, [tasks, activeId]);
  const draft = useMemo(() => (task ? createDetailDraft(task) : null), [task]);
  const traceUi = useMemo(() => (task ? deriveTaskTraceSyncState({ task, isDemo: false }) : null), [task]);

  (window as unknown as Record<string, unknown>).__GOV_HARNESS__ = {
    setMode: (next: Mode) => setMode(next),
    getRefreshClicks: () => refreshClicks,
  };

  return (
    <ToastProvider>
      <div className="tb-root" style={{ minHeight: "100vh", background: "var(--bg)" }}>
        <TaskDetailDrawer
          task={task} todayKey="2026-12-25" draft={draft} isDemo={false} syncBusy={false} traceUi={traceUi}
          onlineAgents={[]} devicesMap={{}} dispatchAgentKey="" dispatchBusy={false} scheduleBlock={null}
          governanceSummary={mode === "NULL" ? null : SUMMARIES[mode]}
          onRefreshGovernance={() => setRefreshClicks((c) => c + 1)}
          onClose={() => {}} onUpdateTask={() => {}} onReschedule={() => {}} onFieldChange={() => {}}
          onAdoptRemoteField={() => {}} onSaveEdits={() => true} onDiscardDraft={() => {}}
          onDeleteTask={() => {}} onOpenAgentSession={() => {}} onDispatchAgentChange={() => {}}
          onDispatchHrp={() => {}} onResolveConflict={() => {}} onManualSync={() => {}}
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
          server.transformIndexHtml(HARNESS_HTML_PATH, HARNESS_HTML).then((html) => {
            res.statusCode = 200;
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(html);
          }).catch(next);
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
    this.proc = proc; this.ws = ws; this.userDataDir = userDataDir;
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const slot = this.pending.get(msg.id);
        if (slot) { this.pending.delete(msg.id); if (msg.error) slot.reject(new Error(msg.error.message || "CDP error")); else slot.resolve(msg.result); }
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
          settled = true; clearTimeout(timer); clearInterval(poll);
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
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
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
    try { this.proc.stderr?.removeAllListeners(); this.proc.stderr?.destroy(); this.proc.stdout?.removeAllListeners(); this.proc.stdout?.destroy(); } catch { /* ignore */ }
    const waitExit = () => new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null || this.proc.killed) { resolve(); return; }
      const t = setTimeout(resolve, CHROME_CLOSE_GRACE_MS); t.unref?.();
      this.proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    try { this.proc.kill("SIGTERM"); } catch { /* ignore */ }
    await waitExit();
    if (this.proc.exitCode === null) { try { this.proc.kill("SIGKILL"); } catch { /* ignore */ } await waitExit(); }
    try { this.proc.unref?.(); } catch { /* ignore */ }
    try { fs.rmSync(this.userDataDir, { recursive: true, force: true, maxRetries: RM_MAX_RETRIES, retryDelay: RM_RETRY_DELAY_MS }); } catch { /* ignore */ }
  }
}

describe("P0 Track 9 Desktop UI: Real <TaskDetailDrawer /> + <GovernanceAuditBadge /> Null-Empty, Plain Chinese, Light/Dark & 400x820 Narrow Drawer Acceptance", () => {
  test("hides cleanly on null summary, distinguishes PASS/STALE/FAILED/CIRCUIT_BROKEN with 0 English jargon, and passes Light/Dark 1280x800 & 400x820 expanded zero-clip/zero-occlusion checks", async () => {
    const chromeBin = findHeadlessChromeBinary();
    assert.ok(chromeBin, "Headless Chrome/Chromium binary must be available");

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-gov-badge-vite-"));
    const port = await getFreePort();
    const vite: ViteDevServer = await createViteServer({
      root: DESKTOP_ROOT, cacheDir, server: { host: "127.0.0.1", port, strictPort: true }, logLevel: "silent", plugins: [createHarnessPlugin()],
    });
    await vite.listen();
    const cdp = await HeadlessCdpSession.launch(chromeBin);
    try {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${HARNESS_HTML_PATH}` });
      await cdp.waitFor('document.querySelector(\'[data-testid="task-detail-drawer"]\')', "TaskDetailDrawer mount");

      // 1. Personal/manual task (`null` summary): ZERO governance badge footprint in DOM!
      const nullBadgeCount = await cdp.evalJson<number>(`document.querySelectorAll('[data-testid="governance-audit-badge"]').length`);
      assert.equal(nullBadgeCount, 0, "null governanceSummary MUST render 0 DOM elements");

      // 2. Switch to PASS -> verify labels, clicks, expand/collapse & refresh counter.
      await cdp.evalJson(`window.__GOV_HARNESS__.setMode('PASS')`);
      await cdp.waitFor('document.querySelector(\'[data-testid="governance-audit-badge"]\')', "PASS badge mount");
      const passLabels = await cdp.evalJson<{ overall: string; qa: string; leader: string }>(`(() => ({
        overall: document.querySelector('[data-testid="governance-overall-badge"]').textContent.trim(),
        qa: document.querySelector('[data-testid="governance-qa-chip"]').textContent.trim(),
        leader: document.querySelector('[data-testid="governance-leader-chip"]').textContent.trim(),
      }))()`);
      assert.equal(passLabels.overall, "双票放行");
      assert.match(passLabels.qa, /质检验收：已通过/);
      assert.match(passLabels.leader, /监督复核：已通过/);

      await cdp.evalJson(`document.querySelector('[data-testid="governance-refresh-btn"]').click()`);
      assert.equal(await cdp.evalJson<number>(`window.__GOV_HARNESS__.getRefreshClicks()`), 1);

      // 3. Distinguish FAILED ("验票未通过") vs STALE ("代码已变更 · 需重审") cleanly.
      await cdp.evalJson(`window.__GOV_HARNESS__.setMode('FAILED')`);
      await cdp.waitFor(`document.querySelector('[data-testid="governance-audit-badge"]').getAttribute('data-governance-state') === 'FAILED'`, "FAILED state");
      assert.equal(await cdp.evalJson<string>(`document.querySelector('[data-testid="governance-overall-badge"]').textContent.trim()`), "验票未通过");

      await cdp.evalJson(`window.__GOV_HARNESS__.setMode('STALE')`);
      await cdp.waitFor(`document.querySelector('[data-testid="governance-audit-badge"]').getAttribute('data-governance-state') === 'STALE'`, "STALE state");
      assert.equal(await cdp.evalJson<string>(`document.querySelector('[data-testid="governance-overall-badge"]').textContent.trim()`), "代码已变更 · 需重审");

      // Expand details panel and verify across Light + Dark and Wide (1280x800) + Narrow (400x820)!
      await cdp.evalJson(`document.querySelector('[data-testid="governance-details-toggle"]').click()`);
      await cdp.waitFor('document.querySelector(\'[data-testid="governance-details-panel"]\')', "details panel expanded");

      const combos: Array<{ theme: "light" | "dark"; width: number; height: number; mode: "PASS" | "STALE" | "CIRCUIT_BROKEN" }> = [
        { theme: "light", width: 1280, height: 800, mode: "PASS" },
        { theme: "dark", width: 1280, height: 800, mode: "STALE" },
        { theme: "light", width: 400, height: 820, mode: "CIRCUIT_BROKEN" },
        { theme: "dark", width: 400, height: 820, mode: "CIRCUIT_BROKEN" },
      ];

      for (const c of combos) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: c.width, height: c.height, deviceScaleFactor: 2, mobile: false });
        await cdp.evalJson(`(() => { document.documentElement.setAttribute('data-theme', '${c.theme}'); window.__GOV_HARNESS__.setMode('${c.mode}'); })()`);
        await cdp.waitFor(`document.querySelector('[data-testid="governance-audit-badge"]').getAttribute('data-governance-state') === '${c.mode}'`, `mode ${c.mode}`);
        await cdp.evalJson(`document.querySelector('[data-testid="governance-audit-badge"]').scrollIntoView({ block: 'center', inline: 'nearest' })`);

        const check = await cdp.evalJson<{
          clipped: boolean;
          overflowX: boolean;
          toggleHitOk: boolean;
          refreshHitOk: boolean;
          detailsVisible: boolean;
          badgeText: string;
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
            clipped, overflowX,
            toggleHitOk: checkHit('[data-testid="governance-details-toggle"]'),
            refreshHitOk: checkHit('[data-testid="governance-refresh-btn"]'),
            detailsVisible: Boolean(document.querySelector('[data-testid="governance-details-panel"]')),
            badgeText: badge.textContent || '',
            bgColor: cs.backgroundColor, textColor: cs.color,
          };
        })()`);

        assert.equal(check.clipped, false, `Badge clipped in ${c.theme} ${c.width}x${c.height} ${c.mode}`);
        assert.equal(check.overflowX, false, `Badge horizontal overflow in ${c.theme} ${c.width}x${c.height} ${c.mode}`);
        assert.equal(check.toggleHitOk, true, `Toggle occluded in ${c.theme} ${c.width}x${c.height} ${c.mode}`);
        assert.equal(check.refreshHitOk, true, `Refresh occluded in ${c.theme} ${c.width}x${c.height} ${c.mode}`);
        assert.equal(check.detailsVisible, true, `Expanded details panel must remain visible in ${c.width}x${c.height}`);
        assert.notEqual(check.bgColor, check.textColor);
        // Zero raw English jargon tokens visible anywhere inside the governance badge!
        assert.doesNotMatch(
          check.badgeText,
          /\b(?:STALE|CIRCUIT_BROKEN|INCONCLUSIVE|dirtyTreeHash|max_review_rounds|exit_code=0|QA)\b/,
          `Found English jargon in visible copy (${c.mode}): ${check.badgeText}`,
        );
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
