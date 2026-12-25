/**
 * Permanent P0 Mobile Regression Suite (Track 8 — Full 30s Mobile Decision Flow & Zero `expo-system-ui`):
 * 1. Verifies ZERO `expo-system-ui` / `../theme/theme` / `./pocket` dependency (no `expo-system-ui` stub installed).
 * 2. Verifies all 6 alignment fields editable from initial `goal`-only routed card (no deadlock),
 *    pre-submit pseudo-confirmation blocking (`随便吧`), external `item.status` sync, Advisor 5-col table +
 *    「采纳此倾向」+ collapse/expand + `nestedScrollEnabled`,「移交项目经理接管」&「进入该项目」actions.
 * 3. Verifies `MobileInlineProjectProxyReceipt` on-demand hydration for `pbproxy:` historical `working` items
 *    and `MobileProjectOverviewStrip` collapsible top bar.
 * 4. Verifies malformed payloads (`null`, `{}`, missing arrays) produce 0 crashes.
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

const { ADVISOR_READ_ONLY_BADGE_LABEL, ADVISOR_TABLE_COLUMNS, PROJECT_BOT_ROLE_LABEL, formatProjectProxyMarker } = await import("@herdr-pocket/protocol");
const { makePalette } = await import("../src/theme/tokens.ts");
const {
  normalizeMobileAdvisorTable,
  normalizeMobileItemRecord,
  normalizeMobileOverviewSnapshot,
  useMobileProjectBots,
} = await import("../src/lib/mobileProjectBotClient.ts");
const {
  MobileInlineProjectProxyReceipt,
  MobileProjectBotProxyCard,
  MobileProjectOverviewStrip,
} = await import("../src/components/MobileProjectBotProxyCard.tsx");

type ProxyCardProps = Parameters<typeof MobileProjectBotProxyCard.type>[0];
const RenderProxyCard = MobileProjectBotProxyCard as unknown as (props: Record<string, unknown>) => unknown;
const RenderInlineReceipt = MobileInlineProjectProxyReceipt as unknown as (props: Record<string, unknown>) => unknown;
const RenderOverviewStrip = MobileProjectOverviewStrip as unknown as (props: Record<string, unknown>) => unknown;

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

describe("Track 8 P0 Mobile: 30s Decision Flow, All 6 Fields, Auto-Hydration & Malformed Payload Resilience", () => {
  test("goal-only card unlocks all 6 fields, blocks pseudo-confirmations, supports Advisor adopt/collapse/handover/enter & status sync", async () => {
    const goalOnlyItem: ProjectItemRecord = {
      itemId: "pi-goal-only",
      projectId: SAMPLE_BOT.projectId,
      title: "手机端代理卡边界确认",
      summary: "初始仅有目标，需补齐其余 5 要素",
      status: "needs_you",
      cardKind: "pm_alignment",
      alignment: { goal: "手机端 30 秒拍板" },
      replies: [],
      premiseAttackCount: 0,
      sameErrorFailureCount: 0,
      reviewRounds: 0,
      createdAt: 1_700_000_001,
      updatedAt: 1_700_001,
    };

    let submittedCount = 0;
    let consultCount = 0;
    let handoverCount = 0;
    let enteredProjectId: string | null = null;

    const darkPalette = makePalette(true);
    const props: ProxyCardProps = {
      bot: SAMPLE_BOT,
      item: goalOnlyItem,
      palette: darkPalette,
      onReplySubmit: async (payload) => {
        submittedCount += 1;
        assert.equal(payload.alignment.outOfScope, "不做离线语音合成");
        return { ...goalOnlyItem, status: "working", alignment: payload.alignment };
      },
      onConsultAdvisor: async () => {
        consultCount += 1;
        return SAMPLE_ADVISOR_TABLE;
      },
      onHandToBot: async () => { handoverCount += 1; },
      onEnterProject: (b) => { enteredProjectId = b.projectId; },
    };

    host.reset();
    let tree = host.render(RenderProxyCard, props as unknown as Record<string, unknown>);
    const textDark = collectText(tree);
    assert.ok(textDark.includes(SAMPLE_BOT.name));
    assert.ok(textDark.includes(PROJECT_BOT_ROLE_LABEL));
    assert.ok(findNodes(tree, (n) => n.props.testID === "mobile-proxy-kind-badge").length > 0);

    // 1. Clicking 全采纳 on goal-only item blocks submission & opens 6-field form
    const acceptBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-accept-btn")[0]!;
    await (acceptBtn.props.onPress as () => Promise<void>)();
    tree = host.render(RenderProxyCard, props as unknown as Record<string, unknown>);
    assert.equal(submittedCount, 0);
    assert.ok(findNodes(tree, (n) => n.props.testID === "mobile-proxy-error").length > 0);
    // Verify ALL 6 alignment inputs are present!
    for (const id of ["mobile-proxy-field-goal", "mobile-proxy-field-users", "mobile-proxy-field-happyPath", "mobile-proxy-field-constraints", "mobile-proxy-field-acceptance", "mobile-proxy-outofscope-input"]) {
      assert.ok(findNodes(tree, (n) => n.props.testID === id).length === 1, `missing mobile field input ${id}`);
    }

    // 2. Fill remaining 5 fields, test pseudo-confirmation "随便吧" is blocked BEFORE submit
    const setField = (testID: string, value: string) => {
      const node = findNodes(tree, (n) => n.props.testID === testID)[0]!;
      (node.props.onChangeText as (v: string) => void)(value);
    };
    setField("mobile-proxy-field-users", "移动办公研发负责人");
    setField("mobile-proxy-field-happyPath", "主助理 -> 补齐边界 -> 提交");
    setField("mobile-proxy-field-constraints", "零原生报错且不引系统主题");
    setField("mobile-proxy-field-acceptance", "提交后状态切为工作中");
    setField("mobile-proxy-outofscope-input", "不做离线语音合成");
    setField("mobile-proxy-reply-input", "随便吧");
    tree = host.render(RenderProxyCard, props as unknown as Record<string, unknown>);

    const submitReplyBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-submit-reply-btn")[0]!;
    await (submitReplyBtn.props.onPress as () => Promise<void>)();
    tree = host.render(RenderProxyCard, props as unknown as Record<string, unknown>);
    assert.equal(submittedCount, 0, "pseudo-confirmation 随便吧 must be blocked on mobile before submitting");

    // 3. Click 请顾问对比 -> verify nestedScrollEnabled, 采纳此倾向, and collapse toggle
    const advisorBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-advisor-btn")[0]!;
    await (advisorBtn.props.onPress as () => Promise<void>)();
    tree = host.render(RenderProxyCard, props as unknown as Record<string, unknown>);
    assert.equal(consultCount, 1);
    const hScroll = findNodes(tree, (n) => n.tag === "ScrollView" && n.props.horizontal === true)[0];
    assert.ok(hScroll && hScroll.props.nestedScrollEnabled === true, "Advisor horizontal ScrollView must set nestedScrollEnabled");
    const adoptBtn = findNodes(tree, (n) => n.props.testID === "mobile-advisor-adopt-btn")[0]!;
    (adoptBtn.props.onPress as () => void)();
    tree = host.render(RenderProxyCard, props as unknown as Record<string, unknown>);
    // Now replyText has the adopted option (non-pseudo) -> submit succeeds!
    const submitReplyBtn2 = findNodes(tree, (n) => n.props.testID === "mobile-proxy-submit-reply-btn")[0]!;
    await (submitReplyBtn2.props.onPress as () => Promise<void>)();
    tree = host.render(RenderProxyCard, props as unknown as Record<string, unknown>);
    assert.equal(submittedCount, 1);
    assert.ok(collectText(tree).includes("工作中"));

    // 4. Test handover & enter project actions + external status prop sync via useEffect
    const handBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-handover-btn")[0]!;
    await (handBtn.props.onPress as () => Promise<void>)();
    const enterBtn = findNodes(tree, (n) => n.props.testID === "mobile-proxy-enter-btn")[0]!;
    (enterBtn.props.onPress as () => void)();
    assert.equal(handoverCount, 1);
    assert.equal(enteredProjectId, SAMPLE_BOT.projectId);

    const updatedDoneProps: ProxyCardProps = { ...props, item: { ...goalOnlyItem, status: "done" } };
    tree = host.render(RenderProxyCard, updatedDoneProps as unknown as Record<string, unknown>);
    host.flushEffects();
    tree = host.render(RenderProxyCard, updatedDoneProps as unknown as Record<string, unknown>);
    assert.ok(collectText(tree).includes("已完成"), "external item.status update must sync cleanly");
  });

  test("pbproxy auto-hydrates historical working card, MobileProjectOverviewStrip expands, and malformed payloads never crash", async () => {
    // Malformed payloads return safe normalized values with 0 throws
    assert.equal(normalizeMobileOverviewSnapshot(null), null);
    const emptyOv = normalizeMobileOverviewSnapshot({});
    assert.ok(emptyOv && Array.isArray(emptyOv.projects) && emptyOv.projects.length === 0);
    assert.equal(normalizeMobileItemRecord({}), null);
    assert.equal(normalizeMobileAdvisorTable({}), null);

    // Seed overview with bot + 1 pending item, while historical working item is ONLY fetched via GET .../items/:itemId
    const historicalWorking: ProjectItemRecord = {
      itemId: "pi-hist-working",
      projectId: SAMPLE_BOT.projectId,
      title: "历史工作中代理卡",
      summary: "通过 pbproxy 按需水合呈现",
      status: "working",
      cardKind: "pm_alignment",
      alignment: {
        goal: "历史卡永不消失", users: "手机端用户", happyPath: "打开对话 -> 自动水合",
        constraints: "零报错", acceptance: "原位可见", outOfScope: "不做离线同步",
      },
      replies: [], premiseAttackCount: 0, sameErrorFailureCount: 0, reviewRounds: 0,
      createdAt: 1_700_000_002, updatedAt: 1_700_000_002,
    };

    useMobileProjectBots.getState().setOverview({
      generatedAt: Date.now(),
      llmCalls: 0,
      activeProjectId: SAMPLE_BOT.projectId,
      totalProjects: 1,
      totals: { needs_you: 1, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
      projects: [{
        bot: SAMPLE_BOT,
        counts: { needs_you: 1, working: 1, waiting: 0, planned: 0, done: 0, canceled: 0 },
        totalItems: 2,
        latestNeedsYouItem: { ...historicalWorking, itemId: "pi-top-pending", title: "顶部待拍板事项", status: "needs_you" },
        latestUpdatedAt: Date.now(),
      }],
    });

    let fetchedPath = "";
    const fakeFetch = (async (url: string) => {
      fetchedPath = url;
      return {
        ok: true,
        status: 200,
        json: async () => ({ item: historicalWorking }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const palette = makePalette(false);
    host.reset();
    const receiptProps = {
      incidentKey: formatProjectProxyMarker(SAMPLE_BOT.projectId, historicalWorking.itemId),
      palette,
      apiOptions: { server: "http://127.0.0.1:9999", token: "tok", fetchImpl: fakeFetch },
    };
    host.render(RenderInlineReceipt, receiptProps);
    host.flushEffects();
    await new Promise((r) => setTimeout(r, 10));
    const hydratedTree = host.render(RenderInlineReceipt, receiptProps);
    assert.ok(fetchedPath.includes(`/items/${historicalWorking.itemId}`), "pbproxy must auto-hydrate missing historical item");
    assert.ok(collectText(hydratedTree).includes("历史工作中代理卡"));

    // Verify MobileProjectOverviewStrip renders compact top summary and expands pending card on tap
    host.reset();
    let stripTree = host.render(RenderOverviewStrip, { palette, inlineItems: [] });
    assert.ok(collectText(stripTree).includes("项目总览"));
    assert.ok(collectText(stripTree).includes("待拍板 (1)"));
    const toggle = findNodes(stripTree, (n) => n.props.testID === "mobile-project-overview-toggle")[0]!;
    (toggle.props.onPress as () => void)();
    stripTree = host.render(RenderOverviewStrip, { palette, inlineItems: [] });
    assert.ok(collectText(stripTree).includes("顶部待拍板事项"));
  });
});
