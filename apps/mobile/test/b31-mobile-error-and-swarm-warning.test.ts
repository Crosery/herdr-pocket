/**
 * Permanent compiled-component regression suite for v0.3.46-beta.31 `#133` Mobile error &
 * Swarm failure visibility:
 *  1. `effectiveAgentStatus` always gives `errored` priority over `subagentsWorking`.
 *  2. `sameAgentRowFields` / `sameChatViewAgentFields` / `sameTerminalViewAgentFields` &
 *     `selectExperimentalSessionsHubSig` react to `errorKind`, `subagentsFailed`, and `warningNote`.
 *  3. Real rendered `MobileSessionRow` displays red `statusNote` ONLY when `agent.errored`
 *     (preserving `db319344` completed-session protection) and renders non-Emoji `{n} 失败`
 *     badge whenever `(agent.subagentsFailed ?? 0) > 0` (even on a healthy working coordinator).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, Device } from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_B31_MOBILE_ERR_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

const NS = "hp-b31-mobile-err-row";

installMobileTsxHooks({
  namespace: NS,
  transpileTs: true,
  stripBinaryRequires: true,
  resolveOverride(specifier) {
    const v = (k: string) => ({ url: `virtual-${NS}:${k}`, shortCircuit: true as const });
    if (specifier === "react") return v("react");
    if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") return v("jsx");
    if (specifier === "zustand") return v("zustand");
    if (specifier === "zustand/middleware") return v("zustand-mw");
    if (specifier === "react-native") return v("rn");
    if (specifier === "react-native-paper") return v("paper");
    if (specifier === "react-native-reanimated") return v("reanimated");
    if (specifier === "@expo/vector-icons") return v("icons");
    if (specifier === "@react-native-async-storage/async-storage") return v("async-storage");
    if (specifier === "../lib/store") return v("store");
    if (specifier === "../lib/mobileSessionEventsCache") return v("cache");
    if (specifier === "../lib/mobileTapHook") return v("tap");
    if (specifier === "../theme/pocketMotion") return v("motion");
    if (specifier === "./StatusIndicatorGlyph") return v("glyph");
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    jsx: createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand-mw": createVirtualZustandMiddlewareSource(),
    "async-storage": `export default { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };`,
    rn: `
      import { createElement } from "react";
      export const View = (p) => createElement("View", p, p.children);
      export const Text = (p) => createElement("Text", p, p.children);
      export const Pressable = (p) => createElement("Pressable", p, typeof p.children === "function" ? p.children({ pressed: false }) : p.children);
      export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
      export default { View, Text, Pressable, StyleSheet };
    `,
    paper: `import { createElement } from "react"; export const Text = (p) => createElement("Text", p, p.children);`,
    reanimated: `export const Easing = { bezier: () => (t) => t };`,
    icons: `import { createElement } from "react"; export const MaterialCommunityIcons = (p) => createElement("Icon", p);`,
    store: `export function useSettings(sel) { return sel({ textScale: 1 }); }`,
    cache: `export function prefetchMobileSessionEvents() {}`,
    tap: `export function notifyMobileTap() {}`,
    motion: `
      export const POCKET_MOTION_MS = { morph: 180 };
      export const resolveMotionDuration = () => 0;
      export const triggerCommitHaptic = () => {};
      export const useAppActiveFlag = () => true;
      export const useReducedMotionFlag = () => true;
    `,
    glyph: `import { createElement } from "react"; export const StatusIndicatorGlyph = (p) => createElement("StatusGlyph", p);`,
  },
});

const { effectiveAgentStatus, agentStatusLabel, makePalette } = await import("../src/theme/tokens.ts");
const LIGHT = makePalette(false);
const { sameAgentRowFields, sameChatViewAgentFields, sameTerminalViewAgentFields } = await import("../src/lib/mobileRenderStability.ts");
const {
  countOnlineBlockedNonShellAgents,
  parseExperimentalAssistantLiveSummarySig,
  selectExperimentalAssistantLiveSummarySig,
  selectExperimentalSessionsHubSig,
} = await import("../src/lib/experimentalRenderSelectors.ts");
const { selectLiveInboxCountSig } = await import("../src/lib/mobileTapPerf.ts");
const { buildLocalNeedsYouFallback } = await import("../src/lib/mobileNeedsYouHelpers.ts");
const { partitionSessionsTriageCore } = await import("../src/lib/mobileProjectLocator.ts");
const { matchesMobileAgentQuickFilter } = await import("../src/lib/mobileQuickSessions.ts");
const { describeMobileAgentErrorTitle } = await import("../src/components/MobileAgentErrorBanner.tsx");
const { MobileSessionRow } = await import("../src/components/MobileSessionRow.tsx");

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "hc:t1",
    deviceId: "dev1",
    source: "hc",
    localId: "t1",
    harness: "antigravity",
    title: "Release Coordinator",
    status: "working",
    isShell: false,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("B31-MobileErrorAndSwarmWarning: status precedence, render comparators, and MobileSessionRow rendering", () => {
  test("errored agent always beats working/subagentsWorking in triage, quick-filter, effectiveAgentStatus & error card titles", () => {
    const a = makeAgent({ status: "working", errored: true, subagentsWorking: 2, errorKind: "network" });
    assert.equal(effectiveAgentStatus(a), "blocked");
    assert.equal(agentStatusLabel(a), "出错了");

    const triage = partitionSessionsTriageCore([a], () => true);
    assert.equal(triage.needsYou.length, 1, "errored agent with working+subagentsWorking must land in needsYou");
    assert.equal(triage.working.length, 0, "errored agent must never be bucketed into working");
    assert.equal(matchesMobileAgentQuickFilter(a, true, "blocked"), true);
    assert.equal(matchesMobileAgentQuickFilter(a, true, "working"), false);

    assert.equal(describeMobileAgentErrorTitle({ errorKind: "network", statusNote: "err" }), "网络异常已暂停");
    assert.equal(describeMobileAgentErrorTitle({ errorKind: "auth", statusNote: "err" }), "登录/鉴权失效");
    assert.equal(describeMobileAgentErrorTitle({ errorKind: "provider", statusNote: "err" }), "模型服务异常");
    assert.equal(describeMobileAgentErrorTitle({ statusNote: "Google AI Ultra 额度已耗尽" }), "额度已耗尽");
    assert.equal(describeMobileAgentErrorTitle({ statusNote: "余额不足" }), "余额/积分不足");

    const healthyWithWarn = makeAgent({ status: "working", subagentsWorking: 2, subagentsFailed: 3, warningNote: "Swarm 有 3 个子成员失败" });
    assert.equal(effectiveAgentStatus(healthyWithWarn), "working");
    assert.equal(agentStatusLabel(healthyWithWarn), "工作中");
    const warnTriage = partitionSessionsTriageCore([healthyWithWarn], () => true);
    assert.equal(warnTriage.working.length, 1);
    assert.equal(warnTriage.needsYou.length, 0);

    // #174 P1: bottom tab badge / inbox counters & local needs-you fallback MUST count `errored: true` even when raw status is `"working"`!
    const devices: Record<string, Device> = {
      dev1: { id: "dev1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
    };
    const errWorking = makeAgent({
      status: "working",
      errored: true,
      errorKind: "network",
      statusNote: "网络连接异常 · Error ID: 981c62",
    });
    assert.equal(countOnlineBlockedNonShellAgents({ dev1: [errWorking] }, devices), 1);
    const liveSummary = parseExperimentalAssistantLiveSummarySig(selectExperimentalAssistantLiveSummarySig({ dev1: [errWorking] }, devices));
    assert.equal(liveSummary.blockedRawCount, 1);
    assert.equal(liveSummary.workingCount, 0);
    assert.notEqual(
      selectLiveInboxCountSig({ dev1: [makeAgent({ status: "working" })] }, devices),
      selectLiveInboxCountSig({ dev1: [errWorking] }, devices),
      "selectLiveInboxCountSig must invalidate when errored flips on a working agent",
    );
    const localNeeds = buildLocalNeedsYouFallback({ agentsByHost: { dev1: [errWorking] }, devices, assistantItems: [], projectOverview: null });
    assert.equal(localNeeds.items.length, 1);
    assert.match(localNeeds.items[0]!.summary, /网络连接异常/);
  });

  test("render stability comparators & experimental signature react to errorKind, subagentsFailed, and warningNote", () => {
    const base = makeAgent({ status: "working", subagents: 5, subagentsWorking: 2 });
    const withWarn = makeAgent({ status: "working", subagents: 5, subagentsWorking: 2, subagentsFailed: 3, warningNote: "Swarm 有 3 个子成员失败" });
    const withErr = makeAgent({ status: "blocked", errored: true, errorKind: "network", statusNote: "网络连接异常" });
    const withAuthErr = makeAgent({ status: "blocked", errored: true, errorKind: "auth", statusNote: "网络连接异常" });

    assert.equal(sameAgentRowFields(base, withWarn), false);
    assert.equal(sameChatViewAgentFields(base, withWarn), false);
    assert.equal(sameTerminalViewAgentFields(base, withWarn), false);
    assert.equal(sameAgentRowFields(withErr, withAuthErr), false);
    assert.equal(sameChatViewAgentFields(withErr, withAuthErr), false);

    const devices: Record<string, Device> = {
      dev1: { id: "dev1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
    };
    const sig1 = selectExperimentalSessionsHubSig({ dev1: [base] }, devices, false);
    const sig2 = selectExperimentalSessionsHubSig({ dev1: [withWarn] }, devices, false);
    assert.notEqual(sig1, sig2, "experimental signature must change when subagentsFailed/warningNote arrives");
  });

  test("MobileSessionRow renders red statusNote ONLY on errored agents, preserves completed rows, and shows non-Emoji failure badge", () => {
    // 1. Errored agent with network statusNote + Swarm 3 failed
    const erroredTree = host.render(MobileSessionRow, {
      agent: makeAgent({
        status: "blocked",
        errored: true,
        errorKind: "network",
        statusNote: "网络连接异常 · Error ID: 9c1b2f3a",
        subagentsFailed: 3,
        warningNote: "Swarm 有 3 个子成员失败",
      }),
      online: true,
      palette: LIGHT,
      hostName: "Mac",
      onPress: () => {},
    });
    const erroredText = collectText(erroredTree);
    assert.match(erroredText, /出错了/);
    assert.match(erroredText, /网络连接异常 · Error ID: 9c1b2f3a/);
    const failBadge = findNodes(erroredTree, (n) => n.props?.testID === "mobile-session-row-subagents-failed");
    assert.equal(failBadge.length, 1);
    assert.match(collectText([failBadge[0]!]), /3 失败/);

    // 2. Completed session must NEVER display error text or stale statusNote!
    const completedTree = host.render(MobileSessionRow, {
      agent: makeAgent({
        key: "hc:t2",
        status: "done",
        errored: false,
        statusNote: "stale note must stay hidden",
        preview: "所有测试已通过",
      }),
      online: true,
      palette: LIGHT,
      hostName: "Mac",
      onPress: () => {},
    });
    const completedText = collectText(completedTree);
    assert.match(completedText, /已完成/);
    assert.doesNotMatch(completedText, /出错了/);
    assert.doesNotMatch(completedText, /stale note must stay hidden/);

    // 3. Healthy working coordinator with 3 failed Swarm workers keeps working status & shows failure pill
    const workingWarnTree = host.render(MobileSessionRow, {
      agent: makeAgent({
        key: "hc:t3",
        status: "working",
        subagents: 6,
        subagentsWorking: 2,
        subagentsFailed: 3,
        warningNote: "Swarm 有 3 个子成员失败",
      }),
      online: true,
      palette: LIGHT,
      hostName: "Mac",
      onPress: () => {},
    });
    const workingWarnText = collectText(workingWarnTree);
    assert.doesNotMatch(workingWarnText, /出错了/);
    assert.match(workingWarnText, /3 失败/);
    assert.match(workingWarnText, /2 子任务/);
  });
});
