/**
 * Permanent P0 Mobile Real React Render Acceptance Suite (Track 13):
 * Compiles and renders the REAL `<MobileCalendarTab />` and `<TaskDetailSheet />` React component
 * trees in Light & Dark themes (ZERO `node:fs`, ZERO `fsSpec`, ZERO `.tsx` `readFileSync`!),
 * verifying:
 * 1. Today focus summary strip (`今天我要做 N 项 · 助理定时 M 项`) and clean separation between
 *    `今天我要做` (human) vs collapsible `助理今日定时 · 自动执行` (assistant).
 * 2. Legacy `T24` (`triggerAssistant: true`, `14:00-16:00`) stays in `今天我要做` with calm time
 *    chip and ZERO assistant badge; legacy `side-schedule-v1:` `晚报` (without `recurrence`),
 *    structured `晨报`, `preset:daily_memory_digest`, and manual single-point `triggerAssistant: true`
 *    ALL render inside `助理今日定时` with clear `助理定时` pill & `每天 HH:MM · 自动执行`.
 * 3. Display-only stripping of `[群提取·P1]` bracket prefixes without mutating stored `task.title`.
 * 4. Unified `执行方：我来做 | 助理自动做` toggle in `<TaskDetailSheet />` linked to `triggerAssistant`
 *    with ZERO competing dual-switch contradiction.
 * 5. Zero `p.mint` green indicators, zero emojis, zero raw `preset:` leakage, zero retired copy.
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

const HOST_KEY = "__HP_MOBILE_T13_CAL_HOST__";
const WRITE_LOG_KEY = "__HP_MOBILE_T13_WRITES__";
const host = createInteractiveReactHost();
const writeLog: Array<{ id: string; value: WorkspaceTask | null }> = [];
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[WRITE_LOG_KEY] = writeLog;

installMobileTsxHooks({
  namespace: "hp-t13-cal",
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) {
      return { url: "virtual-hp-t13-cal:pocket-native", shortCircuit: true };
    }
    if (specifier === "../src/lib/assistantWorkspace.ts" || specifier === "../lib/assistantWorkspace") {
      return { url: "virtual-hp-t13-cal:../lib/assistantWorkspace", shortCircuit: true };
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
      export async function updateWorkspaceItem(id, doc) {
        globalThis.${WRITE_LOG_KEY}.push({ id, value: doc?.value ?? null });
        if (doc?.value) {
          state.entries[id] = { id, version: 2, kind: doc.kind, value: doc.value };
        } else {
          delete state.entries[id];
        }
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

const { applyWorkspaceTaskPatch, buildNewWorkspaceTask, formatDateKey } = await import("../src/lib/mobileCalendar.ts");
const {
  classifyMobileTaskCategory,
  formatMobileRecurrenceBadge,
  formatMobileSourceLabel,
  resolveTaskExecutor,
} = await import("../src/lib/mobileCalendarFilter.ts");
const { makePalette } = await import("../src/theme/tokens.ts");
const { useAssistantWorkspace } = await import("../src/lib/assistantWorkspace.ts");
const { MobileCalendarTab, TaskDetailSheet } = await import("../src/components/MobileCalendarTab.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;

function buildMobileTrack13Tasks(todayKey: string, nowTs: number): WorkspaceTask[] {
  return [
    {
      id: "mob-t24",
      title: "T24 Tier1进度与防盗链",
      goal: "检查防盗链签名与回源策略",
      dateKey: todayKey,
      scheduledTime: "14:00-16:00",
      triggerAssistant: true, // Legacy production human work-block range -> MUST stay human!
      status: "doing",
      priority: "p0",
      source: "manual",
      createdAt: nowTs - 400_000,
      updatedAt: nowTs - 50_000,
    },
    {
      id: "mob-group-p1",
      title: "[群提取·P1] 核对飞书研发群发版窗口",
      dateKey: todayKey,
      status: "todo",
      priority: "p1",
      source: "assistant",
      sourceRef: "feishu-group:oc_demo",
      createdAt: nowTs - 350_000,
      updatedAt: nowTs - 40_000,
    },
    {
      id: "mob-morning",
      title: "晨报：刷推特 + linux.do 热帖",
      dateKey: todayKey,
      scheduledTime: "08:30",
      triggerAssistant: true,
      executor: "assistant",
      recurrence: { kind: "daily", times: ["08:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "从助理",
      createdAt: nowTs - 300_000,
      updatedAt: nowTs - 30_000,
    },
    {
      id: "side-mob-evening",
      title: "晚报：刷推特 + linux.do 热帖",
      dateKey: todayKey,
      scheduledTime: "21:00",
      triggerAssistant: true,
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "从助理",
      trace: {
        messages: [
          {
            id: `side-schedule-v1:mob01:480:${nowTs + 3_600_000}:0 21 * * *:proof123`,
            role: "assistant",
            text: "已建立定时 每天21:00",
            ts: nowTs - 250_000,
          },
        ],
      },
      createdAt: nowTs - 280_000,
      updatedAt: nowTs - 20_000,
    },
    {
      id: "mob-preset-mem",
      title: "每日记忆整理",
      dateKey: todayKey,
      scheduledTime: "22:30",
      triggerAssistant: true,
      recurrence: { kind: "daily", times: ["22:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: "p2",
      source: "assistant",
      sourceRef: "preset:daily_memory_digest",
      createdAt: nowTs - 200_000,
      updatedAt: nowTs - 15_000,
    },
    {
      id: "mob-manual-auto",
      title: "手动定时检查线上告警",
      dateKey: todayKey,
      scheduledTime: "09:15",
      triggerAssistant: true, // Manual single-point auto-wake -> assistant!
      status: "todo",
      priority: "p1",
      source: "manual",
      createdAt: nowTs - 150_000,
      updatedAt: nowTs - 10_000,
    },
  ];
}

describe("P0 Track 13 Mobile UI: Real <MobileCalendarTab /> & <TaskDetailSheet /> Ownership Distinction & Executor Toggle", () => {
  test("real compiled <MobileCalendarTab /> (Light & Dark) separates 今天我要做 vs 助理今日定时, cleans [群提取·P1] display prefix, and passes all visual guardrails", () => {
    const nowTs = Date.now();
    const todayKey = formatDateKey(nowTs);
    const dataset = buildMobileTrack13Tasks(todayKey, nowTs);

    const byId = new Map(dataset.map((t) => [t.id, t]));
    assert.equal(resolveTaskExecutor(byId.get("mob-t24")!), "human");
    assert.equal(classifyMobileTaskCategory(byId.get("mob-t24")!), "mine");
    assert.equal(resolveTaskExecutor(byId.get("side-mob-evening")!), "assistant");
    assert.equal(classifyMobileTaskCategory(byId.get("side-mob-evening")!), "routine");
    assert.equal(formatMobileRecurrenceBadge(byId.get("side-mob-evening")!), "每天 21:00 · 自动执行");
    assert.equal(resolveTaskExecutor(byId.get("mob-manual-auto")!), "assistant");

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
      host.reset();
      host.setDark(dark);
      const palette = makePalette(dark);
      const tree = host.render(MobileCalendarTab, tabProps);
      const fullText = collectText(tree);

      // Focus summary strip
      const focusStrip = findNodes(tree, (n) => n.props.testID === "mobile-calendar-focus-strip")[0];
      assert.ok(focusStrip, `dark=${dark}: missing mobile-calendar-focus-strip`);
      const stripText = collectText([focusStrip]);
      assert.match(stripText, /今天我要做 2 项/);
      assert.match(stripText, /助理定时 4 项/);

      // Human section renders T24 + clean group title (without [群提取·P1]) and ZERO 自动唤醒
      const t24Card = findNodes(
        tree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "查看任务详情：T24 Tier1进度与防盗链",
      )[0];
      assert.ok(t24Card, `dark=${dark}: T24 must render in human section`);
      const t24Text = collectText([t24Card]);
      assert.match(t24Text, /14:00-16:00/);
      assert.equal(t24Text.includes("助理定时"), false, `dark=${dark}: T24 human card must NOT show 助理定时`);
      assert.equal(t24Text.includes("自动唤醒"), false, `dark=${dark}: T24 human card must NOT show 自动唤醒`);

      const groupCard = findNodes(
        tree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "查看任务详情：核对飞书研发群发版窗口",
      )[0];
      assert.ok(groupCard, `dark=${dark}: [群提取·P1] task must display cleaned title`);
      const groupCardText = collectText([groupCard]);
      assert.equal(groupCardText.includes("群聊提炼"), true, `dark=${dark}: feishu-group:oc_demo must display as 群聊提炼`);
      assert.equal(fullText.includes("[群提取·P1]"), false, `dark=${dark}: raw [群提取·P1] prefix must not clutter list`);
      assert.equal(fullText.includes("feishu-group:"), false, `dark=${dark}: raw feishu-group: prefix must never leak`);
      assert.equal(fullText.includes("oc_demo"), false, `dark=${dark}: raw internal oc_demo chat ID must never leak`);

      // Assistant section holds all 4 assistant tasks (structured 晨报, legacy side-schedule-v1 晚报, preset, manual auto)
      const assistantGroup = findNodes(tree, (n) => n.props.testID === "mobile-calendar-assistant-group")[0];
      assert.ok(assistantGroup, `dark=${dark}: missing mobile-calendar-assistant-group`);
      const assistantText = collectText([assistantGroup]);
      assert.match(assistantText, /助理今日定时 · 自动执行 \(4\)/);
      assert.match(assistantText, /晨报：刷推特 \+ linux\.do 热帖/);
      assert.match(assistantText, /晚报：刷推特 \+ linux\.do 热帖/);
      assert.match(assistantText, /每天 21:00 · 自动执行/);
      assert.match(assistantText, /每日记忆整理/);
      assert.match(assistantText, /手动定时检查线上告警/);
      assert.equal(assistantText.includes("T24 Tier1进度与防盗链"), false);

      // Zero mint green, zero emojis, zero raw preset:, zero retired copy
      assert.equal(fullText.includes("preset:"), false);
      assert.equal(EMOJI_RE.test(fullText), false);
      assert.equal(/连接器|工具箱|配置/.test(fullText), false);
      const mintNodes = findNodes(tree, (n) => {
        const s = flattenStyle(n.props.style);
        return (
          n.props.color === palette.mint ||
          s.color === palette.mint ||
          s.backgroundColor === palette.mint ||
          s.borderColor === palette.mint
        );
      });
      assert.equal(mintNodes.length, 0, `dark=${dark}: rendered MobileCalendarTab must contain zero p.mint colors`);
    }
  });

  test("real compiled <TaskDetailSheet /> unified executor toggle links executor & triggerAssistant with zero competing dual switches", async () => {
    const nowTs = Date.now();
    const todayKey = formatDateKey(nowTs);
    const baseT24 = buildMobileTrack13Tasks(todayKey, nowTs)[0]!;

    for (const dark of [false, true]) {
      writeLog.length = 0;
      host.reset();
      host.setDark(dark);

      // 1. Human task -> 我来做 selected, ZERO Toggle for 到点自动唤醒助理
      const humanTree = host.render(TaskDetailSheet, {
        visible: true,
        task: baseT24,
        todayKey,
        onDismiss: () => {},
        onDeleted: () => {},
        onError: () => {},
      });
      const humanBtn = findNodes(
        humanTree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "任务执行方：我来做",
      )[0];
      const asstBtn = findNodes(
        humanTree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "任务执行方：助理自动做",
      )[0];
      assert.ok(humanBtn && asstBtn, `dark=${dark}: TaskDetailSheet must render unified executor pills`);
      assert.equal((humanBtn.props.accessibilityState as { selected?: boolean })?.selected, true);
      assert.equal((asstBtn.props.accessibilityState as { selected?: boolean })?.selected, false);
      assert.equal(
        findNodes(humanTree, (n) => n.tag === "Toggle" && n.props.label === "到点自动唤醒助理").length,
        0,
        `dark=${dark}: human executor must NOT render competing wake Toggle`,
      );

      // 2. Press 「助理自动做」 -> writes executor="assistant" + triggerAssistant=true
      await (asstBtn.props.onPress as () => Promise<void> | void)();
      assert.equal(writeLog.length, 1);
      const flippedToAsst = writeLog[0]!.value!;
      assert.equal(flippedToAsst.executor, "assistant");
      assert.equal(flippedToAsst.triggerAssistant, true);

      // Re-render as assistant -> Toggle appears ON, press 「我来做」 -> writes executor="human", triggerAssistant undefined/false
      host.reset();
      host.setDark(dark);
      const asstTree = host.render(TaskDetailSheet, {
        visible: true,
        task: flippedToAsst,
        todayKey,
        onDismiss: () => {},
        onDeleted: () => {},
        onError: () => {},
      });
      const wakeToggle = findNodes(
        asstTree,
        (n) => n.tag === "Toggle" && n.props.label === "到点自动唤醒助理",
      )[0];
      assert.ok(wakeToggle, `dark=${dark}: assistant executor must render unified wake Toggle`);
      assert.equal(wakeToggle.props.value, true);

      const humanBtn2 = findNodes(
        asstTree,
        (n) => n.tag === "Pressable" && n.props.accessibilityLabel === "任务执行方：我来做",
      )[0];
      await (humanBtn2!.props.onPress as () => Promise<void> | void)();
      assert.equal(writeLog.length, 2);
      const flippedBackHuman = writeLog[1]!.value!;
      assert.equal(flippedBackHuman.executor, "human");
      assert.notEqual(flippedBackHuman.triggerAssistant, true);

      // 3. Backlog assistant task MUST disable 到点自动唤醒助理 Toggle with clear guidance (P2-1)
      host.reset();
      host.setDark(dark);
      const backlogAssistantTask: WorkspaceTask = {
        id: "mob-backlog-asst",
        title: "待排期助理自动巡检",
        dateKey: "backlog",
        executor: "assistant",
        status: "todo",
        priority: "p2",
        source: "assistant",
        createdAt: nowTs - 10_000,
        updatedAt: nowTs - 5_000,
      };
      const backlogTree = host.render(TaskDetailSheet, {
        visible: true,
        task: backlogAssistantTask,
        todayKey,
        onDismiss: () => {},
        onDeleted: () => {},
        onError: () => {},
      });
      const backlogWakeToggle = findNodes(
        backlogTree,
        (n) => n.tag === "Toggle" && n.props.label === "到点自动唤醒助理",
      )[0];
      assert.ok(backlogWakeToggle, `dark=${dark}: backlog assistant sheet must render wake Toggle`);
      assert.equal(backlogWakeToggle.props.disabled, true, `dark=${dark}: backlog task wake Toggle MUST be disabled`);
      assert.equal(backlogWakeToggle.props.value, false);
      assert.match(
        collectText(backlogTree),
        /待排期任务需先指定具体日期和时间，才能开启到点自动执行/,
        `dark=${dark}: backlog assistant task must explain date/time requirement`,
      );
    }
  });

  test("mobile patch/builder regressions: legacy T24 range->point stays human (P0-3), human refuses triggerAssistant:true (P1-3), and raw group IDs sanitize to 群聊提炼 (P1-1)", () => {
    const nowTs = Date.now();
    const todayKey = formatDateKey(nowTs);
    const legacyT24 = buildMobileTrack13Tasks(todayKey, nowTs)[0]!;

    // P0-3: editing scheduledTime on inferred-human legacy T24 (14:00-16:00 -> 14:00) MUST NOT flip to assistant
    const editedT24 = applyWorkspaceTaskPatch(legacyT24, { scheduledTime: "14:00" }, nowTs + 1_000);
    assert.equal(editedT24.scheduledTime, "14:00");
    assert.equal(editedT24.executor, "human");
    assert.equal(editedT24.triggerAssistant, undefined);
    assert.equal(editedT24.triggerAt, undefined);
    assert.equal(resolveTaskExecutor(editedT24), "human");

    // P1-3: buildNewWorkspaceTask & applyWorkspaceTaskPatch NEVER persist { executor: "human", triggerAssistant: true }
    const createdHuman = buildNewWorkspaceTask({
      title: "本人手动提醒",
      dateKey: todayKey,
      scheduledTime: "15:00",
      executor: "human",
      triggerAssistant: true,
      now: nowTs,
    });
    assert.equal(createdHuman.executor, "human");
    assert.equal(createdHuman.triggerAssistant, undefined);
    assert.equal(createdHuman.triggerAt, undefined);

    const patchedContradiction = applyWorkspaceTaskPatch(
      createdHuman,
      { executor: "human", triggerAssistant: true },
      nowTs + 2_000,
    );
    assert.equal(patchedContradiction.executor, "human");
    assert.equal(patchedContradiction.triggerAssistant, undefined);

    // P1-1: raw group channel refs & internal chat IDs sanitize strictly to 群聊提炼
    for (const rawRef of [
      "feishu-group:oc_demo",
      "wechat-group:wx_991122",
      "wecom-group:ww_abc123",
      "dingtalk-group:cid_xyz",
      "qq-group:123456789",
      "feishu:oc_8b8af759f4cc938adf2dd28f0ee2166b",
      "group:100200300",
    ]) {
      const label = formatMobileSourceLabel({
        source: "assistant",
        sourceRef: rawRef,
        title: "[群提取·P1] 测试群聊任务",
      });
      assert.equal(label, "群聊提炼", `expected ${rawRef} -> 群聊提炼, got "${label}"`);
    }
    assert.equal(
      formatMobileSourceLabel({ source: "assistant", sourceRef: "feishu:研发群", title: "同步发版" }),
      "飞书 · 研发群",
    );
  });
});
