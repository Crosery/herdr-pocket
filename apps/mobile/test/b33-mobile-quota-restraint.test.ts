/**
 * b33 Mobile Quota & Cache Restraint Redesign — Same-Package Runtime & Component Regression Test.
 *
 * Run inside apps/mobile:
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/b33-mobile-quota-restraint.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import type {
  HostQuotaProviderGroup,
  HostUsageResult,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  collectText,
  nodeUrl,
  type RenderedNode,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();

const SAMPLE_USAGE: HostUsageResult = {
  window: "24h",
  since: 0,
  fetchedAt: 1_790_000_000_000,
  available: true,
  total: {
    key: "total",
    label: "total",
    sessions: 42,
    steps: 420,
    prompts: 120,
    input: 2_000_000,
    cacheRead: 48_000_000,
    cacheWrite: 1_000_000,
    output: 900_000,
    costUsd: 18.4,
  },
  byProject: [],
  byHarness: [],
  byModel: [],
  byDay: [],
};

const paletteStub = "export const usePalette = () => globalThis.__b33QuotaPalette;";
const resends: unknown[][] = [];
const hostName = "测试电脑";
const liveState = {
  link: "online",
  devices: {
    h1: { id: "h1", name: hostName, kind: "host", online: true, createdAt: 1, lastSeenAt: 2 },
  },
};

const storeStub = `
export const useLive = (sel) => typeof sel === "function" ? sel(globalThis.__b33QuotaLive) : globalThis.__b33QuotaLive;
useLive.getState = () => globalThis.__b33QuotaLive;
`;

const relayStub = `
export const call = async (_hostId, method) => {
  if (method === "host.usage") return globalThis.__b33QuotaUsage;
  if (method === "accounts.list") return { accounts: [] };
  throw new Error("unexpected RPC: " + method);
};
`;

const pocketStub = `
export const PocketButton = ({ title, children }) => children ?? title ?? null;
export const PocketSheet = ({ visible, children }) => (visible ? children : null);
export const PocketActionSheet = "sheet";
export const PocketSpinner = () => null;
`;

const quotaPrefsStub = `
const prefs = {
  warnRemainingPct: 20,
  alertsEnabled: true,
  setWarnRemainingPct: () => {},
  setAlertsEnabled: () => {},
};
export const useMobileQuotaPrefs = (sel) => typeof sel === "function" ? sel(prefs) : prefs;
`;

Object.assign(globalThis, {
  __b33QuotaHost: host,
  __b33Resends: resends,
  __b33QuotaLive: liveState,
  __b33QuotaUsage: SAMPLE_USAGE,
});

installMobileTsxHooks({
  namespace: "b33-mobile-quota-restraint",
  stubs: {
    react: createVirtualReactHostSource("__b33QuotaHost"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native": "export const Pressable='button', View='view', StyleSheet={create:o=>o,hairlineWidth:1};",
    "react-native-paper": "export const Text='text';",
    "@expo/vector-icons": "export const MaterialCommunityIcons='icon', Ionicons='icon';",
    "../theme/theme": paletteStub,
    "../../theme/theme": paletteStub,
    "react-native-reanimated": "export const Easing={bezier:()=>({})}, FadeIn={duration:()=>null}; export default {View:'view'};",
    "expo-haptics": "export const selectionAsync = async () => {};",
    "../lib/outbox": "export const forget=()=>{}, resend=(...args)=>globalThis.__b33Resends.push(args);",
    "./ui": "export const TypingDots = () => null;",
    "./ModelBrandIcon": "export const ModelBrandIcon = () => null;",
    "../ModelBrandIcon": "export const ModelBrandIcon = () => null;",
    "./MobileQuotaQuickSwitchBar": "export const MobileQuotaQuickSwitchBar = () => null;",
    "./pocket": pocketStub,
    "./rows": "export const Toggle = () => null;",
    "./relay": relayStub,
    "../lib/relay": relayStub,
    "./store": storeStub,
    "../lib/store": storeStub,
    "../lib/uiStateSync": "export const acknowledgeMobileQuotaAlerts = () => {};",
    "../lib/mobileQuotaPrefs": quotaPrefsStub,
  },
});

const tokens = await import("../src/theme/tokens.ts");
const palette = tokens.makePalette(false);
Object.assign(globalThis, { __b33QuotaPalette: palette });
const { ASSISTANT_ATTACHMENT_LIMITS, aggregateMultiHostQuotas } = await import("@herdr-pocket/protocol");
const {
  aggregateMobileMultiHostUsageCache,
  formatMobileCacheUsd,
  formatMobileCompactTokens,
  resolveMobileProviderHeaderBadges,
} = await import("../src/lib/mobileQuotaCacheBreakdown.ts");
const { MobileProviderQuotaCard } = await import("../src/components/quotas/MobileProviderQuotaCard.tsx");
const { MobileQuotaCacheCard } = await import("../src/components/MobileQuotaCacheCard.tsx");
const { MobileQuotasModal } = await import("../src/components/MobileQuotasModal.tsx");

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const HEALTHY_GROUP: HostQuotaProviderGroup = {
  id: "claude:acct_ok",
  providerKey: "claude",
  brandProvider: "claude",
  shortLabel: "Claude",
  title: "Claude Pro",
  account: "dev@example.com",
  hostNames: [hostName],
  tone: "ok",
  minRemainPct: 88,
  maxUsedPct: 12,
  alertSeverity: null,
  primaryResetText: "",
  bars: [
    {
      label: "5 小时窗口",
      windowShort: "5h",
      usedPct: 12,
      remainPct: 88,
      remainText: "剩 88%",
      resetText: "",
      pace: null,
      alertSeverity: null,
      hostName: hostName,
    },
  ],
  secondaryBars: [
    {
      label: "周额度",
      windowShort: "7d",
      usedPct: 24,
      remainPct: 76,
      remainText: "剩 76%",
      resetText: "",
      pace: null,
      alertSeverity: null,
      hostName: hostName,
    },
  ],
};

const ATTENTION_GROUP: HostQuotaProviderGroup = {
  id: "codex:acct_low",
  providerKey: "openai",
  brandProvider: "codex",
  shortLabel: "Codex",
  title: "Codex Plus",
  account: "ops@example.com",
  hostNames: [hostName],
  tone: "bad",
  minRemainPct: 0,
  maxUsedPct: 100,
  alertSeverity: "exhausted",
  primaryResetText: "",
  bars: [
    {
      label: "5 小时窗口",
      windowShort: "5h",
      usedPct: 100,
      remainPct: 0,
      remainText: "已用完",
      resetText: "",
      pace: null,
      alertSeverity: "exhausted",
      hostName: hostName,
    },
  ],
  secondaryBars: [],
};

const SAMPLE_ACCOUNT: RegisteredAccountView = {
  id: "acct_1",
  hostId: "h1",
  hostName: hostName,
  provider: "claude",
  accountKey: "acct-key-001",
  label: "Claude 主号",
  maskedEmail: "de***@example.com",
  isActive: true,
  switchable: true,
  status: "ok",
  primaryRemainPct: 88,
  lastSeenAt: 1_790_000_000_000,
};

const disclosures = (tree: (RenderedNode | string)[]) =>
  findNodes(tree, (n) => n.tag === "button" && typeof (n.props.accessibilityState as { expanded?: unknown })?.expanded === "boolean");
const press = (n: RenderedNode) => (n.props.onPress as () => void)();

test("b33 MobileProviderQuotaCard keeps neutral borders, alerts, proportional fill and reversible account & secondary disclosures", () => {
  host.reset();
  const render = (group = HEALTHY_GROUP) => host.render(MobileProviderQuotaCard as never, {
    group, needsAttention: group === ATTENTION_GROUP, secondaryBars: group.secondaryBars,
    registeredAccounts: [{ ...SAMPLE_ACCOUNT, provider: group.brandProvider, primaryRemainPct: group.minRemainPct }],
    busyKey: null, onSwitch: () => {}, onRequestRemove: () => {},
  });
  const tree = render();
  const healthyText = collectText(tree);
  assert.equal(EMOJI_RE.test(healthyText), false);
  assert.ok(healthyText.includes(HEALTHY_GROUP.title));
  const style = flattenStyle(tree[0]?.props.style);
  assert.equal(style.borderLeftWidth, style.borderWidth);
  assert.equal(style.borderColor, palette.divider);
  const [track] = findNodes(tree, (n) => n.children.some((c) => typeof c !== "string" &&
    flattenStyle(c.props.style).width === HEALTHY_GROUP.bars[0]!.remainPct + "%"));
  assert.ok(track);
  const height = flattenStyle(track.props.style).height;
  assert.ok(Number(height) > 0);
  assert.equal(flattenStyle((track.children[0] as RenderedNode).props.style).height, height);

  const details = [SAMPLE_ACCOUNT.label, HEALTHY_GROUP.secondaryBars![0]!.label];
  assert.equal(disclosures(tree).length, details.length);
  const revealed = new Set<string>();
  for (const i of details.keys()) {
    assert.ok(details.every((v) => !collectText(render()).includes(v)));
    press(disclosures(render())[i]!);
    const expanded = collectText(render());
    const visible = details.filter((v) => expanded.includes(v));
    assert.equal(visible.length, 1);
    assert.equal(EMOJI_RE.test(expanded), false);
    revealed.add(visible[0]!);
    press(disclosures(render())[i]!);
    assert.equal(collectText(render()), healthyText);
  }
  assert.deepEqual(revealed, new Set(details));

  host.reset();
  const attention = render(ATTENTION_GROUP);
  const alert = flattenStyle(attention[0]?.props.style);
  assert.ok(Number(alert.borderLeftWidth) > Number(style.borderLeftWidth));
  assert.equal(alert.borderLeftColor, palette.error);
  assert.equal(alert.borderColor, style.borderColor);
  assert.equal(EMOJI_RE.test(collectText(attention)), false);
  assert.ok(collectText(attention).includes(SAMPLE_ACCOUNT.label));
  press(disclosures(attention)[0]!);
  assert.ok(!collectText(render(ATTENTION_GROUP)).includes(SAMPLE_ACCOUNT.label));
});

test("b33 MobileQuotasModal partitions 需要关注 vs 运行正常 groups and renders zero emoji", () => {
  host.reset();
  const aggregated = aggregateMultiHostQuotas([
    {
      hostId: "h1",
      hostName: hostName,
      quotas: [
        {
          provider: "openai-codex",
          source: "codex",
          label: "5 小时窗口",
          usedPct: 100,
          account: "ops@example.com",
        },
        {
          provider: "google-antigravity",
          source: "agy",
          originProvider: "antigravity",
          focusTier: "primary",
          label: "Gemini Models",
          usedPct: 12,
        },
        {
          provider: "antigravity-claude",
          source: "agy",
          originProvider: "antigravity",
          focusTier: "secondary",
          label: "Claude and GPT Models",
          usedPct: 24,
        },
      ],
      accounts: [],
    },
  ]);
  const render = () => host.render(MobileQuotasModal as never, {
    visible: true,
    onDismiss: () => {},
    state: {
      onlineHosts: [{ id: "h1", name: hostName }],
      aggregated,
      loading: false,
      loaded: true,
      refreshing: false,
      refresh: async () => ({ ok: true, failedHosts: [] }),
    },
  });
  const tree = render();
  const text = collectText(tree);
  assert.equal(EMOJI_RE.test(text), false);
  const alert = aggregated.groups.find((g) => g.alertSeverity === "exhausted")!;
  const normal = aggregated.groups.find((g) => g.secondaryBars?.length)!;
  const secondary = normal.secondaryBars![0]!.label;
  assert.ok(text.includes(alert.title) && text.indexOf(alert.title) < text.indexOf(normal.title));
  const cards = findNodes(tree, n => !!flattenStyle(n.props.style).borderLeftWidth);
  const cardColors = cards.map(n => flattenStyle(n.props.style).borderLeftColor);
  assert.deepEqual(cardColors, [palette.error, palette.divider]);
  assert.ok(!text.includes(secondary));
  press(disclosures(tree)[0]!);
  assert.ok(collectText(render()).includes(secondary));
  press(disclosures(render())[0]!);
  assert.equal(collectText(render()), text);
});

test("b33 MobileQuotaCacheCard renders proportional segments, hit-rate, and inline net savings", async () => {
  host.reset();
  host.render(MobileQuotaCacheCard as never, {
    onlineHosts: [{ id: "h1", name: hostName }],
    visible: true,
    refreshNonce: 1,
  });
  host.flushEffects();
  await new Promise<void>((r) => setImmediate(r));

  const tree = host.render(MobileQuotaCacheCard as never, {
    onlineHosts: [{ id: "h1", name: hostName }],
    visible: true,
    refreshNonce: 1,
  });
  const barNode = findNodes(tree, (n) => n.props.testID === "mobile-quota-four-seg-bar")[0];
  const hitNode = findNodes(tree, (n) => n.props.testID === "mobile-quota-cache-hit-rate")[0];
  const savingsNode = findNodes(tree, (n) => n.props.testID === "mobile-quota-cache-savings")[0];
  assert.ok(barNode, "must render mobile-quota-four-seg-bar");
  const bd = aggregateMobileMultiHostUsageCache([SAMPLE_USAGE]).breakdown;
  const heights = flattenStyle(barNode.props.style).height;
  assert.ok(Number(heights) > 0);
  const widths = barNode.children.map((child) => {
    assert.notEqual(typeof child, "string");
    const segment = flattenStyle((child as RenderedNode).props.style);
    assert.equal(segment.height, heights);
    return segment.width;
  });
  assert.deepEqual(widths, [bd.inputPct, bd.cacheReadPct, bd.cacheWritePct, bd.outputPct].map((pct) => Math.max(1, pct) + "%"));
  assert.ok(hitNode && collectText(hitNode.children).includes(bd.cacheHitRatePct!.toFixed(1) + "%"));
  assert.ok(savingsNode && collectText(savingsNode.children).includes(formatMobileCacheUsd(bd.netCacheSavingsUsd!)));
  assert.equal(EMOJI_RE.test(collectText(tree)), false);
});

test("b33 mobile cache breakdown & formatting helpers handle empty, zero, B-scale totals, and deduplicated badges", () => {
  const empty = aggregateMobileMultiHostUsageCache([undefined, undefined]);
  assert.equal(empty.hasAnyTokens, false);
  assert.equal(empty.sessions, 0);
  assert.equal(formatMobileCacheUsd(0), "$0.00");
  assert.equal(formatMobileCompactTokens(0), "0");

  const big = aggregateMobileMultiHostUsageCache([
    {
      window: "7d",
      since: 0,
      fetchedAt: Date.now(),
      available: true,
      total: {
        key: "total",
        label: "total",
        sessions: 2656,
        steps: 26560,
        prompts: 7968,
        input: 1_510_000_000,
        cacheRead: 52_270_000_000,
        cacheWrite: 0,
        output: 228_200_000,
        costUsd: 22558,
      },
      byProject: [],
      byHarness: [],
      byModel: [],
      byDay: [],
    },
  ]);
  assert.equal(big.hasAnyTokens, true);
  assert.equal(big.sessions, 2656);
  assert.ok(big.breakdown.cacheHitRatePct !== null && big.breakdown.cacheHitRatePct > 95);
  assert.match(formatMobileCompactTokens(big.breakdown.cacheRead), /52\.27B|52\.3B/);
  assert.match(formatMobileCacheUsd(22558), /^\$22,?558/);

  const badges = resolveMobileProviderHeaderBadges({
    alertSeverity: "exhausted",
    minRemainPct: 0,
    tone: "bad",
    overallRemainLabel: "已用完",
  });
  assert.equal(badges.filter((b) => b.label === "已用完").length, 1);

  const healthyBadges = resolveMobileProviderHeaderBadges({
    alertSeverity: null,
    minRemainPct: 94,
    tone: "ok",
    overallRemainLabel: "剩 94%",
  });
  assert.equal(healthyBadges.length, 1);
  assert.equal(healthyBadges[0]?.label, "剩 94%");
});

test("b33 mobile outbox requires sheet confirmation for uncertain deliveries and permits cancellation", async () => {
  const { SendMark } = await import("../src/components/outbox.tsx");
  host.reset();
  const agentKey = "h1/agent";
  const send = { id: "pending", state: "uncertain" };
  const render = () => host.render(SendMark as never, { send, agentKey });
  const sheet = () => findNodes(render(), (n) => n.tag === "sheet")[0]!.props;
  const retry = () => press(findNodes(render(), n => n.tag === "button" &&
    findNodes(n.children, c => c.props.name === "refresh").length > 0)[0]!);
  const choose = (key: string) => {
    const actions = sheet().actions as { key: string; onPress: () => void }[];
    actions.find(a => a.key === key)!.onPress();
  };
  assert.equal(sheet().visible, false);
  retry();
  assert.equal(sheet().visible, true);
  choose("cancel");
  assert.equal(sheet().visible, false);
  assert.deepEqual(resends, []);
  retry();
  assert.equal(sheet().visible, true);
  assert.deepEqual(resends, []);
  choose("resend");
  assert.deepEqual(resends, [[agentKey, send.id, true]]);
});

test("b33 mobile attachment controls stay inside the thumbnail strip and address the selected image", async () => {
  // Composer is private to the tab. Compile the real module with one test-only export;
  // only the rendered tree and interactions are inspected, not source text.
  const tab = nodeUrl.fileURLToPath(new URL("../src/app/(tabs)/index.tsx", import.meta.url));
  const program = ts.createProgram([tab], {
    jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    noResolve: true, noLib: true, types: [],
  });
  const dependencies: Record<string, unknown> = {
    react: await import("react"),
    "react/jsx-runtime": await import("react/jsx-runtime"),
    "react-native": { Platform: { OS: "android" }, View: "view", ScrollView: "scroll", TextInput: "input",
      Image: "image", Pressable: "button", useWindowDimensions: () => ({ width: 390 }) },
    "react-native-paper": { Text: "text" },
    "@expo/vector-icons": { MaterialCommunityIcons: "icon" },
    "expo-router": { useIsFocused: () => true },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }) },
    "../../theme/tokens": tokens,
    "../../theme/theme": { usePalette: () => palette },
    "../../lib/store": { useSettings: (sel: (s: { textScale: number }) => number) => sel({ textScale: 1 }) },
    "../../lib/assistantAttachments": { MOBILE_ASSISTANT_MAX_IMAGES: ASSISTANT_ATTACHMENT_LIMITS.maxImages },
    "../../lib/layoutMetrics": await import("../src/lib/layoutMetrics.ts"),
    "../../lib/mobileMusePhysics": await import("../src/lib/mobileMusePhysics.ts"),
    "../../lib/mobileRenderStability": await import("../src/lib/mobileRenderStability.ts"),
    "../../lib/useKeyboardState": { useKeyboardState: () => ({ keyboardHeight: 0 }) },
    "../../lib/useMobileBottomBoundary": { useMobileBottomBoundary: () => ({ maxComposerInputHeight: Infinity }) },
    "../../components/ui": { IconTile: "icon", SendPill: "send" },
    "../../components/MobileMuseElements": { ComposerSwipeDismissSurface: "surface" },
  };
  const tabExports = {} as { Composer: never };
  const tabModule = program.getSourceFile(tab);
  assert.ok(tabModule);
  program.emit(tabModule, (_filename, js) => {
    new Function("exports", "require", js + "\nexports.Composer = Composer;")(tabExports, (id: string) => dependencies[id] ?? {});
  });
  host.reset();
  const pictures = ["first", "second"].map((id) => ({ id, mime: "image/png", data: id }));
  const removed: string[] = [];
  const previews: number[] = [];
  const tree = host.render(tabExports.Composer, { value: "", pictures,
    onRemovePicture: (id: string) => removed.push(id), onPreviewPicture: (i: number) => previews.push(i) });
  const [strip] = findNodes(tree, n => n.tag === "scroll" && n.props.horizontal === true);
  assert.ok(strip);
  const top = Number(flattenStyle(strip.props.contentContainerStyle).paddingTop);
  const buttons = findNodes(strip.children, n => n.tag === "button");
  const remove = buttons.filter(n => flattenStyle(n.props.style).position === "absolute");
  const preview = buttons.filter(n => findNodes(n.children, c => c.tag === "image").length);
  assert.equal(remove.length, pictures.length);
  assert.equal(preview.length, pictures.length);
  for (const i of pictures.keys()) {
    const style = flattenStyle(remove[i]!.props.style);
    assert.ok(top + Number(style.top) >= Number(style.borderWidth), "remove button must clear top clipping");
    press(preview[i]!);
    press(remove[i]!);
  }
  assert.deepEqual(previews, [...pictures.keys()]);
  assert.deepEqual(removed, pictures.map(p => p.id));
});
