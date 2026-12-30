import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const hostKey = "__q07Q16DesktopHost";
const host = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[hostKey] = host;

installDesktopTsxHooks({
  namespace: "q07-q16-desktop",
  stubs: {
    react: createVirtualDesktopReactSource(hostKey) + `export * from ${JSON.stringify(import.meta.resolve("react"))};`,
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    "react-dom": createVirtualDesktopUiStubs()["react-dom"] + "export const flushSync = fn => fn();",
  },
});

const { createElement: h } = await import("react");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { settingsStore, liveStore } = await import("../src/lib/store.ts");
const { DEMO_URL } = await import("../src/lib/mock.ts");
const { assistantStore } = await import("../src/lib/assistant.ts");
const { assistantPhoneStore } = await import("../src/lib/assistantPhoneState.ts");
const { assistantSourcesStore } = await import("../src/lib/assistantSourcesStore.ts");
const { saveBoardSources, taskBoardStore } = await import("../src/lib/taskBoardStore.ts");
const {
  AssistantPhoneJournalTab,
  PhoneBriefDetail,
  resetPhoneJournalPositionsForTest,
  safeJournalOriginalUrl,
} = await import("../src/components/AssistantPhoneJournalTab.tsx");
const { PhoneSubscriptionEditor } = await import("../src/components/PhoneSubscriptionEditor.tsx");
const { CollabGroupStage } = await import("../src/components/CollabGroupStage.tsx");
const { botCollaborationStore } = await import("../src/lib/botCollaborationClient.ts");
const { TraceShimmerText, CompactTraceViewport } = await import("../src/components/CompactTraceViewport.tsx");

const initSettings = settingsStore.get();
const initLive = liveStore.get();
const initAssistant = assistantStore.get();
const initPhone = assistantPhoneStore.get();
const initSources = assistantSourcesStore.get();
const initCollab = botCollaborationStore.get();

afterEach(() => {
  host.reset();
  resetPhoneJournalPositionsForTest();
  settingsStore.set(initSettings);
  liveStore.set(initLive);
  assistantStore.set(initAssistant);
  assistantPhoneStore.set(initPhone);
  assistantSourcesStore.set(initSources);
  botCollaborationStore.set(initCollab);
});

const byId = (tree: unknown[], id: string) => findNodes(tree, (n) => n.props?.["data-testid"] === id);
const one = (tree: unknown[], id: string) => {
  const hits = byId(tree, id);
  assert.equal(hits.length, 1, `expected 1 node for ${id}, found ${hits.length}`);
  return hits[0]!;
};

describe("Q07/Q16 Desktop AssistantPhoneJournalTab & PhoneSubscriptionEditor", () => {
  test("lists RSS + Q16 full-text notice, opens safe original URL, converts to task idempotently, preserves filter on back, and keeps empty/error/source-nav reachable", async () => {
    settingsStore.set({ ...initSettings, server: "https://pocket.example.com", deviceId: "viewer-1" });
    liveStore.set({
      ...initLive,
      link: "online",
      hasSnapshot: true,
      devices: {
        "viewer-1": { id: "viewer-1", name: "桌面端", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 10 },
        h1: { id: "h1", name: "工作站", kind: "host", online: true, createdAt: 1, lastSeenAt: 10 },
      },
      agents: { h1: [] },
    });
    assistantPhoneStore.set({ ...initPhone, activeAssistantId: "main" });
    assistantStore.set({
      ...initAssistant,
      items: [
        {
          id: "item-eth",
          ts: 1_767_100_000_200,
          role: "notice",
          text: "目录与正文有三处标题不同\n需要看完整的执行记录",
          notice: {
            id: "notice-eth",
            ts: 1_767_100_000_200,
            kind: "reminder",
            title: "核对待办乙",
            body: "目录与正文有三处标题不同",
            details: "需要看完整的执行记录",
            incidentKey: "case-eth",
            verdict: "decide",
            urgent: true,
          },
        },
      ],
    });
    taskBoardStore.resetForTest({
      tasks: [],
      feeds: [
        {
          id: "feed-book",
          name: "读书会周报",
          kind: "rss",
          target: "https://pocket.example.com/feed.xml",
          enabled: true,
          items: [
            {
              id: "story-1",
              feedId: "feed-book",
              title: "图书馆周六活动",
              summary: "志愿者周六在图书馆集合，报名截止周五。",
              url: "https://pocket.example.com/article.html",
              publishedAt: 1_767_100_000_100,
            },
          ],
        },
        {
          id: "feed-broken",
          name: "异常订阅",
          kind: "rss",
          target: "https://pocket.example.com/bad.xml",
          enabled: true,
          lastError: "源站返回 503",
          items: [],
        },
      ],
    });
    saveBoardSources([
      { id: "src-book", kind: "rss", name: "读书会周报", target: "https://pocket.example.com/feed.xml", enabled: true, linkedFeedId: "feed-book", createdAt: 1 },
      { id: "src-broken", kind: "rss", name: "异常订阅", target: "https://pocket.example.com/bad.xml", enabled: true, linkedFeedId: "feed-broken", createdAt: 2 },
    ]);

    const openedUrls: Array<{ href: string; title: string }> = [];
    let openedSources = 0;
    const draw = () =>
      host.render(() =>
        h(
          ToastProvider,
          null,
          h(AssistantPhoneJournalTab, {
            assistantId: "main",
            assistantName: "小羊",
            onOpenSources: () => { openedSources += 1; },
            onOpenUrl: (href: string, title: string) => openedUrls.push({ href, title }),
          }),
        ),
      );

    // 1. List shows error state, source link, Q16 notice & RSS brief
    let tree = draw();
    host.flushEffects();
    assert.ok(collectText([one(tree, "phone-journal-errors")]).includes("源站返回 503"));
    assert.ok(collectText(tree).includes("核对待办乙"));
    assert.ok(collectText(tree).includes("图书馆周六活动"));
    one(tree, "phone-journal-sources-btn").props.onClick();
    assert.equal(openedSources, 1);

    // 2. Open Q16 notice -> verify full text includes notice.details!
    one(tree, "phone-journal-row-0").props.onClick();
    tree = draw();
    const fullText = collectText([one(tree, "phone-journal-fulltext")]);
    assert.ok(fullText.includes("目录与正文有三处标题不同"));
    assert.ok(fullText.includes("需要看完整的执行记录"));
    one(tree, "phone-journal-detail-back").props.onClick();

    // 3. Switch filter to subscriptions, open RSS brief, click 打开原文 + 转为任务, back preserves subscriptions filter!
    tree = draw();
    one(tree, "phone-journal-filter-subscriptions").props.onClick();
    tree = draw();
    assert.equal(collectText(tree).includes("核对待办乙"), false);
    assert.ok(collectText(tree).includes("图书馆周六活动"));
    one(tree, "phone-journal-row-0").props.onClick();
    tree = draw();
    one(tree, "phone-journal-original").props.onClick({});
    assert.deepEqual(openedUrls, [{ href: "https://pocket.example.com/article.html", title: "图书馆周六活动" }]);
    await one(tree, "phone-journal-to-task").props.onClick();
    tree = draw();
    assert.equal(one(tree, "phone-journal-to-task").props.disabled, true);
    assert.ok(collectText([one(tree, "phone-journal-to-task")]).includes("已转任务"));
    assert.equal(taskBoardStore.get().tasks.filter((t) => t.title === "图书馆周六活动").length, 1);

    // Back preserves active "subscriptions" filter
    one(tree, "phone-journal-detail-back").props.onClick();
    tree = draw();
    assert.equal(one(tree, "phone-journal-filter-subscriptions").props["aria-pressed"], true);

    // 4. Safe URL rejection for unsafe protocols / credentials
    for (const bad of ["javascript:void(0)", "data:text/plain,hi", "/rel", "https://u:p@pocket.example.com/a"]) {
      assert.equal(safeJournalOriginalUrl(bad), null, bad);
    }

    // 5. Non-main assistant cannot see main subscriptions/notices
    const workerTree = host.render(() =>
      h(ToastProvider, null, h(AssistantPhoneJournalTab, { assistantId: "worker", assistantName: "设计助理" })),
    );
    assert.equal(collectText(workerTree).includes("图书馆周六活动"), false);
    assert.equal(collectText(workerTree).includes("核对待办乙"), false);
  });

  test("PhoneSubscriptionEditor exposes inline 转任务 action per enabled feed story without href leaks", () => {
    settingsStore.set({ ...initSettings, server: DEMO_URL });
    taskBoardStore.resetForTest({
      tasks: [],
      feeds: [
        {
          id: "f-local",
          name: "读书会周报",
          kind: "rss",
          target: "https://pocket.example.com/rss.xml",
          enabled: true,
          items: [{ id: "st-1", feedId: "f-local", title: "图书馆周六活动", summary: "周六集合" }],
        },
      ],
    });
    saveBoardSources([
      { id: "s-local", kind: "rss", name: "读书会周报", target: "https://pocket.example.com/rss.xml", enabled: true, linkedFeedId: "f-local", createdAt: 1 },
    ]);

    const draw = () => host.render(() => h(ToastProvider, null, h(PhoneSubscriptionEditor)));
    let tree = draw();
    const btn = one(tree, "phone-feed-to-task-st-1");
    assert.equal(btn.props.disabled, false);
    btn.props.onClick();
    tree = draw();
    assert.equal(one(tree, "phone-feed-to-task-st-1").props.disabled, true);
    assert.equal(taskBoardStore.get().tasks.filter((t) => t.title === "图书馆周六活动").length, 1);
    assert.equal(findNodes(tree, (n) => n.tag === "a").length, 0);
  });

  test("CompactTraceViewport re-exports TraceShimmerText cleanly after modular extraction", () => {
    assert.equal(typeof TraceShimmerText, "function");
    assert.ok(CompactTraceViewport);
  });
});

describe("CollabGroupStage stopped/idle/busy stop-control contract", () => {
  const sampleBots = [
    { projectId: "bot-pm", name: "产品推进", specialty: "推进", repoPath: "/workspace/demo", color: "#ca6a89", soulSummary: "", role: "project", createdAt: 1, updatedAt: 1 },
  ] as never[];

  test("renders non-interactive role=status span (zero fake <button>) when stopped, nothing when idle, and real <button> only when busy", () => {
    const renderRoom = (roomPatch: Record<string, unknown>) => {
      host.reset();
      botCollaborationStore.set({
        ...initCollab,
        activeRoomId: "r-1",
        rooms: [
          {
            roomId: "r-1",
            name: "发版房间",
            memberBotIds: ["bot-pm"],
            leadBotId: "bot-pm",
            replyMode: "lead",
            sequence: 2,
            createdAt: 10,
            updatedAt: 20,
            messages: [
              { id: "m1", messageId: "m1", roomId: "r-1", sequence: 1, role: "user", senderType: "user", senderId: "user", senderName: "你", text: "开始", createdAt: 10 },
              { id: "m2", messageId: "m2", roomId: "r-1", sequence: 2, role: "bot", senderType: "bot", botId: "bot-pm", senderId: "bot-pm", senderName: "产品推进", text: "完成", createdAt: 20 },
            ],
            ...roomPatch,
          } as never,
        ],
      });
      return host.render(() => h(ToastProvider, null, h(CollabGroupStage, { bots: sampleBots })));
    };

    // 1. Stopped room: role="status" span keeps legacy testid contract, ZERO <button> stop control
    const stoppedTree = renderRoom({ stoppedThroughSequence: 2, busy: false });
    const stopMarker = one(stoppedTree, "bot-room-stop-btn");
    assert.equal(stopMarker.tag, "span");
    assert.equal(stopMarker.props.role, "status");
    assert.equal(stopMarker.props["data-stop-state"], "stopped");
    assert.equal(stopMarker.props.onClick, undefined);
    const stopButtons = findNodes(stoppedTree, (n) => n.tag === "button" && collectText([n]).includes("停止"));
    assert.equal(stopButtons.length, 0, "stopped room must never render a fake stop button");

    // 2. Idle room (never stopped): neither stop button nor stopped marker
    const idleTree = renderRoom({ stoppedThroughSequence: 0, busy: false });
    assert.equal(byId(idleTree, "bot-room-stop-btn").length, 0);
    assert.equal(byId(idleTree, "bot-room-stopped-badge").length, 0);

    // 3. Busy room: renders real interactive <button> with data-stop-state="active"
    const busyTree = renderRoom({ stoppedThroughSequence: 0, busy: true });
    const liveStopBtn = one(busyTree, "bot-room-stop-btn");
    assert.equal(liveStopBtn.tag, "button");
    assert.equal(liveStopBtn.props["data-stop-state"], "active");
    assert.equal(typeof liveStopBtn.props.onClick, "function");
  });
});
