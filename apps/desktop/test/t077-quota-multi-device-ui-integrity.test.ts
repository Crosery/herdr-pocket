/**
 * T-16 Desktop Multi-Device Quota UI Integrity regression suite.
 *
 * Verifies:
 * 1. Explicit per-host capture targets on merged multi-host cards (zero sample-recency drift).
 * 2. Strict `hostIds[]` attribution + duplicate-name short-ID disambiguation (`bothNamed`, `missingBarsNamed`, `threeNamed`).
 * 3. Axis-separated status/switchability/retry/sub-percent/post-reset presentation (zero false switch promises).
 * 4. Cross-platform remaining-direction bar fill parity (`single`) and weekly exhaustion cap annotation (`weekly`).
 * 5. Compiled `<QuotasPane />` primary + folded ledger React key uniqueness & cross-account alert ack forwarding (`usage-wire`).
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/t077-quota-multi-device-ui-integrity.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import * as protocol from "@herdr-pocket/protocol";
import type { HostQuotaGroupBar, HostSubscriptionAccount, QuotaAlertItem, RegisteredAccountView } from "@herdr-pocket/protocol";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const REACT_HOST_KEY = "__t077QuotaUiReactHost";
const host = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[REACT_HOST_KEY] = host;

installDesktopTsxHooks({
  namespace: "t077-quota-ui",
  resolveOverride(specifier) {
    if (specifier === "../lib/relay" || specifier === "../../lib/relay" || specifier.endsWith("/lib/relay") || specifier.endsWith("/lib/relay.ts")) {
      return { url: "virtual-t077-quota-ui:relay", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualDesktopReactSource(REACT_HOST_KEY),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    relay: `
      export async function rpcCall() { return { quotas: [], accounts: [], updatedAt: Date.now(), sources: [] }; }
      export function subscribeRpc() { return () => {}; }
      export function getSocketState() { return "open"; }
    `,
  },
});

const React = (await import("react")).default as unknown as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const {
  clearHostQuotasStoreForTest,
  reconcileActiveQuotaAlerts,
  setHostQuotasSnapshot,
} = await import("../src/lib/hostQuotasStore.ts");
const { liveStore } = await import("../src/lib/store.ts");
const {
  collectOrphanRegisteredProviderGroups,
  filterProviderAccountsForGroup,
  formatDisambiguatedHostName,
  resolveBlockingLongerWindowCap,
  resolveGroupCaptureTargets,
  resolveGroupDisplayHostChips,
  resolveGroupHostIds,
  resolveLiveBarResetCountdown,
  resolveOrphanGroupStatusBadge,
  resolveRegisteredAccountDisplayState,
} = await import("../src/lib/quotaPresentationHelpers.ts");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { QuotasPane } = await import("../src/views/settings/QuotasPane.tsx");

const NOW_MS = Date.UTC(2030, 0, 1, 12, 0, 0);
const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

function makeAccount(overrides: Partial<RegisteredAccountView> & { id: string; hostId: string; hostName: string }): RegisteredAccountView {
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

afterEach(() => {
  host.reset();
});

describe("1. Multi-host merged card capture target stability (zero sample-recency drift)", () => {
  const hostA = { id: "host-a", name: "工作站A" };
  const hostB = { id: "host-b", name: "工作站B" };
  const hosts = [hostA, hostB];
  const hostById = new Map(hosts.map((h) => [h.id, h] as const));

  test("registerA vs registerB produce identical explicit per-host capture targets and chip order", () => {
    const groupWhenAWins = {
      hostId: "host-a",
      hostIds: ["host-a", "host-b"],
      hostName: "工作站A",
      hostNames: ["工作站A", "工作站B"],
    };
    const groupWhenBWins = {
      hostId: "host-b",
      hostIds: ["host-b", "host-a"],
      hostName: "工作站B",
      hostNames: ["工作站B", "工作站A"],
    };

    const targetsA = resolveGroupCaptureTargets(groupWhenAWins, hostById, hosts, hosts);
    const targetsB = resolveGroupCaptureTargets(groupWhenBWins, hostById, hosts, hosts);
    assert.deepEqual(
      targetsA.map((t) => `${t.host.id}:${t.label}`),
      ["host-a:工作站A", "host-b:工作站B"],
    );
    assert.deepEqual(targetsA, targetsB);

    const chipsA = resolveGroupDisplayHostChips(groupWhenAWins, hostById, hosts);
    const chipsB = resolveGroupDisplayHostChips(groupWhenBWins, hostById, hosts);
    assert.deepEqual(chipsA, chipsB);
  });

  test("legacy snapshot without hostIds[] still resolves unique host names deterministically", () => {
    const legacyGroup = {
      hostId: "host-b",
      hostName: "工作站B",
      hostNames: ["工作站B", "工作站A"],
    };
    assert.deepEqual(resolveGroupHostIds(legacyGroup, hosts), ["host-a", "host-b"]);
  });
});

describe("2. Strict hostIds[] ownership & duplicate host-name disambiguation", () => {
  test("bothNamed & missingBarsNamed preserve both same-named hosts with disambiguated short IDs", () => {
    const hosts = [
      { id: "A", name: "主力机" },
      { id: "B", name: "主力机" },
    ];
    assert.equal(formatDisambiguatedHostName("A", "主力机", hosts), "主力机 (#A)");
    assert.equal(formatDisambiguatedHostName("B", "主力机", hosts), "主力机 (#B)");

    const acctA = makeAccount({ id: "slot-A", hostId: "A", hostName: "主力机" });
    const acctB = makeAccount({ id: "slot-B", hostId: "B", hostName: "主力机" });

    const mergedGroup = {
      providerKey: "openai",
      source: "codex",
      hostId: "B",
      hostIds: ["A", "B"],
      hostName: "主力机",
      hostNames: ["主力机"],
    };
    const matched = filterProviderAccountsForGroup([acctA, acctB], mergedGroup, "all", hosts);
    assert.deepEqual(matched.map((a) => `${a.hostId}:${a.id}:${a.hostName}`), [
      "A:slot-A:主力机 (#A)",
      "B:slot-B:主力机 (#B)",
    ]);
    assert.equal(collectOrphanRegisteredProviderGroups([acctA, acctB], [mergedGroup], "all", hosts).length, 0);

    const onlyAGroup = {
      providerKey: "openai",
      source: "codex",
      hostId: "A",
      hostIds: ["A"],
      hostName: "主力机",
      hostNames: ["主力机"],
    };
    const liveAccounts = filterProviderAccountsForGroup([acctA, acctB], onlyAGroup, "all", hosts);
    assert.deepEqual(liveAccounts.map((a) => a.id), ["slot-A"]);
    const orphans = collectOrphanRegisteredProviderGroups([acctA, acctB], [onlyAGroup], "all", hosts);
    assert.equal(orphans.length, 1);
    assert.equal(orphans[0]!.hostId, "B");
    assert.equal(orphans[0]!.hostName, "主力机 (#B)");
    assert.deepEqual(orphans[0]!.accounts.map((a) => a.id), ["slot-B"]);
  });

  test("threeNamed never duplicates same-named host C into A+B card", () => {
    const hosts = [
      { id: "A", name: "主机A" },
      { id: "B", name: "主机B" },
      { id: "C", name: "主机B" },
    ];
    const accounts = [
      makeAccount({ id: "slot-A", hostId: "A", hostName: "主机A" }),
      makeAccount({ id: "slot-B", hostId: "B", hostName: "主机B" }),
      makeAccount({ id: "slot-C", hostId: "C", hostName: "主机B" }),
    ];
    const groupAB = { hostId: "B", hostIds: ["A", "B"], hostName: "主机B", hostNames: ["主机A", "主机B"] };
    const groupC = { hostId: "C", hostIds: ["C"], hostName: "主机B", hostNames: ["主机B"] };

    assert.deepEqual(
      filterProviderAccountsForGroup(accounts, groupAB, "all", hosts).map((a) => `${a.hostId}:${a.id}`),
      ["A:slot-A", "B:slot-B"],
    );
    assert.deepEqual(
      filterProviderAccountsForGroup(accounts, groupC, "all", hosts).map((a) => `${a.hostId}:${a.id}`),
      ["C:slot-C"],
    );
  });
});

describe("3. Axis-separated switchability, 429 retry, signed-out, sub-percent & post-reset copy", () => {
  test("orphan status badges & account notes never falsely promise switching for postMissing, noSlot, activeOnly or signedOut", () => {
    const noSlotAcct = makeAccount({ id: "s1", hostId: "A", hostName: "主机A", switchable: false });
    const postMissingAcct = makeAccount({
      id: "s2",
      hostId: "A",
      hostName: "主机A",
      switchable: false,
      status: "ok",
      statusNote: "已过重置时间，可切换使用",
    });
    const activeOnlyAcct = makeAccount({ id: "s3", hostId: "A", hostName: "主机A", isActive: true, switchable: true });
    const signedOutAcct = makeAccount({
      id: "s4",
      hostId: "A",
      hostName: "主机A",
      switchable: false,
      status: "signed_out",
      primaryRemainPct: 80,
    });
    const switchableStandby = makeAccount({ id: "s5", hostId: "A", hostName: "主机A", isActive: false, switchable: true });

    for (const accts of [[noSlotAcct], [postMissingAcct], [activeOnlyAcct], [signedOutAcct]]) {
      const badge = resolveOrphanGroupStatusBadge(accts);
      assert.doesNotMatch(badge.label, /可切换|可直接切换/);
    }
    assert.equal(resolveOrphanGroupStatusBadge([activeOnlyAcct]).label, "仅当前账号 · 暂无备用");
    assert.equal(resolveOrphanGroupStatusBadge([noSlotAcct]).label, "无可用备用槽位");
    assert.equal(resolveOrphanGroupStatusBadge([signedOutAcct]).label, "备用已退出登录");
    assert.equal(resolveOrphanGroupStatusBadge([switchableStandby]).label, "待探测 · 1 个可用备用");

    const orphans = collectOrphanRegisteredProviderGroups([postMissingAcct], [], "all", [{ id: "A", name: "主机A" }]);
    assert.equal(orphans.length, 1);
    assert.doesNotMatch(orphans[0]!.accounts[0]!.statusNote ?? "", /可切换|可直接切换/);
    assert.match(orphans[0]!.accounts[0]!.statusNote ?? "", /缺少切换槽位/);

    const dispPostMissing = resolveRegisteredAccountDisplayState(
      { ...postMissingAcct, slotAvailable: false, resetElapsed: true },
      NOW_MS,
    );
    assert.doesNotMatch(dispPostMissing.badgeLabel, /可切换/);
    assert.match(dispPostMissing.badgeLabel, /已过重置/);
  });

  test("429 retry uses retry countdown (not reset), signed_out hides cached 80%, and sub-percent 0.4% never rounds to 0%", () => {
    const limited = resolveRegisteredAccountDisplayState(
      {
        status: "ok",
        statusNote: "额度接口限流中，已暂停待命探测",
        primaryRemainPct: 80,
        retryAfterUntilMs: NOW_MS + 5 * MIN_MS,
        primaryResetAt: NOW_MS + 2 * HOUR_MS,
      },
      NOW_MS,
    );
    assert.match(limited.badgeLabel, /限流/);
    assert.doesNotMatch(limited.badgeLabel, /80%/);
    assert.match(limited.resetCountdownLabel, /后重试/);
    assert.doesNotMatch(limited.resetCountdownLabel, /后重置/);

    const signedOut = resolveRegisteredAccountDisplayState(
      { status: "signed_out", primaryRemainPct: 80, primaryResetAt: NOW_MS + HOUR_MS },
      NOW_MS,
    );
    assert.equal(signedOut.badgeLabel, "已退出登录");
    assert.equal(signedOut.resetCountdownLabel, "");

    const subPct = resolveRegisteredAccountDisplayState({ status: "ok", primaryRemainPct: 0.4 }, NOW_MS);
    assert.equal(subPct.badgeLabel, "剩 0.4%");
    const tinyPct = resolveRegisteredAccountDisplayState({ status: "ok", primaryRemainPct: 0.04 }, NOW_MS);
    assert.equal(tinyPct.badgeLabel, "剩 <0.1%");

    assert.equal(resolveLiveBarResetCountdown({ resetAt: NOW_MS - HOUR_MS, resetText: "即将重置" }, NOW_MS), "已重置 · 点击刷新");
    assert.equal(resolveLiveBarResetCountdown({ resetAt: NOW_MS - 10_000, resetText: "即将重置" }, NOW_MS), "即将重置");
    assert.equal(resolveLiveBarResetCountdown({ resetAt: NOW_MS + 20_000, resetText: "即将重置" }, NOW_MS), "1m 后重置");
  });
});

describe("4. Weekly exhaustion effective cap annotation", () => {
  test("exhausted 7d weekly window annotates 5h bar via both sibling detection and protocol constrained fields", () => {
    const bar5h = makeBar({
      label: "5h",
      windowShort: "5h",
      remainPct: 90,
      windowMinutes: 5 * 60,
      resetAt: NOW_MS + HOUR_MS,
      pace: { status: "relaxed", elapsedPct: 80, usedPct: 10, paceDeltaPct: -70, label: "节奏充裕" },
    });
    const bar7d = makeBar({
      label: "7d",
      windowShort: "7d",
      remainPct: 0,
      windowMinutes: 7 * 24 * 60,
      resetAt: NOW_MS + 3 * DAY_MS,
      resetText: "3d",
      alertSeverity: "exhausted",
    });

    const siblingCap = resolveBlockingLongerWindowCap(bar5h, [bar5h, bar7d], NOW_MS);
    assert.ok(siblingCap);
    assert.equal(siblingCap.badgeLabel, "受周额度限制");
    assert.match(siblingCap.notice, /受 7d 耗尽限制/);
    assert.match(siblingCap.notice, /3d 后重置/);

    const protocolCap = resolveBlockingLongerWindowCap(
      { ...bar5h, effectiveRemainPct: 0, constrainedByLabel: "周额度", constrainedUntilAt: NOW_MS + 3 * DAY_MS },
      [bar5h],
      NOW_MS,
    );
    assert.ok(protocolCap);
    assert.match(protocolCap.notice, /受 周额度 耗尽限制/);
    assert.match(protocolCap.notice, /3d 后重置/);

    const healthy7d = { ...bar7d, remainPct: 40, usedPct: 60 };
    assert.equal(resolveBlockingLongerWindowCap(bar5h, [bar5h, healthy7d], NOW_MS), null);
  });
});

describe("5. Compiled <QuotasPane /> React ledger JSX key uniqueness & cross-account alert ack forwarding (usage-wire)", () => {
  test("rendered QuotasPane primary & folded ledger rows emit unique React keys for same-masked cross-host and single-host accounts", () => {
    const prevLive = liveStore.get();
    try {
      clearHostQuotasStoreForTest();
      liveStore.set({
        ...prevLive,
        devices: {
          A: { id: "A", name: "工作站A", kind: "host", online: true } as never,
          B: { id: "B", name: "工作站B", kind: "host", online: true } as never,
        },
      });

      const baseHostAcc = (overrides: Partial<HostSubscriptionAccount>): HostSubscriptionAccount => ({
        id: "codex:me***@pocket.example.com",
        provider: "openai",
        source: "codex",
        account: "me***@pocket.example.com",
        status: "ok",
        quotaCount: 1,
        ...overrides,
      });

      const hostAPrimary: HostSubscriptionAccount[] = [
        baseHostAcc({ accountKey: "acct:1111", workspaceKey: "ws:aaaa" }),
        baseHostAcc({ accountKey: "acct:3333", workspaceKey: "ws:bbbb" }),
        baseHostAcc({ accountKey: "acct:1111", workspaceKey: "ws:cccc" }),
      ];
      const hostBPrimary: HostSubscriptionAccount[] = [
        baseHostAcc({ accountKey: "acct:2222", workspaceKey: "ws:aaaa" }),
      ];
      const hostAFolded: HostSubscriptionAccount[] = hostAPrimary.map((a, idx) => ({
        ...a,
        accountKey: `acct:exp-a-${idx}`,
        status: "expired",
        quotaCount: 0,
        switchable: false,
      }));
      const hostBFolded: HostSubscriptionAccount[] = hostBPrimary.map((a, idx) => ({
        ...a,
        accountKey: `acct:exp-b-${idx}`,
        status: "expired",
        quotaCount: 0,
        switchable: false,
      }));

      setHostQuotasSnapshot("A", {
        quotas: [
          {
            provider: "openai",
            source: "codex",
            account: "me***@pocket.example.com",
            accountKey: "acct:1111",
            workspaceKey: "ws:aaaa",
            label: "5h",
            usedPct: 75,
            windowMinutes: 300,
            resetAt: Date.now() - HOUR_MS,
          },
          {
            provider: "openai",
            source: "codex",
            account: "me***@pocket.example.com",
            accountKey: "acct:1111",
            workspaceKey: "ws:aaaa",
            label: "7d",
            usedPct: 100,
            windowMinutes: 7 * 24 * 60,
            resetAt: Date.now() + 3 * DAY_MS,
          },
        ],
        accounts: [...hostAPrimary, ...hostAFolded],
        updatedAt: Date.now(),
        sources: ["codex"],
      });
      setHostQuotasSnapshot("B", {
        quotas: [],
        accounts: [...hostBPrimary, ...hostBFolded],
        updatedAt: Date.now(),
        sources: ["codex"],
      });

      const renderPane = () => {
        function Wrapper() {
          return React.createElement(ToastProvider, null, React.createElement(QuotasPane, null));
        }
        return host.render(Wrapper as (p: Record<string, unknown>) => unknown);
      };

      const treeClosed = renderPane();
      const closedText = collectText(treeClosed);
      assert.match(closedText, /受 7d 耗尽限制/);
      assert.match(closedText, /3d 后重置/);

      const primaryRows = findNodes(treeClosed, (n) => n.props?.["data-testid"] === "quotas-account-row");
      assert.equal(primaryRows.length, 4);
      const primaryKeys = primaryRows.map((n) => String(n.key));
      assert.equal(new Set(primaryKeys).size, 4, "primary desktop ledger JSX keys must be 100% unique");

      const foldedToggle = findNodes(treeClosed, (n) => n.props?.["data-testid"] === "quotas-folded-accounts-toggle")[0];
      assert.ok(foldedToggle, "expected folded accounts drawer toggle");
      (foldedToggle.props.onClick as () => void)();

      const treeOpen = renderPane();
      const foldedRows = findNodes(treeOpen, (n) => n.props?.["data-testid"] === "quotas-folded-account-row");
      assert.equal(foldedRows.length, 4);
      const foldedKeys = foldedRows.map((n) => String(n.key));
      assert.equal(new Set(foldedKeys).size, 4, "folded desktop ledger JSX keys must be 100% unique");
      assert.equal(new Set([...primaryKeys, ...foldedKeys]).size, 8, "all primary + folded desktop ledger JSX keys must be unique");
    } finally {
      clearHostQuotasStoreForTest();
      liveStore.set(prevLive);
    }
  });

  test("reconcileActiveQuotaAlerts forwards full QuotaAlertItem identity fields without stripping", () => {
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
    const alertB: QuotaAlertItem = {
      ...alertA,
      alertKey: "openai|acct:bbb|5h|1",
      accountKey: "acct:bbb",
      hostId: "B",
    };
    assert.equal(reconcileActiveQuotaAlerts([alertA, alertB], undefined, true).length, 2);
    assert.equal(reconcileActiveQuotaAlerts([alertA, alertB], undefined, false).length, 0);
    const ackA = protocol.acknowledgeQuotaAlertMap(undefined, [alertA]).next;
    assert.deepEqual(
      reconcileActiveQuotaAlerts([alertA, alertB], ackA, true),
      protocol.filterEligibleQuotaAlerts([alertA, alertB], ackA),
    );
  });
});
