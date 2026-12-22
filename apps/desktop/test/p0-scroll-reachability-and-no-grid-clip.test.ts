/**
 * Permanent P0 Real Headless Chrome Scroll Reachability & CSS Layout Invariant Suite (TICK-B8-SCROLL):
 * 1. Real TaskBoardView (1280x720, 1440x900, and narrow 760x720) with 3 regular tasks + 6 assistant
 *    routines (completed + pending): verifies `.tb-month-layout` row height lock on wide screens,
 *    zero `.tb-side-routine-group` flex squashing, full-height routine items, bottom scroll reachability
 *    + `document.elementFromPoint` hit-test on the 6th routine, AND narrow-screen full-layout scrollability.
 * 2. Real TeaHouseSideCardPanel (`.tea-comp-body` wide 1280x720 `.is-wide` & narrow 760x720 stacked)
 *    with 18 DM rooms/peers: verifies `.tea-roster-col` scrolls to the 18th item, center hit-test passes,
 *    and zero clip outside `.tea-side-panel`.
 * 3. Real Markdown split preview (`.viewer-editor-split`, 60 lines) & real AI Browser network inspector
 *    (`.aib-net-body`, 40 network rows in wide & narrow `@container (max-width: 560px)`): verifies both
 *    panes remain strictly height-bounded and independently scrollable to the final item with zero parent
 *    `overflow: hidden` truncation.
 * 4. Pure CSS static invariant scanner over `apps/desktop/src/styles/*.css` (zero `.tsx`/`.jsx` reads):
 *    guards multi-column grid row locks, vertical flex scroll `min-height: 0`, non-shrinking scroll children,
 *    and narrow breakpoint resets permanently against regression.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type Plugin, type ViteDevServer } from "vite";
import { addDaysToDateKey, formatDateKey, type TaskCard } from "../src/lib/taskBoardStore.ts";
import {
  HeadlessCdpSession,
  findHeadlessChromeBinary,
  reserveLoopbackPort,
} from "./_headlessBrowserHelper.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..");
const STYLES_DIR = path.join(DESKTOP_ROOT, "src", "styles");

const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;
const MIN_OVERFLOW_DELTA_PX = 40;
const PIXEL_TOLERANCE_PX = 1.5;
const MIN_ROUTINE_CARD_HEIGHT_PX = 40;
const REGULAR_TASK_COUNT = 3;
const ROUTINE_TASK_COUNT = 6;
const TEA_ROOM_COUNT = 18;
const MD_LINE_COUNT = 60;
const NET_ROW_COUNT = 40;
const NET_BODY_LINE_COUNT = 60;

interface ParsedCssRule {
  file: string;
  line: number;
  selector: string;
  atContext: string[];
  props: Record<string, string>;
}

function parseCssRules(file: string, css: string): ParsedCssRule[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  const rules: ParsedCssRule[] = [];
  const stack: string[] = [];
  let i = 0;
  const n = stripped.length;

  const lineAt = (idx: number): number => {
    let line = 1;
    for (let k = 0; k < idx; k += 1) {
      if (stripped.charCodeAt(k) === 10) line += 1;
    }
    return line;
  };

  while (i < n) {
    while (i < n && /\s/.test(stripped[i]!)) i += 1;
    if (i >= n) break;
    if (stripped[i] === "}") {
      stack.pop();
      i += 1;
      continue;
    }
    const start = i;
    let header = "";
    while (i < n && stripped[i] !== "{" && stripped[i] !== ";" && stripped[i] !== "}") {
      header += stripped[i]!;
      i += 1;
    }
    if (i >= n) break;
    if (stripped[i] === ";") {
      i += 1;
      continue;
    }
    if (stripped[i] === "}") {
      stack.pop();
      i += 1;
      continue;
    }
    header = header.trim().replace(/\s+/g, " ");
    i += 1;
    if (/^@(?:media|container|supports|layer)\b/.test(header)) {
      stack.push(header);
      continue;
    }
    if (/^@(?:-webkit-)?keyframes\b/.test(header)) {
      let depth = 1;
      while (i < n && depth > 0) {
        if (stripped[i] === "{") depth += 1;
        else if (stripped[i] === "}") depth -= 1;
        i += 1;
      }
      continue;
    }
    const bodyStart = i;
    let depth = 1;
    while (i < n && depth > 0) {
      if (stripped[i] === "{") depth += 1;
      else if (stripped[i] === "}") depth -= 1;
      i += 1;
    }
    const body = stripped.slice(bodyStart, i - 1);
    const props: Record<string, string> = {};
    for (const part of body.split(";")) {
      const colon = part.indexOf(":");
      if (colon === -1) continue;
      const key = part.slice(0, colon).trim().toLowerCase();
      const val = part.slice(colon + 1).trim();
      if (key) props[key] = val;
    }
    rules.push({
      file,
      line: lineAt(start),
      selector: header,
      atContext: [...stack],
      props,
    });
  }
  return rules;
}

function buildTaskScrollDataset(todayKey: string, nowTs: number): TaskCard[] {
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const items: TaskCard[] = [];

  for (let i = 1; i <= REGULAR_TASK_COUNT; i += 1) {
    items.push({
      id: `scroll-human-${i}`,
      title: `当日重点任务 #${i}：核查桌面滚动链路`,
      goal: `确认第 ${i} 项常规任务卡片完整展开`,
      dateKey: todayKey,
      scheduledTime: `${String(9 + i).padStart(2, "0")}:00`,
      executor: "human",
      status: i === 1 ? "doing" : "todo",
      priority: i === 1 ? "p0" : "p1",
      source: "manual",
      createdAt: nowTs - (600 - i * 10) * 1000,
      updatedAt: nowTs - i * 10_000,
    });
  }

  for (let i = 1; i <= ROUTINE_TASK_COUNT; i += 1) {
    const completedToday = i <= 3;
    const hour = 8 + i * 2;
    const hhmm = `${String(hour).padStart(2, "0")}:30`;
    items.push({
      id: `scroll-routine-${i}`,
      title: `助理定时巡检 #${i}（${completedToday ? "今日已执行" : "待执行"}）`,
      goal: `验证第 ${i} 项助理定时卡片绝不被压扁裁切且滚动可达`,
      dateKey: completedToday ? tomorrowKey : todayKey,
      scheduledTime: hhmm,
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: [hhmm], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: `preset:scroll_routine_${i}`,
      createdAt: nowTs - (900 - i * 20) * 1000,
      updatedAt: nowTs - i * 20_000,
    });
  }

  return items;
}

function buildTaskInitScript(storageKey: string, payload: string): string {
  return `
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem("herdr-pocket-client-session-v1", JSON.stringify({
      server: "demo://local",
      lastServer: "demo://local",
      deviceName: "Scroll QA Mac",
      deviceId: "demo-scroll-viewer",
      token: "demo-token"
    }));
    localStorage.setItem("herdr-pocket-client-prefs-v1", JSON.stringify({
      theme: "light",
      onboarding: "done",
      tutorialStatus: 2,
      h5LayoutMode: "desktop"
    }));
    localStorage.setItem(${JSON.stringify(storageKey)}, ${JSON.stringify(payload)});
  `;
}

function createScrollHarnessPlugin(): Plugin {
  const teaVirtualUrl = "/__scroll_harness_tea__.tsx";
  const teaVirtualFile = path.join(DESKTOP_ROOT, "__scroll_harness_tea__.tsx");
  const splitVirtualUrl = "/__scroll_harness_split__.tsx";
  const splitVirtualFile = path.join(DESKTOP_ROOT, "__scroll_harness_split__.tsx");

  const teaEntryCode = `
    import React, { useEffect, useState } from "react";
    import { createRoot } from "react-dom/client";
    import "./src/styles/tokens.css";
    import "./src/styles/app.css";
    import "./src/styles/shell.css";
    import "./src/styles/tea-house.css";
    import { ToastProvider } from "./src/components/PocketUI";
    import { TeaHouseSideCardPanel } from "./src/components/TeaHouseSurface";
    import { assistantStore } from "./src/lib/assistant";
    import { settingsStore } from "./src/lib/store";
    import { ensureTeaHouseStarted, teaHouseStore } from "./src/lib/teaHouse";

    settingsStore.set({ server: "demo://local", deviceId: "demo-scroll-viewer", deviceName: "Scroll QA Mac" });
    assistantStore.set((prev) => ({
      ...prev,
      settings: { ...prev.settings, teaHouseEnabled: true },
    }));

    const now = Date.now();
    const selfId = "tea-self-scroll-qa";
    const peers = [];
    const rooms = [];
    const messagesByRoom = {};
    for (let i = 1; i <= ${TEA_ROOM_COUNT}; i += 1) {
      const peerId = "tea-peer-" + String(i).padStart(2, "0");
      const roomId = "tea-dm-" + String(i).padStart(2, "0");
      const name = "茶友伙伴 #" + i;
      peers.push({
        peerIdentityId: peerId,
        displayName: name,
        bio: "滚动可达性验收伙伴 #" + i,
        statusText: "在线 · 测试第 " + i + " 项",
        avatarId: "xiaoyang-classic",
        identityPublicKey: "pk-" + peerId,
        signingPublicKey: "spk-" + peerId,
        fingerprint: "FP-" + String(i).padStart(4, "0"),
        linkedAt: now - i * 60_000,
        online: true,
        specialties: ["架构评审"],
      });
      rooms.push({
        id: roomId,
        kind: "dm",
        title: name,
        createdAt: now - i * 120_000,
        updatedAt: now - i * 30_000,
        members: [
          {
            identityId: selfId,
            displayName: "测试茶客",
            role: "owner",
            joinedAt: now - 3_600_000,
            leftAt: null,
            keyEpoch: 1,
          },
          {
            identityId: peerId,
            displayName: name,
            role: "member",
            joinedAt: now - 3_600_000,
            leftAt: null,
            keyEpoch: 1,
          },
        ],
      });
      messagesByRoom[roomId] = [
        {
          id: "msg-" + roomId + "-1",
          roomId,
          senderIdentityId: peerId,
          senderName: name,
          text: "你好，这是第 " + i + " 个会话的最新消息",
          createdAt: now - i * 30_000,
          verified: true,
          epoch: 1,
        },
      ];
    }

    function seedTeaStore() {
      teaHouseStore.set((prev) => ({
        ...prev,
        ready: true,
        vaultLocked: false,
        isDemoMode: false,
        sideTab: "teahouse",
        sideSubView: "chats",
        sideExpanded: true,
        sideThreadRoomId: rooms[0].id,
        identity: {
          identityId: selfId,
          displayName: "测试茶客",
          bio: "桌面端滚动验收账号",
          statusText: "在线 · 滚动验证中",
          avatarId: "xiaoyang-classic",
          identityPublicKey: "pk-self",
          signingPublicKey: "spk-self",
          fingerprint: "SELF-0001",
          createdAt: now - 86_400_000,
        },
        peers,
        rooms,
        messagesByRoom,
        unreadByRoom: {},
      }));
    }
    seedTeaStore();

    function TeaHarness() {
      const [ready, setReady] = useState(false);
      useEffect(() => {
        let alive = true;
        void ensureTeaHouseStarted()
          .catch(() => {})
          .finally(() => {
            if (!alive) return;
            seedTeaStore();
            setReady(true);
          });
        return () => {
          alive = false;
        };
      }, []);

      return (
        <ToastProvider>
          <div
            data-testid="tea-harness-root"
            style={{
              width: "100vw",
              height: "100vh",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 16,
              boxSizing: "border-box",
              background: "var(--page)",
            }}
          >
            <div
              id="assistant-profile"
              className="v3-dot-card is-tea-side is-tea-wide"
              data-seeded={ready ? "1" : "0"}
              style={{
                position: "relative",
                display: "flex",
                flexDirection: "column",
                height: "560px",
                maxHeight: "calc(100vh - 32px)",
                overflow: "hidden",
              }}
            >
              <TeaHouseSideCardPanel onExpandFull={() => {}} />
            </div>
          </div>
        </ToastProvider>
      );
    }

    createRoot(document.getElementById("root")!).render(<TeaHarness />);
  `;

  const splitEntryCode = `
    import React, { useEffect, useState } from "react";
    import { createRoot } from "react-dom/client";
    import "./src/styles/tokens.css";
    import "./src/styles/app.css";
    import "./src/styles/file-editor.css";
    import "./src/styles/code-viewer.css";
    import "./src/styles/ai-browser.css";
    import type { Agent } from "@herdr-pocket/protocol";
    import { ToastProvider } from "./src/components/PocketUI";
    import { FileViewer } from "./src/views/WorkbenchView";
    import { AiBrowserTabPane } from "./src/components/AiBrowserTabPane";
    import { liveStore, settingsStore } from "./src/lib/store";
    import { DEMO_URL, mockApi } from "./src/lib/mock";
    import { loadMonacoEngine } from "./src/lib/monacoLoader";

    settingsStore.set({ server: DEMO_URL, deviceId: "demo-scroll-viewer", deviceName: "Scroll QA Mac" });

    const DEMO_AGENT: Agent = {
      key: "dev-mac/hc:t1",
      deviceId: "dev-mac",
      source: "hc",
      localId: "t1",
      harness: "codex",
      title: "Scroll QA Agent",
      cwd: "~/work/demo-app",
      status: "idle",
      isShell: false,
      updatedAt: Date.now(),
    };

    liveStore.set((prev) => ({
      ...prev,
      hasSnapshot: true,
      devices: {
        ...prev.devices,
        "dev-mac": {
          id: "dev-mac",
          name: "Demo Mac",
          kind: "host",
          online: true,
          lastSeen: Date.now(),
        },
      },
      agents: {
        ...prev.agents,
        "dev-mac": [DEMO_AGENT],
      },
    }));

    const mdLines = ["# Markdown 分屏滚动验证文档"];
    for (let i = 2; i <= ${MD_LINE_COUNT}; i += 1) {
      if (i === ${MD_LINE_COUNT}) {
        mdLines.push("## LINE-${MD_LINE_COUNT}-SENTINEL 最终可达段落");
      } else {
        mdLines.push("- 第 " + i + " 行内容：验证左右分屏严格受容器高度约束且可独立滚动到底部");
      }
    }
    const MD_CONTENT = mdLines.join("\\n") + "\\n";

    const syntheticNetEntries = Array.from({ length: ${NET_ROW_COUNT} }, (_, idx) => {
      const n = idx + 1;
      return {
        requestId: "req-" + n,
        method: n % 3 === 0 ? "POST" : "GET",
        url: "https://api.example.com/v1/scroll-check/item-" + String(n).padStart(2, "0"),
        status: n === ${NET_ROW_COUNT} ? 200 : n % 7 === 0 ? 500 : 200,
        statusText: "OK",
        mimeType: "application/json",
        resourceType: "Fetch",
        startedAt: Date.now() - (${NET_ROW_COUNT} - n) * 500,
        durationMs: 18 + n,
        encodedDataLength: 1024 + n * 16,
        requestHeaders: { accept: "application/json", "x-seq": String(n) },
        responseHeaders: { "content-type": "application/json; charset=utf-8" },
      };
    });

    const bodyPayloadObj = {
      ok: true,
      sentinel: "NET-BODY-LINE-${NET_BODY_LINE_COUNT}-SENTINEL",
      records: Array.from({ length: ${NET_BODY_LINE_COUNT} }, (_, idx) => ({
        seq: idx + 1,
        label: "payload-row-" + String(idx + 1).padStart(2, "0"),
      })),
    };

    const origMockCall = mockApi.call.bind(mockApi);
    mockApi.call = async (to: string, method: string, params?: Record<string, unknown>) => {
      if (method === "browser.net") {
        const action = String(params?.action ?? "list");
        if (action === "body") {
          const reqId = String(params?.requestId ?? "req-${NET_ROW_COUNT}");
          const hit = syntheticNetEntries.find((e) => e.requestId === reqId) ?? syntheticNetEntries[syntheticNetEntries.length - 1]!;
          return {
            spaceId: "ai-1",
            page: "p1",
            body: {
              requestId: hit.requestId,
              url: hit.url,
              status: hit.status,
              mimeType: hit.mimeType,
              base64Encoded: false,
              body: JSON.stringify(bodyPayloadObj, null, 2),
              json: bodyPayloadObj,
            },
          };
        }
        return {
          spaceId: "ai-1",
          page: "p1",
          requests: syntheticNetEntries,
          total: syntheticNetEntries.length,
        };
      }
      return origMockCall(to, method, params);
    };

    const seedFileReady = mockApi.call("dev-mac", "files.write", {
      agent: DEMO_AGENT.key,
      path: "docs/scroll-split-60.md",
      content: MD_CONTENT,
      encoding: "utf-8",
      force: true,
    });

    function SplitHarness() {
      const [seeded, setSeeded] = useState(false);
      const [mode, setMode] = useState<"md" | "net">("md");
      const [netWidth, setNetWidth] = useState<number>(980);

      useEffect(() => {
        void seedFileReady.then(() => setSeeded(true));
      }, []);

      useEffect(() => {
        (window as any).__scrollSplitHarness = {
          setMode: (next: "md" | "net") => setMode(next),
          setNetWidth: (w: number) => setNetWidth(w),
          revealEditorBottomLine: async () => {
            const monaco = await loadMonacoEngine();
            const eds = monaco.editor.getEditors();
            const ed = eds[eds.length - 1];
            if (!ed) return null;
            ed.layout();
            ed.setPosition({ lineNumber: ${MD_LINE_COUNT}, column: 1 });
            ed.setScrollTop(ed.getScrollHeight());
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            return {
              lineCount: ed.getModel()?.getLineCount() ?? 0,
              scrollTop: ed.getScrollTop(),
              scrollHeight: ed.getScrollHeight(),
              layoutHeight: ed.getLayoutInfo().height,
            };
          },
        };
      }, []);

      if (!seeded) return <div data-testid="split-seeding">seeding...</div>;

      return (
        <ToastProvider>
          <div
            style={{
              width: "100vw",
              height: "100vh",
              padding: 16,
              boxSizing: "border-box",
              background: "var(--page)",
              display: "flex",
              flexDirection: "column",
            }}
          >
            {mode === "md" ? (
              <div
                className="wb-main"
                data-testid="md-harness-shell"
                style={{
                  width: "1040px",
                  height: "460px",
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                  containerType: "inline-size",
                  containerName: "fileviewer",
                }}
              >
                <FileViewer
                  tab={{ path: "docs/scroll-split-60.md", title: "scroll-split-60.md", agentKey: DEMO_AGENT.key }}
                  agent={DEMO_AGENT}
                  active
                />
              </div>
            ) : (
              <div
                data-testid="aib-harness-shell"
                style={{
                  width: netWidth + "px",
                  height: "560px",
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                  border: "1px solid var(--divider)",
                  borderRadius: 12,
                }}
              >
                <AiBrowserTabPane hostId="dev-mac" spaceId="ai-1" title="AI 浏览器" active />
              </div>
            )}
          </div>
        </ToastProvider>
      );
    }

    createRoot(document.getElementById("root")!).render(<SplitHarness />);
  `;

  const makeHtml = (entryUrl: string) => `<!doctype html>
<html lang="zh-CN" data-theme="light">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Scroll Reachability Harness</title>
  </head>
  <body style="margin:0;overflow:hidden;">
    <div id="root"></div>
    <script type="module" src="${entryUrl}"></script>
  </body>
</html>`;

  return {
    name: "herdr-scroll-reachability-harness",
    resolveId(id) {
      if (id === teaVirtualUrl || id === teaVirtualFile) return teaVirtualFile;
      if (id === splitVirtualUrl || id === splitVirtualFile) return splitVirtualFile;
      return null;
    },
    load(id) {
      if (id === teaVirtualFile) return teaEntryCode;
      if (id === splitVirtualFile) return splitEntryCode;
      return null;
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const pathname = (req.url || "").split("?")[0];
        if (pathname === "/scroll-harness-tea.html") {
          const html = await server.transformIndexHtml(pathname, makeHtml(teaVirtualUrl));
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(html);
          return;
        }
        if (pathname === "/scroll-harness-split.html") {
          const html = await server.transformIndexHtml(pathname, makeHtml(splitVirtualUrl));
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(html);
          return;
        }
        next();
      });
    },
  };
}

describe("P0 TICK-B8-SCROLL: Desktop Global Scroll Reachability & No Grid/Flex Clip", () => {
  test("Real Headless Chrome CDP: TaskBoardView wide (1280x720, 1440x900) & narrow (760x720), TeaHouse .tea-comp-body (18 items), Markdown .viewer-editor-split (60 lines) & AI Browser .aib-net-body (40 rows)", async (t) => {
    const chromeBin = findHeadlessChromeBinary();
    if (!chromeBin) {
      t.skip("No Chrome/Chromium binary found on runner");
      return;
    }

    const viteCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "hp-p0-scroll-vite-"));
    let vite: ViteDevServer | null = null;
    let browser: HeadlessCdpSession | null = null;

    t.after(async () => {
      const proc = browser?.proc;
      try {
        proc?.stderr?.removeAllListeners();
        proc?.stderr?.destroy();
        proc?.stdout?.removeAllListeners();
        proc?.stdout?.destroy();
      } catch {
        // ignore
      }
      await browser?.close();
      try {
        proc?.unref?.();
      } catch {
        // ignore
      }
      vite?.httpServer?.closeAllConnections?.();
      await vite?.close();
      fs.rmSync(viteCacheDir, {
        recursive: true,
        force: true,
        maxRetries: CLEANUP_MAX_RETRIES,
        retryDelay: CLEANUP_RETRY_DELAY_MS,
      });
    });

    const vitePort = await reserveLoopbackPort();
    vite = await createViteServer({
      root: DESKTOP_ROOT,
      cacheDir: viteCacheDir,
      plugins: [createScrollHarnessPlugin()],
      server: { host: "127.0.0.1", port: vitePort, strictPort: true },
      logLevel: "silent",
    });
    await vite.listen();
    const baseUrl = `http://127.0.0.1:${vitePort}`;

    browser = await HeadlessCdpSession.launch(chromeBin);
    await browser.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    });

    // ── 1. TaskBoardView: 3 regular tasks + 6 assistant routines at 1280x720, 1440x900, and 760x720 ──
    const todayKey = formatDateKey();
    const nowTs = Date.now();
    const dataset = buildTaskScrollDataset(todayKey, nowTs);
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < dataset.length; i += 1) {
      const task = dataset[i]!;
      entries[`task:${task.id}`] = {
        kind: "task",
        id: task.id,
        version: i + 1,
        savedAt: nowTs,
        mutation: `scroll-seed-${i + 1}`,
        value: task,
      };
    }
    const demoOwnerKey = JSON.stringify(["demo://local", "demo-scroll-viewer"]);
    const boardStorageKey = `herdr-pocket-task-board-v1:${demoOwnerKey}`;
    const boardPayload = JSON.stringify({
      board: { cursor: dataset.length, entries },
      feeds: [],
    });

    await browser.setViewport(1280, 720);
    const initScript = await browser.send("Page.addScriptToEvaluateOnNewDocument", {
      source: buildTaskInitScript(boardStorageKey, boardPayload),
    });
    await browser.goto(`${baseUrl}/`);
    await browser.waitFor(`(() => {
      const later = [...document.querySelectorAll("button")].find((b) => (b.textContent || "").trim() === "稍后再说");
      if (later instanceof HTMLElement) later.click();
      const entry = document.querySelector('[data-testid="sidebar-tasks-entry"]');
      if (entry instanceof HTMLElement && entry.getClientRects().length > 0) {
        entry.click();
        return true;
      }
      return Boolean(document.querySelector('[data-testid="task-board-view"]'));
    })()`);
    await browser.waitFor(`Boolean(document.querySelector('[data-testid="task-month-layout"]'))`);
    await browser.waitFor(`document.querySelectorAll('[data-testid="task-side-routine-group"] .tb-day-item').length === ${ROUTINE_TASK_COUNT}`);
    await browser.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: initScript.identifier });

    for (const [vpW, vpH] of [
      [1280, 720],
      [1440, 900],
    ] as const) {
      await browser.setViewport(vpW, vpH);
      await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const wideAudit = await browser.evalJson(`(async () => {
        const layout = document.querySelector('[data-testid="task-month-layout"]');
        const side = document.querySelector('.tb-month-side');
        const list = document.querySelector('.tb-side-list');
        const group = document.querySelector('[data-testid="task-side-routine-group"]');
        if (!(layout instanceof HTMLElement) || !(side instanceof HTMLElement) || !(list instanceof HTMLElement) || !(group instanceof HTMLElement)) {
          return { error: "missing taskboard elements" };
        }
        list.scrollTop = 0;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const layoutCs = getComputedStyle(layout);
        const groupCs = getComputedStyle(group);
        const layoutRect = layout.getBoundingClientRect();
        const sideRect = side.getBoundingClientRect();
        const groupRect = group.getBoundingClientRect();
        const rowTracks = layoutCs.gridTemplateRows.trim().split(/\\s+/).map((v) => parseFloat(v));
        const routineCards = [...group.querySelectorAll('.tb-day-item')];
        const cardHeights = routineCards.map((el) => el.getBoundingClientRect().height);

        const scrollHeight = list.scrollHeight;
        const clientHeight = list.clientHeight;
        list.scrollTop = scrollHeight;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const listRect = list.getBoundingClientRect();
        const lastCard = routineCards[routineCards.length - 1];
        const lastRect = lastCard.getBoundingClientRect();
        const cx = lastRect.left + lastRect.width / 2;
        const cy = lastRect.top + lastRect.height / 2;
        const hitEl = document.elementFromPoint(cx, cy);
        const hitSelf = Boolean(hitEl && (hitEl === lastCard || lastCard.contains(hitEl)));

        return {
          rowTracks,
          layoutH: layoutRect.height,
          sideH: sideRect.height,
          groupFlexShrink: groupCs.flexShrink,
          groupH: groupRect.height,
          routineCount: routineCards.length,
          cardHeights,
          scrollHeight,
          clientHeight,
          scrollTopAfter: list.scrollTop,
          lastRect: { top: lastRect.top, bottom: lastRect.bottom, height: lastRect.height },
          listRect: { top: listRect.top, bottom: listRect.bottom },
          hitSelf,
          hitTag: hitEl ? hitEl.tagName + "." + (hitEl.className || "") : null,
        };
      })()`);

      assert.equal(wideAudit.error, undefined, `TaskBoard ${vpW}x${vpH} audit error: ${wideAudit.error}`);
      assert.equal(wideAudit.rowTracks.length, 1, `TaskBoard ${vpW}x${vpH}: .tb-month-layout must lock to 1 row track`);
      assert.ok(
        Math.abs(wideAudit.rowTracks[0] - wideAudit.layoutH) <= PIXEL_TOLERANCE_PX,
        `TaskBoard ${vpW}x${vpH}: gridTemplateRows (${wideAudit.rowTracks[0]}px) must match container height (${wideAudit.layoutH}px)`,
      );
      assert.ok(
        wideAudit.sideH <= wideAudit.layoutH + PIXEL_TOLERANCE_PX,
        `TaskBoard ${vpW}x${vpH}: .tb-month-side (${wideAudit.sideH}px) must not overflow .tb-month-layout (${wideAudit.layoutH}px)`,
      );
      assert.equal(wideAudit.groupFlexShrink, "0", `TaskBoard ${vpW}x${vpH}: .tb-side-routine-group must have flex-shrink: 0`);
      assert.equal(wideAudit.routineCount, ROUTINE_TASK_COUNT);
      const sumCardH = wideAudit.cardHeights.reduce((acc: number, h: number) => acc + h, 0);
      assert.ok(
        wideAudit.groupH >= sumCardH,
        `TaskBoard ${vpW}x${vpH}: .tb-side-routine-group (${wideAudit.groupH}px) must not squash its ${ROUTINE_TASK_COUNT} cards (sum=${sumCardH}px)`,
      );
      for (let i = 0; i < wideAudit.cardHeights.length; i += 1) {
        assert.ok(
          wideAudit.cardHeights[i] >= MIN_ROUTINE_CARD_HEIGHT_PX,
          `TaskBoard ${vpW}x${vpH}: routine card #${i + 1} height ${wideAudit.cardHeights[i]}px must be unclipped (>= ${MIN_ROUTINE_CARD_HEIGHT_PX}px)`,
        );
      }
      assert.ok(
        wideAudit.scrollHeight > wideAudit.clientHeight + MIN_OVERFLOW_DELTA_PX,
        `TaskBoard ${vpW}x${vpH}: .tb-side-list must overflow vertically (scrollHeight=${wideAudit.scrollHeight}, clientHeight=${wideAudit.clientHeight})`,
      );
      assert.ok(wideAudit.scrollTopAfter > 0, `TaskBoard ${vpW}x${vpH}: .tb-side-list must actually scroll`);
      assert.ok(
        wideAudit.lastRect.bottom <= wideAudit.listRect.bottom + PIXEL_TOLERANCE_PX &&
          wideAudit.lastRect.top >= wideAudit.listRect.top - PIXEL_TOLERANCE_PX,
        `TaskBoard ${vpW}x${vpH}: 6th routine card must lie strictly within .tb-side-list viewport after scrolling to bottom (${JSON.stringify(wideAudit.lastRect)} vs ${JSON.stringify(wideAudit.listRect)})`,
      );
      assert.equal(
        wideAudit.hitSelf,
        true,
        `TaskBoard ${vpW}x${vpH}: elementFromPoint at 6th routine center must hit card or descendant (got ${wideAudit.hitTag})`,
      );
    }

    // Narrow 760x720 stacked TaskBoardView: .tb-month-layout itself scrolls to 6th routine
    await browser.setViewport(760, 720);
    await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const narrowTaskAudit = await browser.evalJson(`(async () => {
      const layout = document.querySelector('[data-testid="task-month-layout"]');
      const main = document.querySelector('.tb-month-main');
      const side = document.querySelector('.tb-month-side');
      const list = document.querySelector('.tb-side-list');
      const group = document.querySelector('[data-testid="task-side-routine-group"]');
      if (!(layout instanceof HTMLElement) || !(group instanceof HTMLElement)) {
        return { error: "missing narrow taskboard elements" };
      }
      const layoutCs = getComputedStyle(layout);
      const colTracks = layoutCs.gridTemplateColumns.trim().split(/\\s+/);
      const rowTracks = layoutCs.gridTemplateRows.trim().split(/\\s+/).map((v) => parseFloat(v));
      const scrollHeight = layout.scrollHeight;
      const clientHeight = layout.clientHeight;
      layout.scrollTop = scrollHeight;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const layoutRect = layout.getBoundingClientRect();
      const mainRect = main ? main.getBoundingClientRect() : null;
      const sideRect = side ? side.getBoundingClientRect() : null;
      const routineCards = [...group.querySelectorAll('.tb-day-item')];
      const lastCard = routineCards[routineCards.length - 1];
      const lastRect = lastCard.getBoundingClientRect();
      const cx = lastRect.left + lastRect.width / 2;
      const cy = lastRect.top + lastRect.height / 2;
      const hitEl = document.elementFromPoint(cx, cy);
      const hitSelf = Boolean(hitEl && (hitEl === lastCard || lastCard.contains(hitEl)));
      return {
        overflowY: layoutCs.overflowY,
        colTrackCount: colTracks.length,
        rowTracks,
        scrollHeight,
        clientHeight,
        scrollTopAfter: layout.scrollTop,
        mainH: mainRect?.height,
        mainScrollH: main?.scrollHeight,
        sideH: sideRect?.height,
        listH: list?.clientHeight,
        listScrollH: list?.scrollHeight,
        groupH: group.getBoundingClientRect().height,
        lastRect: { top: lastRect.top, bottom: lastRect.bottom, height: lastRect.height },
        layoutRect: { top: layoutRect.top, bottom: layoutRect.bottom, height: layoutRect.height },
        hitSelf,
        hitTag: hitEl ? hitEl.tagName + "." + (hitEl.className || "") : null,
      };
    })()`);

    assert.equal(narrowTaskAudit.error, undefined);
    assert.equal(narrowTaskAudit.colTrackCount, 1, "Narrow 760x720 .tb-month-layout must stack into 1 column");
    assert.equal(narrowTaskAudit.overflowY, "auto", "Narrow 760x720 .tb-month-layout must enable overflow-y: auto");
    assert.ok(narrowTaskAudit.rowTracks.length >= 2, `Narrow 760x720 .tb-month-layout must have 2 stacked rows (got ${JSON.stringify(narrowTaskAudit.rowTracks)})`);
    assert.ok(
      narrowTaskAudit.scrollHeight > narrowTaskAudit.clientHeight + MIN_OVERFLOW_DELTA_PX,
      `Narrow 760x720 .tb-month-layout must overflow vertically (audit=${JSON.stringify(narrowTaskAudit)})`,
    );
    assert.ok(narrowTaskAudit.scrollTopAfter > 0, "Narrow 760x720 .tb-month-layout must scroll down");
    assert.ok(
      narrowTaskAudit.lastRect.bottom <= narrowTaskAudit.layoutRect.bottom + PIXEL_TOLERANCE_PX &&
        narrowTaskAudit.lastRect.top >= narrowTaskAudit.layoutRect.top - PIXEL_TOLERANCE_PX,
      `Narrow 760x720: 6th routine card must be visible after scrolling .tb-month-layout (${JSON.stringify(narrowTaskAudit.lastRect)} vs ${JSON.stringify(narrowTaskAudit.layoutRect)})`,
    );
    assert.equal(
      narrowTaskAudit.hitSelf,
      true,
      `Narrow 760x720: elementFromPoint at 6th routine center must hit card or descendant (got ${narrowTaskAudit.hitTag})`,
    );

    // ── 2. TeaHouse .tea-comp-body: 18 DM rooms at wide 1280x720 (.is-wide) & narrow 760x720 ──
    await browser.setViewport(1280, 720);
    await browser.goto(`${baseUrl}/scroll-harness-tea.html`);
    await browser.waitFor(`document.querySelector('#assistant-profile[data-seeded="1"]') !== null`);
    await browser.waitFor(`document.querySelectorAll('[data-testid="tea-side-dm-row"]').length === ${TEA_ROOM_COUNT}`);

    for (const [vpW, vpH, expectStacked] of [
      [1280, 720, false],
      [760, 720, true],
    ] as const) {
      await browser.setViewport(vpW, vpH);
      await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const teaAudit = await browser.evalJson(`(async () => {
        const panel = document.querySelector('.tea-side-panel');
        const body = document.querySelector('.tea-comp-body');
        const roster = document.querySelector('.tea-roster-col');
        const thread = document.querySelector('.tea-side-thread, .tea-thread-col');
        if (!(panel instanceof HTMLElement) || !(body instanceof HTMLElement) || !(roster instanceof HTMLElement) || !(thread instanceof HTMLElement)) {
          return { error: "missing tea-house split elements" };
        }
        roster.scrollTop = 0;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const bodyCs = getComputedStyle(body);
        const colTracks = bodyCs.gridTemplateColumns.trim().split(/\\s+/);
        const rowTracks = bodyCs.gridTemplateRows.trim().split(/\\s+/).map((v) => parseFloat(v));
        const panelRect = panel.getBoundingClientRect();
        const bodyRect = body.getBoundingClientRect();
        const rosterRect = roster.getBoundingClientRect();
        const threadRect = thread.getBoundingClientRect();

        const scrollHeight = roster.scrollHeight;
        const clientHeight = roster.clientHeight;
        const rows = [...document.querySelectorAll('[data-testid="tea-side-dm-row"]')];
        const lastRow = rows[rows.length - 1];
        lastRow.scrollIntoView({ block: "end" });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const lastRect = lastRow.getBoundingClientRect();
        const cx = lastRect.left + lastRect.width / 2;
        const cy = lastRect.top + lastRect.height / 2;
        const hitEl = document.elementFromPoint(cx, cy);
        const hitSelf = Boolean(hitEl && (hitEl === lastRow || lastRow.contains(hitEl)));

        return {
          colTrackCount: colTracks.length,
          rowTracks,
          panelRect: { top: panelRect.top, bottom: panelRect.bottom, height: panelRect.height },
          bodyRect: { top: bodyRect.top, bottom: bodyRect.bottom, height: bodyRect.height },
          rosterRect: { top: rosterRect.top, bottom: rosterRect.bottom, height: rosterRect.height },
          threadRect: { top: threadRect.top, bottom: threadRect.bottom, height: threadRect.height },
          scrollHeight,
          clientHeight,
          scrollTopAfter: roster.scrollTop,
          rowCount: rows.length,
          lastRect: { top: lastRect.top, bottom: lastRect.bottom, height: lastRect.height },
          hitSelf,
          hitTag: hitEl ? hitEl.tagName + "." + (hitEl.className || "") : null,
        };
      })()`);

      assert.equal(teaAudit.error, undefined, `TeaHouse ${vpW}x${vpH} error: ${teaAudit.error}`);
      assert.equal(teaAudit.rowCount, TEA_ROOM_COUNT);
      if (!expectStacked) {
        assert.equal(teaAudit.colTrackCount, 2, "Wide TeaHouse .is-wide .tea-comp-body must render 2 columns");
        assert.equal(teaAudit.rowTracks.length, 1, "Wide TeaHouse .tea-comp-body must lock to 1 row");
      } else {
        assert.equal(teaAudit.colTrackCount, 1, "Narrow 760x720 TeaHouse .is-wide .tea-comp-body must stack to 1 column");
        assert.equal(teaAudit.rowTracks.length, 2, "Narrow 760x720 TeaHouse .is-wide .tea-comp-body must lock to 2 bounded rows");
        assert.ok(
          teaAudit.rosterRect.bottom <= teaAudit.threadRect.top + PIXEL_TOLERANCE_PX,
          `Narrow TeaHouse: roster bottom (${teaAudit.rosterRect.bottom}) must not overlap thread top (${teaAudit.threadRect.top})`,
        );
      }
      assert.ok(
        teaAudit.rosterRect.bottom <= teaAudit.panelRect.bottom + PIXEL_TOLERANCE_PX &&
          teaAudit.threadRect.bottom <= teaAudit.panelRect.bottom + PIXEL_TOLERANCE_PX,
        `TeaHouse ${vpW}x${vpH}: both columns must stay strictly within .tea-side-panel bounds`,
      );
      assert.ok(
        teaAudit.scrollHeight > teaAudit.clientHeight + MIN_OVERFLOW_DELTA_PX,
        `TeaHouse ${vpW}x${vpH}: .tea-roster-col must overflow vertically (scrollHeight=${teaAudit.scrollHeight}, clientHeight=${teaAudit.clientHeight})`,
      );
      assert.ok(teaAudit.scrollTopAfter > 0, `TeaHouse ${vpW}x${vpH}: .tea-roster-col must scroll to bottom`);
      assert.ok(
        teaAudit.lastRect.bottom <= teaAudit.rosterRect.bottom + PIXEL_TOLERANCE_PX &&
          teaAudit.lastRect.bottom <= teaAudit.panelRect.bottom + PIXEL_TOLERANCE_PX &&
          teaAudit.lastRect.top >= teaAudit.rosterRect.top - PIXEL_TOLERANCE_PX,
        `TeaHouse ${vpW}x${vpH}: 18th DM row must lie strictly inside .tea-roster-col & .tea-side-panel after scroll`,
      );
      assert.equal(
        teaAudit.hitSelf,
        true,
        `TeaHouse ${vpW}x${vpH}: elementFromPoint at 18th DM row center must hit row or descendant (got ${teaAudit.hitTag})`,
      );
    }

    // ── 3A. Markdown Split Preview (.viewer-editor-split, 60 lines) ──
    await browser.setViewport(1280, 720);
    await browser.goto(`${baseUrl}/scroll-harness-split.html`);
    await browser.waitFor(`document.querySelector('[data-testid="md-harness-shell"]') !== null`);
    await browser.waitFor(`document.querySelector('.viewer-head .segmented button') !== null`);
    await browser.evalJson(`(() => {
      const btn = [...document.querySelectorAll('.viewer-head .segmented button')].find((b) => (b.textContent || '').trim() === '编辑');
      btn?.click();
    })()`);
    await browser.waitFor(`document.querySelector('[data-testid="pocket-monaco-editor"][data-monaco-ready="1"]') !== null`);
    await browser.evalJson(`document.querySelector('[data-testid="md-split-preview-toggle"]')?.click()`);
    await browser.waitFor(`document.querySelector('[data-testid="md-split-preview-layout"]') !== null && document.querySelector('[data-testid="md-split-preview-pane"]') !== null`);

    const mdAudit = await browser.evalJson(`(async () => {
      const shell = document.querySelector('[data-testid="md-harness-shell"]');
      const split = document.querySelector('[data-testid="md-split-preview-layout"]');
      const leftPane = split?.querySelector('.viewer-editor-split-pane');
      const preview = document.querySelector('[data-testid="md-split-preview-pane"]');
      if (!(shell instanceof HTMLElement) || !(split instanceof HTMLElement) || !(leftPane instanceof HTMLElement) || !(preview instanceof HTMLElement)) {
        return { error: "missing md split elements" };
      }
      const editorScroll = await window.__scrollSplitHarness.revealEditorBottomLine();
      preview.scrollTop = preview.scrollHeight;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const shellRect = shell.getBoundingClientRect();
      const splitRect = split.getBoundingClientRect();
      const leftRect = leftPane.getBoundingClientRect();
      const previewRect = preview.getBoundingClientRect();
      const sentinel = [...preview.querySelectorAll('h2, p, li')].find((el) => (el.textContent || '').includes('LINE-${MD_LINE_COUNT}-SENTINEL'));
      const sentinelRect = sentinel ? sentinel.getBoundingClientRect() : null;
      let hitSelf = false;
      if (sentinel && sentinelRect) {
        const cx = sentinelRect.left + Math.min(sentinelRect.width / 2, 120);
        const cy = sentinelRect.top + sentinelRect.height / 2;
        const hitEl = document.elementFromPoint(cx, cy);
        hitSelf = Boolean(hitEl && (hitEl === sentinel || sentinel.contains(hitEl)));
      }
      return {
        shellRect: { bottom: shellRect.bottom, height: shellRect.height },
        splitRect: { top: splitRect.top, bottom: splitRect.bottom, height: splitRect.height },
        leftRect: { top: leftRect.top, bottom: leftRect.bottom, height: leftRect.height },
        previewRect: { top: previewRect.top, bottom: previewRect.bottom, height: previewRect.height },
        previewScrollHeight: preview.scrollHeight,
        previewClientHeight: preview.clientHeight,
        previewScrollTop: preview.scrollTop,
        sentinelRect: sentinelRect ? { top: sentinelRect.top, bottom: sentinelRect.bottom } : null,
        hitSelf,
        editorScroll,
      };
    })()`);

    assert.equal(mdAudit.error, undefined, `Markdown split audit error: ${mdAudit.error}`);
    assert.ok(
      mdAudit.leftRect.height <= mdAudit.splitRect.height + PIXEL_TOLERANCE_PX &&
        mdAudit.previewRect.height <= mdAudit.splitRect.height + PIXEL_TOLERANCE_PX,
      `Markdown .viewer-editor-split: both panes must stay strictly bounded by split height (left=${mdAudit.leftRect.height}, preview=${mdAudit.previewRect.height}, split=${mdAudit.splitRect.height})`,
    );
    assert.ok(
      mdAudit.splitRect.bottom <= mdAudit.shellRect.bottom + PIXEL_TOLERANCE_PX,
      `Markdown .viewer-editor-split must not overflow parent shell`,
    );
    assert.ok(
      mdAudit.previewScrollHeight > mdAudit.previewClientHeight + MIN_OVERFLOW_DELTA_PX,
      `Markdown split preview must overflow vertically (scrollHeight=${mdAudit.previewScrollHeight}, clientHeight=${mdAudit.previewClientHeight})`,
    );
    assert.ok(mdAudit.previewScrollTop > 0, "Markdown split preview must scroll to bottom");
    assert.ok(mdAudit.sentinelRect, "Markdown line 60 sentinel must render in preview pane");
    assert.ok(
      mdAudit.sentinelRect.bottom <= mdAudit.previewRect.bottom + PIXEL_TOLERANCE_PX &&
        mdAudit.sentinelRect.top >= mdAudit.previewRect.top - PIXEL_TOLERANCE_PX,
      `Markdown line 60 sentinel must be 100% visible inside preview viewport (${JSON.stringify(mdAudit.sentinelRect)} vs ${JSON.stringify(mdAudit.previewRect)})`,
    );
    assert.equal(mdAudit.hitSelf, true, "Markdown line 60 sentinel must pass elementFromPoint hit-test");
    assert.ok(
      mdAudit.editorScroll && mdAudit.editorScroll.lineCount >= MD_LINE_COUNT && mdAudit.editorScroll.scrollTop > 0,
      `Monaco left split pane must independently scroll to line ${MD_LINE_COUNT} (${JSON.stringify(mdAudit.editorScroll)})`,
    );

    // ── 3B. AI Browser Network Panel (.aib-net-body, 40 rows, wide & narrow container) ──
    await browser.evalJson(`window.__scrollSplitHarness.setMode("net")`);
    await browser.waitFor(`document.querySelector('[data-testid="aib-harness-shell"]') !== null`);
    await browser.waitFor(`document.querySelector('button[aria-label="更多浏览器操作"]') !== null`);
    await browser.evalJson(`document.querySelector('button[aria-label="更多浏览器操作"]')?.click()`);
    await browser.waitFor(`[...document.querySelectorAll('[role="menuitemcheckbox"]')].some((el) => (el.textContent || '').includes('网络抓包'))`);
    await browser.evalJson(`(() => {
      const item = [...document.querySelectorAll('[role="menuitemcheckbox"]')].find((el) => (el.textContent || '').includes('网络抓包'));
      item?.click();
    })()`);
    await browser.waitFor(`document.querySelectorAll('[data-testid="ai-browser-net-drawer"] .aib-net-row').length === ${NET_ROW_COUNT}`);

    for (const [containerW, expectStacked] of [
      [980, false],
      [480, true],
    ] as const) {
      await browser.evalJson(`window.__scrollSplitHarness.setNetWidth(${containerW})`);
      await browser.evalJson("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");

      const netAudit = await browser.evalJson(`(async () => {
        const drawer = document.querySelector('[data-testid="ai-browser-net-drawer"]');
        const body = drawer?.querySelector('.aib-net-body');
        const list = body?.querySelector('.aib-net-list');
        const detail = body?.querySelector('.aib-net-detail');
        if (!(drawer instanceof HTMLElement) || !(body instanceof HTMLElement) || !(list instanceof HTMLElement) || !(detail instanceof HTMLElement)) {
          return { error: "missing aib-net-body elements" };
        }
        const bodyCs = getComputedStyle(body);
        const colTracks = bodyCs.gridTemplateColumns.trim().split(/\\s+/);
        const rowTracks = bodyCs.gridTemplateRows.trim().split(/\\s+/).map((v) => parseFloat(v));

        list.scrollTop = list.scrollHeight;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

        const drawerRect = drawer.getBoundingClientRect();
        const bodyRect = body.getBoundingClientRect();
        const listRect = list.getBoundingClientRect();
        const detailRect = detail.getBoundingClientRect();
        const rows = [...list.querySelectorAll('.aib-net-row')];
        const lastRow = rows[rows.length - 1];
        const lastRect = lastRow.getBoundingClientRect();
        const cx = lastRect.left + lastRect.width / 2;
        const cy = lastRect.top + lastRect.height / 2;
        const hitEl = document.elementFromPoint(cx, cy);
        const hitSelf = Boolean(hitEl && (hitEl === lastRow || lastRow.contains(hitEl)));

        lastRow.click();
        return {
          colTrackCount: colTracks.length,
          rowTracks,
          drawerRect: { top: drawerRect.top, bottom: drawerRect.bottom, height: drawerRect.height },
          bodyRect: { top: bodyRect.top, bottom: bodyRect.bottom, height: bodyRect.height },
          listRect: { top: listRect.top, bottom: listRect.bottom, height: listRect.height },
          detailRect: { top: detailRect.top, bottom: detailRect.bottom, height: detailRect.height },
          listScrollHeight: list.scrollHeight,
          listClientHeight: list.clientHeight,
          listScrollTop: list.scrollTop,
          rowCount: rows.length,
          lastRect: { top: lastRect.top, bottom: lastRect.bottom },
          hitSelf,
          hitTag: hitEl ? hitEl.tagName + "." + (hitEl.className || "") : null,
        };
      })()`);

      assert.equal(netAudit.error, undefined, `aib-net-body (${containerW}px) error: ${netAudit.error}`);
      assert.equal(netAudit.rowCount, NET_ROW_COUNT);
      if (!expectStacked) {
        assert.equal(netAudit.colTrackCount, 2, "Wide .aib-net-body must render 2 side-by-side columns");
        assert.equal(netAudit.rowTracks.length, 1, "Wide .aib-net-body must lock to 1 row");
      } else {
        assert.equal(netAudit.colTrackCount, 1, "Narrow 480px .aib-net-body must stack to 1 column");
        assert.equal(netAudit.rowTracks.length, 2, "Narrow 480px .aib-net-body must lock to 2 bounded rows");
        assert.ok(
          netAudit.listRect.bottom <= netAudit.detailRect.top + PIXEL_TOLERANCE_PX,
          `Narrow .aib-net-body: list bottom (${netAudit.listRect.bottom}) must not overlap detail top (${netAudit.detailRect.top})`,
        );
      }
      assert.ok(
        netAudit.listRect.bottom <= netAudit.bodyRect.bottom + PIXEL_TOLERANCE_PX &&
          netAudit.detailRect.bottom <= netAudit.bodyRect.bottom + PIXEL_TOLERANCE_PX &&
          netAudit.bodyRect.bottom <= netAudit.drawerRect.bottom + PIXEL_TOLERANCE_PX,
        `aib-net-body (${containerW}px): both panes must remain strictly bounded inside drawer`,
      );
      assert.ok(
        netAudit.listScrollHeight > netAudit.listClientHeight + MIN_OVERFLOW_DELTA_PX,
        `aib-net-body (${containerW}px): .aib-net-list must overflow vertically`,
      );
      assert.ok(netAudit.listScrollTop > 0, `aib-net-body (${containerW}px): .aib-net-list must scroll to bottom`);
      assert.ok(
        netAudit.lastRect.bottom <= netAudit.listRect.bottom + PIXEL_TOLERANCE_PX &&
          netAudit.lastRect.top >= netAudit.listRect.top - PIXEL_TOLERANCE_PX,
        `aib-net-body (${containerW}px): 40th network row must be fully visible after scroll`,
      );
      assert.equal(
        netAudit.hitSelf,
        true,
        `aib-net-body (${containerW}px): elementFromPoint at 40th row center must hit row or descendant (got ${netAudit.hitTag})`,
      );

      // Verify right/bottom detail code pane also scrolls independently to bottom without overflowing container
      await browser.waitFor(`(document.querySelector('.aib-net-code')?.textContent || '').includes('NET-BODY-LINE-${NET_BODY_LINE_COUNT}-SENTINEL')`);
      const detailScrollAudit = await browser.evalJson(`(async () => {
        const body = document.querySelector('.aib-net-body');
        const detail = document.querySelector('.aib-net-detail');
        const code = document.querySelector('.aib-net-code');
        if (!(body instanceof HTMLElement) || !(detail instanceof HTMLElement) || !(code instanceof HTMLElement)) {
          return { error: "missing detail code" };
        }
        code.scrollTop = code.scrollHeight;
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const bodyRect = body.getBoundingClientRect();
        const detailRect = detail.getBoundingClientRect();
        const codeRect = code.getBoundingClientRect();
        return {
          bodyBottom: bodyRect.bottom,
          detailBottom: detailRect.bottom,
          codeBottom: codeRect.bottom,
          scrollHeight: code.scrollHeight,
          clientHeight: code.clientHeight,
          scrollTop: code.scrollTop,
        };
      })()`);
      assert.equal(detailScrollAudit.error, undefined);
      assert.ok(
        detailScrollAudit.scrollHeight > detailScrollAudit.clientHeight + MIN_OVERFLOW_DELTA_PX,
        `aib-net-code (${containerW}px): detail response body must overflow vertically`,
      );
      assert.ok(detailScrollAudit.scrollTop > 0, `aib-net-code (${containerW}px): detail response body must scroll to bottom`);
      assert.ok(
        detailScrollAudit.detailBottom <= detailScrollAudit.bodyBottom + PIXEL_TOLERANCE_PX &&
          detailScrollAudit.codeBottom <= detailScrollAudit.detailBottom + PIXEL_TOLERANCE_PX,
        `aib-net-code (${containerW}px): detail scroll must never exceed .aib-net-body bounds (${JSON.stringify(detailScrollAudit)})`,
      );
    }

    assert.deepEqual(browser.pageErrors, [], `Zero uncaught page errors expected: ${JSON.stringify(browser.pageErrors)}`);
  });

  test("Pure CSS Static Scroll-Chain Invariant Scanner over apps/desktop/src/styles/*.css (zero .tsx/.jsx reads)", () => {
    const cssFiles = fs
      .readdirSync(STYLES_DIR)
      .filter((f) => f.endsWith(".css"))
      .sort();
    assert.ok(cssFiles.length >= 20, "Expected desktop CSS stylesheets directory to be populated");

    const allRules: ParsedCssRule[] = [];
    for (const file of cssFiles) {
      const text = fs.readFileSync(path.join(STYLES_DIR, file), "utf8");
      allRules.push(...parseCssRules(file, text));
    }

    // 1. Every multi-column display:grid + flex:1 + overflow:hidden container MUST declare grid-template-rows
    const gridDeadlockViolations: string[] = [];
    for (const rule of allRules) {
      const p = rule.props;
      if (p.display !== "grid") continue;
      const hasFlex1 = Boolean(p.flex && /^1\b/.test(p.flex));
      const hasOvHidden = p.overflow === "hidden" || p["overflow-y"] === "hidden";
      const hasCols = Boolean(p["grid-template-columns"]);
      if (hasFlex1 && hasOvHidden && hasCols && !p["grid-template-rows"]) {
        gridDeadlockViolations.push(`${rule.file}:${rule.line} ${rule.selector}`);
      }
    }
    assert.deepEqual(
      gridDeadlockViolations,
      [],
      `Height-constrained flex:1 + overflow:hidden CSS grids missing grid-template-rows:\n${gridDeadlockViolations.join("\n")}`,
    );

    // 2. Every non-fixed-height flex-direction:column + overflow-y:auto|scroll rule MUST declare min-height: 0
    // Explicit allowlist kept empty after global remediation (only non-flex top-level viewport roots with explicit justification may ever be listed).
    const FLEX_COL_SCROLL_MIN_HEIGHT_ALLOWLIST = new Set<string>([]);
    const missingMinHeightViolations: string[] = [];
    for (const rule of allRules) {
      const p = rule.props;
      if (p["flex-direction"] !== "column") continue;
      const ovY = p["overflow-y"] || p.overflow || "";
      const yToken = ovY.split(/\s+/).slice(-1)[0] || "";
      if (yToken !== "auto" && yToken !== "scroll") continue;
      const hasFixedHeight = Boolean(p.height && p.height !== "auto" && !p.height.includes("%"));
      if (hasFixedHeight) continue;
      const hasMinH0 = p["min-height"] === "0" || p["min-height"] === "0px";
      if (!hasMinH0 && !FLEX_COL_SCROLL_MIN_HEIGHT_ALLOWLIST.has(`${rule.file}:${rule.selector}`)) {
        missingMinHeightViolations.push(`${rule.file}:${rule.line} ${rule.selector} (min-height=${p["min-height"] || "MISSING"})`);
      }
    }
    assert.deepEqual(
      missingMinHeightViolations,
      [],
      `Vertical flex scroll containers missing min-height: 0:\n${missingMinHeightViolations.join("\n")}`,
    );

    // 3. Key vertical flex scroll containers MUST guard direct children with flex-shrink: 0
    const requiredShrinkZeroContainers = [
      ".tb-side-list",
      ".tb-col-list",
      ".tb-drawer-scroll",
      ".tea-roster-col",
      ".sdk-md-list",
      ".v3-ump-list",
      ".v3-asst-sheet-scroll",
      ".v3-asst-rail",
      ".v3-help-scroll",
      ".amm-list-col",
      ".btw-drawer-body",
      ".portal-reveal-items",
      ".folder-exp-side",
      ".cmdk-list",
      ".mm-pick-list",
      ".xy-scan-list",
      ".pv-rail-list",
      ".pv-harness-sessions",
      ".rwm-list",
      ".srec-list",
      ".tea-group-members-list",
      ".tea-member-pick-list",
      ".sub-pop-body",
      ".port-pop-list",
      ".act-body",
      ".composer-queue-shelf",
    ];
    const shrinkZeroChildSelectors = new Set(
      allRules
        .filter((r) => r.props["flex-shrink"] === "0")
        .flatMap((r) => r.selector.split(",").map((s) => s.trim())),
    );
    const missingShrinkGuards = requiredShrinkZeroContainers.filter(
      (sel) => !shrinkZeroChildSelectors.has(`${sel} > *`),
    );
    assert.deepEqual(
      missingShrinkGuards,
      [],
      `Vertical flex scroll containers missing "> * { flex-shrink: 0; }": ${missingShrinkGuards.join(", ")}`,
    );

    for (const explicitChild of [".tb-side-routine-group", ".tb-day-item"]) {
      const hasExplicitShrink0 = allRules.some(
        (r) => r.file === "task-board.css" && r.selector === explicitChild && r.props["flex-shrink"] === "0",
      );
      assert.equal(hasExplicitShrink0, true, `task-board.css ${explicitChild} must explicitly declare flex-shrink: 0`);
    }

    // 4. Narrow stacked breakpoint row resets MUST remain intact
    const hasNarrowTbContainerAuto = allRules.some(
      (r) =>
        r.file === "task-board.css" &&
        r.selector === ".tb-month-layout" &&
        r.atContext.some((a) => a.includes("@container tb-stage (max-width: 820px)")) &&
        r.props["grid-template-rows"] === "auto",
    );
    const hasNarrowTbMediaAuto = allRules.some(
      (r) =>
        r.file === "task-board.css" &&
        r.selector === ".tb-month-layout" &&
        r.atContext.some((a) => a.includes("@media (max-width: 780px)")) &&
        r.props["grid-template-rows"] === "auto",
    );
    assert.equal(hasNarrowTbContainerAuto, true, "task-board.css @container tb-stage (max-width: 820px) .tb-month-layout must reset grid-template-rows: auto");
    assert.equal(hasNarrowTbMediaAuto, true, "task-board.css @media (max-width: 780px) .tb-month-layout must reset grid-template-rows: auto");

    const hasNarrowTeaTwoRows = allRules.some(
      (r) =>
        r.file === "tea-house.css" &&
        r.selector === ".tea-side-panel.is-wide .tea-comp-body" &&
        r.atContext.some((a) => a.includes("@media (max-width: 820px)")) &&
        r.props["grid-template-rows"] === "minmax(0, 1fr) minmax(0, 1fr)",
    );
    assert.equal(hasNarrowTeaTwoRows, true, "tea-house.css @media (max-width: 820px) .tea-side-panel.is-wide .tea-comp-body must set grid-template-rows: minmax(0, 1fr) minmax(0, 1fr)");

    const hasNarrowNetTwoRows = allRules.some(
      (r) =>
        r.file === "ai-browser.css" &&
        r.selector === ".aib-net-body" &&
        r.atContext.some((a) => a.includes("@container (max-width: 560px)")) &&
        r.props["grid-template-rows"] === "minmax(0, 1fr) minmax(0, 1fr)",
    );
    assert.equal(hasNarrowNetTwoRows, true, "ai-browser.css @container (max-width: 560px) .aib-net-body must set grid-template-rows: minmax(0, 1fr) minmax(0, 1fr)");

    // 5. .sdk-md-shell must NOT get a forced 1fr row lock (stays height-flexible inside .sf-main)
    const sdkShellForcedRow = allRules.some(
      (r) => r.file === "plugin-media.css" && r.selector === ".sdk-md-shell" && Boolean(r.props["grid-template-rows"]),
    );
    assert.equal(sdkShellForcedRow, false, "plugin-media.css .sdk-md-shell must NOT declare a 1fr grid-template-rows lock");
  });
});
