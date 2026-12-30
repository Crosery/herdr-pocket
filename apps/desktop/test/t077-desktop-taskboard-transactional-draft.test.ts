/**
 * P0 Regression Suite: Desktop TaskBoard Transactional Detail Draft & Create-Modal Safety
 *
 * Covers:
 * 1. Pure 10-field transactional state machine (`src/lib/taskDetailTransaction.ts`):
 *    - Composite edits stage locally with zero premature DB writes.
 *    - Discard produces zero DB side effects (no residual 09:30 auto-wake or priority mutation).
 *    - Atomic save produces a single `updateTaskCard` patch covering all 10 fields including `trace.executionResult`.
 *    - Remote updates adopt untouched fields without clobbering dirty title/schedule/notes, and
 *      flag concurrent same-field conflicts without losing user drafts.
 *    - Rebase-after-save preserves continued typing/edits made while saving is in flight.
 *    - Empty title & invalid schedule reject cleanly without discarding draft.
 * 2. Real Vite + Headless Chrome E2E on `<TaskBoardView />`:
 *    - Composite edit (title + P0 + 助理自动做) triggers 0 premature store writes; clicking X opens
 *      unsaved confirm modal; discarding leaves DB 100% untouched (zero 09:30 auto-wake residue).
 *    - Composite edit + Save commits all fields atomically in 1 store update.
 *    - Remote update on open drawer never clobbers dirty title/schedule, surfaces conflict banner,
 *      keeps drawer open on conflict, and allows explicit override.
 *    - Create Task Modal blocks same-frame double-click double-create and preserves draft on invalid schedule.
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
  adoptAllRemotePropsInTransaction,
  adoptRemoteFieldInTransaction,
  buildAtomicDetailCommitPlan,
  createDetailTransaction,
  editDetailTxTextField,
  hasAnyDirtyDetailChanges,
  hasDirtyPropertyFields,
  hasDirtyTextOrTitle,
  listConcurrentTransactionFields,
  listRemotePropConflictLabels,
  projectDetailDisplayTask,
  rebaseDetailTransactionAfterSave,
  reconcileDetailTransactionOnRemoteUpdate,
  stageDetailTxExecutor,
  stageDetailTxProps,
  stageDetailTxSchedule,
} from "../src/lib/taskDetailTransaction.ts";
import type { TaskCard } from "../src/lib/taskBoardStore.ts";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");

function makeTask(overrides: Partial<TaskCard> = {}): TaskCard {
  return {
    id: "task-tx-demo-1",
    title: "整理季度发布清单",
    goal: "列出所有阻断项",
    notes: "先核对安卓与桌面构建状态",
    status: "todo",
    priority: "p1",
    executor: "human",
    dateKey: "2026-12-30",
    source: "manual",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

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
    await new Promise((r) => setTimeout(r, 120));
  }
  assert.ok(wsUrl, "Chrome CDP endpoint did not become ready");

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener("open", () => resolveOpen(), { once: true });
    ws.addEventListener("error", (err) => rejectOpen(err), { once: true });
  });

  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  const listeners: Array<(ev: { method: string; params: any }) => void> = [];

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data)) as {
      id?: number;
      result?: any;
      error?: { message?: string };
      method?: string;
      params?: any;
    };
    if (typeof msg.id === "number") {
      const entry = pending.get(msg.id);
      if (entry) {
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
        else entry.resolve(msg.result);
      }
    } else if (msg.method) {
      for (const fn of listeners) fn({ method: msg.method, params: msg.params });
    }
  });

  return {
    send(method, params = {}) {
      return new Promise((resolveSend, rejectSend) => {
        const id = nextId++;
        pending.set(id, { resolve: resolveSend, reject: rejectSend });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    onEvent(fn) {
      listeners.push(fn);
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

describe("Desktop TaskBoard pure 10-field transactional draft invariants", () => {
  test("1. composite edits stage locally, project cleanly, and build ONE single atomic commit patch", () => {
    const baseTask = makeTask();
    let tx = createDetailTransaction(baseTask);
    assert.equal(hasAnyDirtyDetailChanges(tx), false);

    // Edit title + switch priority to P0 + switch executor to assistant (arms 09:30) + edit notes & result
    tx = stageDetailTxProps(tx, { title: "整理季度发布清单（终稿）", priority: "p0", status: "doing" });
    const execRes = stageDetailTxExecutor(tx, "assistant");
    tx = execRes.tx;
    tx = editDetailTxTextField(tx, "notes", "新增自动化门禁核对");
    tx = editDetailTxTextField(tx, "executionResult", "已完成首轮预检");

    assert.equal(hasDirtyTextOrTitle(tx), true);
    assert.equal(hasDirtyPropertyFields(tx), true);
    assert.equal(tx.props.scheduledTime, "09:30");
    assert.equal(tx.props.triggerAssistant, true);

    // Original task object is completely untouched while staged
    assert.equal(baseTask.title, "整理季度发布清单");
    assert.equal(baseTask.priority, "p1");
    assert.equal(baseTask.executor, "human");
    assert.equal(baseTask.triggerAssistant, undefined);

    // Preview projects every staged property cleanly
    const preview = projectDetailDisplayTask(baseTask, tx);
    assert.equal(preview.title, "整理季度发布清单（终稿）");
    assert.equal(preview.priority, "p0");
    assert.equal(preview.status, "doing");
    assert.equal(preview.executor, "assistant");
    assert.equal(preview.scheduledTime, "09:30");
    assert.equal(preview.triggerAssistant, true);

    // Single atomic patch merges ALL 10 fields including trace.executionResult
    const plan = buildAtomicDetailCommitPlan(tx, baseTask);
    assert.equal(plan.ok, true);
    if (plan.ok) {
      assert.equal(plan.hasChanges, true);
      assert.equal(plan.atomicPatch.title, "整理季度发布清单（终稿）");
      assert.equal(plan.atomicPatch.priority, "p0");
      assert.equal(plan.atomicPatch.status, "doing");
      assert.equal(plan.atomicPatch.executor, "assistant");
      assert.equal(plan.atomicPatch.scheduledTime, "09:30");
      assert.equal(plan.atomicPatch.triggerAssistant, true);
      assert.equal(plan.atomicPatch.notes, "新增自动化门禁核对");
      assert.equal(plan.atomicPatch.trace?.executionResult, "已完成首轮预检");
    }
  });

  test("2. remote updates adopt clean fields without clobbering dirty title/schedule/notes and block silent conflict overwrite", () => {
    const baseTask = makeTask({ scheduledTime: "10:00" });
    let tx = createDetailTransaction(baseTask);
    tx = stageDetailTxProps(tx, { title: "本地正在改标题" });
    tx = stageDetailTxSchedule(tx, "14:30").tx;
    tx = editDetailTxTextField(tx, "notes", "本地未保存说明");

    // Remote device changes untouched priority (p1->p0) AND concurrently edits title & notes
    const remoteTask: TaskCard = {
      ...baseTask,
      priority: "p0",
      title: "远端同步标题",
      notes: "远端同步说明",
      scheduledTime: "11:00",
      updatedAt: baseTask.updatedAt + 5000,
    };

    const reconciled = reconcileDetailTransactionOnRemoteUpdate(tx, remoteTask);
    // Clean field adopted cleanly
    assert.equal(reconciled.props.priority, "p0");
    assert.equal(reconciled.dirtyProps.priority, false);
    // Dirty fields NEVER clobbered
    assert.equal(reconciled.props.title, "本地正在改标题");
    assert.equal(reconciled.props.scheduledTime, "14:30");
    assert.equal(reconciled.textDraft.values.notes, "本地未保存说明");
    // Concurrent conflicts surfaced accurately
    assert.deepEqual(listConcurrentTransactionFields(reconciled), ["title", "scheduledTime", "notes"]);
    assert.deepEqual(listRemotePropConflictLabels(reconciled), ["标题", "触发时段"]);

    // Saving without force blocks overwrite and preserves draft
    const blockedPlan = buildAtomicDetailCommitPlan(reconciled, remoteTask);
    assert.equal(blockedPlan.ok, false);
    if (!blockedPlan.ok) {
      assert.equal(blockedPlan.reason, "concurrent_conflict");
      assert.ok(blockedPlan.blockedFields?.includes("title"));
      assert.ok(blockedPlan.blockedFields?.includes("notes"));
    }

    // Adopting remote props clears prop conflicts while keeping dirty notes intact
    const adoptedProps = adoptAllRemotePropsInTransaction(reconciled, remoteTask);
    assert.equal(adoptedProps.props.title, "远端同步标题");
    assert.equal(adoptedProps.props.scheduledTime, "11:00");
    assert.equal(adoptedProps.dirtyProps.title, false);
    assert.equal(adoptedProps.textDraft.values.notes, "本地未保存说明");
    assert.deepEqual(listRemotePropConflictLabels(adoptedProps), []);

    // Adopting remote notes clears remaining conflict
    const adoptedAll = adoptRemoteFieldInTransaction(adoptedProps, "notes", remoteTask);
    assert.equal(adoptedAll.textDraft.values.notes, "远端同步说明");
    assert.equal(hasAnyDirtyDetailChanges(adoptedAll), false);

    // Force overwrite succeeds cleanly when explicitly confirmed
    const forcedPlan = buildAtomicDetailCommitPlan(reconciled, remoteTask, { forceOverwrite: true });
    assert.equal(forcedPlan.ok, true);
    if (forcedPlan.ok) {
      assert.equal(forcedPlan.atomicPatch.title, "本地正在改标题");
      assert.equal(forcedPlan.atomicPatch.scheduledTime, "14:30");
      assert.equal(forcedPlan.atomicPatch.notes, "本地未保存说明");
    }
  });

  test("3. rebase-after-save preserves continued typing/edits made while save is in flight", () => {
    const baseTask = makeTask();
    let tx = createDetailTransaction(baseTask);
    tx = stageDetailTxProps(tx, { title: "第一版标题", priority: "p0" });
    tx = editDetailTxTextField(tx, "notes", "初稿");

    const plan = buildAtomicDetailCommitPlan(tx, baseTask);
    assert.equal(plan.ok, true);
    if (!plan.ok) return;

    // Simulate user continuing to type in notes & title while save is in flight
    let txDuringSave = editDetailTxTextField(tx, "notes", "初稿 + 保存期间续写内容");
    txDuringSave = stageDetailTxProps(txDuringSave, { title: "第一版标题 + 续写" });

    // Save completes with submitted snapshot
    const savedTask: TaskCard = {
      ...baseTask,
      title: "第一版标题",
      priority: "p0",
      notes: "初稿",
      updatedAt: baseTask.updatedAt + 1000,
    };

    const rebased = rebaseDetailTransactionAfterSave(
      txDuringSave,
      savedTask,
      plan.submittedProps,
      plan.submittedText,
    );
    // Already-saved priority becomes clean
    assert.equal(rebased.dirtyProps.priority, false);
    assert.equal(rebased.props.priority, "p0");
    // Continued typing during save is 100% preserved and still marked dirty!
    assert.equal(rebased.props.title, "第一版标题 + 续写");
    assert.equal(rebased.dirtyProps.title, true);
    assert.equal(rebased.textDraft.values.notes, "初稿 + 保存期间续写内容");
    assert.equal(rebased.textDraft.dirty.notes, true);
  });

  test("4. empty title and invalid schedule reject save cleanly without discarding draft", () => {
    const baseTask = makeTask({ scheduledTime: "10:00" });

    // Empty title rejected
    const emptyTitleTx = stageDetailTxProps(createDetailTransaction(baseTask), { title: "   " });
    const emptyRes = buildAtomicDetailCommitPlan(emptyTitleTx, baseTask);
    assert.equal(emptyRes.ok, false);
    if (!emptyRes.ok) assert.equal(emptyRes.reason, "empty_title");

    // Reversed schedule rejected
    const badSchedTx = stageDetailTxSchedule(createDetailTransaction(baseTask), "16:00-14:00").tx;
    const badSchedRes = buildAtomicDetailCommitPlan(badSchedTx, baseTask);
    assert.equal(badSchedRes.ok, false);
    if (!badSchedRes.ok) assert.equal(badSchedRes.reason, "invalid_schedule");
    // Draft still holds what user typed so they can fix it
    assert.equal(badSchedTx.props.scheduledTime, "16:00-14:00");
  });
});

describe("Desktop TaskBoard Real Headless Chrome E2E transactional draft & create-modal safety", () => {
  test("verifies zero premature DB writes on composite edit, zero residue on discard, atomic single-write save, remote conflict retention, and create-modal double-submit guard", async (t) => {
    const chromeBin = findChromeBinary();
    if (!chromeBin) {
      t.skip("Chrome/Chromium binary not found on this machine");
      return;
    }

    const ENTRY_URL = "/__t077_taskboard_tx.html";
    const MODULE_URL = "/__t077_taskboard_tx.tsx";

    const entryHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>TaskBoard Transactional Draft E2E</title>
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
import { DEMO_URL } from "/src/lib/mock.ts";
import { updateSettings } from "/src/lib/store.ts";
import {
  createTaskCard,
  deleteTaskCard,
  taskBoardStore,
  updateTaskCard,
} from "/src/lib/taskBoardStore.ts";
import { formatLocalDateKey } from "/src/lib/liveCalendarDate.ts";

localStorage.clear();
localStorage.setItem("herdr-pocket-task-view-mode-v1", "focus");
updateSettings({ server: DEMO_URL, onboarding: "later", theme: "light" });

for (const t of taskBoardStore.get().tasks.slice()) deleteTaskCard(t.id);
const todayKey = formatLocalDateKey(new Date());
const seed = createTaskCard({
  title: "核对桌面发布包",
  goal: "确认签名与校验和一致",
  notes: "初始说明文本",
  dateKey: todayKey,
  priority: "p1",
  executor: "human",
  source: "manual",
});

let storeEmitCount = 0;
taskBoardStore.subscribe(() => {
  storeEmitCount += 1;
});

(window as any).__txHarness = {
  seedId: seed.id,
  todayKey,
  getEmitCount: () => storeEmitCount,
  resetEmitCount: () => { storeEmitCount = 0; },
  getTask: (id: string) => taskBoardStore.get().tasks.find((t) => t.id === id) ?? null,
  getAllTasks: () => taskBoardStore.get().tasks.slice(),
  remoteMutateTask: (id: string, patch: any) => updateTaskCard(id, patch),
};

const root = createRoot(document.getElementById("root")!);
root.render(createElement(ToastProvider, null, createElement(TaskBoardView)));
`;

    const vitePort = await allocateEphemeralPort();
    const cdpPort = await allocateEphemeralPort();
    const userDataDir = mkdtempSync(path.join(tmpdir(), "hp-taskboard-tx-"));

    const server = await vite.createServer({
      root: DESKTOP_ROOT,
      configFile: path.resolve(DESKTOP_ROOT, "vite.config.ts"),
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "silent",
      plugins: [
        {
          name: "t077-taskboard-tx-harness",
          configureServer(srv) {
            srv.middlewares.use((req, res, next) => {
              const url = (req.url || "").split("?")[0];
              if (url === ENTRY_URL) {
                void srv
                  .transformIndexHtml(ENTRY_URL, entryHtml)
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
    await server.listen();

    const chrome = spawn(
      chromeBin,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        "--window-size=1440,900",
        `http://127.0.0.1:${vitePort}${ENTRY_URL}`,
      ],
      { stdio: "ignore" },
    );

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    let cdp: Awaited<ReturnType<typeof connectCdp>> | null = null;

    try {
      cdp = await connectCdp(cdpPort);
      await cdp.send("Runtime.enable");
      await cdp.send("Page.enable");
      cdp.onEvent((ev) => {
        if (ev.method === "Runtime.exceptionThrown") {
          pageErrors.push(ev.params?.exceptionDetails?.text || "Runtime.exceptionThrown");
        } else if (ev.method === "Runtime.consoleAPICalled" && ev.params?.type === "error") {
          consoleErrors.push(JSON.stringify(ev.params.args));
        }
      });

      const evalJs = async <T = any>(expression: string): Promise<T> => {
        const res = await cdp!.send("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (res.exceptionDetails) {
          throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
        }
        return res.result?.value as T;
      };

      const waitUntil = async (expr: string, label: string, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const ok = await evalJs<boolean>(`Boolean(${expr})`);
          if (ok) return;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timed out waiting for: ${label}`);
      };

      // Wait for TaskBoardView and seed card to render
      await waitUntil(
        `window.__txHarness && document.querySelector('[data-task-id="' + window.__txHarness.seedId + '"]')`,
        "seed task card mounted",
      );

      // === Scenario A: Composite edit (title + P0 + 助理自动做) -> ZERO premature DB writes -> Discard -> ZERO residue ===
      await evalJs(`document.querySelector('[data-task-id="' + window.__txHarness.seedId + '"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-detail-drawer"]')`, "detail drawer opened");
      await evalJs(`window.__txHarness.resetEmitCount()`);

      // Edit title inline
      await evalJs(`document.querySelector('[data-testid="task-detail-title"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-detail-title-input"]')`, "title input focused");
      await evalJs(`(() => {
        const input = document.querySelector('[data-testid="task-detail-title-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "核对桌面发布包（草稿修改）");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);

      // Click P0 and 助理自动做 right after editing title (previously triggered immediate DB writes + 09:30 auto-wake!)
      await evalJs(`document.querySelector('[data-testid="task-detail-priority-p0"]').click()`);
      await evalJs(`document.querySelector('[data-testid="task-detail-executor-assistant"]').click()`);
      await waitUntil(
        `document.querySelector('[data-testid="task-detail-executor-assistant"]')?.getAttribute("aria-pressed") === "true" && document.querySelector('[data-testid="task-detail-trigger-switch"]')?.getAttribute("aria-checked") === "true"`,
        "staged preview reflects assistant + 09:30 auto-wake",
      );

      const duringEdit = await evalJs<{ emits: number; task: TaskCard }>(`({
        emits: window.__txHarness.getEmitCount(),
        task: window.__txHarness.getTask(window.__txHarness.seedId),
      })`);
      assert.equal(duringEdit.emits, 0, "composite staging MUST perform 0 premature DB writes");
      assert.equal(duringEdit.task.title, "核对桌面发布包");
      assert.equal(duringEdit.task.priority, "p1");
      assert.equal(duringEdit.task.executor, "human");
      assert.equal(duringEdit.task.triggerAssistant, undefined);
      assert.equal(duringEdit.task.scheduledTime, undefined);

      // Click close -> unsaved confirm modal must open -> click 放弃修改 -> ZERO DB residue!
      await evalJs(`document.querySelector('[data-testid="task-detail-close-btn"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-unsaved-confirm-modal"]')`, "unsaved confirm modal opened");
      await evalJs(`document.querySelector('[data-testid="task-unsaved-discard-btn"]').click()`);
      await waitUntil(`!document.querySelector('[data-testid="task-detail-drawer"]')`, "drawer closed after discard");

      const afterDiscard = await evalJs<{ emits: number; task: TaskCard }>(`({
        emits: window.__txHarness.getEmitCount(),
        task: window.__txHarness.getTask(window.__txHarness.seedId),
      })`);
      assert.equal(afterDiscard.emits, 0, "discard MUST produce 0 DB writes");
      assert.equal(afterDiscard.task.title, "核对桌面发布包");
      assert.equal(afterDiscard.task.priority, "p1");
      assert.equal(afterDiscard.task.executor, "human");
      assert.equal(afterDiscard.task.triggerAssistant, undefined);
      assert.equal(afterDiscard.task.scheduledTime, undefined);

      // === Scenario B: Composite edit + Save -> ONE single atomic DB commit ===
      await evalJs(`document.querySelector('[data-task-id="' + window.__txHarness.seedId + '"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-detail-drawer"]')`, "drawer reopened");
      await evalJs(`window.__txHarness.resetEmitCount()`);

      await evalJs(`document.querySelector('[data-testid="task-detail-title"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-detail-title-input"]')`, "title input reopened");
      await evalJs(`(() => {
        const input = document.querySelector('[data-testid="task-detail-title-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "核对桌面发布包（已原子保存）");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await evalJs(`document.querySelector('[data-testid="task-detail-priority-p0"]').click()`);
      await evalJs(`document.querySelector('[data-testid="task-detail-executor-assistant"]').click()`);
      await evalJs(`document.querySelector('[data-testid="task-detail-notes-edit-toggle"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-detail-notes-input"]')`, "notes textarea opened");
      await evalJs(`(() => {
        const ta = document.querySelector('[data-testid="task-detail-notes-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, "一次提交落库说明");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);

      assert.equal(await evalJs<number>(`window.__txHarness.getEmitCount()`), 0, "still 0 writes before save");
      await evalJs(`document.querySelector('[data-testid="task-detail-save-btn"]').click()`);
      await waitUntil(`!document.querySelector('[data-testid="task-detail-dirty-badge"]')`, "dirty badge cleared after atomic save");

      const afterSave = await evalJs<{ emits: number; task: TaskCard }>(`({
        emits: window.__txHarness.getEmitCount(),
        task: window.__txHarness.getTask(window.__txHarness.seedId),
      })`);
      assert.equal(afterSave.emits, 1, "composite save MUST commit in exactly 1 atomic store write");
      assert.equal(afterSave.task.title, "核对桌面发布包（已原子保存）");
      assert.equal(afterSave.task.priority, "p0");
      assert.equal(afterSave.task.executor, "assistant");
      assert.equal(afterSave.task.scheduledTime, "09:30");
      assert.equal(afterSave.task.triggerAssistant, true);
      assert.equal(afterSave.task.notes, "一次提交落库说明");

      // === Scenario C: Concurrent remote edit never clobbers dirty title/schedule & keeps drawer open ===
      await evalJs(`document.querySelector('[data-testid="task-detail-title"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-detail-title-input"]')`, "title input for conflict test");
      await evalJs(`(() => {
        const input = document.querySelector('[data-testid="task-detail-title-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "本机未保存标题");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await evalJs(`window.__txHarness.remoteMutateTask(window.__txHarness.seedId, { title: "远端抢先改标题", priority: "p2" })`);
      await waitUntil(`document.querySelector('[data-testid="task-prop-remote-warn"]')`, "remote property conflict banner displayed");

      const conflictView = await evalJs<{ titleVal: string; hasForceBtn: boolean; p2Pressed: string | null }>(`({
        titleVal: document.querySelector('[data-testid="task-detail-title-input"]')?.value || document.querySelector('[data-testid="task-detail-title"]')?.textContent || "",
        hasForceBtn: Boolean(document.querySelector('[data-testid="task-detail-force-save"]')),
        p2Pressed: document.querySelector('[data-testid="task-detail-priority-p2"]')?.getAttribute("aria-pressed") || null,
      })`);
      assert.equal(conflictView.titleVal, "本机未保存标题", "remote update MUST NOT clobber dirty title");
      assert.equal(conflictView.p2Pressed, "true", "clean priority field should adopt remote p2 smoothly");
      assert.equal(conflictView.hasForceBtn, true, "conflict must expose explicit force-save action");

      // Force save persists local title cleanly
      await evalJs(`document.querySelector('[data-testid="task-detail-force-save"]').click()`);
      await waitUntil(`!document.querySelector('[data-testid="task-prop-remote-warn"]')`, "conflict banner cleared after force save");
      assert.equal(
        await evalJs<string>(`window.__txHarness.getTask(window.__txHarness.seedId).title`),
        "本机未保存标题",
      );
      await evalJs(`document.querySelector('[data-testid="task-detail-close-btn"]').click()`);
      await waitUntil(`!document.querySelector('[data-testid="task-detail-drawer"]')`, "drawer closed cleanly");

      // === Scenario D: Create Modal preserves draft on invalid schedule & guards same-frame double-click ===
      await evalJs(`document.querySelector('[data-testid="task-board-new-btn"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-create-modal"]')`, "create modal opened");
      await evalJs(`(() => {
        const input = document.querySelector('[data-testid="task-create-title-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "防双建测试任务");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      // Turn on range and type reversed invalid time
      await evalJs(`document.querySelector('[data-testid="task-create-range-toggle"]').click()`);
      await waitUntil(`document.querySelector('[data-testid="task-create-schedule-card"] .tb-time-custom-row input')`, "create custom time input");
      await evalJs(`(() => {
        const input = document.querySelector('[data-testid="task-create-schedule-card"] .tb-time-custom-row input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "16:00-14:00");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      const countBeforeCreate = await evalJs<number>(`window.__txHarness.getAllTasks().length`);
      await evalJs(`document.querySelector('[data-testid="task-create-submit-btn"]').click()`);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(
        await evalJs<boolean>(`Boolean(document.querySelector('[data-testid="task-create-modal"]'))`),
        true,
        "invalid schedule must keep create modal open",
      );
      assert.equal(
        await evalJs<string>(`document.querySelector('[data-testid="task-create-title-input"]').value`),
        "防双建测试任务",
        "invalid schedule must preserve typed title draft",
      );
      assert.equal(await evalJs<number>(`window.__txHarness.getAllTasks().length`), countBeforeCreate);

      // Fix time to valid 14:00-15:00 and trigger two clicks in the SAME synchronous frame
      await evalJs(`(() => {
        const input = document.querySelector('[data-testid="task-create-schedule-card"] .tb-time-custom-row input');
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, "14:00-15:00");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      await evalJs(`(() => {
        const btn = document.querySelector('[data-testid="task-create-submit-btn"]');
        btn.click();
        btn.click();
      })()`);
      await waitUntil(`!document.querySelector('[data-testid="task-create-modal"]')`, "create modal closed after valid submit");
      const createdMatches = await evalJs<number>(
        `window.__txHarness.getAllTasks().filter((t) => t.title === "防双建测试任务").length`,
      );
      assert.equal(createdMatches, 1, "same-frame double-click MUST create exactly 1 task, never 2");

      assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
      assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join("; ")}`);
    } finally {
      cdp?.close();
      try {
        chrome.kill("SIGKILL");
      } catch {
        // ignore
      }
      await server.close();
      try {
        rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });
});
