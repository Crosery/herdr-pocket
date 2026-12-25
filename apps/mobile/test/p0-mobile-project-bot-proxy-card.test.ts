/**
 * Permanent P0 Mobile Regression Suite (Track 8 — MobileProjectBotProxyCard & Zero `expo-system-ui`):
 * - Verifies `MobileProjectBotProxyCard` renders project attribution, 6-element alignment & mandatory `不做范围`,
 *   rejects incomplete alignment before submission, executes Advisor 5-column comparison &「全采纳」approval action.
 * - Verifies ZERO `expo-system-ui` / `../theme/theme` / `./pocket` import dependency in `MobileProjectBotProxyCard`
 *   (renders cleanly with NO `expo-system-ui` stub installed!).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  AdvisorRecommendationTable,
  ProjectBotRecord,
  ProjectItemRecord,
} from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_MOBILE_T8_PROXY_HOST__";
const WARM_KEY = "__HP_MOBILE_T8_PROXY_WARM__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[WARM_KEY] = new Map<string, string>();

// Deliberately DO NOT stub `expo-system-ui`: importing `../theme/theme` or `./pocket` will fail loudly!
installMobileTsxHooks({
  namespace: "hp-t8-mobile-proxy",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => s };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => (t) => t };
      export default {};
    `,
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.${WARM_KEY}.get(k) ?? null; },
        async setItem(k, v) { globalThis.${WARM_KEY}.set(k, v); },
        async removeItem(k) { globalThis.${WARM_KEY}.delete(k); },
      };
    `,
    "expo-secure-store": `
      export async function getItemAsync() { return "mobile-t8-token"; }
      export async function setItemAsync() {}
      export async function deleteItemAsync() {}
    `,
  },
});

const { ADVISOR_READ_ONLY_BADGE_LABEL, ADVISOR_TABLE_COLUMNS, PROJECT_BOT_ROLE_LABEL } = await import("@herdr-pocket/protocol");
const { makePalette } = await import("../src/theme/tokens.ts");
const { MobileProjectBotProxyCard } = await import("../src/components/MobileProjectBotProxyCard.tsx");
type ProxyCardProps = Parameters<typeof MobileProjectBotProxyCard.type>[0];
const RenderProxyCard = MobileProjectBotProxyCard as unknown as (props: Record<string, unknown>) => unknown;

const SAMPLE_BOT: ProjectBotRecord = {
  projectId: "proj-mobile-demo",
  name: "移动端核心仓",
  repoPath: "/workspace/mobile-demo",
  color: "#E11D48",
  soulSummary: "专注手机端 30 秒拍板体验",
  memorySummary: "",
  secretGrants: [],
  advisorEnabled: true,
  createdAt: 1_700_000_000,
  updatedAt: 1_700_000_000,
};

const SAMPLE_ADVISOR_TABLE: AdvisorRecommendationTable = {
  columns: ADVISOR_TABLE_COLUMNS,
  rows: [
    {
      option: "A. 渐进增量方案",
      pros: "改动集中、回滚容易",
      cons: "暂不重构周边旧模块",
      blastRadiusAndComplexity: "低影响面 / 低复杂度",
      conditionalRecommendation: "边界已清晰时优先采用 A",
    },
    {
      option: "B. 边界重构方案",
      pros: "彻底消除双轨分叉",
      cons: "联调验证面更广",
      blastRadiusAndComplexity: "中影响面 / 中复杂度",
      conditionalRecommendation: "存在持续边界泄漏时选 B",
    },
  ],
  preferredOption: "A. 渐进增量方案",
  plainLanguageSummary: "优先选 A 先拿到稳定闭环，本建议仅供只读参考，不改代码也不代表审批。",
  trigger: "pm_tradeoff",
  readOnly: true,
  badgeLabel: ADVISOR_READ_ONLY_BADGE_LABEL,
  tokenEstimate: 160,
};

describe("Track 8 P0 Mobile: MobileProjectBotProxyCard (0 expo-system-ui, 30s approval & Advisor table)", () => {
  test("renders Light & Dark with palette prop, blocks incomplete outOfScope, runs Advisor comparison and 全采纳", async () => {
    const incompleteItem: ProjectItemRecord = {
      itemId: "pi-incomplete",
      projectId: SAMPLE_BOT.projectId,
      title: "手机端代理卡边界确认",
      summary: "确认 6 要素后开始执行",
      status: "needs_you",
      cardKind: "pm_alignment",
      alignment: {
        goal: "手机端 30 秒拍板",
        users: "移动办公研发负责人",
        happyPath: "打开主助理 -> 点全采纳",
        constraints: "严禁引入 expo-system-ui",
        acceptance: "卡片正常渲染且状态切为工作中",
        outOfScope: "",
      },
      replies: [],
      premiseAttackCount: 0,
      sameErrorFailureCount: 0,
      reviewRounds: 0,
      createdAt: 1_700_000_001,
      updatedAt: 1_700_000_001,
    };

    let submittedCount = 0;
    let consultCount = 0;

    // 1. Dark theme render with missing outOfScope -> clicking 全采纳 MUST block submission and open reply form
    const darkPalette = makePalette(true);
    const darkProps: ProxyCardProps = {
      bot: SAMPLE_BOT,
      item: incompleteItem,
      palette: darkPalette,
      onReplySubmit: async () => {
        submittedCount += 1;
      },
      onConsultAdvisor: async () => {
        consultCount += 1;
        return SAMPLE_ADVISOR_TABLE;
      },
    };
    let tree = host.render(RenderProxyCard, darkProps as unknown as Record<string, unknown>);
    const textDark = collectText(tree);
    assert.ok(textDark.includes(SAMPLE_BOT.name));
    assert.ok(textDark.includes(PROJECT_BOT_ROLE_LABEL));
    assert.ok(textDark.includes("不做范围"));

    const acceptBtn1 = findNodes(tree, (n) => n.props.testID === "mobile-proxy-accept-btn")[0];
    assert.ok(acceptBtn1, "expected mobile-proxy-accept-btn");
    await (acceptBtn1.props.onPress as () => Promise<void>)();
    tree = host.render(RenderProxyCard, darkProps as unknown as Record<string, unknown>);
    assert.equal(submittedCount, 0, "incomplete outOfScope must NOT submit");
    assert.ok(findNodes(tree, (n) => n.props.testID === "mobile-proxy-error").length > 0);
    assert.ok(findNodes(tree, (n) => n.props.testID === "mobile-proxy-reply-form").length > 0);

    // 2. Click 请顾问对比 -> renders 5-column read-only Advisor comparison card
    const advisorBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-advisor-btn")[0];
    assert.ok(advisorBtn, "expected mobile-proxy-advisor-btn");
    await (advisorBtn.props.onPress as () => Promise<void>)();
    tree = host.render(RenderProxyCard, darkProps as unknown as Record<string, unknown>);
    assert.equal(consultCount, 1);
    const advisorCard = findNodes(tree, (n) => n.props.testID === "mobile-advisor-consult-card")[0];
    assert.ok(advisorCard, "expected mobile-advisor-consult-card after clicking 请顾问对比");
    const advisorText = collectText([advisorCard]);
    assert.ok(advisorText.includes(ADVISOR_READ_ONLY_BADGE_LABEL));
    assert.ok(advisorText.includes("A. 渐进增量方案"));

    // 3. Light theme render with complete 6-element alignment -> clicking 全采纳 transitions to 工作中
    host.reset();
    const completeItem: ProjectItemRecord = {
      ...incompleteItem,
      itemId: "pi-complete",
      alignment: { ...incompleteItem.alignment, outOfScope: "不做离线语音合成" },
    };
    const lightPalette = makePalette(false);
    const lightProps: ProxyCardProps = {
      bot: SAMPLE_BOT,
      item: completeItem,
      palette: lightPalette,
      onReplySubmit: async (payload) => {
        submittedCount += 1;
        assert.equal(payload.mode, "accept_all");
        assert.equal(payload.alignment.outOfScope, "不做离线语音合成");
        return { ...completeItem, status: "working" };
      },
    };
    tree = host.render(RenderProxyCard, lightProps as unknown as Record<string, unknown>);
    const acceptBtn2 = findNodes(tree, (n) => n.props.testID === "mobile-proxy-accept-btn")[0];
    assert.ok(acceptBtn2);
    await (acceptBtn2.props.onPress as () => Promise<void>)();
    tree = host.render(RenderProxyCard, lightProps as unknown as Record<string, unknown>);
    assert.equal(submittedCount, 1);
    assert.ok(collectText(tree).includes("已采纳执行中"));
    assert.ok(collectText(tree).includes("工作中"));
  });
});
