/**
 * P0 Regression Suite (T-34): Live Local Calendar Rollover across Midnight & New Year
 *
 * Covers:
 * 1. Pure state-machine & timing invariants in `src/lib/liveCalendarDate.ts` (zero UTC drift,
 *    midnight timer calculation, 12/30->12/31, 12/31->01/01 New Year, deliberate non-today date
 *    preservation, explicit 「今天」 jump, and pre-submit live calibration).
 * 2. Real Vite + Headless Chrome virtual-clock E2E tests against `<TaskBoardView />` (zero system
 *    clock mutation): 12/30->12/31 rollover, 12/31->01/01 New Year rollover, unsent draft
 *    preservation across wake, deliberate past-date non-hijack, and pre-submit calibration without
 *    prior wake events.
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
import {
  MIDNIGHT_ROLLOVER_CUSHION_MS,
  createInitialCalendarDayFocusState,
  formatLocalDateKey,
  jumpCalendarFocusToToday,
  msUntilNextLocalMidnight,
  parseLocalDateKey,
  reconcileCalendarDayRollover,
  resolveCreateModalSubmitDateKey,
  resolveFocusTodayTargetDateKey,
  resolveQuickAddTargetDateKey,
  selectCalendarDay,
  stepCalendarCursorMonth,
} from "../src/lib/liveCalendarDate.ts";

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

describe("T-34 pure liveCalendarDate state machine & timing invariants", () => {
  test("1. local formatting/parsing & next-midnight timer honor local wall clock across year boundaries", () => {
    const dec30Late = new Date(2026, 11, 30, 23, 59, 53, 0);
    assert.equal(formatLocalDateKey(dec30Late), "2026-12-30");
    assert.equal(msUntilNextLocalMidnight(dec30Late), 7_000 + MIDNIGHT_ROLLOVER_CUSHION_MS);

    const dec31Late = new Date(2026, 11, 31, 23, 59, 59, 500);
    assert.equal(formatLocalDateKey(dec31Late), "2026-12-31");
    assert.equal(msUntilNextLocalMidnight(dec31Late), 500 + MIDNIGHT_ROLLOVER_CUSHION_MS);

    const jan1Early = new Date(2027, 0, 1, 0, 0, 9, 0);
    assert.equal(formatLocalDateKey(jan1Early), "2027-01-01");
    const parsedJan1 = parseLocalDateKey("2027-01-01");
    assert.equal(parsedJan1.getFullYear(), 2027);
    assert.equal(parsedJan1.getMonth(), 0);
    assert.equal(parsedJan1.getDate(), 1);
    assert.equal(parsedJan1.getHours(), 0);
  });

  test("2. followToday auto-advances across 12/30->12/31 and 12/31->01/01 New Year without hijacking deliberate past/future picks", () => {
    // Same-month rollover: 2026-12-30 -> 2026-12-31
    const sDec30 = createInitialCalendarDayFocusState(new Date(2026, 11, 30, 23, 59, 53));
    assert.equal(sDec30.todayKey, "2026-12-30");
    assert.equal(sDec30.selectedDateKey, "2026-12-30");
    assert.equal(sDec30.followToday, true);

    const sameRef = reconcileCalendarDayRollover(sDec30, "2026-12-30");
    assert.equal(sameRef, sDec30, "unchanged date must keep exact object identity");

    const sDec31 = reconcileCalendarDayRollover(sDec30, "2026-12-31");
    assert.equal(sDec31.todayKey, "2026-12-31");
    assert.equal(sDec31.selectedDateKey, "2026-12-31");
    assert.equal(sDec31.cursorYear, 2026);
    assert.equal(sDec31.cursorMonth0, 11);
    assert.equal(sDec31.followToday, true);

    // New Year rollover: 2026-12-31 -> 2027-01-01 advances year + month0 cleanly
    const sJan1 = reconcileCalendarDayRollover(sDec31, "2027-01-01");
    assert.equal(sJan1.todayKey, "2027-01-01");
    assert.equal(sJan1.selectedDateKey, "2027-01-01");
    assert.equal(sJan1.cursorYear, 2027);
    assert.equal(sJan1.cursorMonth0, 0);
    assert.equal(sJan1.followToday, true);

    // Deliberate historical selection MUST NOT be hijacked on rollover
    const pickedPast = selectCalendarDay(sDec30, "2026-12-15");
    assert.equal(pickedPast.followToday, false);
    const pastAfterMidnight = reconcileCalendarDayRollover(pickedPast, "2026-12-31");
    assert.equal(pastAfterMidnight.todayKey, "2026-12-31");
    assert.equal(pastAfterMidnight.selectedDateKey, "2026-12-15");
    assert.equal(pastAfterMidnight.followToday, false);

    // Deliberate future selection across another month MUST NOT be hijacked either
    const stepped = stepCalendarCursorMonth(sDec31, 1);
    const pickedFuture = selectCalendarDay(stepped, "2027-01-20");
    assert.equal(pickedFuture.followToday, false);
    const futureAfterNewYear = reconcileCalendarDayRollover(pickedFuture, "2027-01-01");
    assert.equal(futureAfterNewYear.todayKey, "2027-01-01");
    assert.equal(futureAfterNewYear.selectedDateKey, "2027-01-20");
    assert.equal(futureAfterNewYear.cursorYear, 2027);
    assert.equal(futureAfterNewYear.cursorMonth0, 0);

    // Explicit 「今天」 jump calibrates live local date first and restores followToday
    const jumped = jumpCalendarFocusToToday(pastAfterMidnight, new Date(2027, 0, 1, 0, 0, 9));
    assert.equal(jumped.todayKey, "2027-01-01");
    assert.equal(jumped.selectedDateKey, "2027-01-01");
    assert.equal(jumped.cursorYear, 2027);
    assert.equal(jumped.cursorMonth0, 0);
    assert.equal(jumped.followToday, true);
  });

  test("3. pre-submit calibration prevents stale yesterday writes even before timers/events fire", () => {
    const staleDec31 = createInitialCalendarDayFocusState(new Date(2026, 11, 31, 23, 59, 53));
    const jan1Morning = new Date(2027, 0, 1, 0, 0, 9);

    // Sidebar quick-add while following today -> writes 2027-01-01
    const quickToday = resolveQuickAddTargetDateKey({ sideTab: "day", state: staleDec31, now: jan1Morning });
    assert.equal(quickToday.dateKey, "2027-01-01");
    assert.equal(quickToday.nextState.selectedDateKey, "2027-01-01");
    assert.equal(quickToday.nextState.cursorYear, 2027);
    assert.equal(quickToday.nextState.cursorMonth0, 0);

    // Sidebar quick-add in backlog tab -> stays backlog while calibrating todayKey
    const quickBacklog = resolveQuickAddTargetDateKey({ sideTab: "backlog", state: staleDec31, now: jan1Morning });
    assert.equal(quickBacklog.dateKey, "backlog");
    assert.equal(quickBacklog.nextState.todayKey, "2027-01-01");

    // Sidebar quick-add while user deliberately selected past date -> keeps past date
    const pickedPast = selectCalendarDay(staleDec31, "2026-12-10");
    const quickPast = resolveQuickAddTargetDateKey({ sideTab: "day", state: pickedPast, now: jan1Morning });
    assert.equal(quickPast.dateKey, "2026-12-10");
    assert.equal(quickPast.nextState.todayKey, "2027-01-01");

    // Focus Today quick-add -> ALWAYS writes live new today even if user previously browsed another date
    const focusToday = resolveFocusTodayTargetDateKey(pickedPast, jan1Morning);
    assert.equal(focusToday.dateKey, "2027-01-01");
    assert.equal(focusToday.nextState.todayKey, "2027-01-01");
    assert.equal(focusToday.nextState.selectedDateKey, "2026-12-10");

    // Create modal opened for today and left open across midnight -> calibrates to new today
    const modalToday = resolveCreateModalSubmitDateKey({
      draftDateKey: "2026-12-31",
      modalFollowsToday: true,
      state: staleDec31,
      now: jan1Morning,
    });
    assert.equal(modalToday.dateKey, "2027-01-01");

    // Create modal with explicit user-picked date -> preserves chosen date
    const modalExplicit = resolveCreateModalSubmitDateKey({
      draftDateKey: "2027-02-14",
      modalFollowsToday: false,
      state: staleDec31,
      now: jan1Morning,
    });
    assert.equal(modalExplicit.dateKey, "2027-02-14");
  });
});

describe("T-34 Real Headless Chrome virtual-clock E2E on <TaskBoardView />", () => {
  test("verifies 12/30->12/31 rollover, 12/31->01/01 New Year rollover, draft preservation, past-date non-hijack, and pre-submit calibration", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not found on this machine");
      return;
    }

    const ENTRY_URL = "/__t077_taskboard_rollover.html";
    const MODULE_URL = "/__t077_taskboard_rollover.tsx";

    // Page-only virtual Date shim (never touches OS system clock; preserves real timers for React/Vite).
    const virtualClockBootScript = `
      (() => {
        const RealDate = window.Date;
        let virtualNow = new RealDate(2026, 11, 30, 23, 59, 53, 0).getTime();
        class VirtualDate extends RealDate {
          constructor(...args) {
            if (args.length === 0) super(virtualNow);
            else super(...args);
          }
          static now() { return virtualNow; }
        }
        window.Date = VirtualDate;
        window.__setVirtualLocalTime = (y, month1, d, hh, mm, ss) => {
          virtualNow = new RealDate(y, month1 - 1, d, hh, mm, ss, 0).getTime();
          return new RealDate(virtualNow).toString();
        };
      })();
    `;

    const entryHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>TaskBoard Midnight & New Year Rollover E2E</title>
  <script>${virtualClockBootScript}</script>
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
import "/src/styles/task-board.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { TaskBoardView } from "/src/views/TaskBoardView.tsx";
import { useLiveCalendarDayFocus } from "/src/lib/liveCalendarDate.ts";
import { DEMO_URL } from "/src/lib/mock.ts";
import { updateSettings } from "/src/lib/store.ts";
import { deleteTaskCard, taskBoardStore } from "/src/lib/taskBoardStore.ts";

localStorage.clear();
localStorage.setItem("herdr-pocket-task-view-mode-v1", "month");
updateSettings({ server: DEMO_URL, onboarding: "later", theme: "light" });

let latestHookHandle: ReturnType<typeof useLiveCalendarDayFocus> | null = null;
function HookProbe() {
  latestHookHandle = useLiveCalendarDayFocus();
  return null;
}

let root = createRoot(document.getElementById("root")!);
const mount = () => {
  for (const t of taskBoardStore.get().tasks.slice()) deleteTaskCard(t.id);
  root.render(createElement(ToastProvider, null, createElement(HookProbe), createElement(TaskBoardView)));
};
mount();

Object.assign(window, {
  __remountAt: (y: number, month1: number, d: number, hh: number, mm: number, ss: number) => {
    (window as any).__setVirtualLocalTime(y, month1, d, hh, mm, ss);
    root.unmount();
    localStorage.setItem("herdr-pocket-task-view-mode-v1", "month");
    root = createRoot(document.getElementById("root")!);
    mount();
  },
  __fireWakeEvents: () => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("pageshow"));
  },
  __listTasks: () => taskBoardStore.get().tasks.map((t) => ({ title: t.title, dateKey: t.dateKey, status: t.status })),
  __setInputValueAndEnter: (testId: string, value: string, submit: boolean) => {
    const el = document.querySelector('[data-testid="' + testId + '"]') as HTMLInputElement | null;
    if (!el) throw new Error("missing input " + testId);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    if (submit) {
      el.form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    }
    return el.value;
  },
  __readInputValue: (testId: string) => {
    const el = document.querySelector('[data-testid="' + testId + '"]') as HTMLInputElement | null;
    return el ? el.value : null;
  },
  __clickTestId: (testId: string) => {
    const el = document.querySelector('[data-testid="' + testId + '"]') as HTMLElement | null;
    if (!el) throw new Error("missing testId " + testId);
    el.click();
  },
  __sameTickSelectAndCalibrate: (dateKey: string) => {
    if (!latestHookHandle) throw new Error("missing hook handle");
    latestHookHandle.selectDate(dateKey);
    return latestHookHandle.calibrateNow();
  },
  __sameTickStepAndCalibrate: (delta: -1 | 1) => {
    if (!latestHookHandle) throw new Error("missing hook handle");
    latestHookHandle.stepMonth(delta);
    return latestHookHandle.calibrateNow();
  },
  __hookSnapshot: () => latestHookHandle ? {
    todayKey: latestHookHandle.todayKey,
    selectedDateKey: latestHookHandle.selectedDateKey,
    cursorYear: latestHookHandle.cursorYear,
    cursorMonth0: latestHookHandle.cursorMonth0,
    followToday: latestHookHandle.followToday,
  } : null,
  __snapshot: () => ({
    selectedCell: document.querySelector(".tb-month-cell.is-selected")?.getAttribute("data-testid") ?? null,
    todayCell: document.querySelector(".tb-month-cell.is-today")?.getAttribute("data-testid") ?? null,
    monthLabel: document.querySelector(".tb-month-label")?.textContent?.trim() ?? null,
    sideDate: document.querySelector(".tb-side-head")?.textContent ?? "",
    bodyText: document.body.innerText,
  }),
});
`;

    const vitePort = await allocateEphemeralPort();
    const viteServer = await vite.createServer({
      root: DESKTOP_ROOT,
      configFile: path.join(DESKTOP_ROOT, "vite.config.ts"),
      logLevel: "silent",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      plugins: [
        {
          name: "t077-taskboard-rollover-harness",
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
    const cdpPort = await allocateEphemeralPort();
    const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-taskboard-rollover-chrome-"));

    const chrome = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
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

    const evalVal = async (expression: string) => {
      const res = await cdp!.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (res?.exceptionDetails) {
        assert.fail(`Browser eval threw: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res?.result?.value;
    };
    const settle = () => new Promise((r) => setTimeout(r, 80));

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
        const ready = await evalVal(`typeof window.__snapshot === "function" && Boolean(document.querySelector('[data-testid="task-side-quick-input"]'))`);
        if (ready === true) {
          booted = true;
          break;
        }
        if (pageErrors.length > 0) break;
        await settle();
      }
      assert.equal(booted, true, `harness failed to boot: pageErrors=${JSON.stringify(pageErrors)}, consoleErrors=${JSON.stringify(consoleErrors)}`);

      // ── Scenario A: 2026-12-30 23:59:53 -> 2026-12-31 00:00:09 (midnight rollover + unsent draft preservation) ──
      await evalVal(`window.__clickTestId("task-jump-today")`);
      await settle();
      await evalVal(`window.__setInputValueAndEnter("task-side-quick-input", "before整理门店复盘", true)`);
      await settle();
      // Leave an unsent draft in the sidebar input across midnight sleep/wake
      await evalVal(`window.__setInputValueAndEnter("task-side-quick-input", "未发草稿-午夜保留", false)`);
      await settle();

      await evalVal(`window.__setVirtualLocalTime(2026, 12, 31, 0, 0, 9); window.__fireWakeEvents();`);
      await settle();

      const draftAfterWake = await evalVal(`window.__readInputValue("task-side-quick-input")`);
      assert.equal(draftAfterWake, "未发草稿-午夜保留", "midnight rollover & wake must NEVER clear unsent user draft");

      await evalVal(`window.__clickTestId("task-jump-today")`);
      await settle();
      const snapA = await evalVal(`window.__snapshot()`);
      assert.equal(snapA.selectedCell, "task-month-cell-2026-12-31");
      assert.equal(snapA.todayCell, "task-month-cell-2026-12-31");

      await evalVal(`window.__setInputValueAndEnter("task-side-quick-input", "today整理门店复盘", true)`);
      await settle();
      await evalVal(`window.__clickTestId("task-board-view-focus")`);
      await settle();
      await evalVal(`window.__setInputValueAndEnter("task-focus-quick-input", "focus整理门店复盘", true)`);
      await settle();
      await evalVal(`window.__clickTestId("task-board-view-month")`);
      await settle();
      await evalVal(`window.__clickTestId("task-jump-today")`);
      await settle();

      const tasksA = (await evalVal(`window.__listTasks()`)) as Array<{ title: string; dateKey: string }>;
      assert.equal(tasksA.find((x) => x.title === "before整理门店复盘")?.dateKey, "2026-12-30");
      assert.equal(tasksA.find((x) => x.title === "today整理门店复盘")?.dateKey, "2026-12-31");
      assert.equal(tasksA.find((x) => x.title === "focus整理门店复盘")?.dateKey, "2026-12-31");
      const snapAReturn = await evalVal(`window.__snapshot()`);
      assert.ok(snapAReturn.bodyText.includes("2026-12-31"), "returning to month must show 2026-12-31");

      // ── Scenario B: 2026-12-31 23:59:53 -> 2027-01-01 00:00:09 (New Year rollover) ──
      await evalVal(`window.__remountAt(2026, 12, 31, 23, 59, 53)`);
      await settle();
      await evalVal(`window.__clickTestId("task-jump-today")`);
      await settle();
      await evalVal(`window.__setInputValueAndEnter("task-side-quick-input", "before跨年复盘", true)`);
      await settle();

      await evalVal(`window.__setVirtualLocalTime(2027, 1, 1, 0, 0, 9); window.__fireWakeEvents();`);
      await settle();
      // Even before clicking 今天, followToday must already switch month grid to 2027-01-01
      const snapBAuto = await evalVal(`window.__snapshot()`);
      assert.equal(snapBAuto.selectedCell, "task-month-cell-2027-01-01");
      assert.equal(snapBAuto.todayCell, "task-month-cell-2027-01-01");

      await evalVal(`window.__clickTestId("task-jump-today")`);
      await settle();
      await evalVal(`window.__setInputValueAndEnter("task-side-quick-input", "today跨年复盘", true)`);
      await settle();
      await evalVal(`window.__clickTestId("task-board-view-focus")`);
      await settle();
      await evalVal(`window.__setInputValueAndEnter("task-focus-quick-input", "focus跨年复盘", true)`);
      await settle();
      await evalVal(`window.__clickTestId("task-board-view-month")`);
      await settle();
      await evalVal(`window.__clickTestId("task-jump-today")`);
      await settle();

      const tasksB = (await evalVal(`window.__listTasks()`)) as Array<{ title: string; dateKey: string }>;
      assert.equal(tasksB.find((x) => x.title === "before跨年复盘")?.dateKey, "2026-12-31");
      assert.equal(tasksB.find((x) => x.title === "today跨年复盘")?.dateKey, "2027-01-01");
      assert.equal(tasksB.find((x) => x.title === "focus跨年复盘")?.dateKey, "2027-01-01");
      const snapBReturn = await evalVal(`window.__snapshot()`);
      assert.ok(snapBReturn.bodyText.includes("2027-01-01"), "returning to month after New Year must show 2027-01-01");

      // ── Scenario C: Deliberate past-date selection NOT hijacked + pre-submit calibration without wake event ──
      await evalVal(`window.__remountAt(2026, 12, 30, 23, 59, 53)`);
      await settle();
      await evalVal(`window.__clickTestId("task-month-cell-2026-12-15")`);
      await settle();
      await evalVal(`window.__setVirtualLocalTime(2026, 12, 31, 0, 0, 9); window.__fireWakeEvents();`);
      await settle();

      const snapCPast = await evalVal(`window.__snapshot()`);
      assert.equal(snapCPast.selectedCell, "task-month-cell-2026-12-15", "deliberate past selection must NOT be hijacked on rollover");
      assert.equal(snapCPast.todayCell, "task-month-cell-2026-12-31", "today highlight must still advance to new today");

      await evalVal(`window.__setInputValueAndEnter("task-side-quick-input", "历史日期任务", true)`);
      await settle();
      // Click 今天 to resume following today, then advance across New Year WITHOUT any wake event and submit directly
      await evalVal(`window.__clickTestId("task-jump-today")`);
      await settle();
      await evalVal(`window.__setVirtualLocalTime(2027, 1, 1, 0, 0, 9)`);
      await evalVal(`window.__setInputValueAndEnter("task-side-quick-input", "无唤醒直接提交新年", true)`);
      await settle();

      const tasksC = (await evalVal(`window.__listTasks()`)) as Array<{ title: string; dateKey: string }>;
      assert.equal(tasksC.find((x) => x.title === "历史日期任务")?.dateKey, "2026-12-15");
      assert.equal(tasksC.find((x) => x.title === "无唤醒直接提交新年")?.dateKey, "2027-01-01");

      // ── Scenario D: Same-tick selectDate + calibrateNow & month-cell '+' click across midnight without wake ──
      await evalVal(`window.__remountAt(2026, 12, 30, 23, 59, 53)`);
      await settle();
      await evalVal(`window.__setVirtualLocalTime(2026, 12, 31, 0, 0, 9)`);
      const sameTickRes = await evalVal(`window.__sameTickSelectAndCalibrate("2026-12-15")`);
      assert.equal(sameTickRes.todayKey, "2026-12-31", "same-tick calibrateNow must advance todayKey");
      assert.equal(sameTickRes.selectedDateKey, "2026-12-15", "same-tick calibrateNow must NOT overwrite selectedDateKey from selectDate");
      assert.equal(sameTickRes.followToday, false, "same-tick selectDate(past) must lock followToday=false before calibrateNow");
      await settle();
      const hookAfterCommit = await evalVal(`window.__hookSnapshot()`);
      assert.equal(hookAfterCommit.selectedDateKey, "2026-12-15");
      assert.equal(hookAfterCommit.followToday, false);
      assert.equal(hookAfterCommit.todayKey, "2026-12-31");

      // Same-tick stepMonth(-1) + calibrateNow must preserve stepped month
      const steppedRes = await evalVal(`window.__sameTickStepAndCalibrate(-1)`);
      assert.equal(steppedRes.cursorYear, 2026);
      assert.equal(steppedRes.cursorMonth0, 10, "same-tick stepMonth(-1) must not be overwritten by calibrateNow");

      // Real TaskBoardView month-cell '+' button (calls cal.selectDate + openCreateModalForDate -> cal.calibrateNow in same click frame)
      await evalVal(`window.__remountAt(2026, 12, 30, 23, 59, 53)`);
      await settle();
      await evalVal(`window.__setVirtualLocalTime(2026, 12, 31, 0, 0, 9)`);
      await evalVal(`window.__clickTestId("task-month-cell-add-2026-12-15")`);
      await settle();
      const snapD = await evalVal(`window.__snapshot()`);
      const modalDateText = await evalVal(`document.querySelector('[data-testid="task-create-date-picker"]')?.textContent?.trim() ?? ""`);
      assert.equal(snapD.selectedCell, "task-month-cell-2026-12-15", "clicking '+' on 2026-12-15 across midnight must keep 2026-12-15 selected");
      assert.equal(snapD.todayCell, "task-month-cell-2026-12-31", "clicking '+' across midnight must still advance today highlight to 2026-12-31");
      assert.match(modalDateText, /12.*15|2026-12-15/, `create modal date picker must stay pinned to 2026-12-15, got: ${modalDateText}`);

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
