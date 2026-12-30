/**
 * T-34c Durable Task Writeback Regression Suite (Unit + Real Headless Chrome E2E).
 *
 * Covers:
 *  1. Normal 200 -> `synced`, clears unchanged draft, 1 task on Relay.
 *  2. Cloud 503 (localStorage OK) -> `local_pending`, honest "已暂存本地，待联网同步" copy
 *     (never false "已添加任务"), recovers cleanly to strictly 1 task once Relay recovers.
 *  3. Full failure (localStorage QuotaExceededError + POST 503) -> `failed_both`, rolls back
 *     unpersisted in-memory phantom task, retains composer draft across reload, and succeeds
 *     with strictly 1 task when retried after recovery.
 *  4. Lost ACK (server commits row, proxy returns 504) -> read-only GET verification confirms
 *     landing without duplicate POST, reconciles clean synced state, honest timeout-verified copy.
 *  5. Uncertain (POST 504 + GET failure) -> honest uncertain state with rollback when local fails.
 *  6. Late receipt anti-clobber -> typing new text while POST is in-flight is never overwritten.
 *  7. Idempotent retry -> retrying a failed/uncertain draft reuses the exact same deterministic
 *     task ID so even a previously committed ambiguous write never creates 2 tasks.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer } from "vite";
import {
  WORKSPACE_PATH,
  createDemoWorkspace,
  type WorkspaceTask,
  type WorkspaceWrite,
} from "@herdr-pocket/protocol";
import {
  clearAllPendingDraftTaskIds,
  isAmbiguousWritebackError,
  shouldClearComposerAfterWriteback,
  submitAssistantQuickTaskDurable,
} from "../src/lib/taskWritebackOutcome.ts";
import {
  createTaskFromAssistantDurable,
  syncTaskBoard,
  taskBoardStore,
} from "../src/lib/taskBoardStore.ts";
import { startRelayLink, stopRelayLink } from "../src/lib/relay.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";
import { findHeadlessChromeBinary, reserveLoopbackPort } from "./_headlessBrowserHelper.mjs";
import { launchRenderer } from "./_v0347Renderer.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

type RelayPostMode = "ok" | "503" | "lost504" | "fail504" | "defer";

interface WritebackRelayHarness {
  baseUrl: string;
  token: string;
  deviceId: string;
  setPostMode(mode: RelayPostMode): void;
  setGetFail(fail: boolean): void;
  setFailGetAfterPost(fail: boolean): void;
  remoteEditTask(title: string, patch: Partial<WorkspaceTask>): void;
  remoteDeleteTask(title: string): void;
  setLost504ConcurrentSiblings(pair: { beforeTitle: string; afterTitle: string } | null): void;
  releaseDeferredPost(): void;
  waitForDeferredPost(): Promise<void>;
  getPostCount(): number;
  getGetCount(): number;
  getLlmCalls(): number;
  listTasks(): WorkspaceTask[];
  resetCounts(): void;
  close(): Promise<void>;
}

async function startWritebackRelay(): Promise<WritebackRelayHarness> {
  const token = `tok-${randomUUID()}`;
  const deviceId = `dev-${randomUUID()}`;
  const ws = createDemoWorkspace();
  let postMode: RelayPostMode = "ok";
  let getFail = false;
  let failGetAfterPost = false;
  let postSeenSinceArm = false;
  let lost504Siblings: { beforeTitle: string; afterTitle: string } | null = null;
  let deferredPost: PromiseWithResolvers<void> | null = null;
  let deferredPostArrived: PromiseWithResolvers<void> | null = null;
  let postCount = 0;
  let getCount = 0;
  let llmCalls = 0;

  const readBody = (req: http.IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    res.setHeader("access-control-allow-origin", req.headers.origin || "*");
    res.setHeader("access-control-allow-credentials", "true");
    res.setHeader("access-control-allow-headers", "authorization,content-type");
    res.setHeader("access-control-allow-methods", "GET,POST,OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(body));
    };

    if (reqUrl.pathname === WORKSPACE_PATH) {
      if (req.method === "GET") {
        getCount += 1;
        if (getFail || (failGetAfterPost && postSeenSinceArm)) {
          json(503, { error: { code: "internal", message: "同步拉取暂不可用" } });
          return;
        }
        const after = Number(reqUrl.searchParams.get("after") ?? 0);
        json(200, ws.read(Number.isFinite(after) ? after : 0));
        return;
      }
      if (req.method === "POST") {
        postCount += 1;
        postSeenSinceArm = true;
        const raw = await readBody(req);
        if (postMode === "defer") {
          deferredPost ??= Promise.withResolvers<void>();
          deferredPostArrived?.resolve();
          await deferredPost.promise;
          deferredPost = null;
          deferredPostArrived = null;
        }
        if (postMode === "503") {
          json(503, { error: { code: "unavailable", message: "服务暂时不可用" } });
          return;
        }
        if (postMode === "fail504") {
          json(504, { error: { code: "timeout", message: "回执超时" } });
          return;
        }
        const change = JSON.parse(raw) as WorkspaceWrite;
        const siblings = postMode === "lost504" ? lost504Siblings : null;
        if (siblings) {
          lost504Siblings = null;
          const nowTs = Date.now();
          const beforeId = `remote-before-${randomUUID()}`;
          ws.write({
            kind: "task",
            id: beforeId,
            base: 0,
            mutation: `remote-b-${randomUUID()}`,
            value: { id: beforeId, title: siblings.beforeTitle, dateKey: "2026-12-31", status: "todo", priority: "p1", source: "manual", createdAt: nowTs, updatedAt: nowTs },
          });
        }
        const receipt = ws.write(change);
        if (postMode === "lost504") {
          if (siblings) {
            const nowTs = Date.now();
            const afterId = `remote-after-${randomUUID()}`;
            ws.write({
              kind: "task",
              id: afterId,
              base: 0,
              mutation: `remote-a-${randomUUID()}`,
              value: { id: afterId, title: siblings.afterTitle, dateKey: "2026-12-31", status: "todo", priority: "p1", source: "manual", createdAt: nowTs, updatedAt: nowTs },
            });
          }
          // Server persisted the task, but the gateway drops the 200 ACK with 504!
          json(504, { error: { code: "timeout", message: "回执超时" } });
          return;
        }
        json(200, receipt);
        return;
      }
    }

    if (
      (reqUrl.pathname.includes("/v1/assistant/messages") || reqUrl.pathname.includes("/v1/assistant/chat")) &&
      req.method === "POST"
    ) {
      llmCalls += 1;
      json(200, { ok: true, item: { id: randomUUID(), role: "user", text: "", ts: Date.now() } });
      return;
    }

    if (reqUrl.pathname === "/v1/assistant/config") {
      json(200, {
        rev: 1,
        name: "小羊",
        firstConversation: "established",
        executionMode: "model",
        onboardingCompleted: true,
        edited: false,
        voice: { provider: "off", url: "", model: "", voice: "", hasKey: false },
        providers: [
          {
            id: "fixture-provider",
            label: "Fixture",
            protocol: "openai",
            baseUrl: "https://api.pocket.example.com/v1",
            key: { set: true, from: "phone" },
            from: "phone",
          },
        ],
        models: [{ provider: "fixture-provider", model: "fixture" }],
      });
      return;
    }
    if (reqUrl.pathname === "/v1/assistant/memories") {
      json(200, { nodes: [], links: [], total: 0 });
      return;
    }
    if (reqUrl.pathname === "/v1/assistant/memory-stats") {
      json(200, { total: 0, active: 0, recalled: 0, useful: 0 });
      return;
    }
    json(200, { ok: true, items: [], prompts: [], rooms: [], bots: [], events: [] });
  });

  const port = await reserveLoopbackPort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    deviceId,
    setPostMode: (mode) => {
      postMode = mode;
      if (mode === "defer") {
        deferredPost = Promise.withResolvers<void>();
        deferredPostArrived = Promise.withResolvers<void>();
      }
    },
    setGetFail: (fail) => {
      getFail = fail;
    },
    setFailGetAfterPost: (fail) => {
      failGetAfterPost = fail;
      postSeenSinceArm = false;
    },
    remoteEditTask: (title, patch) => {
      const rows = ws.read(0).rows;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const r = rows[i]!;
        if (r.kind === "task" && r.value && r.value.title === title) {
          ws.write({
            kind: "task",
            id: r.id,
            base: r.version,
            mutation: `remote-edit-${randomUUID()}`,
            value: { ...r.value, ...patch, updatedAt: Date.now() },
          });
          return;
        }
      }
      throw new Error(`remoteEditTask: missing ${title}`);
    },
    remoteDeleteTask: (title) => {
      const rows = ws.read(0).rows;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const r = rows[i]!;
        if (r.kind === "task" && r.value && r.value.title === title) {
          ws.write({
            kind: "task",
            id: r.id,
            base: r.version,
            mutation: `remote-del-${randomUUID()}`,
            value: null,
          });
          return;
        }
      }
      throw new Error(`remoteDeleteTask: missing ${title}`);
    },
    setLost504ConcurrentSiblings: (pair) => {
      lost504Siblings = pair;
    },
    releaseDeferredPost: () => {
      deferredPost?.resolve();
    },
    waitForDeferredPost: () => (deferredPostArrived ? deferredPostArrived.promise : Promise.resolve()),
    getPostCount: () => postCount,
    getGetCount: () => getCount,
    getLlmCalls: () => llmCalls,
    listTasks: () => {
      const latestById = new Map<string, WorkspaceTask>();
      for (const row of ws.read(0).rows) {
        if (row.kind !== "task") continue;
        if (row.value) latestById.set(row.id, row.value);
        else latestById.delete(row.id);
      }
      return [...latestById.values()];
    },
    resetCounts: () => {
      postCount = 0;
      getCount = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        deferredPost?.resolve();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function installMemoryLocalStorage(opts?: { failTaskBoard?: () => boolean }) {
  const backing = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(key: string) {
      return backing.has(key) ? backing.get(key)! : null;
    },
    key(index: number) {
      return [...backing.keys()][index] ?? null;
    },
    removeItem(key: string) {
      backing.delete(key);
    },
    setItem(key: string, value: string) {
      if (opts?.failTaskBoard?.() && key.startsWith("herdr-pocket-task-board-v1:")) {
        throw new DOMException("storage limit", "QuotaExceededError");
      }
      backing.set(key, String(value));
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true, writable: true });
  return backing;
}

describe("T-34c Durable Task Writeback Unit Contracts", () => {
  test("covers normal 200, cloud 503, full localStorage+503 rollback, lost 504 read-only verify, uncertain, late-receipt guard, and idempotent retry", async (t) => {
    const origSocket = globalThis.WebSocket;
    const origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const savedSettings = settingsStore.get();
    const relay = await startWritebackRelay();

    let failDisk = false;
    const backing = installMemoryLocalStorage({ failTaskBoard: () => failDisk });

    class FakeSocket {
      static OPEN = 1;
      readyState = 1;
      send() {}
      close() {
        this.readyState = 3;
      }
    }
    globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;

    t.after(async () => {
      stopRelayLink();
      clearAllPendingDraftTaskIds();
      globalThis.WebSocket = origSocket;
      if (origStorageDesc) Object.defineProperty(globalThis, "localStorage", origStorageDesc);
      settingsStore.set(savedSettings);
      await relay.close();
    });

    settingsStore.set({ server: relay.baseUrl, deviceId: relay.deviceId, notifications: false });
    startRelayLink(relay.baseUrl, relay.token);
    liveStore.set({ link: "online" });

    assert.equal(isAmbiguousWritebackError({ httpStatus: 504 }), true);
    assert.equal(isAmbiguousWritebackError({ httpStatus: 503 }), false);
    assert.equal(
      shouldClearComposerAfterWriteback({
        keepDraft: false,
        submittedEditSeq: 3,
        currentEditSeq: 4,
        submittedRaw: "/task A",
        currentRaw: "正在输入新消息",
      }),
      false,
    );

    // 1) Normal 200 -> synced
    relay.setPostMode("ok");
    const okRes = await createTaskFromAssistantDurable("核对发票清单", { dateKey: "2026-12-31", priority: "p1" });
    assert.equal(okRes.outcome, "synced");
    assert.equal(okRes.localSaved, true);
    assert.equal(okRes.cloudConfirmed, true);
    assert.equal(okRes.keepDraft, false);
    assert.equal(okRes.isWarning, false);
    assert.match(okRes.message, /已添加任务/);
    assert.equal(relay.listTasks().filter((x) => x.title === "核对发票清单").length, 1);

    // 2) Cloud 503 (localStorage OK) -> local_pending, no false "已添加任务", recovers to 1 task
    relay.setPostMode("503");
    const cloudRes = await createTaskFromAssistantDurable("暂存本地任务", { dateKey: "2026-12-31", priority: "p1" });
    assert.equal(cloudRes.outcome, "local_pending");
    assert.equal(cloudRes.localSaved, true);
    assert.equal(cloudRes.cloudConfirmed, false);
    assert.equal(cloudRes.isWarning, true);
    assert.doesNotMatch(cloudRes.message, /已添加任务/);
    assert.match(cloudRes.message, /暂存本地|待联网同步/);
    assert.equal(relay.listTasks().filter((x) => x.title === "暂存本地任务").length, 0);
    assert.ok([...backing.values()].some((v) => v.includes("暂存本地任务")), "task must persist in localStorage");

    relay.setPostMode("ok");
    await syncTaskBoard();
    assert.equal(relay.listTasks().filter((x) => x.title === "暂存本地任务").length, 1);

    // 3) Full failure (QuotaExceededError + POST 503) -> failed_both, rolls back memory card, retains draft
    failDisk = true;
    relay.setPostMode("503");
    let draftText = "/task 明天 把手写单据带回办公室 P1";
    let clearedCount = 0;
    const toasts: Array<{ msg: string; err: boolean }> = [];
    const scopeKey = `${relay.baseUrl}|${relay.deviceId}|main`;

    const fullRes = await submitAssistantQuickTaskDurable({
      scopeKey,
      submittedRaw: draftText,
      title: "把手写单据带回办公室",
      dateKey: "2026-12-31",
      priority: "p1",
      submittedEditSeq: 1,
      getCurrentEditSeq: () => 1,
      getCurrentRaw: () => draftText,
      isSameSession: () => true,
      clearComposer: () => {
        clearedCount += 1;
        draftText = "";
      },
      toast: (msg, err = false) => toasts.push({ msg, err }),
      createDurable: (p) => createTaskFromAssistantDurable(p.title, p),
    });
    assert.equal(fullRes.outcome, "failed_both");
    assert.equal(fullRes.task, null);
    assert.equal(fullRes.keepDraft, true);
    assert.equal(fullRes.isWarning, true);
    assert.doesNotMatch(fullRes.message, /已添加任务/);
    assert.match(fullRes.message, /未保存|保留草稿/);
    assert.equal(clearedCount, 0, "draft must NOT be cleared on failed_both");
    assert.equal(draftText, "/task 明天 把手写单据带回办公室 P1");
    assert.equal(
      taskBoardStore.get().tasks.some((x) => x.title === "把手写单据带回办公室"),
      false,
      "unpersisted phantom task must be rolled back from memory store",
    );
    assert.equal(relay.listTasks().filter((x) => x.title === "把手写单据带回办公室").length, 0);

    // Retry the exact same retained draft after recovery -> reuses deterministic taskId -> strictly 1 task!
    failDisk = false;
    relay.setPostMode("ok");
    const retryRes = await submitAssistantQuickTaskDurable({
      scopeKey,
      submittedRaw: draftText,
      title: "把手写单据带回办公室",
      dateKey: "2026-12-31",
      priority: "p1",
      submittedEditSeq: 1,
      getCurrentEditSeq: () => 1,
      getCurrentRaw: () => draftText,
      isSameSession: () => true,
      clearComposer: () => {
        clearedCount += 1;
        draftText = "";
      },
      toast: (msg, err = false) => toasts.push({ msg, err }),
      createDurable: (p) => createTaskFromAssistantDurable(p.title, p),
    });
    assert.equal(retryRes.outcome, "synced");
    assert.equal(retryRes.taskId, fullRes.taskId, "retry must reuse deterministic task ID");
    assert.equal(clearedCount, 1);
    assert.equal(draftText, "");
    assert.equal(relay.listTasks().filter((x) => x.title === "把手写单据带回办公室").length, 1);

    // 4) Lost ACK (POST commits on Relay, proxy returns 504) with concurrent remote rows BEFORE (v=k+1)
    //    and AFTER (v=k+3) our task (v=k+2): read-only GET verifies our task WITHOUT skipping concurrent rows!
    relay.resetCounts();
    relay.setPostMode("lost504");
    relay.setLost504ConcurrentSiblings({ beforeTitle: "并发远端任务C", afterTitle: "并发远端任务D" });
    const lostRes = await createTaskFromAssistantDurable("丢回执自动核对任务", { dateKey: "2026-12-31", priority: "p1" });
    assert.equal(lostRes.outcome, "synced");
    assert.equal(lostRes.verifiedAfterUncertainAck, true);
    assert.equal(lostRes.cloudConfirmed, true);
    assert.doesNotMatch(lostRes.message, /已添加任务/);
    assert.match(lostRes.message, /回执超时|核对确认/);
    assert.equal(relay.getPostCount(), 1, "lost ACK verification must be read-only (no duplicate POST)");
    assert.equal(relay.listTasks().filter((x) => x.title === "丢回执自动核对任务").length, 1);
    assert.equal(taskBoardStore.get().sync?.pending, 0, "verified task must clear dirty flag");
    assert.equal(taskBoardStore.get().sync?.error, undefined, "lost-ACK verification must clear stale syncError when no pending writes remain");

    // Subsequent syncTaskBoard() must still pull BOTH concurrent remote siblings (C & D) without cursor skip!
    relay.setPostMode("ok");
    await syncTaskBoard();
    const titlesAfterLostSync = new Set(taskBoardStore.get().tasks.map((t) => t.title));
    assert.equal(titlesAfterLostSync.has("并发远端任务C"), true, "concurrent remote task C (v=k+1) must NOT be skipped");
    assert.equal(titlesAfterLostSync.has("丢回执自动核对任务"), true, "verified lost-ACK task (v=k+2) must remain present");
    assert.equal(titlesAfterLostSync.has("并发远端任务D"), true, "concurrent remote task D (v=k+3) must NOT be skipped");

    // 5) Uncertain (POST 504 + follow-up verification GET failure + localStorage full) -> rolls back & keeps draft
    failDisk = true;
    relay.setPostMode("fail504");
    relay.setFailGetAfterPost(true);
    const uncRes = await createTaskFromAssistantDurable("双端不可达待核对", { dateKey: "2026-12-31", priority: "p1" });
    assert.equal(uncRes.outcome, "uncertain");
    assert.equal(uncRes.keepDraft, true);
    assert.equal(uncRes.task, null);
    assert.equal(taskBoardStore.get().tasks.some((x) => x.title === "双端不可达待核对"), false);

    // 6) Late receipt does NOT clobber newer draft typed while POST was in-flight!
    failDisk = false;
    relay.setFailGetAfterPost(false);
    relay.setGetFail(false);
    relay.setPostMode("defer");
    let liveDraft = "/task 明天 慢回执任务 P1";
    let liveSeq = 10;
    let lateCleared = false;
    const inflight = submitAssistantQuickTaskDurable({
      scopeKey,
      submittedRaw: liveDraft,
      title: "慢回执任务",
      dateKey: "2026-12-31",
      priority: "p1",
      submittedEditSeq: liveSeq,
      getCurrentEditSeq: () => liveSeq,
      getCurrentRaw: () => liveDraft,
      isSameSession: () => true,
      clearComposer: () => {
        lateCleared = true;
        liveDraft = "";
      },
      toast: () => {},
      createDurable: (p) => createTaskFromAssistantDurable(p.title, p),
    });
    // Wait until the POST is genuinely in-flight on the server, then user types a brand-new message.
    await relay.waitForDeferredPost();
    liveSeq = 11;
    liveDraft = "这是用户刚打的新草稿";
    relay.releaseDeferredPost();
    const lateRes = await inflight;
    assert.equal(lateRes.outcome, "synced");
    assert.equal(lateCleared, false, "late writeback must NEVER clear newer composer draft");
    assert.equal(liveDraft, "这是用户刚打的新草稿");
  });
});

function buildWritebackHarnessTsx(relayUrl: string, token: string, deviceId: string): string {
  return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import * as Tooltip from "@radix-ui/react-tooltip";
import "/src/styles/tokens.css";
import "/src/styles/shell.css";
import "/src/styles/app.css";
import "/src/styles/mobile-parity.css";
import "/src/styles/assistant-call.css";
import "/src/styles/models.css";
import "/src/styles/ui-flagship-polish.css";
import "/src/styles/assistant-compact-header.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { MobileAppShell, type MobileTabId } from "/src/mobile/MobileAppShell.tsx";
import { assistantConfigStore, assistantStore } from "/src/lib/assistant.ts";
import { startRelayLink } from "/src/lib/relay.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import { syncTaskBoard, taskBoardStore } from "/src/lib/taskBoardStore.ts";

window.WebSocket = class {
  static OPEN = 1;
  readyState = 1;
  send() {}
  close() { this.readyState = 3; }
  addEventListener() {}
  removeEventListener() {}
};

document.documentElement.dataset.theme = "dark";
settingsStore.set((prev) => ({
  ...prev,
  server: ${JSON.stringify(relayUrl)},
  deviceId: ${JSON.stringify(deviceId)},
  mobileUiV3: false,
  theme: "dark",
  textScale: 1,
  notifications: false,
}));
startRelayLink(${JSON.stringify(relayUrl)}, ${JSON.stringify(token)});
liveStore.set((prev) => ({ ...prev, link: "online", devices: {}, agents: {} }));
assistantStore.set((prev) => ({ ...prev, loaded: true, ready: true, items: [], model: "fixture-provider/fixture" }));
assistantConfigStore.set((prev) => ({
  ...prev,
  loaded: true,
  config: {
    rev: 1,
    name: "小羊",
    firstConversation: "established",
    executionMode: "model",
    onboardingCompleted: true,
    edited: false,
    voice: { provider: "off", url: "", model: "", voice: "", hasKey: false },
    providers: [{ id: "fixture-provider", label: "Fixture", protocol: "openai", baseUrl: "https://api.pocket.example.com/v1", key: { set: true, from: "phone" }, from: "phone" }],
    models: [{ provider: "fixture-provider", model: "fixture" }],
  },
}));
void syncTaskBoard();

function App() {
  const [tab, setTab] = useState<MobileTabId>("assistant");
  const [sel, setSel] = useState<string | null>(null);
  return (
    <Tooltip.Provider>
      <ToastProvider>
        <MobileAppShell
          tab={tab}
          onTab={setTab}
          selectedAgentKey={sel}
          onSelectAgent={setSel}
          workbenchAgent={null}
          onOpenWorkbench={() => {}}
          onPairPhone={() => {}}
          onConnectRelay={() => {}}
          banner={null}
          overlays={null}
          fontSize="14px"
        />
      </ToastProvider>
    </Tooltip.Provider>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
(window as Record<string, unknown>).__wbReady = true;
(window as Record<string, unknown>).__wbTasks = () => taskBoardStore.get().tasks;
`;
}

describe("T-34c Real Chrome Writeback Durability E2E", () => {
  test("real H5 390x844: full localStorage+503 keeps draft across reload & retries cleanly; cloud 503 & lost 504 never fake success", async (t) => {
    const chrome = findHeadlessChromeBinary();
    if (!chrome) {
      assert.ok(!process.env.CI, "desktop CI must have Chromium");
      t.skip("Chromium unavailable");
      return;
    }

    const relay = await startWritebackRelay();
    const port = await reserveLoopbackPort();
    const cacheDir = mkdtempSync(path.join(tmpdir(), "t34c-vite-"));
    const harnessTsx = buildWritebackHarnessTsx(relay.baseUrl, relay.token, relay.deviceId);
    const vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir,
      configFile: false,
      logLevel: "silent",
      esbuild: { jsx: "automatic" },
      define: { __POCKET_TARGET__: JSON.stringify("web"), __APP_VERSION__: JSON.stringify("test") },
      resolve: {
        alias: { "@herdr-pocket/protocol": path.resolve(DESKTOP_ROOT, "../../packages/protocol/src/index.ts") },
      },
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false },
      optimizeDeps: { include: ["react-dom/client"] },
      plugins: [
        {
          name: "t34c-writeback-harness",
          enforce: "pre",
          resolveId(source) {
            if (source === "/__t34c_harness__.tsx") return source;
          },
          load(id) {
            if (id === "/__t34c_harness__.tsx") return harnessTsx;
          },
          configureServer(devServer) {
            devServer.middlewares.use((req, res, next) => {
              const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
              if (pathname !== "/") return next();
              res.setHeader("content-type", "text/html; charset=utf-8");
              res.end(
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head><body style="margin:0;padding:0;height:100vh;overflow:hidden;"><div id="root" style="height:100%;display:flex;flex-direction:column;"></div><script type="module" src="/__t34c_harness__.tsx"></script></body></html>',
              );
            });
          },
        },
      ],
    });
    await vite.listen();
    t.after(async () => {
      await vite.close();
      await relay.close();
      rmSync(cacheDir, { recursive: true, force: true });
    });

    const page = await launchRenderer(chrome);
    t.after(async () => {
      await page.close();
    });

    const waitForAcrossNavigation = async (predicateJs: string, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          if (await page.evalJson(`Boolean(${predicateJs})`)) return;
        } catch {
          // Ignore transient "Execution context was destroyed" while navigation commits.
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      throw new Error(`Timed out waiting after navigation for: ${predicateJs}`);
    };
    const reloadAndWait = async (readyExpr: string) => {
      await page.evalJson(`window.__wbPreReload = true`);
      await page.send("Page.reload", { ignoreCache: true });
      await waitForAcrossNavigation(`!window.__wbPreReload && (${readyExpr})`);
    };
    const fillAndSend = async (val: string) => {
      await page.waitFor("!!document.querySelector('textarea')");
      await page.evalJson(`(function(v){
        const el = document.querySelector('textarea');
        el.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })(${JSON.stringify(val)})`);
      await page.waitFor(`!!document.querySelector('[data-testid="assistant-send-btn"]') && !document.querySelector('[data-testid="assistant-send-btn"]').disabled`);
      await page.evalJson(`document.querySelector('[data-testid="assistant-send-btn"]').click()`);
    };

    await page.setViewport(390, 844);
    await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/` });
    await page.waitFor("window.__wbReady === true && !!document.querySelector('textarea')");

    // Case 1: Full failure (localStorage QuotaExceededError + POST 503) -> keeps draft across reload!
    relay.setPostMode("503");
    await page.evalJson(`(function(){
      const orig = Storage.prototype.setItem;
      window.__diskFaults = 0;
      Storage.prototype.setItem = function(k, v) {
        if (String(k).startsWith("herdr-pocket-task-board-v1:")) {
          window.__diskFaults += 1;
          throw new DOMException("storage limit", "QuotaExceededError");
        }
        return orig.call(this, k, v);
      };
    })()`);
    const tag = "把手写单据带回办公室";
    await fillAndSend(`/task 明天 ${tag} P1`);
    await page.waitFor(`document.body.innerText.includes("任务未保存")`);
    const fullState = await page.evalJson(`({
      draft: document.querySelector('textarea')?.value || "",
      bodyText: document.body.innerText,
      diskFaults: window.__diskFaults,
      memTasks: window.__wbTasks().length,
    })`);
    assert.ok(fullState.diskFaults > 0, "disk fault must have triggered");
    assert.ok(fullState.draft.includes(tag), `draft must stay in composer: ${fullState.draft}`);
    assert.ok(!fullState.bodyText.includes("已添加任务"), "must NEVER claim 已添加任务 on failed_both");
    assert.equal(fullState.memTasks, 0, "phantom in-memory task must be rolled back");
    assert.equal(relay.listTasks().length, 0);

    // Reload page after network & storage recover -> draft survives in sessionStorage -> retry lands 1 task!
    await page.waitFor(`(sessionStorage.getItem("herdr-pocket-main-assistant-draft-v1") || "").includes(${JSON.stringify(tag)})`);
    relay.setPostMode("ok");
    await reloadAndWait("window.__wbReady === true && !!document.querySelector('textarea')");
    const draftAfterReload = await page.evalJson(`document.querySelector('textarea')?.value || ""`);
    assert.ok(draftAfterReload.includes(tag), `retained draft must survive reload via sessionStorage, got ${draftAfterReload}`);
    await page.evalJson(`document.querySelector('[data-testid="assistant-send-btn"]').click()`);
    await page.waitFor(`document.body.innerText.includes("已添加任务：${tag}")`);
    assert.equal(relay.listTasks().filter((x) => x.title === tag).length, 1);

    // Case 2: Cloud 503 with localStorage OK -> honest "已暂存本地，待联网同步" copy, recovers on reload.
    relay.setPostMode("503");
    await fillAndSend("/task 明天 仅云端故障任务 P1");
    await page.waitFor(`document.body.innerText.includes("已暂存本地，待联网同步")`);
    assert.equal(relay.listTasks().filter((x) => x.title === "仅云端故障任务").length, 0);
    relay.setPostMode("ok");
    await reloadAndWait("window.__wbReady === true && !!document.querySelector('textarea')");
    const deadline = Date.now() + 8_000;
    while (relay.listTasks().filter((x) => x.title === "仅云端故障任务").length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(relay.listTasks().filter((x) => x.title === "仅云端故障任务").length, 1);

    // Case 3: Lost 504 ACK on creation -> read-only GET confirms landing with strictly 1 POST & honest copy & 0 syncError.
    relay.resetCounts();
    relay.setPostMode("lost504");
    await fillAndSend("/task 丢回执浏览器核对 P1");
    await page.waitFor(`document.body.innerText.includes("云端回执超时，已核对确认同步")`);
    assert.equal(relay.getPostCount(), 1);
    assert.equal(relay.listTasks().filter((x) => x.title === "丢回执浏览器核对").length, 1);

    // Case 4: MobileTasksPane lost-ACK 504 toggle -> confirmed "done" with ZERO residual error banner contradiction!
    await page.evalJson(`document.querySelector('[data-testid="mobile-open-tasks-btn"]').click()`);
    const lostTask = relay.listTasks().find((x) => x.title === "丢回执浏览器核对")!;
    await page.waitFor(`!!document.querySelector('[data-testid="mobile-task-row-${lostTask.id}"]')`);
    relay.setPostMode("lost504");
    await page.evalJson(`document.querySelector('[data-testid="mobile-task-toggle-${lostTask.id}"]').click()`);
    await page.waitFor(`document.querySelector('[data-testid="mobile-task-row-${lostTask.id}"]')?.getAttribute("data-status") === "done" && !document.querySelector('[data-testid="mobile-task-toggle-${lostTask.id}"] [role="checkbox"]')?.disabled`);
    assert.equal(
      await page.evalJson(`!!document.querySelector('[data-testid="mobile-tasks-error"]')`),
      false,
      "confirmed lost-ACK toggle must NOT leave a contradicting error banner on screen",
    );
    assert.equal(relay.listTasks().find((x) => x.id === lostTask.id)?.status, "done");

    // Case 5: Remote edit & remote delete OCC fence — stale rendered row NEVER blindly overwrites or resurrects!
    relay.setPostMode("ok");
    await page.evalJson(`document.querySelector('[data-testid="mobile-tasks-back-btn"]').click()`);
    await page.waitFor(`!!document.querySelector('textarea')`);
    await fillAndSend("/task 待冲突检验任务 P1");
    await page.waitFor(`document.body.innerText.includes("已添加任务：待冲突检验任务")`);
    await fillAndSend("/task 待远端删除任务 P1");
    await page.waitFor(`document.body.innerText.includes("已添加任务：待远端删除任务")`);

    await page.evalJson(`document.querySelector('[data-testid="mobile-open-tasks-btn"]').click()`);
    const editTask = relay.listTasks().find((x) => x.title === "待冲突检验任务")!;
    const delTask = relay.listTasks().find((x) => x.title === "待远端删除任务")!;
    await page.waitFor(`!!document.querySelector('[data-testid="mobile-task-row-${editTask.id}"]') && !!document.querySelector('[data-testid="mobile-task-row-${delTask.id}"]')`);

    // Another device edits `editTask` AND deletes `delTask` on Relay while this H5 screen still shows v1.
    // Also poison shared localStorage with v2 (simulating twoedit/twodelete cross-tab cache update) AND
    // inject Storage.prototype.getItem outage to verify BOTH cross-tab cache and disabled-storage fallback!
    relay.remoteEditTask("待冲突检验任务", { title: "限范围的复盘", notes: "只看发生过退款的门店", priority: "p0" });
    relay.remoteDeleteTask("待远端删除任务");
    await page.evalJson(`(function(editId, delId){
      for (const k of Object.keys(localStorage)) {
        if (!k.startsWith("herdr-pocket-task-board-v1:")) continue;
        const parsed = JSON.parse(localStorage.getItem(k));
        if (parsed?.board?.entries?.["task:" + editId]) parsed.board.entries["task:" + editId].version += 1;
        if (parsed?.board?.entries?.["task:" + delId]) parsed.board.entries["task:" + delId].version += 1;
        localStorage.setItem(k, JSON.stringify(parsed));
      }
      const origGet = Storage.prototype.getItem;
      Storage.prototype.getItem = function(k) {
        if (String(k).startsWith("herdr-pocket-task-board-v1:")) {
          throw new DOMException("Local data unavailable", "InvalidStateError");
        }
        return origGet.call(this, k);
      };
    })(${JSON.stringify(editTask.id)}, ${JSON.stringify(delTask.id)})`);

    // Clicking the stale editTask checkbox must be rejected by OCC (keeping "限范围的复盘" P0 todo, NOT overwriting!).
    await page.evalJson(`document.querySelector('[data-testid="mobile-task-toggle-${editTask.id}"]').click()`);
    await page.waitFor(`document.body.innerText.includes("限范围的复盘")`);
    assert.equal(relay.listTasks().find((x) => x.id === editTask.id)?.title, "限范围的复盘");
    assert.equal(relay.listTasks().find((x) => x.id === editTask.id)?.priority, "p0");
    assert.equal(relay.listTasks().find((x) => x.id === editTask.id)?.status, "todo");
    assert.equal(
      await page.evalJson(`!!document.querySelector('[data-testid="mobile-task-row-${delTask.id}"]')`),
      false,
      "sync after OCC conflict removes the remotely deleted task instead of resurrecting it",
    );
    assert.equal(relay.listTasks().some((x) => x.id === delTask.id), false);

    assert.equal(relay.getLlmCalls(), 0);
    assert.deepEqual(page.pageErrors, []);
  });
});
