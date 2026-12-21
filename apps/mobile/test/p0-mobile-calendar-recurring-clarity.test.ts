/**
 * Permanent P0 Mobile Real React Render Acceptance Suite (v0.3.46-beta.3 Track B):
 * Compiles and genuinely renders `<MobileCalendarTab />` in Light & Dark themes
 * (ZERO `node:fs`, ZERO `readFileSync`, ZERO source regex!), verifying:
 * 1. Today displays ALL 5 daily routines (3 `completed_today` already rolled to tomorrow + 2 `pending_today`)
 *    plus 1 one-off assistant task, with clear `每天自动 5 · 单次 1` mix badge and exact per-card labels:
 *    `今日已执行（下次 明天 HH:MM）`, `今日待执行`, `仅此一次 · 16:00 自动执行`.
 * 2. Selecting a future date projects strictly the 5 daily routines (`每天自动 5 项`, `每日固定执行`)
 *    with ZERO one-off or paused tasks, and tapping a projected card opens `<TaskDetailSheet />`.
 * 3. Selecting a past date shows ZERO ghost recurring tasks.
 * 4. Zero `p.mint` green indicators, zero emojis, zero raw `preset:` leakage, zero banned copy.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { WorkspaceTask } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_TB_RECUR_HOST__";
const WRITE_LOG_KEY = "__HP_MOBILE_TB_RECUR_WRITES__";
const host = createInteractiveReactHost();
const writeLog: Array<{ id: string; value: WorkspaceTask | null }> = [];
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[WRITE_LOG_KEY] = writeLog;

installMobileTsxHooks({
  namespace: "hp-tb-recur",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-tb-recur:pocket-native", shortCircuit: true };
    }
    if (specifier === "../src/lib/assistantWorkspace.ts" || specifier === "../lib/assistantWorkspace") {
      return { url: "virtual-hp-tb-recur:../lib/assistantWorkspace", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null;",
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const RefreshControl = makeHost("RefreshControl");
      export const TextInput = makeHost("TextInput");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "expo-haptics": `export async function selectionAsync() {} export async function impactAsync() {}`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {} }; export function useFocusEffect() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.3" } };`,
    "expo-secure-store": `export async function getItemAsync() { return "tok"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "@react-native-async-storage/async-storage": `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
    "../lib/assistant": `export async function cancelReminder() {}`,
    "../lib/assistantWorkspace": `
      const state = { cursor: 0, entries: {}, pending: 0, error: undefined };
      export function useAssistantWorkspace(sel) { return sel ? sel(state) : state; }
      useAssistantWorkspace.getState = () => state;
      useAssistantWorkspace.setState = (patch) => { Object.assign(state, typeof patch === "function" ? patch(state) : patch); };
      export async function syncAssistantWorkspace() {}
      export async function updateWorkspaceItem(id, doc) {
        globalThis.${WRITE_LOG_KEY}.push({ id, value: doc?.value ?? null });
      }
    `,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "./agents": `export function openAgent() {}`,
    "./pocket": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
      export function PocketDialog(props) { return props?.visible ? createElement("PocketDialog", props) : null; }
      export function PocketInput(props) { return createElement("PocketInput", props); }
      export function PocketSheet(props) { return props?.visible ? createElement("PocketSheet", props, props?.children) : null; }
    `,
    "./rows": `
      import { createElement } from "react";
      export function Toggle(props) { return createElement("Toggle", props); }
    `,
    "./ui": `
      import { createElement } from "react";
      export function HarnessAvatar(props) { return createElement("HarnessAvatar", props); }
    `,
  },
});

const { addDaysToDateKey, formatDateKey } = await import("../src/lib/mobileCalendar.ts");
const { makePalette } = await import("../src/theme/tokens.ts");
const { useAssistantWorkspace } = await import("../src/lib/assistantWorkspace.ts");
const { MobileCalendarTab } = await import("../src/components/MobileCalendarTab.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;

function buildEveningMobileTasks(todayKey: string, nowTs: number): WorkspaceTask[] {
  const tomorrowKey = addDaysToDateKey(todayKey, 1);
  const yesterdayKey = addDaysToDateKey(todayKey, -1);

  return [
    {
      id: "mob-daily-0930",
      title: "每日早间待办与项目速览",
      dateKey: tomorrowKey,
      scheduledTime: "09:30",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["09:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:morning_briefing",
      createdAt: nowTs - 600_000,
      updatedAt: nowTs - 500_000,
    },
    {
      id: "mob-daily-0940",
      title: "晨报：刷推特 + linux.do 热帖",
      dateKey: tomorrowKey,
      scheduledTime: "09:40",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["09:40"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      createdAt: nowTs - 590_000,
      updatedAt: nowTs - 490_000,
    },
    {
      id: "mob-daily-1400",
      title: "订阅源与动态巡检",
      dateKey: tomorrowKey,
      scheduledTime: "14:00",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["14:00"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:rss_source_digest",
      createdAt: nowTs - 580_000,
      updatedAt: nowTs - 480_000,
    },
    {
      id: "mob-daily-2130",
      title: "晚报：刷推特 + linux.do 热帖",
      dateKey: todayKey,
      scheduledTime: "21:30",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["21:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      createdAt: nowTs - 570_000,
      updatedAt: nowTs - 100_000,
    },
    {
      id: "mob-daily-2230",
      title: "每日全盘复盘与记忆整理",
      dateKey: todayKey,
      scheduledTime: "22:30",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["22:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:daily_memory_digest",
      createdAt: nowTs - 560_000,
      updatedAt: nowTs - 90_000,
    },
    {
      id: "mob-once-1600",
      title: "单次检查发版构建",
      dateKey: todayKey,
      scheduledTime: "16:00",
      triggerAssistant: true,
      executor: "assistant",
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 500_000,
      updatedAt: nowTs - 80_000,
    },
    {
      id: "mob-paused-yesterday",
      title: "已暂停的旧例行",
      dateKey: yesterdayKey,
      scheduledTime: "11:00",
      triggerAssistant: false,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["11:00"], paused: true, tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      createdAt: nowTs - 700_000,
      updatedAt: nowTs - 400_000,
    },
    {
      id: "mob-human-today",
      title: "亲自核对版本发布清单",
      dateKey: todayKey,
      scheduledTime: "10:00-11:00",
      executor: "human",
      status: "doing",
      priority: "p0",
      source: "manual",
      createdAt: nowTs - 400_000,
      updatedAt: nowTs - 50_000,
    },
  ];
}

describe("P0 Track B Mobile UI: Real <MobileCalendarTab /> Recurring Projection & Schedule Clarity", () => {
  test("real compiled <MobileCalendarTab /> (Light & Dark) projects today completed_today + pending, future daily routines, zero past ghosts, and opens detail sheet from projected card", () => {
    const nowTs = Date.now();
    const todayKey = formatDateKey(nowTs);
    const dataset = buildEveningMobileTasks(todayKey, nowTs);
    const entries: Record<string, { id: string; version: number; kind: "task"; value: WorkspaceTask }> = {};
    for (const task of dataset) {
      entries[task.id] = { id: task.id, version: 1, kind: "task", value: task };
    }
    useAssistantWorkspace.setState({ entries, pending: 0, error: undefined });

    const tabProps = {
      reminders: [],
      agentByKey: new Map(),
      devices: {},
      now: nowTs,
      padLeft: 16,
      padRight: 16,
      bottomPad: 40,
      refreshing: false,
      onRefresh: () => {},
      onOpenRemindersSheet: () => {},
      onError: () => {},
    };

    for (const dark of [false, true]) {
      writeLog.length = 0;
      host.reset();
      host.setDark(dark);
      const palette = makePalette(dark);

      // 1. Today view: 5 daily (3 completed_today + 2 pending) + 1 one-off
      let tree = host.render(MobileCalendarTab, tabProps);
      const todayText = collectText(tree);
      const mixNode = findNodes(tree, (n) => n.props.testID === "mobile-calendar-assistant-mix")[0];
      assert.ok(mixNode, `dark=${dark}: missing mobile-calendar-assistant-mix badge`);
      assert.equal(collectText([mixNode]).trim(), "每天自动 5 · 单次 1");

      const occ0930 = findNodes(tree, (n) => n.props.testID === "mobile-task-occurrence-mob-daily-0930")[0];
      const occ2130 = findNodes(tree, (n) => n.props.testID === "mobile-task-occurrence-mob-daily-2130")[0];
      const occOnce = findNodes(tree, (n) => n.props.testID === "mobile-task-occurrence-mob-once-1600")[0];
      assert.equal(collectText(occ0930 ? [occ0930] : []).trim(), "今日已执行（下次 明天 09:30）");
      assert.equal(collectText(occ2130 ? [occ2130] : []).trim(), "今日待执行");
      assert.equal(collectText(occOnce ? [occOnce] : []).trim(), "仅此一次 · 16:00 自动执行");
      assert.equal(todayText.includes("已暂停的旧例行"), false, `dark=${dark}: paused yesterday task must not project onto today`);

      // Switch to Month view so both future (+3) and past (-3) cells are directly tappable regardless of weekday
      const monthToggle = findNodes(
        tree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "展开月视图",
      )[0];
      assert.ok(monthToggle && typeof monthToggle.props.onPress === "function");
      (monthToggle.props.onPress as () => void)();
      tree = host.render(MobileCalendarTab, tabProps);

      const tapDateCell = (targetDateKey: string) => {
        let cell = findNodes(
          tree,
          (n) =>
            n.tag === "Pressable" &&
            typeof n.props.accessibilityLabel === "string" &&
            n.props.accessibilityLabel.startsWith(targetDateKey),
        )[0];
        if (!cell) {
          const stepLabel = targetDateKey > todayKey ? "下一月" : "上一月";
          const stepBtn = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === stepLabel)[0];
          assert.ok(stepBtn && typeof stepBtn.props.onPress === "function", `missing ${stepLabel} button`);
          (stepBtn.props.onPress as () => void)();
          tree = host.render(MobileCalendarTab, tabProps);
          cell = findNodes(
            tree,
            (n) =>
              n.tag === "Pressable" &&
              typeof n.props.accessibilityLabel === "string" &&
              n.props.accessibilityLabel.startsWith(targetDateKey),
          )[0];
        }
        assert.ok(cell && typeof cell.props.onPress === "function", `missing calendar cell for ${targetDateKey}`);
        (cell.props.onPress as () => void)();
        tree = host.render(MobileCalendarTab, tabProps);
      };

      // 2. Select future date (+3 days): strictly 5 daily routines (`每天自动 5 项`, `每日固定执行`), ZERO one-off / paused
      const futureKey = addDaysToDateKey(todayKey, 3);
      tapDateCell(futureKey);
      const futureText = collectText(tree);
      const futureMix = findNodes(tree, (n) => n.props.testID === "mobile-calendar-assistant-mix")[0];
      assert.equal(collectText(futureMix ? [futureMix] : []).trim(), "每天自动 5 项");
      assert.equal(futureText.includes("单次检查发版构建"), false, `dark=${dark}: one-off must not project to future`);
      assert.equal(futureText.includes("已暂停的旧例行"), false, `dark=${dark}: paused must not project to future`);
      const futureOcc0930 = findNodes(tree, (n) => n.props.testID === "mobile-task-occurrence-mob-daily-0930")[0];
      assert.equal(collectText(futureOcc0930 ? [futureOcc0930] : []).trim(), "每日固定执行");

      // Tap projected future card -> opens TaskDetailSheet with real task title
      const projectedCard = findNodes(
        tree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "查看助理定时任务：每日早间待办与项目速览",
      )[0];
      assert.ok(projectedCard && typeof projectedCard.props.onPress === "function");
      (projectedCard.props.onPress as () => void)();
      tree = host.render(MobileCalendarTab, tabProps);
      const sheetNodes = findNodes(tree, (n) => n.tag === "PocketSheet");
      assert.ok(sheetNodes.length >= 1, `dark=${dark}: tapping projected future card must open TaskDetailSheet`);
      assert.match(collectText(sheetNodes), /每日早间待办与项目速览/);

      // [P2-1] Switching to 助理定时 filter renders read-only left indicator on projected cards (0 mutations on press, opens TaskDetailSheet!)
      const routineFilterPill = findNodes(
        tree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "按助理定时筛选",
      )[0];
      assert.ok(routineFilterPill && typeof routineFilterPill.props.onPress === "function");
      (routineFilterPill.props.onPress as () => void)();
      tree = host.render(MobileCalendarTab, tabProps);
      const projectedIndicator = findNodes(
        tree,
        (n) => n.props.testID === "mobile-projected-indicator-mob-daily-0930",
      )[0];
      assert.ok(
        projectedIndicator && typeof projectedIndicator.props.onPress === "function",
        `dark=${dark}: projected card in routine filter must render read-only indicator instead of mutable checkbox`,
      );
      assert.notEqual(projectedIndicator.props.accessibilityRole, "checkbox");
      (projectedIndicator.props.onPress as (e: { stopPropagation: () => void }) => void)({ stopPropagation() {} });
      tree = host.render(MobileCalendarTab, tabProps);
      assert.equal(writeLog.length, 0, `dark=${dark}: tapping projected indicator must NEVER mutate tomorrow's task`);
      assert.ok(
        findNodes(tree, (n) => n.tag === "PocketSheet").length >= 1,
        `dark=${dark}: tapping projected indicator must open TaskDetailSheet directly`,
      );
      // Restore 全部 filter before past-date check
      const allFilterPill = findNodes(
        tree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "按全部筛选",
      )[0];
      assert.ok(allFilterPill && typeof allFilterPill.props.onPress === "function");
      (allFilterPill.props.onPress as () => void)();
      tree = host.render(MobileCalendarTab, tabProps);

      // 3. Select past date (-3 days): ZERO ghost recurring tasks
      const pastKey = addDaysToDateKey(todayKey, -3);
      tapDateCell(pastKey);
      const pastText = collectText(tree);
      assert.equal(
        findNodes(tree, (n) => n.props.testID === "mobile-calendar-assistant-group").length,
        0,
        `dark=${dark}: past date ${pastKey} must have ZERO ghost assistant recurring tasks`,
      );
      assert.match(pastText, /这一天还没有安排任务/);

      // 4. Visual hygiene: 0 preset:, 0 emojis, 0 retired copy, 0 p.mint
      for (const txt of [todayText, futureText, pastText]) {
        assert.equal(txt.includes("preset:"), false);
        assert.equal(EMOJI_RE.test(txt), false);
        assert.equal(/连接器|工具箱|配置/.test(txt), false);
      }
      const mintNodes = findNodes(tree, (n) => {
        const s = flattenStyle(n.props.style);
        return (
          n.props.color === palette.mint ||
          s.color === palette.mint ||
          s.backgroundColor === palette.mint ||
          s.borderColor === palette.mint
        );
      });
      assert.equal(mintNodes.length, 0, `dark=${dark}: zero p.mint green indicators`);
    }
  });
});
