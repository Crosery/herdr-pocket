/**
 * Deterministic unit, seeded PBT, and SSR regression suite for #51 Desktop Wave 2
 * additions:
 *   - A1: Two-step zero-terminal `AccountInlineLoginCard`
 *   - A2: 4-state aligned account rows, expired inline "重新登录", `accounts.rename`,
 *         `pausedAccountIds` auto-switch skip + manual allow, overflow `⋯` menu, external drift detection
 *   - A3: Calm 1-line auto-switching `ChatAgentErrorCard` + 200ms anti-flash constant
 *   - B1: Bottom-bar `ConnectionQuickPopover` viewport clamp & per-host route actions
 *   - B2: `connectionDiagnosticsModel` 3-hop health checks, sanitized export & `HostRouteDiagnosisPanel`
 *   - B3: `ConnectRelayPanel` smart paste splitting via `parseServerAddressSmartInput`
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { afterEach, describe, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as Tooltip from "@radix-ui/react-tooltip";
import ts from "typescript";
import type { Device, HostQuotaProviderGroup, RegisteredAccountView } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  ACCOUNT_SWITCH_SPINNER_DELAY_MS,
  classifyAccountRowVisualState,
  detectExternalAccountDrift,
  getPausedAccountIds,
  isAccountAutoSwitchPaused,
  pickBestBackupAccount,
  renameHostAccount,
  resetAccountPolicyStoreForTest,
  toggleAccountAutoSwitchPaused,
} from "../src/lib/accountRecoveryClient.ts";
import {
  buildHostConnectionDiagnosis,
  formatSanitizedDiagnosisText,
  parseServerAddressSmartInput,
} from "../src/lib/connectionDiagnosticsModel.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default '';", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AccountInlineLoginCard } = await import("../src/components/AccountInlineLoginCard.tsx");
const { QuotaQuickSwitchSection } = await import("../src/components/QuotaQuickSwitchSection.tsx");
const { QuotasAccountSwitcherTray } = await import("../src/components/QuotasAccountSwitcherTray.tsx");
const { ChatAgentErrorCard } = await import("../src/components/ChatAgentErrorCard.tsx");
const { ConnectionQuickPopover, computeConnectionPopoverPosition } = await import(
  "../src/components/ConnectionQuickPopover.tsx"
);
const { HostRouteDiagnosisPanel } = await import("../src/components/HostRouteDiagnosisPanel.tsx");
const { DevicesView } = await import("../src/views/DevicesView.tsx");
const { fetchHostAccounts, resetAccountRegistryStoreForTest } = await import(
  "../src/lib/accountRegistryStore.ts"
);
const { liveStore, settingsStore } = await import("../src/lib/store.ts");

function wrapToast(node: ReturnType<typeof h>) {
  return h(Tooltip.Provider, null, h(ToastProvider, null, node));
}

function makeAccount(patch: Partial<RegisteredAccountView>): RegisteredAccountView {
  return {
    id: "acc-1",
    provider: "google",
    hostId: "host-1",
    hostName: "Workstation",
    label: "主号",
    maskedEmail: "al***@example.com",
    isActive: false,
    switchable: true,
    slotAvailable: true,
    status: "ok",
    primaryRemainPct: 85,
    lastProbedAt: 1_760_000_000_000,
    ...patch,
  };
}

function makeHost(patch: Partial<Device> = {}): Device {
  return {
    id: "host-1",
    name: "Workstation",
    kind: "host",
    online: true,
    platform: "darwin",
    version: "0.3.46",
    lastSeenAt: 1_760_000_000_000,
    sources: ["hc", "uniflo"],
    ...patch,
  };
}

afterEach(() => {
  resetAccountRegistryStoreForTest();
  resetAccountPolicyStoreForTest();
  liveStore.set({
    link: "online",
    rttMs: 42,
    devices: {},
    agents: {},
    direct: {},
    directMeta: {},
    hostProbeRttMs: {},
    spaces: {},
  });
  settingsStore.set({ server: "https://pocket.example.com", deviceId: "viewer-1" });
});

describe("A1-A3: Account inline login, 4-state alignment, rename/pause/relogin & calm auto-switching card", () => {
  test("classifyAccountRowVisualState maps all 4 states cleanly and pausedAccountIds skips auto-switch only", async () => {
    const now = 1_760_000_000_000;
    const active = makeAccount({ id: "a-active", isActive: true, primaryRemainPct: 10 });
    const expired = makeAccount({ id: "a-exp", status: "expired", primaryRemainPct: 100 });
    const cooling = makeAccount({ id: "a-cool", primaryRemainPct: 0, primaryResetAt: now + 1_800_000 });
    const standbyHigh = makeAccount({ id: "a-hi", primaryRemainPct: 95 });
    const standbyMid = makeAccount({ id: "a-mid", primaryRemainPct: 60 });

    assert.equal(classifyAccountRowVisualState(active, now), "active");
    assert.equal(classifyAccountRowVisualState(expired, now), "expired");
    assert.equal(classifyAccountRowVisualState(cooling, now), "cooldown");
    assert.equal(classifyAccountRowVisualState(standbyHigh, now), "standby");
    assert.equal(ACCOUNT_SWITCH_SPINNER_DELAY_MS, 200);

    // Auto-switch skips paused high-quota account and picks standbyMid; manual switch still picks standbyHigh!
    const all = [active, expired, cooling, standbyHigh, standbyMid];
    const autoPick = pickBestBackupAccount(all, {
      provider: "google",
      hostId: "host-1",
      nowMs: now,
      pausedAccountIds: ["a-hi"],
      isAutoSwitch: true,
    });
    assert.equal(autoPick.best?.id, "a-mid");

    const manualPick = pickBestBackupAccount(all, {
      provider: "google",
      hostId: "host-1",
      nowMs: now,
      pausedAccountIds: ["a-hi"],
      isAutoSwitch: false,
    });
    assert.equal(manualPick.best?.id, "a-hi");

    // External drift detection
    const prev = new Map([["host-1:google", "a-active"]]);
    assert.deepEqual(
      detectExternalAccountDrift(prev, [makeAccount({ id: "a-new", isActive: true })]),
      ["google"],
    );
    assert.deepEqual(detectExternalAccountDrift(prev, [active]), []);

    // RPC calls: accounts.rename + pausedAccountIds via accounts.policy.set
    const calls: Array<{ method: string; params: unknown }> = [];
    const mockRpc = async (_hostId: string, method: string, params: unknown) => {
      calls.push({ method, params });
      if (method === "accounts.rename") {
        return { ok: true, account: makeAccount({ id: "a-hi", label: "工作号" }), accounts: [] };
      }
      if (method === "accounts.policy.set") {
        return {
          policy: {
            enabled: true,
            minRemainPct: 15,
            cooldownMs: 120_000,
            autoContinue: true,
            pausedAccountIds: (params as { pausedAccountIds?: Record<string, string[]> }).pausedAccountIds,
            updatedAt: now,
          },
        };
      }
      return {};
    };

    const renamed = await renameHostAccount(
      { id: "host-1", name: "Workstation" },
      "google",
      "a-hi",
      "工作号",
      { rpcCallImpl: mockRpc, fetchHostAccountsImpl: async () => ({ accounts: [], updatedAt: now, loading: false }) },
    );
    assert.equal(renamed.ok, true);

    const pausedEntry = await toggleAccountAutoSwitchPaused("host-1", "google", "a-hi", true, { rpcCallImpl: mockRpc });
    assert.equal(isAccountAutoSwitchPaused(pausedEntry.policy, "google", "a-hi"), true);
    assert.deepEqual(getPausedAccountIds(pausedEntry.policy, "google"), ["a-hi"]);
    assert.deepEqual(calls.map((c) => c.method), ["accounts.rename", "accounts.policy.set"]);
  });

  test("SSR renders AccountInlineLoginCard, expired inline 重新登录, ⋯ menu, and calm auto-switching ChatAgentErrorCard", async () => {
    const now = 1_760_000_000_000;
    const host = { id: "host-1", name: "Workstation" };
    const accounts: RegisteredAccountView[] = [
      makeAccount({ id: "a-act", isActive: true, primaryRemainPct: 40, maskedEmail: "cur***@example.com" }),
      makeAccount({ id: "a-exp", status: "expired", primaryRemainPct: 0, maskedEmail: "exp***@example.com" }),
      makeAccount({ id: "a-std", primaryRemainPct: 90, maskedEmail: "hi***@example.com" }),
    ];
    await fetchHostAccounts(host, {
      forceRefresh: true,
      rpcCallImpl: (async () => ({ accounts, updatedAt: now })) as never,
    });

    const loginCardHtml = renderToStaticMarkup(
      wrapToast(h(AccountInlineLoginCard, { host, provider: "google", onCancel: () => {} })),
    );
    assert.match(loginCardHtml, /data-testid="managed-login-inline-panel"/);
    assert.match(loginCardHtml, /开始登录/);
    assert.match(loginCardHtml, /别名（可选/);

    const group: HostQuotaProviderGroup = {
      id: "google",
      providerKey: "google",
      source: "agy",
      brandProvider: "google",
      title: "Antigravity",
      shortLabel: "AGY",
      hostId: "host-1",
      hostIds: ["host-1"],
      hostNames: ["Workstation"],
      bars: [],
      minRemainPct: 40,
      tone: "warn",
      alertSeverity: null,
    };
    const quickHtml = renderToStaticMarkup(
      wrapToast(h(QuotaQuickSwitchSection, { group, hosts: [host], selectedHostId: "all", countdownNowMs: now })),
    );
    assert.match(quickHtml, /data-row-state="active"/);
    assert.match(quickHtml, /data-row-state="expired"/);
    assert.match(quickHtml, /data-testid="quota-quick-relogin-btn"/);
    assert.match(quickHtml, /重新登录/);
    assert.match(quickHtml, /qqs-action-slot/);

    const trayHtml = renderToStaticMarkup(
      wrapToast(
        h(QuotasAccountSwitcherTray, {
        managedProvider: "google",
        providerAccounts: accounts,
        hostById: new Map([[host.id, host]]),
        usageHosts: [host],
        showHostBadge: false,
        countdownNowMs: now,
        accountBusyKey: null,
        pendingRemove: null,
        pausedAccountIds: ["a-std"],
        onSwitchAccount: () => {},
        onRecoverAccount: () => {},
        onReloginAccount: () => {},
        onRenameAccount: () => {},
        onTogglePauseAutoSwitch: () => {},
        onRequestRemove: () => {},
        onConfirmRemove: () => {},
        onCancelRemove: () => {},
      }),
      ),
    );
    assert.match(trayHtml, /data-testid="quotas-relogin-account-btn"/);
    assert.match(trayHtml, /data-testid="quotas-paused-auto-badge"/);
    assert.match(trayHtml, /已暂停自动切换/);
    assert.match(trayHtml, /data-testid="quotas-account-more-btn"/);
    assert.match(trayHtml, /sf-quota-action-placeholder/);

    const calmAutoCardHtml = renderToStaticMarkup(
      h(ChatAgentErrorCard, {
        statusNote: "Google AI Ultra 额度已耗尽",
        onRetry: () => {},
        onOpenTerminal: () => {},
        onOpenQuotas: () => {},
        autoSwitching: true,
      }),
    );
    assert.match(calmAutoCardHtml, /data-auto-switching="true"/);
    assert.match(calmAutoCardHtml, /额度已用尽 · 正在切换高额账号…/);
    assert.equal(calmAutoCardHtml.includes("切终端"), false, "calm auto-switching strip must stay compact");

    for (const html of [loginCardHtml, quickHtml, trayHtml, calmAutoCardHtml]) {
      assert.equal(EMOJI_RE.test(html), false, "zero emojis allowed");
    }
  });
});

describe("B1-B3: Connection quick popover, 3-hop route diagnosis & smart invite paste", () => {
  test("buildHostConnectionDiagnosis computes in_use vs standby routes, 3 hops, and secret-free export", () => {
    const directHost = makeHost({ id: "h-lan", name: "Mac Studio" });
    const directDiag = buildHostConnectionDiagnosis({
      device: directHost,
      relayLink: "online",
      relayRttMs: 42,
      directAddr: "127.0.0.1",
      directMeta: { linkKind: "local", rttMs: 3 },
    });
    assert.equal(directDiag.via, "direct");
    assert.equal(directDiag.activeRouteLabel, "本地直连");
    assert.equal(directDiag.canTryDirect, false);
    assert.equal(directDiag.routes.find((r) => r.kind === "local_lan")?.state, "in_use");
    assert.equal(directDiag.routes.find((r) => r.kind === "relay")?.state, "standby");
    assert.deepEqual(directDiag.hops.map((hop) => hop.status), ["ok", "ok", "ok"]);

    const relayHost = makeHost({ id: "h-rel", name: "Linux Box" });
    const relayDiag = buildHostConnectionDiagnosis({
      device: relayHost,
      relayLink: "online",
      relayRttMs: 65,
      directMeta: { lastError: "WebRTC DataChannel timeout" },
      hostProbeRttMs: 65,
    });
    assert.equal(relayDiag.via, "relay");
    assert.equal(relayDiag.canTryDirect, true);
    assert.equal(relayDiag.routes.find((r) => r.kind === "relay")?.state, "in_use");
    assert.equal(relayDiag.hops[2]?.status, "fail");
    assert.match(relayDiag.hops[2]?.detail ?? "", /WebRTC P2P/);

    const offlineDiag = buildHostConnectionDiagnosis({
      device: makeHost({ id: "h-off", name: "Home PC", online: false }),
      relayLink: "online",
      relayRttMs: 50,
    });
    assert.equal(offlineDiag.via, "offline");
    assert.equal(offlineDiag.reachable, false);
    assert.ok(offlineDiag.offlineReason);

    const exported = formatSanitizedDiagnosisText(relayDiag, "https://pocket.example.com?token=secret123");
    assert.match(exported, /\[连接诊断\] 设备: Linux Box/);
    assert.match(exported, /可用链路:/);
    assert.match(exported, /3 跳健康检查:/);
    assert.equal(exported.includes("secret123"), false, "sanitized export must strip query/token params");
  });

  test("PBT: computeConnectionPopoverPosition keeps popover strictly inside viewport across 60 viewports", () => {
    assertProperty(
      makeGen((rng) => ({
        value: {
          vw: rng.int(390, 1920),
          vh: rng.int(540, 1200),
          anchorRight: rng.int(120, 1900),
          anchorTop: rng.int(400, 1160),
        },
        children: () => [],
      })),
      ({ vw, vh, anchorRight, anchorTop }) => {
        const clampedRight = Math.min(vw, anchorRight);
        const clampedTop = Math.min(vh - 28, anchorTop);
        const pos = computeConnectionPopoverPosition(
          { left: Math.max(0, clampedRight - 140), right: clampedRight, top: clampedTop },
          vw,
          vh,
        );
        assert.ok(pos.left >= 12, `left out of bounds: ${JSON.stringify(pos)}`);
        assert.ok(pos.left + pos.width <= vw - 12 + 1, `right out of bounds: ${JSON.stringify(pos)} vw=${vw}`);
        assert.ok(pos.bottom >= 36);
        assert.ok(pos.maxHeight >= 180);
      },
      { name: "connection-popover-viewport-clamp", runs: 60, seed: 20261232 },
    );
  });

  test("SSR renders ConnectionQuickPopover, HostRouteDiagnosisPanel, DevicesView toggle & smart invite paste", () => {
    const hDirect = makeHost({ id: "h-1", name: "Mac Studio" });
    const hRelay = makeHost({ id: "h-2", name: "Office Linux" });
    liveStore.set({
      link: "online",
      rttMs: 38,
      devices: { [hDirect.id]: hDirect, [hRelay.id]: hRelay },
      direct: { [hDirect.id]: "127.0.0.1" },
      directMeta: { [hDirect.id]: { linkKind: "local", rttMs: 3 } },
      hostProbeRttMs: { [hRelay.id]: 64 },
    });

    const popHtml = renderToStaticMarkup(
      wrapToast(h(ConnectionQuickPopover, { open: true, anchorEl: null, onClose: () => {} })),
    );
    assert.match(popHtml, /data-testid="connection-quick-popover"/);
    assert.match(popHtml, /38ms · 流畅/);
    assert.match(popHtml, /Mac Studio/);
    assert.match(popHtml, /本地直连 3ms/);
    assert.match(popHtml, /Office Linux/);
    assert.match(popHtml, /data-testid="cqp-try-direct-btn"/);
    assert.match(popHtml, /添加电脑/);
    assert.match(popHtml, /连接设置/);

    const diag = buildHostConnectionDiagnosis({
      device: hRelay,
      relayLink: "online",
      relayRttMs: 38,
      hostProbeRttMs: 64,
    });
    const diagHtml = renderToStaticMarkup(wrapToast(h(HostRouteDiagnosisPanel, { diagnosis: diag })));
    assert.match(diagHtml, /data-testid="host-route-diagnosis-panel"/);
    assert.match(diagHtml, /使用中/);
    assert.match(diagHtml, /中继服务器/);
    assert.match(diagHtml, /目标电脑在线/);
    assert.match(diagHtml, /端到端直连/);
    assert.match(diagHtml, /立即测速/);
    assert.match(diagHtml, /重试直连/);
    assert.match(diagHtml, /复制诊断信息/);

    const devicesHtml = renderToStaticMarkup(
      wrapToast(h(DevicesView, { onShowHostAgents: () => {} })),
    );
    assert.match(devicesHtml, /data-testid="device-route-diagnosis-toggle"/);
    assert.match(devicesHtml, /链路与诊断/);

    // B3: Smart server input parsing
    const fromUrl = parseServerAddressSmartInput("https://pocket.example.com/p/MEOW-4821");
    assert.deepEqual(fromUrl, { server: "https://pocket.example.com", code: "MEOW-4821" });
    const fromPairText = parseServerAddressSmartInput("https://pocket.example.com MEOW-9912");
    assert.deepEqual(fromPairText, { server: "https://pocket.example.com", code: "MEOW-9912" });
    assert.equal(parseServerAddressSmartInput("https://pocket.example.com"), null);

    for (const html of [popHtml, diagHtml, devicesHtml]) {
      assert.equal(EMOJI_RE.test(html), false, "zero emojis allowed");
      assert.doesNotMatch(html, /<select\b|<input[^>]*type="checkbox"/i);
    }
  });
});
