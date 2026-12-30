import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantItem, WorkspaceState, WorkspaceWrite } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const state = {
  settings: { server: "https://pocket.example.com", deviceId: "viewer-m1" },
  live: {
    self: { id: "viewer-m1", kind: "viewer" },
    link: "online",
    hasSnapshot: true,
    devices: { h1: { id: "h1", name: "工作电脑", kind: "host", online: true } },
    agents: { h1: [] },
  },
  items: [
    {
      id: "item-eth",
      ts: 1_767_100_000_200,
      role: "notice",
      text: "目录与正文标题不同\n需要看完整的执行记录",
      notice: {
        id: "notice-eth",
        ts: 1_767_100_000_200,
        kind: "reminder",
        title: "核对待办乙",
        body: "目录与正文标题不同",
        details: "需要看完整的执行记录",
        incidentKey: "case-eth",
        verdict: "decide",
        urgent: true,
      },
    } as AssistantItem,
  ],
  workspaceEntries: {} as WorkspaceState["entries"],
  writes: [] as WorkspaceWrite[],
  rejectWrite: false,
  scrollTos: [] as number[],
  wsSubs: new Set<() => void>(),
};

Object.assign(globalThis, { __q07MobileHost: host, __q07MobileData: state });
installMobileTsxHooks({
  namespace: "q07-q16-mobile",
  stubs: {
    react: createVirtualReactHostSource("__q07MobileHost"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native-reanimated": `export const Easing = { bezier: () => t => t };`,
    "react-native": `
      import { createElement } from "react";
      const el = tag => p => {
        if (tag === "ScrollView" && p?.ref && typeof p.ref === "object") {
          p.ref.current = { scrollTo: ({ y }) => globalThis.__q07MobileData.scrollTos.push(y) };
        }
        return createElement(tag, p, p?.children);
      };
      export const View = el("View"), ScrollView = el("ScrollView"), Pressable = el("Pressable"), TextInput = el("TextInput");
      export const Linking = { openURL: async () => {} };
      export const StyleSheet = { hairlineWidth: 1, create: x => x };
      export const Platform = { OS: "ios", select: x => x.ios ?? x.default };`,
    "react-native-paper": `import { createElement } from "react"; export const Text = p => createElement("Text", p, p.children);`,
    "@expo/vector-icons": `import { createElement } from "react"; export const MaterialCommunityIcons = p => createElement("Icon", p);`,
    "../lib/store": `
      const d = globalThis.__q07MobileData;
      const hook = key => Object.assign(sel => sel(d[key]), {
        getState: () => d[key],
        subscribe: () => () => {},
      });
      export const useSettings = hook("settings"), useLive = hook("live");
    `,
    "../lib/assistant": `
      const d = globalThis.__q07MobileData;
      export const useAssistant = sel => sel({ items: d.items, reminders: [] });
    `,
    "../lib/assistantConfig": `
      export const useAssistantConfig = sel => sel({ config: { connectors: [] }, configError: null, memories: [], memoriesError: null });
      export const loadConfig = async () => {};
      export const loadMemories = async () => {};
    `,
    "../lib/assistantWorkspace": `
      const d = globalThis.__q07MobileData;
      export const useAssistantWorkspace = {
        getState: () => ({ demoMode: false, entries: d.workspaceEntries }),
        subscribe: fn => { d.wsSubs.add(fn); return () => d.wsSubs.delete(fn); },
      };
      export async function updateWorkspaceItem(id, change) {
        d.writes.push({ id, ...change });
        if (d.rejectWrite) throw Error("write rejected");
        d.workspaceEntries["task:" + id] = { kind: "task", id, version: 1, savedAt: Date.now(), mutation: "m", value: change.value };
        d.wsSubs.forEach(fn => fn());
      }
    `,
    "../lib/mobileCalendar": `export const formatDateKey = () => "2026-12-30";`,
    "./MobilePhoneFeed": `
      export const usePhoneSubscriptions = () => ({ sources: [], stories: [], sync: async () => {}, refresh: async () => {}, open: async () => {}, save: async () => {}, imported: () => false });
      export const PhoneFeedSources = () => null;
      export const PhoneFeedActions = () => null;
    `,
    "./MobilePhoneSourceConnectView": `export const MobilePhoneSourceConnectView = () => null;`,
    "./MobilePhoneSourcesOnboarding": `export const MobilePhoneSourcesOnboarding = () => null;`,
    "../theme/pocketMotion": `export const triggerCommitHaptic = () => {}; export const resolveTactilePressScale = () => 1;`,
  },
});

const { MobilePhoneActivityPane, resetMobileActivityScrollForTest } = await import("../src/components/MobilePhoneActivityPane.tsx");
const { MobilePhoneJournalTab } = await import("../src/components/MobilePhoneJournalTab.tsx");
const { MOBILE_PHONE_DEFAULT_TOKENS } = await import("../src/lib/mobilePhoneDefaultTheme.ts");

test("MobilePhoneActivityPane expands Q16 full text (including notice.details), converts notice to task with honest failure/idempotency, and restores scroll position on return", async () => {
  host.reset();
  resetMobileActivityScrollForTest();
  state.workspaceEntries = {};
  state.writes = [];
  state.scrollTos = [];
  state.rejectWrite = false;

  const draw = () => {
    const tree = host.render(MobilePhoneActivityPane as never, {
      ...state.settings,
      assistantId: "main",
      assistantName: "小羊",
      authorized: true,
      reducedMotion: true,
      skin: MOBILE_PHONE_DEFAULT_TOKENS.light,
    });
    host.flushEffects();
    return tree;
  };

  let tree = draw();
  // Collapsed preview shows body, not full details yet
  assert.ok(collectText(tree).includes("核对待办乙"));
  assert.ok(collectText(tree).includes("目录与正文标题不同"));
  assert.equal(collectText(tree).includes("需要看完整的执行记录"), false);

  // Record scroll position before expanding
  const sv = findNodes(tree, (n) => n.tag === "ScrollView")[0]!;
  (sv.props.onScroll as (e: { nativeEvent: { contentOffset: { y: number } } }) => void)({
    nativeEvent: { contentOffset: { y: 240 } },
  });

  // Expand row -> full text with notice.details appears + 转为任务 button
  const row0 = findNodes(tree, (n) => n.props.testID === "phone-activity-row-0")[0]!;
  (row0.props.onPress as () => void)();
  tree = draw();
  assert.ok(collectText(tree).includes("需要看完整的执行记录"));

  // Failed write reports honest error and stays retryable
  state.rejectWrite = true;
  let toTaskBtn = findNodes(tree, (n) => n.props.testID === "phone-activity-to-task")[0]!;
  await (toTaskBtn.props.onPress as () => Promise<void>)();
  tree = draw();
  assert.ok(collectText(tree).includes("未确认任务写入"));
  assert.equal(findNodes(tree, (n) => n.props.testID === "phone-activity-to-task")[0]!.props.disabled, false);

  // Confirmed write marks 已转任务 and preserves full text in notes
  state.rejectWrite = false;
  toTaskBtn = findNodes(tree, (n) => n.props.testID === "phone-activity-to-task")[0]!;
  await (toTaskBtn.props.onPress as () => Promise<void>)();
  tree = draw();
  assert.ok(collectText(tree).includes("已加入日历任务"));
  assert.equal(findNodes(tree, (n) => n.props.testID === "phone-activity-to-task")[0]!.props.disabled, true);
  const lastWrite = state.writes.at(-1) as { value?: { notes?: string } };
  assert.match(lastWrite.value?.notes ?? "", /需要看完整的执行记录/);

  // Remounting MobilePhoneActivityPane (return to Activity tab) restores saved scrollY=240
  host.reset();
  state.scrollTos = [];
  draw();
  assert.equal(state.scrollTos.at(-1), 240);
});

test("MobilePhoneJournalTab SourceJournal expands full text without 12-line truncation and converts update to task", async () => {
  host.reset();
  state.writes = [];
  state.rejectWrite = false;
  const draw = () => {
    const tree = host.render(MobilePhoneJournalTab as never, {
      ...state.settings,
      assistantId: "main",
      assistantName: "小羊",
      authorized: true,
      reducedMotion: true,
      skin: MOBILE_PHONE_DEFAULT_TOKENS.light,
    });
    host.flushEffects();
    return tree;
  };
  let tree = draw();
  const card = findNodes(tree, (n) => String(n.props.testID ?? "").startsWith("phone-source-update-"))[0]!;
  (card.props.onPress as () => void)();
  tree = draw();
  const bodyNodes = findNodes(tree, (n) => n.tag === "Text" && collectText([n]).includes("需要看完整的执行记录"));
  assert.ok(bodyNodes.length >= 1);
  assert.equal(bodyNodes[0]!.props.numberOfLines, undefined, "expanded card must not truncate full text");
  const saveBtn = findNodes(tree, (n) => String(n.props.testID ?? "").startsWith("phone-source-update-to-task-"))[0]!;
  await (saveBtn.props.onPress as () => Promise<void>)();
  tree = draw();
  assert.ok(collectText(tree).includes("已加入日历任务"));
});
