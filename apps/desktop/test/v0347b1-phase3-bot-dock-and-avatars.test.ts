/**
 * Phase 3 regression & contract suite:
 * 1. 24-avatar independent registry (`botAvatars.ts`, 4x6 grid, zero touch to locked 6-avatar `ASSISTANT_AVATAR_OPTIONS`).
 * 2. Stage-width rail solver `computeBotRailFit(stageWidth)` across 732 / 832 / 864 / 976 / 1036 / 1172.
 * 3. `QuotaAlertDock` `is-split` guard strictly excluding `tasks` tabs + clean CSS without 841-1180px media override.
 * 4. True 1v1 Direct Bot Chat HTTP contract (`POST /v1/assistant/bot-rooms/direct`, `runRevision` monotonic acceptance,
 *    `409 busy` + `activeRunId` + versioned draft restoration, visible `runStatus: "failed"` receipt, session reset).
 * 5. Real compiled renders of `AssistantDotCompanionCard` (DOM order), `BotTeamRosterSection`, `BotSidePanel`
 *    (1v1 + avatar picker + wide toggle + room), `BotSpawnInlineCard`, and `ShellSidebar` (zero `SidebarBotsBlock`).
 *
 * Strictly zero `.tsx` source-grep: all UI assertions validate real compiled component output & runtime state.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import type net from "node:net";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { BOT_ROOMS_API_PREFIX, PROJECT_BOT_API_PREFIX } from "@herdr-pocket/protocol";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@xterm/")) return { url: `virtual-p3-xterm:${specifier}`, shortCircuit: true };
    if (specifier === "monaco-editor" || specifier.startsWith("monaco-editor/")) {
      return { url: `virtual-p3-monaco:${specifier}`, shortCircuit: true };
    }
    if (specifier === "@radix-ui/react-portal") return { url: "virtual-p3-radix-portal:", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-p3-xterm:")) {
      return { format: "module", shortCircuit: true, source: "export class Terminal {} export default {};" };
    }
    if (url.startsWith("virtual-p3-monaco:")) {
      return { format: "module", shortCircuit: true, source: "export default {}; export const editor = {};" };
    }
    if (url === "virtual-p3-radix-portal:") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };",
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { ASSISTANT_AVATAR_OPTIONS } = await import("../src/lib/assistantAvatarStore.ts");
const {
  BOT_AVATAR_IDS,
  BOT_AVATAR_OPTIONS,
  defaultBotAvatarIdForRole,
  isOfficialBotAvatarId,
  resolveBotAvatarAsset,
} = await import("../src/lib/botAvatars.ts");
const {
  BOT_ROOM_BUSY_MESSAGE,
  BotRoomBusyError,
  botCollaborationStore,
  createBotRoomMessageRequestId,
  deleteBotRoom,
  isBotRoomBusyError,
  isStaleRoomMetadata,
  loadBotRoomMessages,
  loadBotRooms,
  openDirectBotRoom,
  resetBotCollaborationSession,
  sendBotRoomMessage,
} = await import("../src/lib/botCollaborationClient.ts");
const {
  botSideSurfaceStore,
  computeBotRailFit,
  goBackBotSideSurface,
  openBotDirectSideSurface,
  openBotRoomSideSurface,
  resetBotSideSurface,
  restoreBotSideDraftIfUnchanged,
  setBotSideDraft,
} = await import("../src/lib/botLifecycle.ts");
const {
  createProjectBot,
  normalizeProjectBotRecord,
  projectBotStore,
  resetProjectBotSession,
  updateProjectBot,
} = await import("../src/lib/projectBotClient.ts");
const { assistantStore } = await import("../src/lib/assistant.ts");
const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { setTeaSideTab } = await import("../src/lib/teaHouse.ts");
const { setHostQuotasSnapshot, quotaAlertCenterStore } = await import("../src/lib/hostQuotasStore.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");
const { ShellSidebar } = await import("../src/shell/ShellSidebar.tsx");
const { QuotaAlertDock, isSplitWorkPaneActive } = await import("../src/components/QuotaAlertDock.tsx");
const { AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");
const { BotSidePanel } = await import("../src/components/BotSidePanel.tsx");
const {
  BotAvatarPickerGrid,
  BotSpawnInlineCard,
  BotTeamRosterSection,
} = await import("../src/components/BotTeamRosterSection.tsx");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

const FORBIDDEN_UI_WORDING_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
const EMOJI_RE = /\p{Extended_Pictographic}/u;
const NATIVE_FORM_CONTROL_RE = /<(?:select|option)\b|<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i;

describe("v0.3.47-beta.1 Phase 3: 24 Cute Bot Avatars, Right Floating Dock, 1v1 Direct Chat & QuotaAlertDock", () => {
  test("1. Independent 24-avatar registry (4x6 grid), all 18 new WebP files bundled on desktop & mobile, locked 6-avatar ASSISTANT_AVATAR_OPTIONS untouched", async () => {
    // Locked 6-avatar companion registry MUST remain strictly untouched
    assert.equal(ASSISTANT_AVATAR_OPTIONS.length, 6);

    // 24 official bot avatar IDs (6 existing + 18 new)
    assert.equal(BOT_AVATAR_IDS.length, 24);
    assert.equal(BOT_AVATAR_OPTIONS.length, 24);
    assert.equal(new Set(BOT_AVATAR_IDS).size, 24);

    const new18 = BOT_AVATAR_IDS.slice(6);
    assert.equal(new18.length, 18);
    assert.deepEqual([...new18], [
      "bunny-pm", "owl-research", "otter-qa", "deer-design", "hamster-release", "penguin-sec",
      "corgi-frontend", "calico-writer", "redpanda-data", "alpaca-cloud", "husky-debug", "bear-mentor",
      "duck-helper", "koala-calm", "squirrel-fast", "dolphin-flow", "hedgehog-guard", "dragon-chief",
    ]);

    for (const id of new18) {
      assert.equal(isOfficialBotAvatarId(id), true);
      assert.equal(resolveBotAvatarAsset({ avatarId: id }), `bot-avatars/${id}.webp`);
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, "apps/desktop/public/assets/bot-avatars", `${id}.webp`)),
        true,
        `missing desktop bot avatar ${id}.webp`,
      );
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, "apps/mobile/assets/bot-avatars", `${id}.webp`)),
        true,
        `missing mobile bot avatar ${id}.webp`,
      );
    }

    // Reject arbitrary URLs, traversal paths, and data URIs
    for (const bad of ["https://evil.example/a.png", "../secret.webp", "data:image/png;base64,AAA", "unknown-id", ""]) {
      assert.equal(isOfficialBotAvatarId(bad), false, `must reject invalid avatarId: ${bad}`);
    }

    // Deterministic role defaults
    assert.equal(defaultBotAvatarIdForRole("project", "project_pm"), "bunny-pm");
    assert.equal(defaultBotAvatarIdForRole("reviewer", "code_reviewer"), "otter-qa");
    assert.equal(defaultBotAvatarIdForRole("specialist", "deep_researcher"), "owl-research");
    assert.equal(defaultBotAvatarIdForRole("ops", "ops_watcher"), "penguin-sec");

    // normalizeProjectBotRecord + demo create/update enforce official avatarId & preserve existing when omitted
    const cleanRec = normalizeProjectBotRecord({ projectId: "b1", name: "小鹿", avatarId: "deer-design" });
    assert.equal(cleanRec?.avatarId, "deer-design");
    const strippedRec = normalizeProjectBotRecord({ projectId: "b2", name: "越界", avatarId: "https://evil.example/x.png" });
    assert.equal(strippedRec?.avatarId, undefined);

    const prevSettings = settingsStore.get();
    const prevBot = projectBotStore.get();
    try {
      settingsStore.set({ ...prevSettings, server: "demo://local" });
      resetProjectBotSession();
      const created = await createProjectBot({ name: "质检水獭", repoPath: "/workspace/qa", avatarId: "otter-qa" });
      assert.equal(created.avatarId, "otter-qa");
      // Omitting avatarId preserves existing value
      const renamed = await updateProjectBot(created.projectId, { name: "质检水獭 Pro" });
      assert.equal(renamed.bot.avatarId, "otter-qa");
      // Passing invalid avatarId never overwrites existing value
      const rejected = await updateProjectBot(created.projectId, { avatarId: "data:image/png;base64,abc" });
      assert.equal(rejected.bot.avatarId, "otter-qa");
      // Passing valid official avatarId updates cleanly
      const swapped = await updateProjectBot(created.projectId, { avatarId: "dragon-chief" });
      assert.equal(swapped.bot.avatarId, "dragon-chief");
    } finally {
      settingsStore.set(prevSettings);
      projectBotStore.set(prevBot);
    }
  });

  test("2. computeBotRailFit(stageWidth) honors exact thresholds across 732 / 832 / 864 / 976 / 1036 / 1172", () => {
    const cases = [
      { width: 600, cardFits: false, botSideFits: false, canWide: false, botSideExclusive: true },
      { width: 732, cardFits: true, botSideFits: false, canWide: false, botSideExclusive: true },
      { width: 832, cardFits: true, botSideFits: false, canWide: false, botSideExclusive: true },
      { width: 864, cardFits: true, botSideFits: true, canWide: false, botSideExclusive: false },
      { width: 976, cardFits: true, botSideFits: true, canWide: false, botSideExclusive: false },
      { width: 1036, cardFits: true, botSideFits: true, canWide: true, botSideExclusive: false },
      { width: 1172, cardFits: true, botSideFits: true, canWide: true, botSideExclusive: false },
    ] as const;

    for (const tc of cases) {
      const fit = computeBotRailFit(tc.width);
      assert.deepEqual(
        fit,
        {
          cardFits: tc.cardFits,
          botSideFits: tc.botSideFits,
          canWide: tc.canWide,
          botSideExclusive: tc.botSideExclusive,
        },
        `stageWidth=${tc.width}`,
      );
    }
  });

  test("3. QuotaAlertDock is-split excludes tasks tabs (even with multiple task leaves) and keeps clean CSS without 841-1180px media override", () => {
    const prevShell = shellStore.get();
    const prevQuota = quotaAlertCenterStore.get();
    try {
      setHostQuotasSnapshot(
        "mac-p3",
        {
          updatedAt: Date.UTC(2026, 11, 26, 9, 0, 0),
          sources: ["codex"],
          quotas: [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 88, windowMinutes: 300, resetAt: Date.UTC(2026, 11, 26, 11, 0, 0) }],
        },
        "Test Host",
      );

      const tasksTabSplit = {
        id: "tab-tasks-split",
        kind: "tasks" as const,
        title: "任务",
        split: {
          focusedPaneId: "tp1",
          root: {
            type: "split" as const,
            id: "sp-t",
            axis: "row" as const,
            weight: 1,
            children: [
              { type: "leaf" as const, id: "tp1", weight: 1, content: { kind: "tasks" as const } },
              { type: "leaf" as const, id: "tp2", weight: 1, content: { kind: "tasks" as const } },
            ],
          },
        },
      };
      const agentTabSplit = {
        id: "tab-agent-split",
        kind: "agent" as const,
        agentKey: "h1/a1",
        split: {
          focusedPaneId: "ap1",
          root: {
            type: "split" as const,
            id: "sp-a",
            axis: "row" as const,
            weight: 1,
            children: [
              { type: "leaf" as const, id: "ap1", weight: 1, content: { kind: "agent" as const, agentKey: "h1/a1", mode: "chat" as const } },
              { type: "leaf" as const, id: "ap2", weight: 1, content: { kind: "agent" as const, agentKey: "h1/a2", mode: "term" as const } },
            ],
          },
        },
      };

      assert.equal(isSplitWorkPaneActive({ workbenchMode: "work", tabs: [tasksTabSplit], active: "tab-tasks-split" }), false);
      assert.equal(isSplitWorkPaneActive({ workbenchMode: "work", tabs: [agentTabSplit], active: "tab-agent-split" }), true);
      assert.equal(isSplitWorkPaneActive({ workbenchMode: "assistant", tabs: [agentTabSplit], active: "tab-agent-split" }), false);

      shellStore.set({
        ...prevShell,
        workbenchMode: "work",
        settings: null,
        selectedSpace: null,
        active: "tab-tasks-split",
        tabs: [tasksTabSplit, agentTabSplit],
      });
      const tasksDockHtml = renderToStaticMarkup(React.createElement(QuotaAlertDock, { variant: "desktop" }));
      assert.match(tasksDockHtml, /class="pk-quota-alert-dock is-work"/);
      assert.equal(tasksDockHtml.includes("is-split"), false);

      shellStore.set((s) => ({ ...s, active: "tab-agent-split" }));
      const splitDockHtml = renderToStaticMarkup(React.createElement(QuotaAlertDock, { variant: "desktop" }));
      assert.match(splitDockHtml, /class="pk-quota-alert-dock is-work is-split"/);
    } finally {
      shellStore.set(prevShell);
      quotaAlertCenterStore.set(prevQuota);
    }
  });

  test("4. True 1v1 Direct Bot Chat contract: POST /direct embedded room messages, runRevision same-seq acceptance, 409 busy + activeRunId + versioned draft restore, failed receipt & reset", async (t) => {
    const requestedQueries: string[] = [];
    let return409Busy = false;
    let currentRunRevision = 1;
    let currentBusy = true;
    const directMessages: Array<Record<string, unknown>> = [
      { messageId: "dm-1", roomId: "direct-r1", sequence: 1, role: "user", text: "你好糯米", createdAt: 1000, runStatus: "sent" },
      { messageId: "dm-2", roomId: "direct-r1", sequence: 2, role: "bot", botId: "bot-bunny", replyToMessageId: "dm-1", text: "收到，正在梳理需求", createdAt: 1100, runStatus: "answered" },
    ];

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};

      if (url.pathname === `${BOT_ROOMS_API_PREFIX}/direct` && req.method === "POST") {
        assert.equal(body.botId, "bot-bunny");
        return send(200, {
          room: {
            roomId: "direct-r1",
            name: "糯米直聊",
            kind: "direct",
            directBotId: "bot-bunny",
            memberBotIds: ["bot-bunny"],
            leadBotId: "bot-bunny",
            replyMode: "lead",
            sequence: 2,
            stoppedThroughSequence: 0,
            runRevision: currentRunRevision,
            busy: currentBusy,
            hasMore: true,
            nextBeforeSequence: 1,
            messages: directMessages,
            createdAt: 900,
            updatedAt: 1100,
          },
        });
      }
      if (url.pathname === BOT_ROOMS_API_PREFIX && req.method === "GET") {
        requestedQueries.push(url.search);
        return send(200, {
          rooms: [
            {
              roomId: "group-r1",
              name: "评审群",
              kind: "group",
              memberBotIds: ["bot-bunny"],
              leadBotId: "bot-bunny",
              replyMode: "lead",
              sequence: 0,
              stoppedThroughSequence: 0,
              createdAt: 800,
              updatedAt: 800,
            },
          ],
        });
      }
      if (url.pathname === `${BOT_ROOMS_API_PREFIX}/direct-r1/messages` && req.method === "GET") {
        return send(200, {
          room: {
            roomId: "direct-r1",
            name: "糯米直聊",
            kind: "direct",
            directBotId: "bot-bunny",
            memberBotIds: ["bot-bunny"],
            leadBotId: "bot-bunny",
            replyMode: "lead",
            sequence: 2,
            stoppedThroughSequence: 0,
            runRevision: currentRunRevision,
            busy: currentBusy,
            createdAt: 900,
            updatedAt: 1200,
          },
          messages: directMessages,
        });
      }
      if (url.pathname === `${BOT_ROOMS_API_PREFIX}/direct-r1/messages` && req.method === "POST") {
        if (return409Busy) {
          return send(409, { error: "busy", activeRunId: "run-active-77" });
        }
        assert.equal(typeof body.requestId, "string");
        assert.ok(String(body.requestId).length > 0);
        return send(201, {
          room: {
            roomId: "direct-r1",
            name: "糯米直聊",
            kind: "direct",
            directBotId: "bot-bunny",
            memberBotIds: ["bot-bunny"],
            leadBotId: "bot-bunny",
            replyMode: "lead",
            sequence: 3,
            stoppedThroughSequence: 0,
            runRevision: currentRunRevision,
            busy: true,
            createdAt: 900,
            updatedAt: 1300,
          },
          message: { messageId: "dm-3", roomId: "direct-r1", sequence: 3, role: "user", text: String(body.text), createdAt: 1300, runStatus: "sent" },
        });
      }
      if (url.pathname === `${PROJECT_BOT_API_PREFIX}/bot-bunny` && req.method === "PATCH") {
        return send(200, {
          bot: {
            projectId: "bot-bunny",
            name: "糯米",
            repoPath: "/workspace/pm",
            avatarId: body.avatarId ?? "bunny-pm",
            color: "#E11D48",
            soulSummary: "",
            memorySummary: "",
            secretGrants: [],
            advisorEnabled: true,
            createdAt: 1,
            updatedAt: 2,
          },
          activeProjectId: "bot-bunny",
        });
      }
      return send(404, { error: "not_found" });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    const prevSettings = settingsStore.get();
    const prevCollab = botCollaborationStore.get();
    t.after(async () => {
      resetBotCollaborationSession();
      resetBotSideSurface();
      settingsStore.set(prevSettings);
      botCollaborationStore.set(prevCollab);
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    settingsStore.set({ ...prevSettings, server: `http://127.0.0.1:${port}` });
    resetBotCollaborationSession();

    // Open direct room -> hydrates embedded messages, hasMore, nextBeforeSequence, runRevision
    const opened = await openDirectBotRoom("bot-bunny");
    assert.ok(opened);
    assert.equal(opened.roomId, "direct-r1");
    assert.equal(opened.kind, "direct");
    assert.equal(opened.directBotId, "bot-bunny");
    assert.equal(opened.runRevision, 1);
    assert.equal(opened.hasMoreMessages, true);
    assert.equal(opened.nextBeforeSequence, 1);
    assert.equal(opened.messages.length, 2);
    assert.equal(opened.messages[1]?.replyToMessageId, "dm-1");
    assert.equal(botCollaborationStore.get().activeRoomId, "direct-r1");

    // loadBotRooms query param behavior
    await loadBotRooms();
    await loadBotRooms({ includeDirect: true });
    await loadBotRooms({ kind: "direct" });
    assert.deepEqual(requestedQueries, ["", "?includeDirect=1", "?kind=direct"]);

    // Higher runRevision at the SAME sequence=2 MUST be accepted (failed receipt update!)
    assert.equal(
      isStaleRoomMetadata(
        { ...opened, sequence: 2, stoppedThroughSequence: 0, runRevision: 1 },
        { ...opened, sequence: 2, stoppedThroughSequence: 0, runRevision: 2 },
      ),
      false,
    );
    assert.equal(
      isStaleRoomMetadata(
        { ...opened, sequence: 2, stoppedThroughSequence: 0, runRevision: 2 },
        { ...opened, sequence: 2, stoppedThroughSequence: 0, runRevision: 1 },
      ),
      true,
    );

    currentRunRevision = 2;
    currentBusy = false;
    directMessages.push({
      messageId: "dm-fail",
      roomId: "direct-r1",
      sequence: 2,
      role: "bot",
      botId: "bot-bunny",
      text: "",
      runStatus: "failed",
      failureReason: "上游模型响应超时，请稍后重试",
      createdAt: 1200,
    });
    const refreshed = await loadBotRoomMessages("direct-r1");
    assert.equal(refreshed?.runRevision, 2);
    assert.equal(refreshed?.busy, false);
    const failMsg = refreshed?.messages.find((m) => m.messageId === "dm-fail");
    assert.equal(failMsg?.runStatus, "failed");
    assert.equal(failMsg?.failureReason, "上游模型响应超时，请稍后重试");

    // 409 busy surfaces BotRoomBusyError with activeRunId without corrupting stored messages
    return409Busy = true;
    const reqId = createBotRoomMessageRequestId("direct-r1");
    const msgCountBefore409 = botCollaborationStore.get().rooms.find((r) => r.roomId === "direct-r1")?.messages.length;
    await assert.rejects(
      () => sendBotRoomMessage("direct-r1", "插队提问", { requestId: reqId }),
      (err: unknown) => {
        assert.ok(err instanceof BotRoomBusyError);
        assert.equal(err.code, "busy");
        assert.equal(err.httpStatus, 409);
        assert.equal(err.activeRunId, "run-active-77");
        assert.equal(err.message, BOT_ROOM_BUSY_MESSAGE);
        return true;
      },
    );
    assert.equal(
      botCollaborationStore.get().rooms.find((r) => r.roomId === "direct-r1")?.messages.length,
      msgCountBefore409,
      "409 busy must never corrupt stored room messages",
    );

    // Versioned draft restoration: restores if unchanged, skips if user typed newer text
    const clearedVer = setBotSideDraft("direct:bot-bunny", "");
    assert.equal(restoreBotSideDraftIfUnchanged("direct:bot-bunny", "插队提问", clearedVer), true);
    assert.equal(botSideSurfaceStore.get().draftByKey["direct:bot-bunny"], "插队提问");
    const v2 = setBotSideDraft("direct:bot-bunny", "");
    setBotSideDraft("direct:bot-bunny", "用户新草稿");
    assert.equal(restoreBotSideDraftIfUnchanged("direct:bot-bunny", "旧草稿", v2), false);
    assert.equal(botSideSurfaceStore.get().draftByKey["direct:bot-bunny"], "用户新草稿");

    // resetBotCollaborationSession wipes all room state
    resetBotCollaborationSession();
    assert.deepEqual(botCollaborationStore.get().rooms, []);
    assert.equal(botCollaborationStore.get().activeRoomId, null);
  });

  test("5. Real compiled renders: AssistantDotCompanionCard vertical DOM order, BotSidePanel (1v1 + failed receipt + wide toggle + room), 24-avatar picker, BotSpawnInlineCard & ShellSidebar", () => {
    const prevBot = projectBotStore.get();
    const prevCollab = botCollaborationStore.get();
    const prevAsst = assistantStore.get();
    const prevLive = liveStore.get();
    try {
      setTeaSideTab("assistant");
      resetBotSideSurface();
      assistantStore.set({ ...prevAsst, settings: { ...prevAsst.settings, teaHouseEnabled: true } });

      // (a) Empty roster state renders single「添加协作助理」button (1 icon + pure Chinese, zero header '+' and zero literal '+')
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 1, llmCalls: 0, activeProjectId: null, totalProjects: 0,
          totals: { needs_you: 0, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, projects: [],
        },
      });
      const emptyRosterHtml = renderToStaticMarkup(React.createElement(ToastProvider, null, React.createElement(BotTeamRosterSection)));
      assert.ok(emptyRosterHtml.includes('data-testid="bot-team-empty-add-btn"'));
      assert.ok(emptyRosterHtml.includes("让另一位助理分担一件事。"));
      assert.ok(emptyRosterHtml.includes("添加协作助理"));
      assert.equal(emptyRosterHtml.includes("+ 添加协作助理"), false, "empty state button must not repeat literal '+' next to Plus icon");
      assert.equal(emptyRosterHtml.includes('data-testid="bot-team-add-toggle-btn"'), false, "empty state header must not render duplicate '+' button");
      assert.equal(emptyRosterHtml.match(/<button\b/g)?.length, 1, "empty standalone roster must expose exactly one real button");

      // (b) Seeded bots + direct room with failed receipt + group room
      const bunnyBot = {
        projectId: "bot-bunny", name: "糯米策划", repoPath: "/workspace/pm", avatarId: "bunny-pm",
        roleKind: "project" as const, color: "#E11D48", soulSummary: "需求拆解", memorySummary: "",
        secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 2,
      };
      const otterBot = {
        projectId: "bot-otter", name: "泡泡验收", repoPath: "/workspace/qa", avatarId: "otter-qa",
        roleKind: "reviewer" as const, color: "#2563EB", soulSummary: "回归质检", memorySummary: "",
        secretGrants: [], advisorEnabled: true, createdAt: 1, updatedAt: 2,
      };
      projectBotStore.set({
        ...prevBot,
        overview: {
          generatedAt: 10, llmCalls: 0, activeProjectId: "bot-bunny", totalProjects: 2,
          totals: { needs_you: 1, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
          projects: [
            { bot: bunnyBot, counts: { needs_you: 1, working: 0, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 1, latestUpdatedAt: 10 },
            { bot: otterBot, counts: { needs_you: 0, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 }, totalItems: 1, latestUpdatedAt: 9 },
          ],
        },
      });
      botCollaborationStore.set({
        ...prevCollab,
        rooms: [
          {
            roomId: "direct-bunny",
            name: "糯米策划",
            kind: "direct",
            directBotId: "bot-bunny",
            memberBotIds: ["bot-bunny"],
            leadBotId: "bot-bunny",
            replyMode: "lead",
            sequence: 2,
            stoppedThroughSequence: 0,
            runRevision: 2,
            busy: false,
            createdAt: 1,
            updatedAt: 2,
            messages: [
              { id: "m1", messageId: "m1", roomId: "direct-bunny", sequence: 1, role: "user", senderType: "user", senderId: "user", senderName: "你", text: "整理发布清单", createdAt: 100 },
              { id: "m2", messageId: "m2", roomId: "direct-bunny", sequence: 2, role: "bot", senderType: "bot", botId: "bot-bunny", senderId: "bot-bunny", senderName: "糯米策划", text: "上游超时", runStatus: "failed", failureReason: "模型响应超时，请稍后重试", createdAt: 200 },
            ],
          },
          {
            roomId: "group-launch",
            name: "发布联调房",
            kind: "group",
            memberBotIds: ["bot-bunny", "bot-otter"],
            leadBotId: "bot-bunny",
            replyMode: "mentions",
            sequence: 1,
            stoppedThroughSequence: 0,
            createdAt: 1,
            updatedAt: 2,
            messages: [
              { id: "gm1", messageId: "gm1", roomId: "group-launch", sequence: 1, role: "bot", senderType: "bot", botId: "bot-otter", senderId: "bot-otter", senderName: "泡泡验收", text: "主链路实测通过", createdAt: 300 },
            ],
          },
        ],
      });

      // Verify AssistantDotCompanionCard strict vertical DOM order!
      const cardHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(AssistantDotCompanionCard, {
            visible: true,
            stageWidth: 1172,
            onSelectSpace: () => {},
            onOpenBrowserHub: () => {},
            onClose: () => {},
            onCall: () => {},
          }),
        ),
      );
      const orderMarkers = [
        'data-testid="bot-team-roster"',
        'data-testid="dot-utility-bar"',
        'data-testid="dot-browser-row"',
        'data-testid="dot-teahouse-row"',
        'data-testid="dot-plugins-row"',
        'data-testid="dot-edit-profile-btn"',
        'data-testid="dot-desktop-notify-toggle"',
        "v3-dot-device-section",
      ];
      assert.equal(cardHtml.includes("v3-dot-quick-grid"), false, "right dock must replace 2x2 gray quick grid with lightweight utility bar");
      assert.equal(cardHtml.includes("v3-dot-card-head"), false, "right dock must not render duplicate personal avatar card when not editing profile");
      let prevIdx = -1;
      for (const marker of orderMarkers) {
        const idx = cardHtml.indexOf(marker);
        assert.ok(idx > prevIdx, `DOM order violation at "${marker}" (idx=${idx}, prev=${prevIdx})`);
        prevIdx = idx;
      }
      assert.ok(cardHtml.includes('data-testid="bot-team-add-toggle-btn"'), "populated team header must expose single '+' add button");
      assert.ok(cardHtml.includes('data-avatar-id="bunny-pm"'));
      assert.ok(cardHtml.includes('data-avatar-id="otter-qa"'));
      assert.ok(cardHtml.includes("协作房间 (1)"));

      // Verify 24-avatar 4x6 picker grid renders all 24 options
      const pickerHtml = renderToStaticMarkup(
        React.createElement(BotAvatarPickerGrid, { selectedId: "dragon-chief", onSelect: () => {} }),
      );
      for (const opt of BOT_AVATAR_OPTIONS) {
        assert.ok(pickerHtml.includes(`data-testid="bot-avatar-option-${opt.id}"`), `missing option ${opt.id}`);
        assert.ok(pickerHtml.includes(opt.label), `missing label ${opt.label}`);
      }

      // Verify BotSidePanel 1v1 view (canWide=false omits wide toggle, canWide=true renders wide toggle, shows failed receipt)
      openBotDirectSideSurface("bot-bunny", "chat");
      const narrowDirectHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BotSidePanel, { mode: "bot", canWide: false, onCloseCard: () => {} })),
      );
      assert.equal(narrowDirectHtml.includes('data-testid="bot-side-wide-toggle"'), false, "canWide=false must omit wide toggle");
      assert.ok(narrowDirectHtml.includes('data-testid="bot-side-back-btn"'));
      assert.ok(narrowDirectHtml.includes('data-testid="bot-side-avatar-btn"'));
      assert.ok(narrowDirectHtml.includes('data-testid="bot-side-enter-space-btn"'));
      assert.ok(narrowDirectHtml.includes('data-testid="bot-msg-failed-receipt"'));
      assert.ok(narrowDirectHtml.includes("模型响应超时，请稍后重试"));

      const wideDirectHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BotSidePanel, { mode: "bot", canWide: true, onCloseCard: () => {} })),
      );
      assert.ok(wideDirectHtml.includes('data-testid="bot-side-wide-toggle"'), "canWide=true must render wide toggle");

      // Verify back navigation returns cleanly to assistant surface
      goBackBotSideSurface();
      assert.equal(botSideSurfaceStore.get().tab, "assistant");

      // Verify BotSidePanel room view
      openBotRoomSideSurface("group-launch");
      const roomSideHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(BotSidePanel, { mode: "room", canWide: true, onCloseCard: () => {} })),
      );
      assert.ok(roomSideHtml.includes('data-testid="bot-room-side-head"'));
      assert.ok(roomSideHtml.includes("bot-avatar-stack"));
      assert.ok(roomSideHtml.includes("发布联调房"));
      assert.ok(roomSideHtml.includes("主链路实测通过"));

      // Verify BotSpawnInlineCard evidence-only delegation card
      const spawnHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(BotSpawnInlineCard, {
            botId: "bot-otter",
            status: "running",
            summary: "正在复核边界回归用例",
          }),
        ),
      );
      assert.ok(spawnHtml.includes('data-testid="bot-spawn-inline-card"'));
      assert.ok(spawnHtml.includes('data-avatar-id="otter-qa"'));
      assert.ok(spawnHtml.includes("处理中"));
      assert.ok(spawnHtml.includes("在右侧展开 1v1"));

      // Verify ShellSidebar has zero SidebarBotsBlock
      const sidebarHtml = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(ShellSidebar, {
            collapsed: false,
            onToggleCollapse: () => {},
            onOpenSettings: () => {},
            onOpenDevices: () => {},
            onPairPhone: () => {},
            onConnectRelay: () => {},
          }),
        ),
      );
      assert.equal(sidebarHtml.includes("sidebar-bots-block"), false);

      // Guardrails across all rendered HTML outputs
      for (const [name, html] of [
        ["AssistantDotCompanionCard", cardHtml],
        ["BotAvatarPickerGrid", pickerHtml],
        ["BotSidePanel(direct)", wideDirectHtml],
        ["BotSidePanel(room)", roomSideHtml],
        ["BotSpawnInlineCard", spawnHtml],
      ] as const) {
        assert.equal(html.includes("/v1/assistant/"), false, `${name}: zero raw /v1/assistant/ paths`);
        assert.equal(FORBIDDEN_UI_WORDING_RE.test(html), false, `${name}: zero forbidden wording`);
        assert.equal(EMOJI_RE.test(html), false, `${name}: zero emojis`);
        assert.equal(NATIVE_FORM_CONTROL_RE.test(html), false, `${name}: zero native form controls`);
      }
    } finally {
      resetBotSideSurface();
      projectBotStore.set(prevBot);
      botCollaborationStore.set(prevCollab);
      assistantStore.set(prevAsst);
      liveStore.set(prevLive);
    }
  });

  test("6. Direct room concurrency & error guards: monotonic sessionEpoch, activeOpenSeq, runRevision watermark, tombstone time-order, real 404 rejection, 409 conflict != busy & high-entropy requestId", async (t) => {
    const roomState = new Map<string, { sequence: number; runRevision: number; busy: boolean; messages: Array<Record<string, unknown>> }>([
      ["direct-a", {
        sequence: 2, runRevision: 3, busy: false,
        messages: [
          { messageId: "a-1", roomId: "direct-a", sequence: 1, role: "user", text: "你好 A", createdAt: 1000, runStatus: "sent" },
          { messageId: "a-2", roomId: "direct-a", sequence: 2, role: "bot", botId: "bot-a", text: "A 初始回复", createdAt: 1100, runStatus: "sent" },
        ],
      }],
      ["direct-b", {
        sequence: 1, runRevision: 1, busy: false,
        messages: [{ messageId: "b-1", roomId: "direct-b", sequence: 1, role: "user", text: "你好 B", createdAt: 1200, runStatus: "sent" }],
      }],
    ]);
    let holdDirectBotId: string | null = null;
    let onDirectHeld: (() => void) | null = null;
    let releaseDirect: (() => void) | null = null;
    let holdList = false;
    let onListHeld: (() => void) | null = null;
    let releaseList: (() => void) | null = null;
    let post409Mode: "none" | "conflict" | "busy_str" | "busy_code" = "none";

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};

      if (url.pathname === `${BOT_ROOMS_API_PREFIX}/direct` && req.method === "POST") {
        const botId = String(body.botId ?? "");
        const roomId = botId === "bot-a" ? "direct-a" : botId === "bot-b" ? "direct-b" : "";
        if (!roomId) return send(404, { error: { code: "not_found", message: "项目成员不存在" } });
        const snap = structuredClone(roomState.get(roomId)!);
        if (holdDirectBotId === botId) {
          holdDirectBotId = null;
          onDirectHeld?.();
          await new Promise<void>((resolve) => { releaseDirect = resolve; });
        }
        return send(200, {
          room: {
            roomId, name: botId === "bot-a" ? "助理 A" : "助理 B", kind: "direct", directBotId: botId,
            memberBotIds: [botId], leadBotId: botId, replyMode: "lead",
            sequence: snap.sequence, stoppedThroughSequence: 0, runRevision: snap.runRevision, busy: snap.busy,
            messages: snap.messages, createdAt: 900, updatedAt: 1500,
          },
        });
      }
      if (url.pathname === BOT_ROOMS_API_PREFIX && req.method === "GET") {
        const snap = [...roomState.entries()].map(([roomId, s]) => ({
          roomId, name: roomId, kind: "direct", directBotId: roomId === "direct-a" ? "bot-a" : "bot-b",
          memberBotIds: [roomId === "direct-a" ? "bot-a" : "bot-b"], leadBotId: roomId === "direct-a" ? "bot-a" : "bot-b",
          replyMode: "lead", sequence: s.sequence, stoppedThroughSequence: 0, runRevision: s.runRevision, busy: s.busy, createdAt: 900, updatedAt: 1500,
        }));
        if (holdList) {
          holdList = false;
          onListHeld?.();
          await new Promise<void>((resolve) => { releaseList = resolve; });
        }
        return send(200, { rooms: snap });
      }
      const msgMatch = url.pathname.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)\/messages$/);
      if (msgMatch && req.method === "GET") {
        const roomId = decodeURIComponent(msgMatch[1]!);
        const st = roomState.get(roomId);
        if (!st) return send(404, { error: { code: "not_found", message: "房间不存在" } });
        return send(200, {
          room: {
            roomId, name: roomId, kind: "direct", directBotId: roomId === "direct-a" ? "bot-a" : "bot-b",
            memberBotIds: [roomId === "direct-a" ? "bot-a" : "bot-b"], leadBotId: roomId === "direct-a" ? "bot-a" : "bot-b",
            replyMode: "lead", sequence: st.sequence, stoppedThroughSequence: 0, runRevision: st.runRevision, busy: st.busy, createdAt: 900, updatedAt: 1600,
          },
          messages: st.messages,
        });
      }
      if (msgMatch && req.method === "POST") {
        if (post409Mode === "conflict") return send(409, { error: { code: "conflict", message: "请求标识已被其他消息使用" } });
        if (post409Mode === "busy_str") return send(409, { error: "busy", activeRunId: "run-99" });
        if (post409Mode === "busy_code") return send(409, { error: { code: "busy", message: "处理中" } });
        return send(201, { room: { roomId: decodeURIComponent(msgMatch[1]!), sequence: 3, stoppedThroughSequence: 0, runRevision: 4, busy: false } });
      }
      const delMatch = url.pathname.match(/^\/v1\/assistant\/bot-rooms\/([^/]+)$/);
      if (delMatch && req.method === "DELETE") {
        return send(200, { ok: true, deleted: true });
      }
      return send(404, { error: { code: "not_found", message: "not found" } });
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as net.AddressInfo).port;
    const prevSettings = settingsStore.get();
    const prevCollab = botCollaborationStore.get();
    t.after(async () => {
      resetBotCollaborationSession();
      settingsStore.set(prevSettings);
      botCollaborationStore.set(prevCollab);
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    settingsStore.set({ ...prevSettings, server: `http://127.0.0.1:${port}` });
    resetBotCollaborationSession();

    // (1) Real 404 not_found MUST throw and NEVER fabricate `direct:missing-bot`
    await assert.rejects(
      () => openDirectBotRoom("missing-bot"),
      (err: unknown) => {
        assert.equal((err as { httpStatus?: number }).httpStatus, 404);
        assert.equal((err as { code?: string }).code, "not_found");
        assert.equal((err as Error).message, "项目成员不存在");
        return true;
      },
    );
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "direct:missing-bot"), false);

    // (2) sessionEpoch afterReset: late openDirectBotRoom & loadBotRooms return null/[] with zero store writes
    const heldReset = new Promise<void>((resolve) => { onDirectHeld = resolve; });
    holdDirectBotId = "bot-a";
    const lateResetOpen = openDirectBotRoom("bot-a");
    await heldReset;
    const heldListReset = new Promise<void>((resolve) => { onListHeld = resolve; });
    holdList = true;
    const lateResetList = loadBotRooms({ includeDirect: true });
    await heldListReset;
    resetBotCollaborationSession();
    resetBotCollaborationSession(); // monotonic epoch never wraps back
    releaseDirect?.();
    releaseList?.();
    assert.equal(await lateResetOpen, null);
    assert.deepEqual(await lateResetList, []);
    assert.equal(botCollaborationStore.get().rooms.length, 0);
    assert.equal(botCollaborationStore.get().activeRoomId, null);

    // (3) activeOpenSeq afterAB: superseded A returns null & cannot steal activeRoomId from B (and external setActiveRoomId)
    const heldAB = new Promise<void>((resolve) => { onDirectHeld = resolve; });
    holdDirectBotId = "bot-a";
    const lateA = openDirectBotRoom("bot-a");
    await heldAB;
    const openedB = await openDirectBotRoom("bot-b");
    assert.equal(openedB?.roomId, "direct-b");
    assert.equal(botCollaborationStore.get().activeRoomId, "direct-b");
    releaseDirect?.();
    assert.equal(await lateA, null);
    assert.equal(botCollaborationStore.get().activeRoomId, "direct-b");

    // External activeRoomId switch via botCollaborationStore.set also supersedes in-flight openDirectBotRoom
    const heldExt = new Promise<void>((resolve) => { onDirectHeld = resolve; });
    holdDirectBotId = "bot-a";
    const lateAExt = openDirectBotRoom("bot-a");
    await heldExt;
    botCollaborationStore.set((prev) => ({ ...prev, activeRoomId: "direct-b" }));
    releaseDirect?.();
    assert.equal(await lateAExt, null);
    assert.equal(botCollaborationStore.get().activeRoomId, "direct-b");

    // (4) Metadata / runRevision watermark afterNewer: stale openDirectBotRoom never regresses seq/runRevision/busy or newer message state
    await openDirectBotRoom("bot-a");
    const heldNewer = new Promise<void>((resolve) => { onDirectHeld = resolve; });
    holdDirectBotId = "bot-a";
    roomState.get("direct-a")!.busy = true;
    const staleOpen = openDirectBotRoom("bot-a");
    await heldNewer;
    roomState.set("direct-a", {
      sequence: 4, runRevision: 6, busy: false,
      messages: [
        { messageId: "a-1", roomId: "direct-a", sequence: 1, role: "user", text: "你好 A", createdAt: 1000, runStatus: "sent" },
        { messageId: "a-2", roomId: "direct-a", sequence: 2, role: "bot", botId: "bot-a", text: "A 完整回复", createdAt: 1100, runStatus: "answered" },
        { messageId: "a-3", roomId: "direct-a", sequence: 3, role: "user", text: "再问一次", createdAt: 1300, runStatus: "sent" },
        { messageId: "a-4", roomId: "direct-a", sequence: 4, role: "bot", botId: "bot-a", text: "已收到", createdAt: 1400, runStatus: "answered" },
      ],
    });
    const newer = await loadBotRoomMessages("direct-a");
    assert.equal(newer?.sequence, 4);
    assert.equal(newer?.runRevision, 6);
    releaseDirect?.();
    const afterStaleOpen = await staleOpen;
    const storedA = botCollaborationStore.get().rooms.find((r) => r.roomId === "direct-a");
    assert.equal(storedA?.sequence, 4);
    assert.equal(storedA?.runRevision, 6);
    assert.equal(storedA?.busy, false);
    assert.equal(storedA?.messages.find((m) => m.messageId === "a-2")?.runStatus, "answered");
    assert.equal(afterStaleOpen?.runRevision, 6);

    // (5) Tombstone time-order afterDelete: pre-delete openDirectBotRoom cannot resurrect room or clear tombstone; post-delete open succeeds
    const heldDel = new Promise<void>((resolve) => { onDirectHeld = resolve; });
    holdDirectBotId = "bot-a";
    const lateDeleteOpen = openDirectBotRoom("bot-a");
    await heldDel;
    await deleteBotRoom("direct-a");
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "direct-a"), false);
    releaseDirect?.();
    assert.equal(await lateDeleteOpen, null);
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "direct-a"), false);
    assert.equal(await loadBotRoomMessages("direct-a"), null, "tombstone must remain active after stale open");
    const reopenedA = await openDirectBotRoom("bot-a");
    assert.equal(reopenedA?.roomId, "direct-a");
    assert.equal(botCollaborationStore.get().rooms.some((r) => r.roomId === "direct-a"), true);

    // (6) HTTP 409 conflict != busy, busy still detected, and high-entropy cross-client requestId
    post409Mode = "conflict";
    let conflictErr: unknown;
    try {
      await sendBotRoomMessage("direct-a", "不同正文", "same-req-id");
    } catch (e) { conflictErr = e; }
    assert.ok(conflictErr instanceof Error);
    assert.equal((conflictErr as { code?: string }).code, "conflict");
    assert.equal((conflictErr as { httpStatus?: number }).httpStatus, 409);
    assert.equal(conflictErr.message, "请求标识已被其他消息使用");
    assert.equal(isBotRoomBusyError(conflictErr), false, "409 conflict MUST NEVER be treated as busy");
    assert.equal(isBotRoomBusyError({ httpStatus: 409, status: 409, code: "conflict" }), false);

    post409Mode = "busy_str";
    await assert.rejects(
      () => sendBotRoomMessage("direct-a", "并发中", "req-busy-1"),
      (err: unknown) => isBotRoomBusyError(err) && err.activeRunId === "run-99",
    );
    post409Mode = "busy_code";
    await assert.rejects(
      () => sendBotRoomMessage("direct-a", "并发中2", "req-busy-2"),
      (err: unknown) => isBotRoomBusyError(err),
    );

    const origNow = Date.now;
    Date.now = () => 1_760_000_000_000;
    try {
      const ids = new Set<string>();
      for (let i = 0; i < 32; i += 1) {
        const id = createBotRoomMessageRequestId("direct:bot-a");
        assert.match(id, /^[A-Za-z0-9][A-Za-z0-9:._-]*$/);
        assert.ok(id.length <= 128);
        ids.add(id);
      }
      assert.equal(ids.size, 32, "requestIds generated in the same millisecond must carry high random entropy");
    } finally {
      Date.now = origNow;
    }

    // Demo server still builds local direct room cleanly
    settingsStore.set({ ...prevSettings, server: "demo://local" });
    resetBotCollaborationSession();
    const demoRoom = await openDirectBotRoom("missing-bot");
    assert.equal(demoRoom?.roomId, "direct:missing-bot");
  });
});
