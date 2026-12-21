/**
 * Permanent P0 Regression Suite (Track 2 — Mobile Daily Presets, Idempotent Migration & Calendar Layering):
 * 1. Verifies `MOBILE_ONBOARDING_PRESETS` and `planMobilePresetSeedAndHeal` attach daily `recurrence`
 *    (`{ kind: "daily", times: [HH:MM], tzOffsetMinutes }`) + `triggerAssistant: true`, deduplicate
 *    stale `2026-12-16` duplicates, revive expired/done presets to today's upcoming slot or tomorrow,
 *    and stay 100% idempotent on repeat calls.
 * 2. Verifies Mobile calendar noise layering (`全部` / `我的待办` / `助理例行` / `群聊提炼`),
 *    `隐藏已完成`, `P0-P1 聚焦`, day partitioning into core todos vs daily routines, and dynamic
 *    semantic labels (`每天 09:30 · 自动执行`) with ZERO raw `preset:*` leakage.
 * 3. Compiles and genuinely renders the REAL `<MobileCalendarTab />` React component tree in Light & Dark
 *    themes (ZERO `readFileSync`, ZERO `.tsx` source regex, ZERO `fsSpec` obfuscation!), verifying
 *    interactive category chips, `隐藏已完成`, `P0-P1 聚焦`, `助理每日例行 · 自动执行` collapsible section,
 *    dynamic semantic badges, zero raw `preset:` leakage, zero emojis, zero bright-green `p.mint` colors,
 *    and zero banned legacy client copy.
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

const HOST_KEY = "__HP_MOBILE_T2_CAL_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-t2-cal",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-t2-cal:pocket-native", shortCircuit: true };
    }
    if (specifier === "../src/lib/assistantWorkspace.ts" || specifier === "../lib/assistantWorkspace") {
      return { url: "virtual-hp-t2-cal:../lib/assistantWorkspace", shortCircuit: true };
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
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.2" } };`,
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
      export async function updateWorkspaceItem() {}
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

const {
  DEFAULT_MOBILE_CALENDAR_FILTER,
  MOBILE_CALENDAR_CATEGORY_OPTIONS,
  MOBILE_ONBOARDING_PRESETS,
  classifyMobileTaskCategory,
  countMobileCalendarCategories,
  countMobileHiddenDoneTasks,
  filterMobileCalendarTasks,
  formatDateKeyInTimeZone,
  formatMobileRecurrenceBadge,
  formatMobileSourceLabel,
  partitionMobileDayTasks,
  planMobilePresetSeedAndHeal,
  resolveTimeZoneOffsetMinutes,
} = await import("../src/lib/mobileCalendarFilter.ts");
const { addDaysToDateKey, buildNewWorkspaceTask, applyWorkspaceTaskPatch, formatDateKey } = await import(
  "../src/lib/mobileCalendar.ts"
);
const { makePalette } = await import("../src/theme/tokens.ts");
const { useAssistantWorkspace } = await import("../src/lib/assistantWorkspace.ts");
const { MobileCalendarTab } = await import("../src/components/MobileCalendarTab.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const USER_ACTIVE_COUNT = 22;
const GROUP_ACTIVE_COUNT = 8;
const DONE_COUNT = 10;
const ROUTINE_COUNT = 3;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;
const LOS_ANGELES_WINTER_TZ_OFFSET_MINUTES = -480;
const UTC_TZ_OFFSET_MINUTES = 0;

function cnTime(isoLocal: string): number {
  return Date.parse(`${isoLocal}:00+08:00`);
}

function buildMobileDataset(todayKey: string, nowTs: number): WorkspaceTask[] {
  const tasks: WorkspaceTask[] = [];
  for (const [idx, preset] of MOBILE_ONBOARDING_PRESETS.entries()) {
    tasks.push({
      id: `m-preset-${preset.id}`,
      title: preset.title,
      goal: preset.desc,
      dateKey: todayKey,
      scheduledTime: preset.scheduledTime,
      triggerAt: nowTs + (idx + 1) * 3_600_000,
      triggerAssistant: true,
      recurrence: { kind: "daily", times: [preset.scheduledTime], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: preset.priority,
      source: "assistant",
      sourceRef: `preset:${preset.id}`,
      createdAt: nowTs - 600_000 + idx * 1_000,
      updatedAt: nowTs - 300_000 + idx * 1_000,
    });
  }

  for (let i = 0; i < USER_ACTIVE_COUNT; i += 1) {
    tasks.push({
      id: `m-user-${i + 1}`,
      title: `移动端核心任务 #${i + 1}`,
      dateKey: addDaysToDateKey(todayKey, i < 5 ? 0 : (i % 5) + 1),
      status: i === 0 ? "doing" : "todo",
      priority: i % 4 === 0 ? "p0" : i % 2 === 0 ? "p1" : "p2",
      source: i % 3 === 0 ? "hrp" : "manual",
      createdAt: nowTs - 500_000 + i * 1_000,
      updatedAt: nowTs - 100_000 + i * 1_000,
    });
  }

  for (let i = 0; i < GROUP_ACTIVE_COUNT; i += 1) {
    tasks.push({
      id: `side-mobile-group-${i + 1}`,
      title: `群聊提炼事项 #${i + 1}`,
      dateKey: addDaysToDateKey(todayKey, i < 2 ? 0 : (i % 3) + 1),
      status: "todo",
      priority: i % 2 === 0 ? "p0" : "p1",
      source: "assistant",
      sourceRef: i % 2 === 0 ? "从助理" : `feishu:产品群-${i + 1}`,
      createdAt: nowTs - 400_000 + i * 1_000,
      updatedAt: nowTs - 90_000 + i * 1_000,
    });
  }

  for (let i = 0; i < DONE_COUNT; i += 1) {
    tasks.push({
      id: `m-done-${i + 1}`,
      title: `已完成任务 #${i + 1}`,
      dateKey: addDaysToDateKey(todayKey, i < 4 ? 0 : -(i - 3)),
      status: "done",
      priority: i % 2 === 0 ? "p1" : "p2",
      source: "manual",
      createdAt: nowTs - 800_000 + i * 1_000,
      updatedAt: nowTs - 50_000 + i * 1_000,
    });
  }

  return tasks;
}

describe("P0 Track 2 Mobile: Daily Preset Recurrence, Idempotent Heal & Calendar Noise Layering", () => {
  test("planMobilePresetSeedAndHeal attaches daily recurrence, deduplicates stale 12-16 tasks, and stays 100% idempotent", () => {
    const allIds = MOBILE_ONBOARDING_PRESETS.map((p) => p.id);
    const morningNow = cnTime("2026-12-21T08:00");

    // 0. Cross-timezone helpers strictly follow explicit `timeZone` independent of host OS TZ
    assert.equal(formatDateKeyInTimeZone(morningNow, "Asia/Shanghai"), "2026-12-21");
    assert.equal(formatDateKeyInTimeZone(morningNow, "UTC"), "2026-12-21");
    assert.equal(formatDateKeyInTimeZone(morningNow, "America/Los_Angeles"), "2026-12-20");
    assert.equal(resolveTimeZoneOffsetMinutes(morningNow, "Asia/Shanghai"), SHANGHAI_TZ_OFFSET_MINUTES);
    assert.equal(resolveTimeZoneOffsetMinutes(morningNow, "UTC"), UTC_TZ_OFFSET_MINUTES);
    assert.equal(resolveTimeZoneOffsetMinutes(morningNow, "America/Los_Angeles"), LOS_ANGELES_WINTER_TZ_OFFSET_MINUTES);

    // 1. Fresh seed creates 3 daily recurring tasks for today's upcoming slots in Asia/Shanghai regardless of host TZ
    const freshPlan = planMobilePresetSeedAndHeal([], [...allIds, ...allIds], morningNow, "Asia/Shanghai");
    assert.equal(freshPlan.createdIds.length, ROUTINE_COUNT);
    assert.equal(freshPlan.deleteIds.length, 0);
    assert.equal(freshPlan.upserts.length, ROUTINE_COUNT);
    for (const spec of MOBILE_ONBOARDING_PRESETS) {
      const created = freshPlan.upserts.find((t) => t.sourceRef === `preset:${spec.id}`);
      assert.ok(created);
      assert.equal(created.triggerAssistant, true);
      assert.equal(created.status, "todo");
      assert.equal(created.dateKey, "2026-12-21");
      assert.equal(created.scheduledTime, spec.scheduledTime);
      assert.equal(created.recurrence?.kind, "daily");
      assert.deepEqual(created.recurrence?.times, [spec.scheduledTime]);
      assert.equal(created.recurrence?.tzOffsetMinutes, SHANGHAI_TZ_OFFSET_MINUTES);
    }

    // 2. Repeat call on healthy tasks produces 0 upserts, 0 deletes, 0 creations
    const repeatPlan = planMobilePresetSeedAndHeal(freshPlan.upserts, allIds, morningNow, "Asia/Shanghai");
    assert.equal(repeatPlan.createdIds.length, 0);
    assert.equal(repeatPlan.upserts.length, 0);
    assert.equal(repeatPlan.deleteIds.length, 0);
    assert.equal(repeatPlan.existingIds.length, ROUTINE_COUNT);

    // 3. Dirty 2026-12-16 duplicates (done + open with custom 08:15, no recurrence) after 09:30 -> dedupe & revive to tomorrow 08:15 preserving custom time
    const afterMorningNow = cnTime("2026-12-21T10:30");
    const dirtyLegacy: WorkspaceTask[] = [
      {
        id: "dup-1",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-16",
        scheduledTime: "09:30",
        status: "done",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: cnTime("2026-12-16T09:00"),
        updatedAt: cnTime("2026-12-16T09:35"),
      },
      {
        id: "dup-2",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-16",
        scheduledTime: "08:15",
        status: "todo",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: cnTime("2026-12-16T09:05"),
        updatedAt: cnTime("2026-12-16T09:40"),
      },
      {
        id: "dup-3",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-16",
        scheduledTime: "09:30",
        status: "done",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: cnTime("2026-12-16T09:06"),
        updatedAt: cnTime("2026-12-16T09:41"),
      },
    ];
    const healPlan = planMobilePresetSeedAndHeal(dirtyLegacy, ["morning_briefing"], afterMorningNow, "Asia/Shanghai");
    assert.equal(healPlan.deleteIds.length, 2, "must tombstone 2 duplicate rows");
    assert.equal(healPlan.upserts.length, 1);
    const healed = healPlan.upserts[0]!;
    assert.equal(healed.status, "todo");
    assert.equal(healed.triggerAssistant, true);
    assert.equal(healed.recurrence?.kind, "daily");
    assert.equal(healed.scheduledTime, "08:15", "healing must preserve custom 08:15 instead of overwriting with 09:30");
    assert.deepEqual(healed.recurrence?.times, ["08:15"]);
    assert.equal(healed.recurrence?.tzOffsetMinutes, SHANGHAI_TZ_OFFSET_MINUTES);
    assert.equal(healed.dateKey, "2026-12-22", "past 08:15 today -> advance to tomorrow 08:15");
    assert.equal(healed.triggerAt, cnTime("2026-12-22T08:15"));

    // 4. Paused preset is strictly respected (0 upserts, never forced to triggerAssistant: true or unpaused)
    const pausedLegacy: WorkspaceTask[] = [
      {
        id: "paused-mb",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-16",
        scheduledTime: "08:15",
        triggerAssistant: false,
        recurrence: { kind: "daily", times: ["08:15"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES, paused: true },
        status: "done",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: cnTime("2026-12-16T08:00"),
        updatedAt: cnTime("2026-12-16T08:20"),
      },
    ];
    const pausedPlan = planMobilePresetSeedAndHeal(pausedLegacy, ["morning_briefing"], afterMorningNow, "Asia/Shanghai");
    assert.equal(pausedPlan.upserts.length, 0, "paused preset must never be unpaused or rewritten");
    assert.equal(pausedPlan.createdIds.length, 0);
    assert.deepEqual(pausedPlan.existingIds, ["morning_briefing"]);

    // 5. P0-2: buildNewWorkspaceTask + applyWorkspaceTaskPatch sync recurrence.times on single-slot edit (09:30 -> 08:00)
    const built = buildNewWorkspaceTask({
      title: "自定义每日检查",
      dateKey: "2026-12-21",
      scheduledTime: "09:30",
      triggerAssistant: true,
      recurrence: { kind: "daily", times: ["09:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      source: "assistant",
      sourceRef: "preset:morning_briefing",
      now: morningNow,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(built.recurrence?.kind, "daily");
    const patchedPriority = applyWorkspaceTaskPatch(built, { priority: "p1" }, morningNow + 1_000, "Asia/Shanghai");
    assert.deepEqual(patchedPriority.recurrence, built.recurrence);

    const patchedTime = applyWorkspaceTaskPatch(built, { scheduledTime: "08:00" }, morningNow + 2_000, "Asia/Shanghai");
    assert.equal(patchedTime.scheduledTime, "08:00");
    assert.deepEqual(patchedTime.recurrence?.times, ["08:00"], "editing scheduledTime must sync recurrence.times");
    assert.equal(formatMobileRecurrenceBadge(patchedTime), "每天 08:00 · 自动执行");

    const multiSlotBuilt = buildNewWorkspaceTask({
      title: "多时段看盘",
      dateKey: "2026-12-21",
      scheduledTime: "09:15",
      triggerAssistant: true,
      recurrence: { kind: "weekdays", times: ["09:15", "13:05", "14:35"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      now: morningNow,
      timeZone: "Asia/Shanghai",
    });
    const patchedMulti = applyWorkspaceTaskPatch(multiSlotBuilt, { scheduledTime: "09:20" }, morningNow + 3_000, "Asia/Shanghai");
    assert.deepEqual(patchedMulti.recurrence?.times, ["09:15", "13:05", "14:35"]);
  });

  test("mobile calendar filter, category partition, hideDone, P0-P1 focus, and dynamic semantic badges never expose preset:", () => {
    const todayKey = "2026-12-21";
    const dataset = buildMobileDataset(todayKey, cnTime("2026-12-21T08:00"));

    assert.equal(MOBILE_CALENDAR_CATEGORY_OPTIONS.length, 4);
    const countsAll = countMobileCalendarCategories(dataset, { hideDone: false, priority: "all", query: "" });
    assert.equal(countsAll.mine + countsAll.routine + countsAll.group, countsAll.all);
    assert.equal(countsAll.routine, ROUTINE_COUNT);
    assert.equal(countsAll.group, GROUP_ACTIVE_COUNT);
    assert.equal(countsAll.mine, USER_ACTIVE_COUNT + DONE_COUNT);

    const activeCounts = countMobileCalendarCategories(dataset, { hideDone: true, priority: "all", query: "" });
    assert.equal(activeCounts.all, USER_ACTIVE_COUNT + GROUP_ACTIVE_COUNT + ROUTINE_COUNT);
    assert.equal(countMobileHiddenDoneTasks(dataset, { category: "all", priority: "all", query: "" }), DONE_COUNT);

    const focusFiltered = filterMobileCalendarTasks(dataset, {
      ...DEFAULT_MOBILE_CALENDAR_FILTER,
      priority: "focus",
    });
    assert.ok(focusFiltered.length > 0 && focusFiltered.every((t) => t.priority === "p0" || t.priority === "p1"));

    const todayFiltered = filterMobileCalendarTasks(dataset, DEFAULT_MOBILE_CALENDAR_FILTER).filter(
      (t) => t.dateKey === todayKey,
    );
    const split = partitionMobileDayTasks(todayFiltered, "all");
    assert.equal(split.routines.length, ROUTINE_COUNT);
    assert.equal(split.primary.length, 7);
    assert.equal(split.primary.every((t) => classifyMobileTaskCategory(t) !== "routine"), true);

    for (const task of dataset) {
      const recBadge = formatMobileRecurrenceBadge(task);
      const srcLabel = formatMobileSourceLabel(task);
      assert.equal((recBadge ?? "").includes("preset:"), false, `raw preset: leaked in recurrence badge "${recBadge}"`);
      assert.equal(srcLabel.includes("preset:"), false, `raw preset: leaked in source label "${srcLabel}"`);
    }

    const mb = dataset.find((t) => t.sourceRef === "preset:morning_briefing")!;
    assert.equal(formatMobileRecurrenceBadge(mb), "每天 09:30 · 自动执行");
    assert.equal(formatMobileSourceLabel(mb), "助理定时");
  });

  test("real rendered <MobileCalendarTab /> (Light & Dark) displays 4-way category pills, interactive hideDone & P0-P1 focus, daily routine group, dynamic badges, and 0 preset:/emoji/mint/banned copy", () => {
    const nowTs = Date.now();
    const todayKey = formatDateKey(nowTs);
    const dataset = buildMobileDataset(todayKey, nowTs);

    const entriesById: Record<string, { id: string; version: number; kind: "task"; value: WorkspaceTask }> = {};
    for (const task of dataset) {
      entriesById[task.id] = { id: task.id, version: 1, kind: "task", value: task };
    }
    useAssistantWorkspace.setState({
      entries: entriesById,
      pending: 0,
      error: undefined,
    });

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
      host.reset();
      host.setDark(dark);
      const palette = makePalette(dark);

      // 1. Default render (hideDone=true, category="all", priority="all")
      const tree = host.render(MobileCalendarTab, tabProps);
      const text = collectText(tree);

      for (const opt of MOBILE_CALENDAR_CATEGORY_OPTIONS) {
        const pill = findNodes(
          tree,
          (n) => n.tag === "Pressable" && n.props.accessibilityLabel === `按${opt.label}筛选`,
        )[0];
        assert.ok(pill, `dark=${dark}: missing rendered category filter pill "${opt.label}"`);
      }

      assert.match(text, /隐藏已完成 \(10\)/, `dark=${dark}: must render hidden done toggle with count`);
      assert.match(text, /P0-P1 聚焦/, `dark=${dark}: must render P0-P1 focus filter pill`);
      assert.match(text, /助理今日定时 · 自动执行 \(3\)/, `dark=${dark}: must render collapsible assistant schedule group`);
      assert.match(text, /每天 09:30 · 自动执行/, `dark=${dark}: must render dynamic recurrence badge`);
      assert.equal(text.includes("已完成任务 #1"), false, `dark=${dark}: default hideDone=true must hide done tasks`);
      assert.equal(text.includes("preset:"), false, `dark=${dark}: rendered UI must NEVER leak raw preset: sourceRef`);
      assert.equal(EMOJI_RE.test(text), false, `dark=${dark}: rendered calendar must contain zero emojis`);
      assert.equal(/连接器|工具箱|配置/.test(text), false, `dark=${dark}: rendered calendar must contain zero retired copy`);

      // Zero bright-green `p.mint` color in any rendered node style or icon color
      const mintNodes = findNodes(tree, (n) => {
        const s = flattenStyle(n.props.style);
        return (
          n.props.color === palette.mint ||
          s.color === palette.mint ||
          s.backgroundColor === palette.mint ||
          s.borderColor === palette.mint
        );
      });
      assert.equal(mintNodes.length, 0, `dark=${dark}: rendered MobileCalendarTab must contain zero p.mint green indicators`);

      // 2. Interactive press on 「隐藏已完成」 reveals done tasks in real rendered output
      const hideDoneBtn = findNodes(
        tree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "切换隐藏已完成任务",
      )[0];
      assert.ok(hideDoneBtn && typeof hideDoneBtn.props.onPress === "function");
      (hideDoneBtn.props.onPress as () => void)();

      const afterShowDoneTree = host.render(MobileCalendarTab, tabProps);
      assert.ok(
        collectText(afterShowDoneTree).includes("已完成任务 #1"),
        `dark=${dark}: toggling 隐藏已完成 off must render today's completed tasks`,
      );

      // 3. Interactive press on 「按助理定时筛选」 isolates assistant scheduled tasks cleanly with dynamic badges & 0 raw preset:
      const routinePill = findNodes(
        afterShowDoneTree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "按助理定时筛选",
      )[0];
      assert.ok(routinePill && typeof routinePill.props.onPress === "function");
      (routinePill.props.onPress as () => void)();

      const routineTree = host.render(MobileCalendarTab, tabProps);
      const routineText = collectText(routineTree);
      assert.match(routineText, /每天 09:30 · 自动执行/);
      assert.equal(routineText.includes("移动端核心任务 #1"), false, `dark=${dark}: routine filter must exclude user manual tasks`);
      assert.equal(routineText.includes("preset:"), false);

      // 4. Interactive press on 「P0-P1 聚焦」 + 「按我来做筛选」 keeps only high-priority user items
      const minePill = findNodes(
        routineTree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "按我来做筛选",
      )[0];
      const focusPill = findNodes(
        routineTree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "仅查看 P0 与 P1 优先任务",
      )[0];
      assert.ok(minePill && typeof minePill.props.onPress === "function");
      assert.ok(focusPill && typeof focusPill.props.onPress === "function");
      (minePill.props.onPress as () => void)();
      (focusPill.props.onPress as () => void)();

      const focusTree = host.render(MobileCalendarTab, tabProps);
      const focusText = collectText(focusTree);
      assert.ok(focusText.includes("移动端核心任务 #1"), `dark=${dark}: P0 user task must remain visible under P0-P1 focus`);
      assert.equal(focusText.includes("移动端核心任务 #2"), false, `dark=${dark}: P2 user task must be filtered out under P0-P1 focus`);
    }
  });
});
