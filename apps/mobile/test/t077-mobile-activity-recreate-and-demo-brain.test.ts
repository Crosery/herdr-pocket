import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantItem, AssistantState, ConvEvent, WorkspaceTask } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__t077ActivityDemoReactHost";
const ENV_KEY = "__t077ActivityDemoEnv";

const reactHost = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = reactHost;

const env = {
  pathname: "/",
  rootStateKey: undefined as string | undefined,
  navContainerReady: false,
  routerBound: false,
  routerCalls: [] as Array<{ op: string; target: unknown }>,
  persistedTutorialStatuses: [] as number[],
  teaReplaceCalls: [] as unknown[],
  teaInitialUrl: null as string | null,
};
(globalThis as Record<string, unknown>)[ENV_KEY] = env;

installMobileTsxHooks({
  namespace: "t077-activity-demo",
  transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "@react-native-async-storage/async-storage": `
      const store = new Map();
      export default {
        getItem: async (k) => (store.has(k) ? store.get(k) : null),
        setItem: async (k, v) => { store.set(k, String(v)); },
        removeItem: async (k) => { store.delete(k); },
      };
    `,
    "react-native": `
      import React from "react";
      const mk = (tag) => (props) => React.createElement(tag, props, props?.children);
      export const View = mk("View");
      export const Text = mk("Text");
      export const Pressable = mk("Pressable");
      export const StyleSheet = { hairlineWidth: 1, create: (x) => x };
      export const Platform = { OS: "android", select: (o) => o.android ?? o.default };
    `,
    "react-native-paper": `
      import React from "react";
      export const Text = (props) => React.createElement("PaperText", props, props?.children);
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => () => 0 };
    `,
    "react-native-safe-area-context": `
      export const useSafeAreaInsets = () => ({ top: 24, bottom: 16, left: 0, right: 0 });
    `,
    "@expo/vector-icons": `
      import React from "react";
      export const MaterialCommunityIcons = (props) => React.createElement("Icon", props);
    `,
    "expo-linking": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export const getInitialURL = async () => E().teaInitialUrl;
      export const useURL = () => E().teaInitialUrl;
    `,
    "expo-router": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      const throwBeforeFirstRender = () => {
        throw new Error("The imperative router is unavailable before the first render has finished.");
      };
      const callOrThrow = (op) => (target) => {
        if (!E().routerBound) throwBeforeFirstRender();
        E().routerCalls.push({ op, target });
      };
      export const router = {
        push: callOrThrow("push"),
        replace: callOrThrow("replace"),
        navigate: callOrThrow("navigate"),
        back: () => { if (!E().routerBound) throwBeforeFirstRender(); E().routerCalls.push({ op: "back", target: null }); },
        canGoBack: () => true,
      };
      export const useRouter = () => router;
      export const useRootNavigationState = () => (E().rootStateKey ? { key: E().rootStateKey } : undefined);
      export const useNavigationContainerRef = () => ({ isReady: () => E().navContainerReady });
      export const usePathname = () => E().pathname;
      export const useLocalSearchParams = () => ({ token: "tok-tea-1", k: "sec-1" });
    `,
    "../theme/theme": `
      import { makePalette } from "../src/theme/tokens.ts";
      const H = () => globalThis[${JSON.stringify(HOST_KEY)}];
      export function usePalette() { return makePalette(H().isDark()); }
    `,
    "../lib/auth": `
      export const loadToken = async () => "mock-token";
    `,
    "../lib/relay": `
      const E = () => globalThis[${JSON.stringify(ENV_KEY)}];
      export async function persistTutorialStatus(_srv, _tok, status) {
        E().persistedTutorialStatuses.push(status);
      }
    `,
    "../lib/assistantConfig": `
      export const useAssistantConfig = (sel) => sel({ config: { onboardingCompleted: true } });
    `,
    "../lib/mobileAssistantOnboarding": `
      export const shouldAutoOpenMobileAssistantOnboarding = () => false;
    `,
    "../../../components/ui": `
      import React from "react";
      export const PageBackground = (p) => React.createElement("PageBackground", p, p.children);
    `,
    "../../../components/pocket": `
      import React from "react";
      export const PocketSpinner = (p) => React.createElement("PocketSpinner", p);
    `,
    "../../../lib/teaHouse": `
      export const getLastObservedIncomingUrl = () => null;
      export const useTeaHouse = {
        getState: () => ({ receiveIncomingInviteUrl: () => "queued" }),
      };
    `,
    "../../../lib/teaHouseHelpers": `
      export const TEA_SCAN_TARGET_ROUTE = "/(tabs)";
      export const reconstructMobileTeaInviteUrl = ({ token }) => (token ? "herdrpocket://tea/invite/" + token : null);
    `,
    "./assistant": `
      export async function assistantRequest() { return { entries: {}, cursor: 0 }; }
    `,
  },
});

const { buildChoiceSelectKeys, parseTerminalChoices } = await import("@herdr-pocket/protocol");
const storeMod = await import("../src/lib/store.ts");
const mockMod = await import("../src/lib/mock.ts");
const workspaceMod = await import("../src/lib/assistantWorkspace.ts");
const routerReadinessMod = await import("../src/lib/routerReadiness.ts");
const calendarMod = await import("../src/lib/mobileCalendar.ts");
const { MobileWalkthroughOverlay } = await import("../src/components/MobileWalkthroughOverlay.tsx");
const { default: TeaInviteDeepLinkScreen } = await import("../src/app/tea/invite/[token].tsx");

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function resetEnv() {
  reactHost.reset();
  env.pathname = "/";
  env.rootStateKey = undefined;
  env.navContainerReady = false;
  env.routerBound = false;
  env.routerCalls.length = 0;
  env.persistedTutorialStatuses.length = 0;
  env.teaReplaceCalls.length = 0;
  env.teaInitialUrl = null;
  storeMod.useSettings.setState({
    hydrated: true,
    server: "mock://demo",
    deviceId: "dev_this_phone",
    tutorialStatus: 0,
  });
  storeMod.useLive.getState().reset();
  storeMod.useLive.setState({
    tutorialServerSynced: true,
    tutorialReplayOpen: false,
    assistantOnboardingOpen: false,
    lifecycleServerSynced: true,
    lifecycleLegacyFallback: true,
  });
}

test("P1: Activity recreation before Expo Router first render does NOT crash MobileWalkthroughOverlay or TeaInviteDeepLink, navigates once when ready, and allows safe exit in any state", async () => {
  resetEnv();

  // 1. Reproduce Android display-size Activity recreation crash:
  //    imperative router is unbound (throws), rootStateKey is undefined, navContainerReady is false.
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  assert.equal(env.routerCalls.length, 0, "must NOT invoke router before navigation state is ready");

  // Even after firstRenderCommitted flips true, rootStateKey undefined still blocks navigation.
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  assert.equal(env.routerCalls.length, 0, "must NOT navigate while rootStateKey is still undefined");

  // 2. User can safely skip/exit walkthrough even BEFORE router becomes ready (zero throw, persists status = 1).
  const preReadyTree = reactHost.render(MobileWalkthroughOverlay);
  const skipBtn = findNodes(preReadyTree, (n) => n.tag === "Pressable" && collectText(n.children).includes("跳过"))[0];
  assert.ok(skipBtn, "skip button must be available during recreation");
  await (skipBtn.props.onPress as () => Promise<void>)();
  assert.deepEqual(env.persistedTutorialStatuses, [1], "skip must persist cleanly even while router is unready");

  // 3. Fresh mount: simulate router becoming ready after first render commit -> idempotent single navigate("/devices").
  resetEnv();
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects(); // sets firstRenderCommitted = true
  assert.equal(env.routerCalls.length, 0);

  // Now root navigator mounts & binds imperative router:
  env.rootStateKey = "root-activity-2";
  env.navContainerReady = true;
  env.routerBound = true;

  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  assert.deepEqual(env.routerCalls, [{ op: "navigate", target: "/devices" }]);

  // Re-rendering multiple times in the same cycle MUST stay idempotent (no duplicate navigates).
  env.pathname = "/devices";
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  reactHost.render(MobileWalkthroughOverlay);
  reactHost.flushEffects();
  assert.equal(env.routerCalls.length, 1, "must not duplicate navigate after settling on /devices");

  // 4. Pure readiness helper + TeaInviteDeepLinkScreen also wait until routerReady before calling replace.
  assert.equal(
    routerReadinessMod.isImperativeRouterUnavailableError(
      new Error("The imperative router is unavailable before the first render has finished."),
    ),
    true,
  );
  assert.equal(
    routerReadinessMod.tryImperativeRouterCall(() => {
      throw new Error("The imperative router is unavailable before the first render has finished.");
    }),
    false,
  );

  resetEnv();
  reactHost.render(TeaInviteDeepLinkScreen);
  reactHost.flushEffects();
  assert.equal(env.routerCalls.length, 0, "deep link screen must wait for router readiness");

  env.rootStateKey = "root-ready";
  env.navContainerReady = true;
  env.routerBound = true;
  reactHost.render(TeaInviteDeepLinkScreen);
  reactHost.flushEffects();
  await flushMicrotasks();
  assert.deepEqual(env.routerCalls, [{ op: "replace", target: "/(tabs)" }]);
});

test("P2: all 4 official home suggestions match real demo intent & state, calendar prompt persists 1 real task, negation never inverts, images never fake vision, zero unsolicited notices", async (t) => {
  const timers = (
    t as unknown as {
      mock: {
        timers: {
          enable: (opts: { apis: Array<"Date" | "setTimeout" | "setInterval">; now: number }) => void;
          tick: (ms: number) => void;
        };
      };
    }
  ).mock.timers;
  const fixedNow = new Date(2026, 11, 29, 13, 5, 0, 0).getTime(); // 2026-12-29 13:05 local
  timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: fixedNow });

  resetEnv();
  const capturedItems: AssistantItem[] = [];
  const writtenTasks: WorkspaceTask[] = [];
  mockMod.mockAssistant.bind({
    upsert(item) {
      const i = capturedItems.findIndex((x) => x.id === item.id);
      if (i >= 0) capturedItems[i] = item;
      else capturedItems.push(item);
    },
    busy() {},
    reset(s: AssistantState) {
      capturedItems.splice(0, capturedItems.length, ...s.items);
    },
  });
  mockMod.mockAssistant.bindCalendarWriter(async (task) => {
    writtenTasks.push(task);
    await workspaceMod.updateWorkspaceItem(task.id, { kind: "task", value: task });
  });

  const link = mockMod.mockLink();
  try {
    timers.tick(400);
    await flushMicrotasks();
    mockMod.mockAssistant.clear();
    capturedItems.length = 0;

    const sendAndWait = async (prompt: string, images?: Parameters<typeof mockMod.mockAssistant.say>[2]) => {
      const before = capturedItems.length;
      mockMod.mockAssistant.say(prompt, undefined, images);
      timers.tick(700);
      await flushMicrotasks();
      return capturedItems.slice(before);
    };

    // Suggestion #4 (the exact supervisor repro!): "帮我把明天上午 10 点的发版加到日历"
    const calTurn = await sendAndWait("帮我把明天上午 10 点的发版加到日历");
    // Advance 10 full seconds to prove ZERO unsolicited `notes-cli` proactive notice pops up!
    timers.tick(10_000);
    await flushMicrotasks();

    const calAssistant = calTurn.find((x) => x.role === "assistant" && !x.action);
    assert.ok(calAssistant, "calendar prompt must produce an assistant reply");
    assert.ok(calAssistant.text.includes("发版"), "reply must reference the scheduled event 发版");
    assert.ok(calAssistant.text.includes("10:00"), "reply must include parsed time 10:00");
    assert.equal(calTurn.some((x) => Boolean(x.action)), false, "calendar prompt must NEVER dispatch an agent send action");
    assert.equal(capturedItems.some((x) => x.role === "notice"), false, "must NEVER fire unsolicited notes-cli notice card");

    // Verify real calendar/workspace persistence (exactly 1 added task for local tomorrow 2026-12-30 at 10:00)
    assert.equal(writtenTasks.length, 1, "must persist exactly 1 demo calendar task");
    assert.equal(writtenTasks[0]!.title, "发版");
    assert.equal(writtenTasks[0]!.dateKey, "2026-12-30");
    assert.equal(writtenTasks[0]!.scheduledTime, "10:00");
    const wsTasks = calendarMod.extractWorkspaceTasks(workspaceMod.useAssistantWorkspace.getState().entries);
    const tomorrowTasks = calendarMod.getProjectedTasksForDate(wsTasks, "2026-12-30", "2026-12-29");
    assert.ok(
      tomorrowTasks.some((task) => task.id === writtenTasks[0]!.id && task.title === "发版" && task.scheduledTime === "10:00"),
      "calendar workspace store must contain the newly scheduled 发版 task on tomorrow's date",
    );

    // Suggestion #1: "谁在等我？"
    const blockedTurn = await sendAndWait("谁在等我？");
    const blockedReply = blockedTurn.find((x) => x.role === "assistant" && !x.action);
    assert.ok(blockedReply?.text.includes("要不要删掉旧的迁移脚本？"));
    assert.ok(blockedReply?.text.includes("确认是否重启 relay 服务"));
    assert.equal(blockedTurn.some((x) => Boolean(x.action)), false);

    // Suggestion #2: "大家都在忙什么？"
    const busyTurn = await sendAndWait("大家都在忙什么？");
    const busyReply = busyTurn.find((x) => x.role === "assistant" && !x.action);
    assert.ok(busyReply?.text.includes("桌宠动画改用 Rust 渲染"));
    assert.ok(busyReply?.text.includes("博客平台 登录鉴权重构"));
    assert.equal(busyTurn.some((x) => Boolean(x.action)), false);

    // Suggestion #3: "最近谁跑完了，结果怎么样？"
    const doneTurn = await sendAndWait("最近谁跑完了，结果怎么样？");
    const doneReply = doneTurn.find((x) => x.role === "assistant" && !x.action);
    assert.ok(doneReply?.text.includes("notes-cli 0.2.8 发布检查"));
    assert.ok(doneReply?.text.includes("Nginx 证书自动续期"));
    assert.equal(doneTurn.some((x) => Boolean(x.action)), false);

    // Negation safety: "不要删/先别/算了/不行/不用/不必" MUST NEVER dispatch an agent approval or write calendar tasks!
    const negTurn1 = await sendAndWait("不要删旧的迁移脚本");
    const negTurn2 = await sendAndWait("先别发消息给它，不要重启 relay");
    const negTurn3 = await sendAndWait("算了，帮我回复那个迁移脚本");
    const negTurn4 = await sendAndWait("不行，把明天上午 10 点的发版加到日历");
    const negTurn5 = await sendAndWait("不用加到日历，不必提醒我");
    assert.equal(negTurn1.some((x) => Boolean(x.action)), false, "negated delete must NEVER dispatch agent send");
    assert.equal(negTurn2.some((x) => Boolean(x.action)), false, "negated send must NEVER dispatch agent send");
    assert.equal(negTurn3.some((x) => Boolean(x.action)), false, "算了 must NEVER dispatch agent send");
    assert.equal(negTurn4.some((x) => Boolean(x.action)), false, "不行 must NEVER dispatch agent send");
    assert.equal(negTurn5.some((x) => Boolean(x.action)), false, "不用/不必 must NEVER dispatch agent send");
    assert.equal(writtenTasks.length, 1, "negated calendar prompts (不行/不用) must NOT write any calendar task");
    assert.ok(negTurn1.find((x) => x.role === "assistant")?.text.includes("暂不执行"));
    assert.ok(negTurn3.find((x) => x.role === "assistant")?.text.includes("暂不执行"));
    assert.ok(negTurn4.find((x) => x.role === "assistant")?.text.includes("暂不执行"));

    // Invalid Gregorian dates MUST be rejected without silent rollover to March (e.g. 2027-02-30 -> NEVER 2027-03-02)
    const badDate1 = await sendAndWait("帮我把 2027-02-30 上午 10 点的发版加到日历");
    const badDate2 = await sendAndWait("帮我把 2月30日 下午 3 点的评审加到日历");
    assert.equal(writtenTasks.length, 1, "invalid calendar dates must NOT write any task");
    assert.ok(badDate1.find((x) => x.role === "assistant")?.text.includes("不是有效的公历日期"));
    assert.ok(badDate2.find((x) => x.role === "assistant")?.text.includes("不是有效的公历日期"));
    assert.equal(badDate1.find((x) => x.role === "assistant")?.text.includes("2027-03-02"), false);

    // Valid explicit date positive control: 2027-02-28 writes exact dateKey
    const goodDate = await sendAndWait("帮我把 2027-02-28 上午 10 点的演练加到日历");
    assert.equal(writtenTasks.length, 2, "valid explicit date must persist cleanly");
    assert.equal(writtenTasks[1]!.dateKey, "2027-02-28");
    assert.equal(writtenTasks[1]!.scheduledTime, "10:00");
    assert.ok(goodDate.find((x) => x.role === "assistant")?.text.includes("2027-02-28"));

    // Image attachment honesty: MUST NOT claim "我已经看清画面内容了"
    const imgTurn = await sendAndWait("帮我看看这张图", [{ name: "shot.png", mime: "image/png", data: "AAAA" }]);
    const imgReply = imgTurn.find((x) => x.role === "assistant");
    assert.ok(imgReply, "image turn must reply");
    assert.equal(imgReply.text.includes("已经看清"), false, "demo mode must NEVER falsely claim it saw image contents");
    assert.ok(imgReply.text.includes("不会上传或识别真实图片"));
  } finally {
    mockMod.mockAssistant.bindCalendarWriter(null);
    link.close();
  }
});

test("P3: terminal.keys settles choice rejection without flipping to approval, supports cancel/send/stop/queued, and never resurrects stopped turns", async (t) => {
  const timers = (
    t as unknown as {
      mock: {
        timers: {
          enable: (opts: { apis: Array<"Date" | "setTimeout" | "setInterval">; now: number }) => void;
          tick: (ms: number) => void;
        };
      };
    }
  ).mock.timers;
  timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.UTC(2026, 11, 29, 5, 0, 0) });

  resetEnv();
  const link = mockMod.mockLink();
  const rpcCall = async (host: string, method: Parameters<typeof link.call>[1], params: unknown) => {
    const p = link.call(host, method, params, 5000);
    timers.tick(200);
    await flushMicrotasks();
    return p;
  };
  const findLiveAgent = (key: string) =>
    Object.values(storeMod.useLive.getState().agents)
      .flat()
      .find((a) => a.key === key);

  try {
    timers.tick(400);
    await flushMicrotasks();

    const blockedKey = "dev_macbook/hc:t47";
    const blockedEvents: ConvEvent[] = [];
    const unsubBlocked = link.subscribe("dev_macbook", "session", { agent: blockedKey }, (ev) => {
      const e = ev as { kind?: string; event?: ConvEvent };
      if (e.kind === "session" && e.event) blockedEvents.push(e.event);
    });

    // 1. Read terminal choices, build real key sequence for option 2 ("否，先保留") via buildChoiceSelectKeys
    const screenBefore = (await rpcCall("dev_macbook", "terminal.read", { agent: blockedKey })) as { text: string };
    const choices = parseTerminalChoices(screenBefore.text.split("\n"));
    assert.equal(choices.length, 2);
    const noChoice = choices.find((c) => c.label.includes("否，先保留"));
    assert.ok(noChoice, "option 2 must be 否，先保留");
    const keys = buildChoiceSelectKeys({
      entries: choices,
      targetKey: noChoice.key,
      harness: "claude-code",
      confirm: true,
    });
    assert.deepEqual(keys, ["down", "enter"]);

    // Send "down" first -> cursor moves to option 2, status STAYS "blocked" (never prematurely stuck in working!)
    await rpcCall("dev_macbook", "terminal.keys", { agent: blockedKey, keys: ["down"] });
    assert.equal(findLiveAgent(blockedKey)?.status, "blocked", "arrow navigation must keep blocked until enter");
    const screenAfterDown = (await rpcCall("dev_macbook", "terminal.read", { agent: blockedKey })) as { text: string };
    assert.ok(screenAfterDown.text.includes("❯ 2. 否，先保留"), "terminal cursor must highlight option 2");

    // Send "enter" -> settles deterministically to "done" and keeps files untouched (refusal preserved!)
    await rpcCall("dev_macbook", "terminal.keys", { agent: blockedKey, keys: ["enter"] });
    assert.equal(findLiveAgent(blockedKey)?.status, "working");
    timers.tick(500);
    await flushMicrotasks();

    assert.equal(findLiveAgent(blockedKey)?.status, "done", "choice rejection must settle cleanly to done (never hang in working)");
    const rejectReply = blockedEvents.find((e) => e.kind === "assistant_message");
    assert.ok(rejectReply && "text" in rejectReply && rejectReply.text.includes("已保留"), "rejection reply must preserve refusal");
    assert.equal(rejectReply && "text" in rejectReply ? rejectReply.text.includes("已删除") : true, false, "rejection MUST NEVER flip to delete");
    const screenAfterReject = (await rpcCall("dev_macbook", "terminal.read", { agent: blockedKey })) as { text: string };
    assert.equal(parseTerminalChoices(screenAfterReject.text.split("\n")).length, 0, "resolved choice menu must clear from terminal screen");
    unsubBlocked();

    // 2. Cancel ("esc") on second blocked agent (relay restart prompt) settles immediately to "idle" without approving
    const relayKey = "dev_cloud_vps/hc:t8";
    const relayEvents: ConvEvent[] = [];
    const unsubRelay = link.subscribe("dev_cloud_vps", "session", { agent: relayKey }, (ev) => {
      const e = ev as { kind?: string; event?: ConvEvent };
      if (e.kind === "session" && e.event) relayEvents.push(e.event);
    });
    await rpcCall("dev_cloud_vps", "terminal.keys", { agent: relayKey, keys: ["esc"] });
    assert.equal(findLiveAgent(relayKey)?.status, "idle", "esc cancel must settle immediately to idle");
    assert.ok(
      relayEvents.some((e) => e.kind === "assistant_message" && "text" in e && e.text.includes("已取消")),
      "esc cancel must emit clear cancellation message",
    );
    timers.tick(5000);
    await flushMicrotasks();
    assert.equal(findLiveAgent(relayKey)?.status, "idle", "cancelled agent must stay idle without resurrecting");
    unsubRelay();

    // 3. Normal text send settles cleanly to "done"
    const normalSendRes = (await rpcCall("dev_macbook", "terminal.send", { agent: blockedKey, text: "补一个边界用例" })) as { waiting?: boolean };
    assert.equal(normalSendRes.waiting, false);
    timers.tick(1500);
    await flushMicrotasks();
    assert.equal(findLiveAgent(blockedKey)?.status, "done", "normal text send must settle to done");

    // 4. Stop (terminal.interrupt AND ctrl+c) mid-turn settles immediately to "idle" and NEVER resurrects!
    const stopEvents: ConvEvent[] = [];
    const unsubStop = link.subscribe("dev_macbook", "session", { agent: blockedKey }, (ev) => {
      const e = ev as { kind?: string; event?: ConvEvent };
      if (e.kind === "session" && e.event) stopEvents.push(e.event);
    });
    await rpcCall("dev_macbook", "terminal.send", { agent: blockedKey, text: "跑一次耗时检查" });
    timers.tick(400); // now working mid-turn
    await flushMicrotasks();
    assert.equal(findLiveAgent(blockedKey)?.status, "working");

    await rpcCall("dev_macbook", "terminal.interrupt", { agent: blockedKey });
    assert.equal(findLiveAgent(blockedKey)?.status, "idle", "interrupt must settle immediately to idle");
    const countRightAfterStop = stopEvents.length;
    timers.tick(15_000);
    await flushMicrotasks();
    assert.equal(findLiveAgent(blockedKey)?.status, "idle", "interrupted turn must NEVER resurrect into working or done");
    assert.equal(stopEvents.length, countRightAfterStop, "interrupted turn must emit ZERO late events");

    // Ctrl+C via terminal.keys also stops mid-turn without resurrecting
    await rpcCall("dev_macbook", "terminal.send", { agent: blockedKey, text: "再试一次 Ctrl+C 中断" });
    timers.tick(400);
    await flushMicrotasks();
    await rpcCall("dev_macbook", "terminal.keys", { agent: blockedKey, keys: ["ctrl+c"] });
    assert.equal(findLiveAgent(blockedKey)?.status, "idle");
    const countAfterCtrlC = stopEvents.length;
    timers.tick(15_000);
    await flushMicrotasks();
    assert.equal(findLiveAgent(blockedKey)?.status, "idle", "ctrl+c interrupted turn must NEVER resurrect");
    assert.equal(stopEvents.length, countAfterCtrlC);
    unsubStop();

    // 5. Queued input while agent is working drains cleanly and settles to "done" with queued cleared!
    const workingKey = "dev_macbook/hc:t4f";
    const workingEvents: ConvEvent[] = [];
    const unsubWork = link.subscribe("dev_macbook", "session", { agent: workingKey }, (ev) => {
      const e = ev as { kind?: string; event?: ConvEvent };
      if (e.kind === "session" && e.event) workingEvents.push(e.event);
    });
    const queuedRes = (await rpcCall("dev_macbook", "terminal.send", { agent: workingKey, text: "顺便输出帧率统计" })) as { waiting?: boolean };
    assert.equal(queuedRes.waiting, true, "sending to working agent must queue");
    assert.ok((findLiveAgent(workingKey)?.queued ?? 0) >= 1);

    // Phase 1: active turn wraps up and immediately begins draining the queued message without flickering done
    timers.tick(1300);
    await flushMicrotasks();
    assert.equal(findLiveAgent(workingKey)?.status, "working", "agent should stay working while draining queued item");
    assert.equal(findLiveAgent(workingKey)?.queued, undefined, "queued count must clear once popped into active turn");

    // Phase 2: drained queued turn finishes and emits its reply cleanly
    timers.tick(1200);
    await flushMicrotasks();
    assert.equal(findLiveAgent(workingKey)?.status, "done", "queued turn must drain and settle cleanly to done");
    assert.equal(findLiveAgent(workingKey)?.queued, undefined, "queued count must remain cleared after drain");
    assert.ok(
      workingEvents.some((e) => e.kind === "assistant_message" && "text" in e && e.text.includes("顺便输出帧率统计")),
      "drained queued message must receive its reply",
    );
    unsubWork();
    // 6. Direct text "算了" / "不行" to a freshly blocked agent preserves refusal (NEVER flips to approve/delete!)
    link.close();
    const link2 = mockMod.mockLink();
    timers.tick(400);
    await flushMicrotasks();
    const textNegEvents: ConvEvent[] = [];
    const unsubTextNeg = link2.subscribe("dev_macbook", "session", { agent: blockedKey }, (ev) => {
      const e = ev as { kind?: string; event?: ConvEvent };
      if (e.kind === "session" && e.event) textNegEvents.push(e.event);
    });
    const sendNegP = link2.call("dev_macbook", "terminal.send", { agent: blockedKey, text: "算了" }, 5000);
    timers.tick(200);
    await flushMicrotasks();
    await sendNegP;
    timers.tick(1200);
    await flushMicrotasks();
    assert.equal(findLiveAgent(blockedKey)?.status, "done", "sending 算了 to blocked agent must settle cleanly");
    const textNegReply = textNegEvents.find((e) => e.kind === "assistant_message");
    assert.ok(textNegReply && "text" in textNegReply && textNegReply.text.includes("已保留"), "算了 must keep files untouched");
    assert.equal(textNegReply && "text" in textNegReply ? textNegReply.text.includes("已删除") : true, false, "算了 MUST NEVER invert to delete");
    unsubTextNeg();
    link2.close();
  } finally {
    link.close();
  }
});
