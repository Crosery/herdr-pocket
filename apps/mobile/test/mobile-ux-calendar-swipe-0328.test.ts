/**
 * Comprehensive regression, property-based, and guardrail verification suite for
 * Mobile UX, Living Companion, Interactive Calendar, Universal Swipe-Down Sheets,
 * Telemetry Overhaul, Optimistic Assistant Fencing, and Perf Optimizations (0328).
 *
 * Run from `apps/mobile`:
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobile-ux-calendar-swipe-0328.test.ts
 *   pnpm --dir apps/mobile test
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantItem, AssistantState, ConvEvent, Reminder, WorkspaceTask } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileUx0328ShimsInstalled__";

async function ensureShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  const virtualModules = new Map<string, string>([
    [
      "@react-native-async-storage/async-storage",
      `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    ],
    [
      "react-native",
      `
        export const Platform = { OS: "android", Version: 34, constants: {} };
        export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
        export const Linking = { openURL: async () => true, canOpenURL: async () => true };
        export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      `,
    ],
    ["expo-constants", `export default { expoConfig: { version: "0.3.28" }, nativeAppVersion: "0.3.28" };`],
    ["expo-secure-store", `export async function getItemAsync() { return "test-token"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`],
    ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
    [
      "zustand",
      `
        function createImpl(initializer) {
          let state;
          const listeners = new Set();
          const getState = () => state;
          const setState = (partial, replace) => {
            const next = typeof partial === "function" ? partial(state) : partial;
            if (next === state) return;
            const prev = state;
            state = replace ? next : Object.assign({}, state, next);
            for (const l of listeners) l(state, prev);
          };
          const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
          const api = { getState, setState, subscribe };
          state = initializer(setState, getState, api);
          const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
          Object.assign(useStore, api);
          return useStore;
        }
        export function create(initializer) {
          return typeof initializer === "function" ? createImpl(initializer) : createImpl;
        }
      `,
    ],
    [
      "zustand/middleware",
      `
        export function createJSONStorage(getStorage) {
          return {
            getItem: async (n) => { const r = await getStorage().getItem(n); return r ? JSON.parse(r) : null; },
            setItem: async (n, v) => { await getStorage().setItem(n, JSON.stringify(v)); },
            removeItem: async (n) => { await getStorage().removeItem(n); },
          };
        }
        export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }
      `,
    ],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: protoUrl, shortCircuit: true };
      }
      if (specifier.endsWith("modules/pocket-native")) {
        return { url: "virtual-0328:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-0328:${specifier}`, shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual-0328:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url.startsWith("virtual-0328:")) {
        return { format: "module", source: virtualModules.get(url.slice("virtual-0328:".length))!, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

await ensureShims();

const sheetSwipeMod = (await import("../src/lib/sheetSwipe.ts")) as typeof import("../src/lib/sheetSwipe.ts");
const companionMod = (await import("../src/lib/mobileCompanion.ts")) as typeof import("../src/lib/mobileCompanion.ts");
const calendarMod = (await import("../src/lib/mobileCalendar.ts")) as typeof import("../src/lib/mobileCalendar.ts");
const assistantMod = (await import("../src/lib/assistant.ts")) as typeof import("../src/lib/assistant.ts");
const storeMod = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store.ts");
const workspaceMod = (await import("../src/lib/assistantWorkspace.ts")) as typeof import("../src/lib/assistantWorkspace.ts");
const almaMod = (await import("../src/lib/almaMobile.ts")) as typeof import("../src/lib/almaMobile.ts");
const chatFoldMod = (await import("../src/lib/chatFold.ts")) as typeof import("../src/lib/chatFold.ts");

const fsSpec = "node:fs";
const pathSpec = "node:path";
const urlSpec = "node:url";
const fsMod = (await import(fsSpec)) as {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string, enc?: string) => string | Uint8Array;
};
const pathMod = (await import(pathSpec)) as {
  resolve: (...parts: string[]) => string;
  join: (...parts: string[]) => string;
};
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

const MOBILE_ROOT = pathMod.resolve(fileURLToPath(new URL("..", import.meta.url)));

function readMobileText(rel: string): string {
  return fsMod.readFileSync(pathMod.join(MOBILE_ROOT, rel), "utf8") as string;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function assertValidImageMagic(rel: string): void {
  const abs = pathMod.join(MOBILE_ROOT, rel);
  assert.equal(fsMod.existsSync(abs), true, `Missing companion asset: ${rel}`);
  const bytes = fsMod.readFileSync(abs) as Uint8Array;
  assert.ok(bytes.length > 100, `Asset ${rel} unexpectedly tiny (${bytes.length} bytes)`);
  if (rel.endsWith(".webp")) {
    const riff = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
    const webp = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    assert.equal(riff, "RIFF", `${rel} missing RIFF header`);
    assert.equal(webp, "WEBP", `${rel} missing WEBP signature`);
  }
}

// ---------------------------------------------------------------------------
// 1. Universal Finger-Following Swipe-Down Sheets (`sheetSwipe.ts`)
// ---------------------------------------------------------------------------

describe("0328-1: Universal swipe-down-to-dismiss sheet logic & wiring", () => {
  test("clampSheetDragOffset, canStartSheetSwipeDown, shouldDismissSheetSwipe, and backdrop opacity obey strict bounds", () => {
    // Clamp upward & non-finite offsets strictly to 0
    assert.equal(sheetSwipeMod.clampSheetDragOffset(-120), 0);
    assert.equal(sheetSwipeMod.clampSheetDragOffset(-0.01), 0);
    assert.equal(sheetSwipeMod.clampSheetDragOffset(0), 0);
    assert.equal(sheetSwipeMod.clampSheetDragOffset(Number.NaN), 0);
    assert.equal(sheetSwipeMod.clampSheetDragOffset(Number.POSITIVE_INFINITY), 0);
    assert.equal(sheetSwipeMod.clampSheetDragOffset(75, 400), 75);
    assert.equal(sheetSwipeMod.clampSheetDragOffset(550, 400), 400);

    // Scroll-at-top & directional guard
    assert.equal(sheetSwipeMod.canStartSheetSwipeDown({ dy: 12, dx: 2, scrollOffsetY: 0, fromHandle: false }), true);
    assert.equal(sheetSwipeMod.canStartSheetSwipeDown({ dy: 12, dx: 2, scrollOffsetY: 2, fromHandle: false }), true);
    assert.equal(sheetSwipeMod.canStartSheetSwipeDown({ dy: 12, dx: 2, scrollOffsetY: 18, fromHandle: false }), false);
    assert.equal(sheetSwipeMod.canStartSheetSwipeDown({ dy: 12, dx: 2, scrollOffsetY: 240, fromHandle: true }), true);
    assert.equal(sheetSwipeMod.canStartSheetSwipeDown({ dy: 12, dx: 25, scrollOffsetY: 0, fromHandle: true }), false);
    assert.equal(sheetSwipeMod.canStartSheetSwipeDown({ dy: 4, dx: 0, scrollOffsetY: 0, fromHandle: true }), false);
    assert.equal(sheetSwipeMod.canStartSheetSwipeDown({ dy: -20, dx: 0, scrollOffsetY: 0, fromHandle: true }), false);

    // Dismiss verdict: distance >= 96px OR velocity vy >= 0.65 (with positive downward travel)
    assert.equal(sheetSwipeMod.SHEET_SWIPE_DISMISS_DISTANCE_PX, 96);
    assert.equal(sheetSwipeMod.SHEET_SWIPE_DISMISS_VELOCITY, 0.65);
    assert.equal(sheetSwipeMod.shouldDismissSheetSwipe({ dy: 95, vy: 0.2 }), false);
    assert.equal(sheetSwipeMod.shouldDismissSheetSwipe({ dy: 96, vy: 0 }), true);
    assert.equal(sheetSwipeMod.shouldDismissSheetSwipe({ dy: 18, vy: 0.64 }), false);
    assert.equal(sheetSwipeMod.shouldDismissSheetSwipe({ dy: 18, vy: 0.65 }), true);
    assert.equal(sheetSwipeMod.shouldDismissSheetSwipe({ dy: 0, vy: 1.5 }), false);
    assert.equal(sheetSwipeMod.shouldDismissSheetSwipe({ dy: -40, vy: 2.0 }), false);

    // Backdrop opacity stays monotonic in [min, 1] across fuzzed inputs
    let prev = 1;
    for (let dy = 0; dy <= 600; dy += 25) {
      const op = sheetSwipeMod.computeSheetBackdropOpacity(dy, 500);
      assert.ok(Number.isFinite(op) && op >= sheetSwipeMod.SHEET_SWIPE_MIN_BACKDROP_OPACITY && op <= 1);
      assert.ok(op <= prev + 1e-9);
      prev = op;
    }
  });

  test("PocketSheet, RemindersSheet, ColorThemePickerRow, HostMetricsSheet, HostToolsSheet, and AgentsHubV3 wire native-driver swipe-down", () => {
    const pocketSrc = readMobileText("src/components/pocket.tsx");
    const remindersSrc = readMobileText("src/components/reminders.tsx");
    const settingsSrc = readMobileText("src/app/(tabs)/settings.tsx");
    const metricsSrc = readMobileText("src/components/HostMetricsSheet.tsx");
    const toolsSrc = readMobileText("src/components/HostToolsSheet.tsx");
    const v3Src = readMobileText("src/components/AgentsHubV3.tsx");

    assert.match(pocketSrc, /shouldDismissSheetSwipe/);
    assert.match(pocketSrc, /canStartSheetSwipeDown/);
    assert.match(pocketSrc, /useNativeDriver:\s*true/);
    assert.match(pocketSrc, /PanResponder\.create/);

    assert.match(remindersSrc, /shouldDismissSheetSwipe/);
    assert.match(remindersSrc, /useNativeDriver:\s*true/);
    assert.match(remindersSrc, /PanResponder\.create/);

    assert.match(settingsSrc, /function ColorThemePickerRow[\s\S]*?<PocketSheet\b/);
    assert.match(metricsSrc, /<PocketSheet\b/);
    assert.match(toolsSrc, /<PocketSheet\b/);
    assert.match(v3Src, /<PocketSheet\b[\s\S]*?切换电脑与空间/);

    // Android Fabric <Modal> touch-routing guardrails (T4KS real API 34 emulator catch):
    // Grab-handle PanResponders MUST claim ACTION_DOWN on bubble phase, capture downward moves,
    // resist termination, and attach to non-flattened `collapsable={false}` Views.
    const detailSrc = readMobileText("src/components/detail.tsx");
    for (const [label, src] of [
      ["pocket.tsx", pocketSrc],
      ["reminders.tsx", remindersSrc],
      ["detail.tsx", detailSrc],
    ] as const) {
      assert.match(src, /onStartShouldSetPanResponderCapture:\s*\(\)\s*=>\s*false/, `${label} must keep bubble-phase button taps working`);
      assert.match(src, /onMoveShouldSetPanResponderCapture:/, `${label} must capture downward drag moves`);
      assert.match(src, /onPanResponderTerminationRequest:\s*\(\)\s*=>\s*false/, `${label} must not lose active drag mid-gesture`);
      assert.match(src, /onShouldBlockNativeResponder:\s*\(\)\s*=>\s*true/, `${label} must block Android native responder steal`);
      assert.match(src, /onPanResponderGrant:/, `${label} must stop in-flight animations on drag start`);
      assert.match(src, /collapsable=\{false\}[\s\S]{0,120}\.panHandlers/, `${label} must attach panHandlers on non-flattened collapsable={false} View`);
      assert.doesNotMatch(src, /onStartShouldSetPanResponder:\s*\(\)\s*=>\s*false/, `${label} must NOT return constant false for handle ACTION_DOWN (breaks Android Fabric Modal touch dispatch)`);
    }
    assert.doesNotMatch(pocketSrc, /if\s*\(finished\)\s*onDismissRef\.current\(\)/, "PocketSheet dismissSmoothly must still call onDismiss even if Android animator scale finishes early");
  });
});

// ---------------------------------------------------------------------------
// 2. Living Dynamic Mobile Companion (`mobileCompanion.ts` + assets)
// ---------------------------------------------------------------------------

describe("0328-2: Living dynamic companion, 12-mood negation guards, notice isolation & Veo WebP assets", () => {
  test("curated 8-portrait roster defaults softly to 小羊 with custom nickname support, zero 阿墨/豆包, and all 25 animated WebP clips exist on disk", () => {
    const names = companionMod.MOBILE_COMPANION_CHARACTERS.map((c) => c.name);
    assert.deepEqual(names, ["小羊", "绵绵", "团子", "云朵", "小黑", "柴宝", "小狐", "滚滚"]);
    assert.equal(names.some((n) => n.includes("豆包") || n.includes("阿墨")), false);
    assert.equal(companionMod.resolveMobileCompanionCharacter("xiaoyang-ink-pocket-wave").name, "云朵");
    assert.equal(companionMod.resolveMobileCompanionCharacter("unknown-id").name, "小羊");
    assert.equal(companionMod.resolveAssistantDisplayName(""), "小羊");
    assert.equal(companionMod.resolveAssistantDisplayName("   \t  "), "小羊");
    assert.equal(companionMod.resolveAssistantDisplayName(null), "小羊");
    assert.equal(companionMod.resolveAssistantDisplayName("  小绵羊  "), "小绵羊");
    assert.equal(companionMod.resolveAssistantDisplayName("a".repeat(40)).length, companionMod.ASSISTANT_CUSTOM_NAME_MAX_LEN);

    // Verify all 25 bundled animated WebP clips + key static posters exist and have valid headers
    const requiredWebps = [
      "assets/companions/motion/xiaoyang-ink/idle.webp",
      "assets/companions/motion/xiaoyang-ink/thinking.webp",
      "assets/companions/motion/xiaoyang-ink/happy.webp",
      "assets/companions/motion/xiaoyang-ink/listening.webp",
      "assets/companions/motion/xiaoyang-ink/greeting.webp",
      "assets/companions/motion/xiaoyang-ink/searching.webp",
      "assets/companions/motion/xiaoyang-ink/coding.webp",
      "assets/companions/motion/xiaoyang-ink/schedule.webp",
      "assets/companions/motion/xiaoyang-ink/alert.webp",
      "assets/companions/motion/xiaoyang-ink/sleepy.webp",
      "assets/companions/motion/xiaoyang-color/idle.webp",
      "assets/companions/motion/xiaoyang-color/thinking.webp",
      "assets/companions/motion/xiaoyang-color/happy.webp",
      "assets/companions/motion/kuro-cat/idle.webp",
      "assets/companions/motion/kuro-cat/thinking.webp",
      "assets/companions/motion/kuro-cat/happy.webp",
      "assets/companions/motion/shiba-dev/idle.webp",
      "assets/companions/motion/shiba-dev/thinking.webp",
      "assets/companions/motion/shiba-dev/happy.webp",
      "assets/companions/motion/fox-architect/idle.webp",
      "assets/companions/motion/fox-architect/thinking.webp",
      "assets/companions/motion/fox-architect/happy.webp",
      "assets/companions/motion/panda-ops/idle.webp",
      "assets/companions/motion/panda-ops/thinking.webp",
      "assets/companions/motion/panda-ops/happy.webp",
      "assets/companions/posters/xiaoyang-ink.webp",
      "assets/companions/posters/kuro-cat.webp",
      "assets/companions/posters/shiba-dev.webp",
      "assets/companions/posters/fox-architect.webp",
      "assets/companions/posters/panda-ops.webp",
    ];
    for (const rel of requiredWebps) {
      assertValidImageMagic(rel);
    }
  });

  test("12-mood emotion matcher enforces negation guards and strict notice isolation", () => {
    // Negated positive phrasing MUST resolve to alert, NEVER happy
    for (const negated of ["还没完成", "没有通过", "未能发布上线", "不满意", "not done yet", "didn't pass", "cannot fix error"]) {
      assert.equal(companionMod.matchMobileMessageEmotion(negated), "alert", `Expected alert for ${negated}`);
    }
    // Positive & domain intents
    assert.equal(companionMod.matchMobileMessageEmotion("全部测试全绿通过，太棒了"), "happy");
    assert.equal(companionMod.matchMobileMessageEmotion("你好呀"), "greeting");
    assert.equal(companionMod.matchMobileMessageEmotion("帮我加到明天日历排期里"), "schedule");
    assert.equal(companionMod.matchMobileMessageEmotion("看看主机 CPU 和内存占用"), "telemetry");
    assert.equal(companionMod.matchMobileMessageEmotion("帮我查一下 GitHub 资料"), "searching");
    assert.equal(companionMod.matchMobileMessageEmotion("提交 PR 并重构代码"), "coding");
    assert.equal(companionMod.matchMobileMessageEmotion("好困，晚安"), "sleepy");
    assert.equal(companionMod.matchMobileMessageEmotion("这个怎么用？"), "curious");

    // Notice isolation: neutral active conversation turn must NOT leak background notice mood
    assert.equal(
      companionMod.deriveMobileCompanionMood({
        busy: false,
        lastConversationRole: "assistant",
        lastConversationText: "收到，已经记下来了。",
        lastNoticeText: "某任务报错失败了",
        blockedCount: 0,
      }),
      "idle",
    );
    // Busy phases override cleanly
    assert.equal(companionMod.deriveMobileCompanionMood({ busy: true, busyLabel: "正在搜索网页" }), "searching");
    assert.equal(companionMod.deriveMobileCompanionMood({ busy: true, busyLabel: "正在写代码修复" }), "coding");
    assert.equal(companionMod.deriveMobileCompanionMood({ busy: true, busyLabel: "正在更新日历任务" }), "schedule");
    assert.equal(companionMod.deriveMobileCompanionMood({ busy: true, busyLabel: "正在采集主机遥测" }), "telemetry");

    // Motion gate pauses cleanly on background, blur, reduced-motion, typing, scroll, and quiet idle
    assert.equal(
      companionMod.shouldPlayCompanionMotion({
        appActive: false,
        screenFocused: true,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "happy",
        busy: true,
      }),
      false,
    );
    assert.equal(
      companionMod.shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: false,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "thinking",
        busy: true,
      }),
      false,
    );
    assert.equal(
      companionMod.shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: true,
        reducedMotion: true,
        hasMotionClip: true,
        mood: "thinking",
        busy: true,
      }),
      false,
    );
    assert.equal(
      companionMod.shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: true,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "idle",
        busy: false,
      }),
      false,
      "quiet idle rests on static poster for 0% Android WebP jank",
    );
    assert.equal(
      companionMod.shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: true,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "thinking",
        busy: true,
      }),
      true,
    );
    assert.equal(
      companionMod.shouldPlayCompanionMotion({
        appActive: true,
        screenFocused: true,
        reducedMotion: false,
        hasMotionClip: true,
        mood: "thinking",
        busy: true,
        isScrolling: true,
      }),
      false,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Interactive `日历` Tab & Rich Task Detail (`mobileCalendar.ts` + workspace sync)
// ---------------------------------------------------------------------------

describe("0328-3: Interactive Calendar domain, Task Detail editing & WorkspaceTask sync", () => {
  test("week strip, month grid, leap-year validation, task build/patch, and WorkspaceReplica roundtrip", async () => {
    const todayKey = "2026-12-14";
    const week = calendarMod.getWeekStripCells("2026-12-14", todayKey);
    assert.equal(week.length, 7);
    assert.equal(week[0]!.dateKey, "2026-12-14"); // Mon Dec 14 2026
    assert.equal(week[6]!.dateKey, "2026-12-20"); // Sun Dec 20 2026
    assert.equal(week[0]!.isToday, true);

    const febLeap = calendarMod.getMonthGridCells(2024, 1, "2024-02-29");
    assert.ok(febLeap.some((c) => c.dateKey === "2024-02-29" && c.inMonth && c.isToday));
    const febCommon = calendarMod.getMonthGridCells(2025, 1, "2025-02-14");
    assert.equal(febCommon.some((c) => c.dateKey === "2025-02-29"), false);

    // Validation guards
    assert.throws(() => calendarMod.buildNewWorkspaceTask({ title: "   ", dateKey: todayKey }));
    assert.throws(() => calendarMod.buildNewWorkspaceTask({ title: "Bad Date", dateKey: "2025-02-29" }));
    assert.throws(() => calendarMod.buildNewWorkspaceTask({ title: "Bad Time", dateKey: todayKey, scheduledTime: "25:99" }));

    // Build task with auto-wake triggerAt resolved deterministically
    const created = calendarMod.buildNewWorkspaceTask({
      id: "task-cal-1",
      title: "发布 v0.3.28 正式版",
      dateKey: "2026-12-15",
      scheduledTime: "09:30",
      priority: "p0",
      triggerAssistant: true,
      goal: "双端测试全绿并发布",
      notes: "检查 Android APK 与 macOS 安装包",
      now: 1_797_220_000_000,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(created.status, "todo");
    assert.equal(created.priority, "p0");
    assert.equal(created.triggerAssistant, true);
    assert.equal(typeof created.triggerAt, "number");

    // Patch task status, notes, and reschedule while preserving trace
    const withTrace: WorkspaceTask = {
      ...created,
      trace: {
        executionResult: "已核对 CI 全绿",
        messages: [{ id: "tm-1", role: "assistant", text: "全部门禁通过", ts: 1_797_220_100_000 }],
      },
    };
    const patched = calendarMod.applyWorkspaceTaskPatch(
      withTrace,
      { status: "doing", dateKey: "2026-12-16", notes: "补充真机自检" },
      1_797_220_500_000,
      "Asia/Shanghai",
    );
    assert.equal(patched.status, "doing");
    assert.equal(patched.dateKey, "2026-12-16");
    assert.equal(patched.notes, "补充真机自检");
    assert.equal(patched.trace?.executionResult, "已核对 CI 全绿");
    assert.ok(patched.triggerAt! > created.triggerAt!);

    // Reminders matching selected date + watcher reminders on today
    const reminders: Reminder[] = [
      { id: "r1", text: "看 CI", dueAt: new Date(2026, 11, 14, 15, 0).getTime(), createdAt: 1 },
      { id: "r2", text: "盯着打包", agent: "h1/hc:a1", until: "finished", createdAt: 2 },
      { id: "r3", text: "明天复盘", dueAt: new Date(2026, 11, 15, 10, 0).getTime(), createdAt: 3 },
    ];
    assert.deepEqual(
      calendarMod.getRemindersForDate(reminders, "2026-12-14", "2026-12-14").map((r) => r.id),
      ["r1", "r2"],
    );
    assert.deepEqual(
      calendarMod.getRemindersForDate(reminders, "2026-12-15", "2026-12-14").map((r) => r.id),
      ["r3"],
    );

    // Bidirectional WorkspaceReplica roundtrip in demo mode
    storeMod.useSettings.getState().set({ server: "mock://demo", deviceId: "dev-cal-test" });
    await workspaceMod.updateWorkspaceItem(patched.id, { kind: "task", value: patched });
    const syncedTasks = calendarMod.extractWorkspaceTasks(workspaceMod.useAssistantWorkspace.getState().entries);
    assert.equal(syncedTasks.some((t) => t.id === patched.id && t.status === "doing"), true);
    const stats = calendarMod.computeCalendarDayStats(syncedTasks);
    assert.equal(stats.get("2026-12-16")?.urgent, 1);

    // Delete task -> tombstone removes it from active list
    await workspaceMod.updateWorkspaceItem(patched.id, { kind: "task", value: null });
    const afterDelete = calendarMod.extractWorkspaceTasks(workspaceMod.useAssistantWorkspace.getState().entries);
    assert.equal(afterDelete.some((t) => t.id === patched.id), false);
  });

  test("T4KS-CAL: 1:1 Relay workspace.ts:50-54 contract parity — triggerAt-only preservation, cross-TZ stability, backlog edits, and strict builder validation", () => {
    const isRelayValidTask = (v: WorkspaceTask): boolean => {
      const tsOk = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
      const dateOk = typeof v.dateKey === "string" && (v.dateKey === "backlog" || /^\d{4}-\d{2}-\d{2}$/.test(v.dateKey));
      const timeOk = v.scheduledTime === undefined || v.scheduledTime === "" || /^([01]\d|2[0-3]):[0-5]\d(?:-([01]\d|2[0-3]):[0-5]\d)?$/.test(v.scheduledTime);
      const triggerAtOk = v.triggerAt === undefined || tsOk(v.triggerAt);
      const wakeOk =
        v.triggerAssistant !== true ||
        tsOk(v.triggerAt) ||
        (v.dateKey !== "backlog" && typeof v.scheduledTime === "string" && /^([01]\d|2[0-3]):[0-5]\d/.test(v.scheduledTime));
      return Boolean(v.title && dateOk && timeOk && triggerAtOk && wakeOk && tsOk(v.createdAt) && tsOk(v.updatedAt));
    };

    // 1. Builder MUST reject empty dateKey and triggerAssistant=true without schedule/triggerAt (matching Relay workspace.ts:50-54)
    assert.throws(() => calendarMod.buildNewWorkspaceTask({ title: "空日期", dateKey: "" }));
    assert.throws(() => calendarMod.buildNewWorkspaceTask({ title: "空日期空格", dateKey: "   " }));
    assert.throws(() =>
      calendarMod.buildNewWorkspaceTask({ title: "无时间唤醒", dateKey: "2027-01-02", triggerAssistant: true }),
    );
    assert.throws(() =>
      calendarMod.buildNewWorkspaceTask({ title: "待排期无时间戳唤醒", dateKey: "backlog", triggerAssistant: true }),
    );
    // Builder ACCEPTS valid backlog & valid triggerAt-only tasks
    const backlogTask = calendarMod.buildNewWorkspaceTask({
      id: "t-backlog",
      title: "待排期需求",
      dateKey: "backlog",
      now: 1_797_300_000_000,
    });
    assert.equal(backlogTask.dateKey, "backlog");
    assert.equal(isRelayValidTask(backlogTask), true);

    const wakeAtMs = Date.UTC(2027, 0, 2, 4, 0, 0);
    const triggerAtOnly = calendarMod.buildNewWorkspaceTask({
      id: "t-trigger-only",
      title: "定点巡检",
      dateKey: "backlog",
      triggerAssistant: true,
      triggerAt: wakeAtMs,
      now: 1_797_300_000_000,
    });
    assert.equal(triggerAtOnly.triggerAt, wakeAtMs);
    assert.equal(isRelayValidTask(triggerAtOnly), true);

    // 2. Editing status/priority on a triggerAt-only task MUST preserve triggerAt (never dropped!)
    const statusEdited = calendarMod.applyWorkspaceTaskPatch(triggerAtOnly, { status: "doing" }, 1_797_300_050_000);
    assert.equal(statusEdited.status, "doing");
    assert.equal(statusEdited.triggerAssistant, true);
    assert.equal(statusEdited.triggerAt, wakeAtMs);
    assert.equal(isRelayValidTask(statusEdited), true);

    // 3. Cross-timezone priority-only edit MUST NOT shift triggerAt (2027-01-02 12:00 Shanghai = 04:00Z stays 04:00Z in Los Angeles!)
    const shanghaiTask = calendarMod.buildNewWorkspaceTask({
      id: "t-shanghai-tz",
      title: "跨时区任务",
      dateKey: "2027-01-02",
      scheduledTime: "12:00",
      priority: "p1",
      triggerAssistant: true,
      now: 1_797_300_000_000,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(shanghaiTask.triggerAt, Date.UTC(2027, 0, 2, 4, 0, 0));

    const laPriorityEdit = calendarMod.applyWorkspaceTaskPatch(
      shanghaiTask,
      { priority: "p0" },
      1_797_300_100_000,
      "America/Los_Angeles",
    );
    assert.equal(laPriorityEdit.priority, "p0");
    assert.equal(laPriorityEdit.triggerAt, Date.UTC(2027, 0, 2, 4, 0, 0), "priority-only edit in LA must NOT shift Shanghai 04:00Z to 20:00Z");
    assert.equal(isRelayValidTask(laPriorityEdit), true);

    // Even a full-form save with identical dateKey/scheduledTime in LA preserves 04:00Z!
    const laFormNoScheduleChange = calendarMod.applyWorkspaceTaskPatch(
      shanghaiTask,
      { title: "跨时区任务（改名）", dateKey: "2027-01-02", scheduledTime: "12:00", priority: "p0" },
      1_797_300_200_000,
      "America/Los_Angeles",
    );
    assert.equal(laFormNoScheduleChange.triggerAt, Date.UTC(2027, 0, 2, 4, 0, 0));

    // Actually changing scheduledTime in LA DOES recompute triggerAt in LA (13:00 PST = 21:00Z)
    const laRescheduled = calendarMod.applyWorkspaceTaskPatch(
      shanghaiTask,
      { scheduledTime: "13:00" },
      1_797_300_300_000,
      "America/Los_Angeles",
    );
    assert.equal(laRescheduled.triggerAt, Date.UTC(2027, 0, 2, 21, 0, 0));

    // 4. Editing priority on a valid backlog task (or legacy absent/null dateKey) succeeds as `"backlog"`
    const backlogEdited = calendarMod.applyWorkspaceTaskPatch(backlogTask, { priority: "p0" }, 1_797_300_400_000);
    assert.equal(backlogEdited.priority, "p0");
    assert.equal(backlogEdited.dateKey, "backlog");
    assert.equal(isRelayValidTask(backlogEdited), true);

    const legacyAbsentDate = { ...backlogTask, dateKey: undefined as unknown as string };
    const legacyEdited = calendarMod.applyWorkspaceTaskPatch(legacyAbsentDate, { priority: "p0" }, 1_797_300_500_000);
    assert.equal(legacyEdited.priority, "p0");
    assert.equal(legacyEdited.dateKey, "backlog");
    assert.equal(isRelayValidTask(legacyEdited), true);

    // Explicitly patching dateKey to empty string MUST be rejected
    assert.throws(() => calendarMod.applyWorkspaceTaskPatch(backlogTask, { dateKey: "" }));
    // Turning on triggerAssistant without time/triggerAt MUST be rejected
    assert.throws(() => calendarMod.applyWorkspaceTaskPatch(backlogTask, { triggerAssistant: true }));
  });
});

// ---------------------------------------------------------------------------
// 4. Optimistic Send & Generation Fencing (`assistant.ts`)
// ---------------------------------------------------------------------------

describe("0328-4: Assistant optimistic instant bubble, generation fencing & draft preservation", () => {
  test("sendToAssistant inserts optimistic user bubble + busy immediately, fences stale GET, and rolls back cleanly on failure", async () => {
    const origFetch = globalThis.fetch;
    storeMod.useSettings.getState().set({ server: "https://pocket.example.com", deviceId: "phone-1" });
    assistantMod.resetAssistantThreadFences("reset-clear");

    const initialState: AssistantState = {
      items: [{ id: "srv-1", role: "assistant", text: "你好", ts: 1000 }],
      busy: false,
      ready: true,
      voice: false,
      model: "demo-model",
      reminders: [],
      settings: { confirm: "never" },
    };
    assistantMod.applyAssistantState(initialState);

    let resolveGet: ((res: Response) => void) | null = null;
    let resolvePost: ((res: Response) => void) | null = null;
    let postAttempt = 0;

    globalThis.fetch = ((url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/v1/assistant") && (!init?.method || init.method === "GET")) {
        return new Promise<Response>((res) => {
          resolveGet = res;
        });
      }
      if (u.endsWith("/v1/assistant/messages")) {
        postAttempt += 1;
        if (postAttempt === 1) {
          return new Promise<Response>((res) => {
            resolvePost = res;
          });
        }
        return Promise.reject(new Error("network down"));
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as typeof fetch;

    try {
      // Start a slow GET snapshot BEFORE sending a new message and let it reach fetch()
      const slowGet = assistantMod.loadAssistant();
      for (let i = 0; i < 8 && !resolveGet; i++) await Promise.resolve();

      // Send a message -> optimistic bubble + busy MUST appear synchronously before POST resolves
      const pendingSend = assistantMod.sendToAssistant("帮我查一下今天的构建");
      const midState = assistantMod.useAssistant.getState();
      assert.equal(midState.busy, true, "thinking state must engage immediately on send");
      const optBubble = midState.items.find((it) => assistantMod.isOptimisticAssistantItem(it));
      assert.ok(optBubble, "optimistic user bubble must appear immediately");
      assert.equal(optBubble.text, "帮我查一下今天的构建");
      for (let i = 0; i < 8 && !resolvePost; i++) await Promise.resolve();

      // Now the stale GET (without the new message, busy: false) resolves -> MUST NOT erase optimistic bubble or clear busy!
      assert.ok(resolveGet);
      (resolveGet as (r: Response) => void)(new Response(JSON.stringify(initialState), { status: 200 }));
      await slowGet;

      const afterStaleGet = assistantMod.useAssistant.getState();
      assert.equal(afterStaleGet.busy, true, "stale GET must not clear active thinking state");
      assert.ok(
        afterStaleGet.items.some((it) => it.text === "帮我查一下今天的构建"),
        "stale GET must not wipe in-flight optimistic user bubble",
      );

      // Now POST resolves with canonical server item -> replaces optimistic bubble cleanly without duplicate!
      const canonical: AssistantItem = { id: "srv-2", role: "user", text: "帮我查一下今天的构建", ts: 2000, via: "text" };
      assert.ok(resolvePost);
      (resolvePost as (r: Response) => void)(new Response(JSON.stringify({ item: canonical }), { status: 200 }));
      await pendingSend;

      const afterConfirm = assistantMod.useAssistant.getState();
      assert.equal(afterConfirm.items.filter((it) => it.text === "帮我查一下今天的构建").length, 1);
      assert.equal(afterConfirm.items.some((it) => it.id === "srv-2"), true);
      assert.equal(afterConfirm.items.some((it) => assistantMod.isOptimisticAssistantItem(it)), false);

      // Failed send rolls back ONLY its own optimistic bubble while keeping canonical items & any newer draft
      assistantMod.useAssistantDraft.getState().setDraft("新草稿内容");
      await assert.rejects(() => assistantMod.sendToAssistant("会失败的消息"));
      const afterFail = assistantMod.useAssistant.getState();
      assert.equal(afterFail.items.some((it) => it.text === "会失败的消息"), false);
      assert.equal(afterFail.items.some((it) => it.id === "srv-2"), true);
      assert.equal(assistantMod.useAssistantDraft.getState().draft, "新草稿内容");
    } finally {
      globalThis.fetch = origFetch;
      assistantMod.resetAssistantThreadFences("reset-clear");
    }
  });
});

// ---------------------------------------------------------------------------
// 5. UI Craft, Zero Green Dots, Zero P2P, Zero Emoji & Perf Guardrails
// ---------------------------------------------------------------------------

describe("0328-5: Clean Agents Home, Calendar tab, Telemetry overhaul, zero green dots/P2P/emoji & perf guards", () => {
  test("Assistant segments are 对话 / 今日 / 日历, header is simply 助理, zero 500ms magic throttle, draft isolated", () => {
    assert.deepEqual(
      almaMod.ASSISTANT_SEGMENTS.map((s) => s.label),
      ["对话", "今日", "日历"],
    );

    const indexSrc = stripComments(readMobileText("src/app/(tabs)/index.tsx"));
    assert.match(indexSrc, /const TITLE = "助理";/);
    assert.equal(indexSrc.includes("小羊助理"), false, "Header must be titled simply 助理");
    assert.equal(indexSrc.includes("lastSentRef"), false, "500ms lastSentRef magic throttle must be removed");
    assert.match(indexSrc, /<MobileLivingCompanion\b/);
    assert.match(indexSrc, /<CompanionPickerSheet\b/);
    assert.match(indexSrc, /<MobileCalendarTab\b/);
    assert.match(indexSrc, /useAssistantDraft/);
    // AssistantScreen itself must not subscribe to full `s.agents` map (isolated inside AlmaTodayTabContainer / MobileCalendarTabContainer)
    const assistantScreenBody = indexSrc.slice(
      indexSrc.indexOf("export default function AssistantScreen"),
      indexSrc.indexOf("const AssistantHeaderCompanion"),
    );
    assert.equal(/useLive\(\(s\)\s*=>\s*s\.agents\)/.test(assistantScreenBody), false);
  });

  test("Agents Home removes top horizontal space bar, duplicate center dropdown, and bottom keyboard-occluded search bar", () => {
    const agentsSrc = stripComments(readMobileText("src/app/(tabs)/agents.tsx"));
    const v3Src = stripComments(readMobileText("src/components/AgentsHubV3.tsx"));

    // Top-right search icon expanding top-anchored PocketSearch before FlashList
    const searchIdx = agentsSrc.indexOf("<PocketSearch");
    const listIdx = agentsSrc.indexOf("<FlashList");
    assert.ok(searchIdx > 0 && listIdx > searchIdx, "agents.tsx must render top-anchored PocketSearch ABOVE FlashList");
    assert.equal(/<ScrollView[\s\S]*?horizontal/.test(agentsSrc), false, "agents.tsx must not render clunky horizontal space bar");
    assert.equal(agentsSrc.includes("点按切换电脑或空间"), false, "agents.tsx must not duplicate center dropdown button");

    // AgentsHubV3 also anchors PocketSearch above FlatList and removes top horizontal space ScrollView
    const v3SearchIdx = v3Src.indexOf("<PocketSearch");
    const v3ListIdx = v3Src.indexOf("<FlatList");
    assert.ok(v3SearchIdx > 0 && v3ListIdx > v3SearchIdx, "AgentsHubV3 must pin PocketSearch ABOVE FlatList");
    assert.equal(/<ScrollView[\s\S]*?horizontal/.test(v3Src), false, "AgentsHubV3 must not render top horizontal space swipe bar");
  });

  test("HostMetricsSheet, devices.tsx, _layout.tsx, (tabs)/_layout.tsx, and ui.tsx enforce perf & monochrome guardrails", () => {
    const metricsSrc = stripComments(readMobileText("src/components/HostMetricsSheet.tsx"));
    const devicesSrc = stripComments(readMobileText("src/app/(tabs)/devices.tsx"));
    const rootLayoutSrc = stripComments(readMobileText("src/app/_layout.tsx"));
    const tabsLayoutSrc = stripComments(readMobileText("src/app/(tabs)/_layout.tsx"));
    const uiSrc = stripComments(readMobileText("src/components/ui.tsx"));
    const calSrc = stripComments(readMobileText("src/components/MobileCalendarTab.tsx"));
    const compSrc = stripComments(readMobileText("src/components/MobileLivingCompanion.tsx"));

    // Telemetry 2x2 hero tiles + 1-tap Open Remote Desktop button
    assert.match(metricsSrc, /HeroMetricTile/);
    assert.match(metricsSrc, /打开远程桌面/);
    assert.match(metricsSrc, /处理器 CPU/);
    assert.match(metricsSrc, /网络链路/);

    // Bounded host.metrics concurrency + narrow DeviceRow memo + conditional modals in devices.tsx
    assert.match(devicesSrc, /MAX_CONCURRENT_HOST_METRICS_POLLS\s*=\s*2/);
    assert.match(devicesSrc, /const DeviceRow = memo\(/);
    assert.match(devicesSrc, /\{metricsHost \? \(/);
    assert.match(devicesSrc, /\{remoteHost \? \(/);

    // Root layout isolates services & toast from Stack; Tabs layout uses zero-allocation counts
    assert.match(rootLayoutSrc, /const RootServices = memo\(/);
    assert.match(rootLayoutSrc, /const AppToastHost = memo\(/);
    assert.match(tabsLayoutSrc, /function countBlockedAgents/);
    assert.equal(tabsLayoutSrc.includes("allAgents("), false);

    // StatusPill has zero per-row infinite Reanimated loops
    const statusPillStart = uiSrc.indexOf("export function StatusPill");
    const statusPillEnd = uiSrc.indexOf("export function HarnessAvatar");
    const statusPillBody = uiSrc.slice(statusPillStart, statusPillEnd);
    assert.equal(statusPillBody.includes("withRepeat"), false, "StatusPill must not spawn per-row infinite withRepeat loops");

    // Calendar & Task Detail guardrails
    assert.match(calSrc, /<PocketSheet\b/);
    assert.match(calSrc, /<PocketDialog\b/);
    assert.match(calSrc, /AI 执行记录/);
    assert.match(calSrc, /到点自动唤醒助理/);

    // Companion picker renders static visual portraits ONLY (nameless 4x2 grid + custom nickname input)
    const pickerBody = compSrc.slice(compSrc.indexOf("export function CompanionPickerSheet"));
    assert.match(pickerBody, /resolveStaticPoster/);
    assert.equal(pickerBody.includes("resolveMotionClip"), false, "CompanionPickerSheet must render static posters only");
    assert.match(pickerBody, /给助理起个名字，默认/);
    assert.match(pickerBody, /assistantCustomName/);
    const avatarGridBody = pickerBody.slice(pickerBody.indexOf("MOBILE_COMPANION_CHARACTERS.map"));
    assert.equal(avatarGridBody.includes("<Text"), false, "CompanionPickerSheet 8-portrait grid must render visual portraits only with ZERO forced name/tagline text");
    assert.equal(avatarGridBody.includes("char.name"), false, "CompanionPickerSheet 8-portrait grid must NOT display forced character names");
    assert.match(avatarGridBody, /accessibilityLabel=/, "CompanionPickerSheet portrait tiles must preserve accessibilityLabel");
    assert.equal(compSrc.includes("阿墨"), false, "MobileLivingCompanion must not contain 阿墨");
    assert.equal(readMobileText("src/lib/mobileCompanion.ts").includes("阿墨"), false, "mobileCompanion must not contain 阿墨");
    assert.match(readMobileText("src/app/(tabs)/index.tsx"), /resolveAssistantDisplayName/);

    // DeviceRow uses stable state setters so memo(DeviceRow) skips unchanged rows during metrics polling
    assert.match(devicesSrc, /onMore=\{setMore\}/);
    assert.match(devicesSrc, /onOpenMetrics=\{setMetricsHost\}/);
    assert.match(devicesSrc, /onOpenRemoteDesktop=\{setRemoteHost\}/);

    // BusyMascot auto-pauses animated WebP when paused, backgrounded, or reduced motion
    const mascotSrc = readMobileText("src/components/Mascot.tsx");
    assert.match(mascotSrc, /export const BusyMascot = memo\(function BusyMascot[\s\S]*AppState\.addEventListener/);
    assert.match(mascotSrc, /AccessibilityInfo\.isReduceMotionEnabled/);

    // ZERO bright green dots/bars (`p.mint`, `almaDotDone`, `#15803d`, `#059669`), ZERO `P2P`, ZERO emojis, ZERO `豆包`
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const filesToAudit = [
      "src/app/(tabs)/index.tsx",
      "src/app/(tabs)/agents.tsx",
      "src/app/(tabs)/devices.tsx",
      "src/app/(tabs)/settings.tsx",
      "src/app/(tabs)/_layout.tsx",
      "src/components/AgentsHubV3.tsx",
      "src/components/HostMetricsSheet.tsx",
      "src/components/HostToolsSheet.tsx",
      "src/components/MobileLivingCompanion.tsx",
      "src/components/MobileCalendarTab.tsx",
      "src/components/Sidebar.tsx",
      "src/components/CreateAgentSheet.tsx",
      "src/components/CallScreen.tsx",
      "src/lib/mobileCompanion.ts",
      "src/lib/mobileCalendar.ts",
      "src/lib/sheetSwipe.ts",
    ];
    for (const rel of filesToAudit) {
      const code = stripComments(readMobileText(rel));
      assert.equal(EMOJI_RE.test(code), false, `${rel} must contain ZERO emojis`);
      assert.equal(/\bp\.mint\b/.test(code), false, `${rel} must contain ZERO p.mint green indicators`);
      assert.equal(/\bp\.almaDotDone\b/.test(code), false, `${rel} must contain ZERO p.almaDotDone green dots`);
      assert.equal(/#(?:15803d|059669|10b981)/i.test(code), false, `${rel} must contain ZERO bright-green hexes`);
      assert.equal(/\bP2P\b/.test(code), false, `${rel} must contain ZERO P2P copy`);
      assert.equal(code.includes("豆包"), false, `${rel} must contain ZERO third-party brand names (豆包)`);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Incremental chatFold Prefix Cache Reuse & 100% Dedup Parity (t4kr dd526f21)
// ---------------------------------------------------------------------------

describe("0328-6: Incremental chatFold prefix cache reuse & 100% dedup parity (t4kr dd526f21)", () => {
  const SESSION = "s-fold-0328";

  function mkHistory(count: number, startTs = 1_700_000_000_000): ConvEvent[] {
    const out: ConvEvent[] = [];
    for (let i = 0; i < count; i += 1) {
      const ts = startTs + i * 2_000;
      if (i % 2 === 0) {
        out.push({ id: `u-${i}`, session: SESSION, kind: "user_message", text: `用户问题 ${i}`, ts });
      } else {
        out.push({ id: `a-${i}`, session: SESSION, kind: "assistant_message", text: `助理回复 ${i}`, ts, partial: false });
      }
    }
    return out;
  }

  test("1499 and 3999 histories hit prefix cache 120/120 times on adjacent <=15s distinct assistant messages", () => {
    for (const baseLen of [1499, 3999] as const) {
      let events = mkHistory(baseLen);
      let cache: import("../src/lib/chatFold.ts").MobileIncrementalFoldCache | null = null;
      let prevRows = chatFoldMod.foldMobileConvEventsIncremental(cache, events, "standard");
      cache = prevRows.cache;
      assert.equal(prevRows.reusedPrefixRows, 0, `initial fold at ${baseLen} builds cache`);

      let cacheHits = 0;
      let lastTs = events[events.length - 1]!.ts;
      for (let step = 0; step < 120; step += 1) {
        lastTs += 2_000; // <= 15s apart!
        events = [
          ...events,
          {
            id: `stream-a-${baseLen}-${step}`,
            session: SESSION,
            kind: "assistant_message",
            text: `连续独立回复 #${step}（非重复文本）`,
            ts: lastTs,
            partial: false,
          },
        ];
        const next = chatFoldMod.foldMobileConvEventsIncremental(cache, events, "standard");
        if (next.reusedPrefixRows > 0) {
          cacheHits += 1;
          assert.equal(next.rows[0], prevRows.rows[0], "reused prefix row 0 must preserve === identity");
          assert.equal(
            next.rows[next.reusedPrefixRows - 1],
            prevRows.rows[next.reusedPrefixRows - 1],
            "last reused prefix row must preserve === identity",
          );
        }
        cache = next.cache;
        prevRows = next;
      }

      assert.equal(
        cacheHits,
        120,
        `expected 120/120 prefix cache hits at baseLen=${baseLen}, got ${cacheHits}/120`,
      );
      const fullRows = chatFoldMod.foldEvents(events, "standard");
      assert.deepEqual(prevRows.rows, fullRows, `final incremental rows at baseLen=${baseLen} must match full fold`);
    }
  });

  test("50+ adversarial dedup & boundary transitions maintain 100% bit-for-bit parity with full fold across all modes", () => {
    const modes = ["standard", "compact", "expanded"] as const;
    for (const mode of modes) {
      const baseTs = 1_750_000_000_000;
      let events: ConvEvent[] = [
        { id: "u0", session: SESSION, kind: "user_message", text: "开始测试", ts: baseTs },
        { id: "a0", session: SESSION, kind: "assistant_message", text: "第一段回复", ts: baseTs + 1_000, partial: false },
        { id: "a1", session: SESSION, kind: "assistant_message", text: "第二段回复", ts: baseTs + 3_000, partial: false },
      ];

      let res = chatFoldMod.foldMobileConvEventsIncremental(null, events, mode);
      assert.deepEqual(res.rows, chatFoldMod.foldEvents(events, mode), `${mode}: initial fold parity`);

      const steps: Array<{ label: string; event: ConvEvent; expectReuse?: boolean }> = [
        // 1. Distinct adjacent assistant <=15s -> MUST reuse prefix cache
        {
          label: "distinct-within-15s",
          event: { id: "a2", session: SESSION, kind: "assistant_message", text: "第三段独立回复", ts: baseTs + 5_000, partial: false },
          expectReuse: true,
        },
        // 2. Dual-ID duplicate of previous barrier/tail assistant <=15s with whitespace + ZWSP + model backfill -> MUST coalesce
        {
          label: "dup-with-zwsp-and-model",
          event: {
            id: "a2-dup",
            session: SESSION,
            kind: "assistant_message",
            text: "第三段 独立\u200B回复\n",
            ts: baseTs + 8_000,
            partial: false,
            model: "claude-opus-4-6",
          },
        },
        // 3. Another distinct assistant <=15s -> promotes a2 as barrier and reuses prefix
        {
          label: "post-dup-distinct",
          event: { id: "a3", session: SESSION, kind: "assistant_message", text: "第四段回复", ts: baseTs + 10_000, partial: false },
        },
        // 4. Duplicate of a3 >15s apart -> MUST NOT coalesce, MUST reuse prefix
        {
          label: "same-text-over-15s",
          event: { id: "a3-late", session: SESSION, kind: "assistant_message", text: "第四段回复", ts: baseTs + 30_000, partial: false },
          expectReuse: true,
        },
        // 5. Same ID as barrier assistant <=15s -> full fold does NOT coalesce when id === prev.id
        {
          label: "same-id-within-15s",
          event: { id: "a3-late", session: SESSION, kind: "assistant_message", text: "第四段回复", ts: baseTs + 32_000, partial: false },
        },
        // 6. Partial streaming assistant with identical text <=15s -> MUST NOT coalesce while partial
        {
          label: "partial-same-text",
          event: { id: "a4", session: SESSION, kind: "assistant_message", text: "第四段回复", ts: baseTs + 34_000, partial: true },
          expectReuse: true,
        },
        // 7. Distinct finalized assistant after partial
        {
          label: "finalized-after-partial",
          event: { id: "a5", session: SESSION, kind: "assistant_message", text: "第五段正文", ts: baseTs + 36_000, partial: false },
        },
        // 8. Non-row-emitting noise between barrier a5 and a dual-ID duplicate of a5 <=15s!
        {
          label: "usage-noise",
          event: { id: "usg-1", session: SESSION, kind: "usage", input: 100, output: 20, ts: baseTs + 37_000 },
        },
        {
          label: "whitespace-reasoning-noise",
          event: { id: "r-empty", session: SESSION, kind: "reasoning", text: "   \n  ", ts: baseTs + 37_500 },
        },
        {
          label: "hidden-system-noise",
          event: { id: "sys-noise", session: SESSION, kind: "system", subtype: "reminder", text: "<system-reminder>quiet</system-reminder>", ts: baseTs + 38_000 },
        },
        {
          label: "empty-assistant-noise",
          event: { id: "a5-empty", session: SESSION, kind: "assistant_message", text: "   ", ts: baseTs + 38_500, partial: false },
        },
        {
          label: "dup-after-noise",
          event: { id: "a5-dup", session: SESSION, kind: "assistant_message", text: "第五段 正文", ts: baseTs + 39_000, partial: false },
        },
        // 9. Inline <think> + same answer text <=15s -> thinking breaks adjacency, MUST NOT coalesce!
        {
          label: "distinct-anchor-before-think",
          event: { id: "a6", session: SESSION, kind: "assistant_message", text: "思考前结论", ts: baseTs + 42_000, partial: false },
        },
        {
          label: "inline-think-same-answer",
          event: { id: "a6-think", session: SESSION, kind: "assistant_message", text: "<think>再核对一遍</think>思考前结论", ts: baseTs + 44_000, partial: false },
        },
        // 10. Distinct assistant right after -> advances barrier
        {
          label: "post-think-distinct",
          event: { id: "a7", session: SESSION, kind: "assistant_message", text: "最终答复", ts: baseTs + 46_000, partial: false },
        },
      ];

      // Add 35 deterministic mixed stream steps (total = 50 steps per mode = 150 parity checks!)
      let ts = baseTs + 48_000;
      for (let i = 0; i < 35; i += 1) {
        ts += 1_500;
        const kindSel = i % 7;
        if (kindSel === 0) {
          steps.push({
            label: `mix-asst-distinct-${i}`,
            event: { id: `mx-a-${i}`, session: SESSION, kind: "assistant_message", text: `流式段落 ${i}`, ts, partial: false },
          });
        } else if (kindSel === 1) {
          // Exact duplicate of previous mx-a-(i-1) within 1.5s
          steps.push({
            label: `mix-asst-dup-${i}`,
            event: { id: `mx-a-dup-${i}`, session: SESSION, kind: "assistant_message", text: `流式 段落 ${i - 1}`, ts, partial: false },
          });
        } else if (kindSel === 2) {
          steps.push({
            label: `mix-tool-call-${i}`,
            event: { id: `mx-tc-${i}`, session: SESSION, kind: "tool_call", call_id: `call_${i}`, name: "bash", input: { cmd: "ls" }, ts },
          });
        } else if (kindSel === 3) {
          steps.push({
            label: `mix-tool-result-${i}`,
            event: { id: `mx-tr-${i}`, session: SESSION, kind: "tool_result", call_id: `call_${i - 1}`, name: "bash", output: "ok", is_error: false, ts },
          });
        } else if (kindSel === 4) {
          steps.push({
            label: `mix-asst-after-tool-${i}`,
            event: { id: `mx-a-post-${i}`, session: SESSION, kind: "assistant_message", text: `工具完成总结 ${i}`, ts, partial: false },
          });
        } else if (kindSel === 5) {
          steps.push({
            label: `mix-turn-end-${i}`,
            event: { id: `mx-te-${i}`, session: SESSION, kind: "turn_end", ts },
          });
        } else {
          steps.push({
            label: `mix-user-${i}`,
            event: { id: `mx-u-${i}`, session: SESSION, kind: "user_message", text: `下一轮问题 ${i}`, ts },
          });
        }
      }

      assert.ok(steps.length >= 40, "must verify >=40 incremental parity steps per mode");
      for (const step of steps) {
        events = [...events, step.event];
        res = chatFoldMod.foldMobileConvEventsIncremental(res.cache, events, mode);
        if (step.expectReuse) {
          assert.ok(res.reusedPrefixRows > 0, `${mode}/${step.label}: expected prefix cache reuse`);
        }
        const expected = chatFoldMod.foldEvents(events, mode);
        assert.deepEqual(res.rows, expected, `${mode}/${step.label}: incremental fold must match full fold`);
      }
    }
  });
});
