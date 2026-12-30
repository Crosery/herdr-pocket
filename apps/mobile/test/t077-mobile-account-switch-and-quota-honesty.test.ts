/**
 * Behavioral regression tests for T-16:
 * 1. Honest post-switch quota refresh feedback + monotonic generation fence + immediate stale
 *    account bar invalidation (switching A -> B when forceRefresh times out/fails NEVER claims
 *    "已原子切换账号并刷新额度" and NEVER leaks A's 80% under B, even if an earlier in-flight
 *    `host.quotas` or `accounts.list` resolves late).
 * 2. Switching remains 1-tap reachable even when active account A is expired with 0 quota bars
 *    (or when `host.quotas` returns empty `quotas` & `accounts`).
 *
 * Drives real compiled `useMobileMultiHostQuotas`, `useMobileAccountRegistry`, and
 * `<MobileQuotasModal />` (zero source regex assertions).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { HostQuotasResult, RegisteredAccountView } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_T077_MOBILE_QUOTA_HOST__";
const RPC_KEY = "__HP_T077_MOBILE_QUOTA_RPC__";
const LIVE_KEY = "__HP_T077_MOBILE_QUOTA_LIVE__";

type RpcHandler = (
  deviceId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

const host = createInteractiveReactHost();
const rpcState: { handler: RpcHandler } = {
  handler: async () => {
    throw new Error("RPC handler not configured");
  },
};
const liveState = {
  link: "online",
  devices: {
    dev2: { id: "dev2", name: "设备乙", kind: "host", online: true },
  },
};

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[RPC_KEY] = rpcState;
g[LIVE_KEY] = liveState;
const NS = "hp-t077-mobile-quota";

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
      export function usePalette() { return makePalette(false); }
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

const {
  collectUncoveredMobileAccountGroups,
  formatMobileSwitchRefreshFeedback,
  stripHostProviderQuotaSnapshot,
} = await import("../src/lib/mobileAccountRegistry.ts");
const { MobileQuotasModal, useMobileMultiHostQuotas } = await import("../src/components/MobileQuotasModal.tsx");

const BASE_MS = Date.UTC(2030, 0, 1);
const HOUR_MS = 3_600_000;

function makeAccounts(activeId: "A" | "B"): RegisteredAccountView[] {
  return (["A", "B"] as const).map((id) => ({
    provider: "codex",
    id,
    label: `账号${id}`,
    accountKey: id.repeat(16),
    hostId: "dev2",
    hostName: "设备乙",
    isActive: id === activeId,
    switchable: true,
    status: "ok",
    lastSeenAt: BASE_MS,
  }));
}

function makeQuotasResult(
  activeId: "A" | "B",
  extra?: { includeClaude?: boolean },
): HostQuotasResult {
  const usedPct = activeId === "A" ? 20 : 70;
  const quotas: HostQuotasResult["quotas"] = [
    {
      provider: "openai",
      source: "codex",
      account: `账号${activeId}`,
      label: "5h",
      usedPct,
      windowMinutes: 300,
      resetAt: BASE_MS + 5 * HOUR_MS,
    },
  ];
  const accounts: HostQuotasResult["accounts"] = [
    {
      source: "codex",
      id: `codex:${activeId}`,
      provider: "openai",
      account: `账号${activeId}`,
      status: "ok",
      quotaCount: 1,
    },
  ];
  if (extra?.includeClaude) {
    quotas.push({
      provider: "claude",
      source: "claude",
      account: "Claude 主号",
      label: "5h",
      usedPct: 10,
      windowMinutes: 300,
      resetAt: BASE_MS + 5 * HOUR_MS,
    });
    accounts.push({
      source: "claude",
      id: "claude:main",
      provider: "claude",
      account: "Claude 主号",
      status: "ok",
      quotaCount: 1,
    });
  }
  return { quotas, updatedAt: BASE_MS, sources: extra?.includeClaude ? ["codex", "claude"] : ["codex"], accounts };
}

function makeDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await new Promise<void>((r) => setImmediate(() => r()));
  }
}

function HarnessShell({ visible = true }: { visible?: boolean }) {
  const state = useMobileMultiHostQuotas(true);
  return MobileQuotasModal({ visible, state, onDismiss: () => {} });
}

describe("T-16 Pure Helpers — Provider Strip, Uncovered Standby Grouping & Honest Feedback", () => {
  test("stripHostProviderQuotaSnapshot clears only switched provider while preserving unrelated providers", () => {
    const snap = makeQuotasResult("A", { includeClaude: true });
    const stripped = stripHostProviderQuotaSnapshot(snap, "codex");
    assert.ok(stripped);
    assert.equal(stripped.quotas.length, 1);
    assert.equal(stripped.quotas[0]!.source, "claude");
    assert.equal(stripped.accounts?.length, 1);
    assert.equal(stripped.accounts?.[0]?.source, "claude");
    assert.deepEqual(stripped.sources, ["claude"]);
  });

  test("collectUncoveredMobileAccountGroups surfaces standby switch groups whenever live groups omit a provider", () => {
    const uncovered = collectUncoveredMobileAccountGroups(
      [],
      makeAccounts("A"),
      [{ id: "dev2", name: "设备乙" }],
    );
    assert.equal(uncovered.length, 1);
    assert.equal(uncovered[0]!.provider, "codex");
    assert.equal(uncovered[0]!.accounts.length, 2);
    assert.equal(uncovered[0]!.accounts[0]!.id, "A");
    assert.equal(uncovered[0]!.accounts[1]!.id, "B");
  });

  test("formatMobileSwitchRefreshFeedback honestly separates ok, timeout, and generic failure", () => {
    assert.deepEqual(formatMobileSwitchRefreshFeedback({ ok: true, failedHosts: [] }), {
      tone: "ok",
      text: "已原子切换账号并刷新额度",
    });
    const timeoutMsg = formatMobileSwitchRefreshFeedback({ ok: false, failedHosts: ["dev2"], error: "RPC timeout" });
    assert.equal(timeoutMsg.tone, "error");
    assert.match(timeoutMsg.text, /已切换账号.*超时/);
    assert.doesNotMatch(timeoutMsg.text, /已原子切换账号并刷新额度/);

    const errMsg = formatMobileSwitchRefreshFeedback({ ok: false, failedHosts: ["dev2"], error: "synthetic" });
    assert.equal(errMsg.tone, "error");
    assert.match(errMsg.text, /已切换账号.*失败/);
    assert.doesNotMatch(errMsg.text, /已原子切换账号并刷新额度/);
  });
});

describe("T-16 Compiled <MobileQuotasModal /> — Honest Switch Timeout, Generation Fence & Expired-A Standby Switch", () => {
  test("switching A -> B when forceRefresh times out clears A's 80% immediately, reports honest error, and preserves unrelated Claude bars", async () => {
    host.reset();
    let active: "A" | "B" = "A";
    const calls: string[] = [];
    rpcState.handler = async (_id, method, params) => {
      calls.push(method + (params.forceRefresh ? "!" : ""));
      if (method === "accounts.list") return { accounts: makeAccounts(active) };
      if (method === "accounts.switch") {
        active = params.accountId as "A" | "B";
        return { ok: true, provider: "codex", activeAccountId: active, accounts: makeAccounts(active) };
      }
      if (method === "host.quotas") {
        if (params.forceRefresh) throw new Error("RPC request timeout");
        return makeQuotasResult(active, { includeClaude: true });
      }
      throw new Error(`unexpected ${method}`);
    };

    host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    host.flushEffects();
    await flushMicrotasks();
    const initialTree = host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    const initialText = collectText(initialTree);
    assert.ok(initialText.includes("剩 80%"), "initial Codex A 80% should display");
    assert.ok(initialText.includes("剩 90%"), "initial Claude 90% should display");

    const switchBtn = findNodes(initialTree, (n) => n.props.accessibilityLabel === "切换到 账号B")[0];
    assert.ok(switchBtn && !switchBtn.props.disabled, "switch button to 账号B must be enabled");
    (switchBtn.props.onPress as () => void)();
    await flushMicrotasks();

    const afterTree = host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    const afterText = collectText(afterTree);
    assert.equal(active, "B");
    assert.ok(calls.includes("host.quotas!"), "must trigger forced quota refresh after switch");
    assert.equal(afterText.includes("已原子切换账号并刷新额度"), false, "must NOT lie that quota refresh succeeded");
    assert.ok(afterText.includes("已切换账号，但额度刷新超时"), "must honestly report quota refresh timeout");
    assert.equal(afterText.includes("剩 80%"), false, "must NOT display stale A 80% under account B");
    assert.ok(afterText.includes("剩 90%"), "unrelated Claude 90% bar on same host must remain intact");
    assert.equal(findNodes(afterTree, (n) => n.props.accessibilityLabel === "切换到 账号A").length, 1, "account switcher must stay usable after refresh timeout");
  });

  test("monotonic generation fence discards late in-flight host.quotas and accounts.list responses from before switch", async () => {
    host.reset();
    let active: "A" | "B" = "A";
    const lateQuotas = makeDeferred<HostQuotasResult>();
    const lateList = makeDeferred<{ accounts: RegisteredAccountView[] }>();
    let quotasCount = 0;
    let listCount = 0;

    let refreshPending = false;
    rpcState.handler = async (_id, method, params) => {
      if (method === "accounts.list") {
        listCount += 1;
        if (refreshPending) return lateList.promise;
        return { accounts: makeAccounts(active) };
      }
      if (method === "host.quotas") {
        quotasCount += 1;
        if (refreshPending && active === "A") return lateQuotas.promise;
        return makeQuotasResult(active);
      }
      if (method === "accounts.switch") {
        active = params.accountId as "A" | "B";
        return { ok: true, provider: "codex", activeAccountId: active, accounts: makeAccounts(active) };
      }
      throw new Error(`unexpected ${method}`);
    };

    // Mount once -> gets A (80%) and list [A active, B standby]
    host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    host.flushEffects();
    await flushMicrotasks();
    // Second render shows A (80%) and switch button
    const tree1 = host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    assert.ok(collectText(tree1).includes("剩 80%"));

    // Start a slow refresh + list while A is still active, then immediately switch A -> B
    refreshPending = true;
    const refreshBtn = findNodes(tree1, (n) => n.tag === "PocketButton")[0]!;
    (refreshBtn.props.onPress as () => void)();
    const switchBtn = findNodes(tree1, (n) => n.props.accessibilityLabel === "切换到 账号B")[0]!;
    (switchBtn.props.onPress as () => void)();
    await flushMicrotasks();

    // Now resolve the stale pre-switch quotas (A 80%) and stale pre-switch list (A active)
    assert.ok(quotasCount >= 3 && listCount >= 2, "must have launched both stale refresh and post-switch refresh");
    lateQuotas.resolve(makeQuotasResult("A"));
    lateList.resolve({ accounts: makeAccounts("A") });
    await flushMicrotasks();

    const finalTree = host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    const finalText = collectText(finalTree);
    assert.ok(finalText.includes("剩 30%"), "must keep fresh B 30% quota");
    assert.equal(finalText.includes("剩 80%"), false, "late pre-switch A 80% must be discarded by generation fence");
    assert.equal(findNodes(finalTree, (n) => n.props.accessibilityLabel === "切换到 账号A").length, 1, "late pre-switch list must NOT revert active B back to A");
  });

  test("when active account A is expired with 0 quota bars, healthy standby B remains 1-tap switchable and recovers quotas", async () => {
    host.reset();
    let active: "A" | "B" = "A";
    rpcState.handler = async (_id, method, params) => {
      if (method === "accounts.list") return { accounts: makeAccounts(active) };
      if (method === "accounts.switch") {
        active = params.accountId as "A" | "B";
        return { ok: true, provider: "codex", activeAccountId: active, accounts: makeAccounts(active) };
      }
      if (method === "host.quotas") {
        if (active === "A") {
          return {
            quotas: [],
            updatedAt: BASE_MS,
            sources: ["codex"],
            accounts: [{ id: "A", provider: "openai", source: "codex", status: "expired", quotaCount: 0 }],
          };
        }
        return makeQuotasResult("B");
      }
      throw new Error(`unexpected ${method}`);
    };

    host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    host.flushEffects();
    await flushMicrotasks();
    const expiredTree = host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    const switchBtn = findNodes(expiredTree, (n) => n.props.accessibilityLabel === "切换到 账号B")[0];
    assert.ok(switchBtn && !switchBtn.props.disabled, "standby 账号B switch button MUST render and be enabled when A has 0 bars");

    (switchBtn.props.onPress as () => void)();
    await flushMicrotasks();
    const recoveredTree = host.render(HarnessShell as unknown as (p: Record<string, unknown>) => unknown, { visible: true });
    const recoveredText = collectText(recoveredTree);
    assert.equal(active, "B");
    assert.ok(recoveredText.includes("剩 30%"), "switching from expired A to B must load B's 30% quota");
    assert.ok(recoveredText.includes("已原子切换账号并刷新额度"));
  });
});
