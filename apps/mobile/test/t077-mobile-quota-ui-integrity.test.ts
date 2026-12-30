/**
 * T-16 Mobile Multi-Device Quota UI Integrity regression suite.
 *
 * Compiles and genuinely renders `<MobileQuotasModal />` via `_tsxRenderHelper.mjs`
 * (zero source reads or regexes) and exercises all pure RN-free quota helpers:
 * 1. Explicit per-host capture targets on merged multi-host cards (zero sample-recency drift).
 * 2. Strict `hostIds[]` coverage eliminating duplicate live + "暂无实时额度" cards (`fresh`) and duplicate-name collisions (`bothNamed`, `missingBarsNamed`, `threeNamed`).
 * 3. Axis-separated copy: no false switch promises (`postMissing`, `noSlot`, `activeOnly`), honest `signed_out` / 429 retry / `0.4%` sub-percent / past-due `postReset` labels.
 * 4. Remaining-direction bar width parity (`25%` fill for `剩 25%`), weekly exhaustion cap annotation (`weekly`), and unique React ledger JSX keys (`togetherMask` / cross-host).
 *
 * Run:
 *   node --test apps/mobile/test/t077-mobile-quota-ui-integrity.test.ts
 */
import assert from "node:assert/strict";
import test from "node:test";
import type {
  AggregatedSubscriptionAccount,
  HostQuotaGroupBar,
  HostQuotaProviderGroup,
  QuotaAlertItem,
  RegisteredAccountView,
} from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T077_MOBILE_QUOTA_INTEGRITY_HOST__";
const RPC_KEY = "__HP_T077_MOBILE_QUOTA_INTEGRITY_RPC__";
const LIVE_KEY = "__HP_T077_MOBILE_QUOTA_INTEGRITY_LIVE__";

type RpcHandler = (
  deviceId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

const host = createInteractiveReactHost();
const rpcState: { handler: RpcHandler } = {
  handler: async (_id, method) => {
    if (method === "accounts.list") return { accounts: [] };
    if (method === "accounts.capture") return { captured: [], accounts: [] };
    return { quotas: [], accounts: [], updatedAt: 0, sources: [] };
  },
};
const liveState = {
  link: "online",
  devices: {
    A: { id: "A", name: "工作站A", kind: "host", online: true },
    B: { id: "B", name: "工作站B", kind: "host", online: true },
  },
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[RPC_KEY] = rpcState;
g[LIVE_KEY] = liveState;
const NS = "hp-t077-mobile-quota-integrity";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier === "./relay" || specifier === "../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    if (specifier === "./store" || specifier === "../lib/store") return { url: `virtual-${NS}:store`, shortCircuit: true };
    if (specifier === "../lib/mobileQuotaPrefs") return { url: `virtual-${NS}:quota-prefs`, shortCircuit: true };
    if (specifier === "../lib/uiStateSync") return { url: `virtual-${NS}:ui-sync`, shortCircuit: true };
    if (specifier === "../theme/theme") return { url: `virtual-${NS}:theme`, shortCircuit: true };
    if (specifier === "./ModelBrandIcon") return { url: `virtual-${NS}:brand-icon`, shortCircuit: true };
    if (specifier === "./pocket") return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "./rows") return { url: `virtual-${NS}:rows`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const Text = makeHost("Text");
      export const StyleSheet = { hairlineWidth: 1, create: (s) => s };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t }; export default {};`,
    relay: `export function call(deviceId, method, params, timeoutMs) { return globalThis[${JSON.stringify(RPC_KEY)}].handler(deviceId, method, params, timeoutMs); }`,
    store: `export function useLive(sel) { return sel(globalThis[${JSON.stringify(LIVE_KEY)}]); }`,
    "quota-prefs": `
      const prefs = { alertsEnabled: true, warnRemainingPct: 10, setAlertsEnabled() {}, setWarnRemainingPct() {} };
      export function useMobileQuotaPrefs(sel) { return sel(prefs); }
    `,
    "ui-sync": `export function acknowledgeMobileQuotaAlerts() { return true; }`,
    theme: `
      import { makePalette } from ${JSON.stringify(new URL("../src/theme/tokens.ts", import.meta.url).href)};
      const light = makePalette(false);
      export function usePalette() { return light; }
    `,
    "brand-icon": `import { createElement } from "react"; export function ModelBrandIcon(props) { return createElement("ModelBrandIcon", props); }`,
    pocket: `
      import { createElement } from "react";
      export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.children, props.footer) : null; }
      export function PocketButton(props) { return createElement("PocketButton", props, props.children); }
      export function PocketSpinner(props) { return createElement("PocketSpinner", props); }
    `,
    rows: `import { createElement } from "react"; export function Toggle(props) { return createElement("Toggle", props); }`,
  },
});

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const model = (await import("../src/lib/mobileAccountRegistryModel.ts")) as typeof import("../src/lib/mobileAccountRegistryModel.ts");
const { collectUncoveredMobileAccountGroups } = (await import(
  "../src/lib/mobileAccountRegistry.ts"
)) as typeof import("../src/lib/mobileAccountRegistry.ts");
const { MobileQuotasModal } = (await import(
  "../src/components/MobileQuotasModal.tsx"
)) as typeof import("../src/components/MobileQuotasModal.tsx");

const NOW_MS = Date.now();
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

function makeAccount(
  overrides: Partial<RegisteredAccountView> & { id: string; hostId: string; hostName: string },
): RegisteredAccountView {
  return {
    provider: "codex",
    accountKey: `acct:${overrides.id}`,
    label: `账号-${overrides.id}`,
    isActive: false,
    switchable: true,
    status: "ok",
    lastSeenAt: NOW_MS - 30_000,
    ...overrides,
  };
}

function makeBar(overrides: Partial<HostQuotaGroupBar> & { label: string }): HostQuotaGroupBar {
  const remainPct = overrides.remainPct ?? 80;
  return {
    windowShort: overrides.label,
    remainPct,
    usedPct: 100 - remainPct,
    remainText: `${remainPct}%`,
    resetText: "2h",
    pace: null,
    alertSeverity: null,
    ...overrides,
  };
}

function makeLedgerAcc(overrides: Partial<AggregatedSubscriptionAccount>): AggregatedSubscriptionAccount {
  return {
    id: "codex:me***@pocket.example.com",
    provider: "openai",
    providerKey: "openai",
    providerTitle: "Codex",
    brandProvider: "openai",
    source: "codex",
    account: "me***@pocket.example.com",
    status: "ok",
    quotaCount: 1,
    hostId: "A",
    hostName: "工作站A",
    hostIds: ["A"],
    hostNames: ["工作站A"],
    ...overrides,
  };
}

function collectAccountRowKeys(rawElement: unknown): string[] {
  const keys: string[] = [];
  const walk = (node: unknown) => {
    if (node == null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    const el = node as { $$type?: string; type?: unknown; key?: unknown; props?: { children?: unknown } };
    if (typeof el.type === "function") {
      const fnName = (el.type as { name?: string }).name;
      if (fnName === "AccountRow") {
        keys.push(String(el.key ?? ""));
        return;
      }
      walk((el.type as (p: unknown) => unknown)(el.props || {}));
      return;
    }
    walk(el.props?.children);
  };
  walk(rawElement);
  return keys;
}

test("1a. fresh multi-host live group covers BOTH hosts without leaking Host A into uncovered no-live cards", () => {
  const hosts = [
    { id: "A", name: "工作站A" },
    { id: "B", name: "工作站B" },
  ];
  const group = {
    id: "openai",
    providerKey: "openai",
    brandProvider: "openai",
    shortLabel: "Codex",
    title: "Codex",
    source: "codex",
    hostId: "B",
    hostIds: ["A", "B"],
    hostName: "工作站B",
    hostNames: ["工作站A", "工作站B"],
    minRemainPct: 30,
    maxUsedPct: 70,
    tone: "warn" as const,
    alertSeverity: null,
    primaryResetText: "1h",
    bars: [makeBar({ label: "5h", remainPct: 30, hostId: "B" })],
  } as HostQuotaProviderGroup;
  const accounts = [
    makeAccount({ id: "slot-A", hostId: "A", hostName: "工作站A" }),
    makeAccount({ id: "slot-B", hostId: "B", hostName: "工作站B" }),
  ];

  assert.equal(collectUncoveredMobileAccountGroups([group], accounts, hosts).length, 0);
  assert.deepEqual(
    model.filterMobileAccountsForGroup(accounts, group, hosts).map((a) => `${a.hostId}:${a.id}`),
    ["A:slot-A", "B:slot-B"],
  );
});

test("1b. registerA vs registerB produce identical explicit per-host capture targets regardless of sample winner", () => {
  const hosts = [
    { id: "A", name: "工作站A" },
    { id: "B", name: "工作站B" },
  ];
  const targetsA = model.resolveMobileGroupCaptureTargets(
    { hostId: "A", hostIds: ["A", "B"], hostName: "工作站A", hostNames: ["工作站A", "工作站B"] },
    hosts,
  );
  const targetsB = model.resolveMobileGroupCaptureTargets(
    { hostId: "B", hostIds: ["B", "A"], hostName: "工作站B", hostNames: ["工作站B", "工作站A"] },
    hosts,
  );
  assert.deepEqual(targetsA, [
    { hostId: "A", label: "工作站A" },
    { hostId: "B", label: "工作站B" },
  ]);
  assert.deepEqual(targetsA, targetsB);
});

test("1c. duplicate host names disambiguate with short IDs and never drop missing-bars host B", () => {
  const hosts = [
    { id: "A", name: "同机名" },
    { id: "B", name: "同机名" },
  ];
  assert.equal(model.formatMobileDisambiguatedHostName("A", "同机名", hosts), "同机名 (#A)");
  assert.equal(model.formatMobileDisambiguatedHostName("B", "同机名", hosts), "同机名 (#B)");

  const groupOnlyA = {
    id: "openai",
    providerKey: "openai",
    brandProvider: "openai",
    shortLabel: "Codex",
    title: "Codex",
    source: "codex",
    hostId: "A",
    hostIds: ["A"],
    hostName: "同机名",
    hostNames: ["同机名"],
    minRemainPct: 80,
    maxUsedPct: 20,
    tone: "ok" as const,
    alertSeverity: null,
    primaryResetText: "2h",
    bars: [makeBar({ label: "5h", remainPct: 80, hostId: "A" })],
  } as HostQuotaProviderGroup;
  const accounts = [
    makeAccount({ id: "slot-A", hostId: "A", hostName: "同机名" }),
    makeAccount({ id: "slot-B", hostId: "B", hostName: "同机名" }),
  ];
  const uncovered = collectUncoveredMobileAccountGroups([groupOnlyA], accounts, hosts);
  assert.equal(uncovered.length, 1);
  assert.equal(uncovered[0]!.hostId, "B");
  assert.equal(uncovered[0]!.hostName, "同机名 (#B)");
});

test("2a. formatUncoveredMobileGroupSubtitle never promises switching when no switchable standby exists", () => {
  const activeOnly = [makeAccount({ id: "a", hostId: "A", hostName: "主机A", isActive: true, switchable: true })];
  const noSlot = [makeAccount({ id: "b", hostId: "A", hostName: "主机A", isActive: false, switchable: false })];
  const signedOut = [
    makeAccount({ id: "c", hostId: "A", hostName: "主机A", isActive: false, switchable: false, status: "signed_out" }),
  ];
  const standbyOk = [makeAccount({ id: "d", hostId: "A", hostName: "主机A", isActive: false, switchable: true })];

  for (const group of [activeOnly, noSlot, signedOut]) {
    assert.doesNotMatch(model.formatUncoveredMobileGroupSubtitle(group), /可切换|可直接切换/);
  }
  assert.match(model.formatUncoveredMobileGroupSubtitle(activeOnly), /仅当前账号/);
  assert.match(model.formatUncoveredMobileGroupSubtitle(noSlot), /无可用备用槽位/);
  assert.match(model.formatUncoveredMobileGroupSubtitle(standbyOk), /1 个可用备用/);
});

test("2b. formatMobileAccountQuotaMeta & resolveMobileBarResetLabel separate credentials, 429 retry, 0.4% and post-reset", () => {
  const signedOut = model.formatMobileAccountQuotaMeta(
    { status: "signed_out", primaryRemainPct: 80, primaryResetAt: NOW_MS + HOUR_MS },
    NOW_MS,
  );
  assert.equal(signedOut.remainLabel, "已退出登录");
  assert.equal(signedOut.resetLabel, "");

  const limited = model.formatMobileAccountQuotaMeta(
    {
      status: "ok",
      statusNote: "额度接口限流中，已暂停待命探测",
      primaryRemainPct: 80,
      retryAfterUntilMs: NOW_MS + 5 * MIN_MS,
      primaryResetAt: NOW_MS + 2 * HOUR_MS,
    },
    NOW_MS,
  );
  assert.match(limited.remainLabel, /限流/);
  assert.doesNotMatch(limited.remainLabel, /80%/);
  assert.match(limited.resetLabel, /后重试/);
  assert.doesNotMatch(limited.resetLabel, /后重置/);

  assert.equal(model.formatMobileAccountQuotaMeta({ status: "ok", primaryRemainPct: 0.4 }, NOW_MS).remainLabel, "剩 0.4%");
  assert.equal(model.formatMobileAccountQuotaMeta({ status: "ok", primaryRemainPct: 0.04 }, NOW_MS).remainLabel, "剩 <0.1%");
  assert.equal(
    model.resolveMobileBarResetLabel({ resetAt: NOW_MS - HOUR_MS, resetText: "即将重置" }, NOW_MS),
    "已过重置 · 待刷新",
  );
  assert.equal(
    model.resolveMobileBarResetLabel({ resetAt: NOW_MS - 10_000, resetText: "即将重置" }, NOW_MS),
    "即将重置",
  );
  assert.equal(
    model.resolveMobileBarResetLabel({ resetAt: NOW_MS + 20_000, resetText: "即将重置" }, NOW_MS),
    "1m 后重置",
  );
});

test("3. Compiled <MobileQuotasModal /> renders 25% remaining fill, non-stale postReset, weekly cap, explicit per-host capture & unique ledger JSX keys", async () => {
  host.reset();
  const capturedHosts: string[] = [];
  rpcState.handler = async (deviceId, method) => {
    if (method === "accounts.capture") {
      capturedHosts.push(deviceId);
      return { captured: [], accounts: [] };
    }
    return { accounts: [] };
  };

  const onlineHosts = [
    { id: "A", name: "工作站A" },
    { id: "B", name: "工作站B" },
  ];
  const group = {
    id: "openai",
    providerKey: "openai",
    brandProvider: "openai",
    shortLabel: "Codex",
    title: "Codex",
    source: "codex",
    hostId: "B",
    hostIds: ["A", "B"],
    hostName: "工作站B",
    hostNames: ["工作站A", "工作站B"],
    minRemainPct: 0,
    maxUsedPct: 100,
    tone: "bad" as const,
    alertSeverity: "exhausted" as const,
    primaryResetText: "3d",
    bars: [
      makeBar({ label: "5h", windowShort: "5h", remainPct: 25, windowMinutes: 300, resetAt: NOW_MS - HOUR_MS, resetText: "即将重置" }),
      makeBar({ label: "7d", windowShort: "7d", remainPct: 0, windowMinutes: 7 * 24 * 60, resetAt: NOW_MS + 3 * DAY_MS, resetText: "3d", alertSeverity: "exhausted" }),
    ],
  } as HostQuotaProviderGroup;

  const primaryRows: AggregatedSubscriptionAccount[] = [
    makeLedgerAcc({ hostId: "A", hostIds: ["A"], accountKey: "acct:1111", workspaceKey: "ws:aaaa" }),
    makeLedgerAcc({ hostId: "A", hostIds: ["A"], accountKey: "acct:2222", workspaceKey: "ws:aaaa" }),
    makeLedgerAcc({ hostId: "A", hostIds: ["A"], accountKey: "acct:1111", workspaceKey: "ws:bbbb" }),
    makeLedgerAcc({ hostId: "B", hostIds: ["B"], hostName: "工作站B", hostNames: ["工作站B"], accountKey: "acct:3333", workspaceKey: "ws:aaaa" }),
  ];
  const foldedRows: AggregatedSubscriptionAccount[] = primaryRows.map((r) => ({
    ...r,
    status: "expired",
    quotaCount: 0,
    switchable: false,
  }));

  const modalState = {
    onlineHosts,
    aggregated: {
      hosts: onlineHosts.map((h) => ({ hostId: h.id, hostName: h.name, updatedAt: NOW_MS, quotaCount: 2, accountCount: 4 })),
      bars: [],
      groups: [group],
      accounts: [...primaryRows, ...foldedRows],
      alerts: [],
      updatedAt: NOW_MS,
      sources: ["codex"],
    },
    loading: false,
    loaded: true,
    refreshing: false,
    refresh: async () => ({ ok: true, failedHosts: [] }),
  };

  const tree = host.render(MobileQuotasModal as unknown as (p: Record<string, unknown>) => unknown, {
    visible: true,
    state: modalState,
    onDismiss: () => {},
  });
  const renderedText = collectText(tree);
  assert.doesNotMatch(renderedText, /即将重置/);
  assert.match(renderedText, /已过重置 · 待刷新/);
  assert.match(renderedText, /受 7d 耗尽限制/);
  assert.match(renderedText, /3d 后重置/);

  const fills = findNodes(
    tree,
    (n) => typeof (n.props?.style as { width?: unknown } | undefined)?.width === "string" && String((n.props.style as { width: string }).width).endsWith("%"),
  ).map((n) => (n.props.style as { width: string }).width);
  assert.deepEqual(fills, ["25%", "0%"]);

  const captureButtons = findNodes(
    tree,
    (n) => typeof n.props?.accessibilityLabel === "string" && n.props.accessibilityLabel.startsWith("登记当前 "),
  );
  assert.equal(captureButtons.length, 2);
  for (const btn of captureButtons) (btn.props.onPress as () => void)();
  assert.deepEqual(capturedHosts, ["A", "B"]);

  // Inspect raw AccountRow JSX keys before & after expanding the folded drawer (same hook slot).
  host.beginRender();
  const rawClosed = MobileQuotasModal({ visible: true, state: modalState as never, onDismiss: () => {} });
  const primaryKeys = collectAccountRowKeys(rawClosed);
  assert.equal(primaryKeys.length, 4);
  assert.equal(new Set(primaryKeys).size, 4, "primary mobile ledger AccountRow JSX keys must be 100% unique");

  const rawTree = host.expandElement(rawClosed, "root");
  const foldedToggle = findNodes(
    rawTree,
    (n) => n.tag === "Pressable" && typeof n.props?.accessibilityState === "object" && (n.props.accessibilityState as { expanded?: boolean }).expanded === false && collectText([n]).includes("已过期"),
  )[0];
  assert.ok(foldedToggle, "expected folded accounts drawer toggle");
  (foldedToggle.props.onPress as () => void)();
  host.beginRender();
  const rawExpanded = MobileQuotasModal({ visible: true, state: modalState as never, onDismiss: () => {} });
  const allKeys = collectAccountRowKeys(rawExpanded);
  assert.equal(allKeys.length, 8);
  assert.equal(new Set(allKeys).size, 8, "primary + folded mobile ledger AccountRow JSX keys must all be unique");
});

test("4. protocol filterEligibleQuotaAlerts & acknowledgeQuotaAlertMap preserve full QuotaAlertItem identity fields", () => {
  const alertA: QuotaAlertItem = {
    alertKey: "openai|acct:aaa|5h|1",
    providerKey: "openai",
    providerTitle: "Codex",
    account: "me***@pocket.example.com",
    accountKey: "acct:aaa",
    workspaceKey: "ws:111",
    hostId: "A",
    windowLabel: "5h",
    remainPct: 0,
    usedPct: 100,
    resetAt: NOW_MS + 2 * HOUR_MS,
    resetText: "2h",
    severity: "exhausted",
    pace: null,
    headline: "Codex 5h 已用完",
  };
  const alertB: QuotaAlertItem = { ...alertA, alertKey: "openai|acct:bbb|5h|1", accountKey: "acct:bbb", hostId: "B" };
  assert.equal(protocol.filterEligibleQuotaAlerts([alertA, alertB], undefined).length, 2);
  const ackA = protocol.acknowledgeQuotaAlertMap(undefined, [alertA]).next;
  assert.equal(protocol.filterEligibleQuotaAlerts([alertA], ackA).length, 0);
});
