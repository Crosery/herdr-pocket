import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Agent, SyncedUiStatePatchV1, SyncedUiStateV1 } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

import {
  acknowledgeQuotaAlerts,
  acknowledgeVisibleQuotaAlerts,
  clearHostQuotasStoreForTest,
  quotaAlertCenterStore,
  setHostQuotasSnapshot,
} from "../src/lib/hostQuotasStore.ts";
import {
  applyRemoteUiState,
  clearSyncedUiStateForTest,
  flushPendingUiStatePatch,
  recordLocalAgentViewMode,
  resolveSyncedAgentPaneMode,
  setUiStateSyncTransport,
  syncedUiStateStore,
} from "../src/lib/uiStateSync.ts";
import { liveStore } from "../src/lib/store.ts";
import {
  applyRemoteFocusPositionToShell,
  applySyncedAgentViewModes,
  openAgentTab,
  setPaneAgentMode,
  setWorkbenchMode,
  shellStore,
  tabLeaves,
} from "../src/shell/shellStore.ts";

const { QuotaAlertDock, buildCoalescedQuotaAlertSummary } = await import(
  "../src/components/QuotaAlertDock.tsx"
);

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key.split(":")[1] ?? "t1",
    harness: "claude-code",
    status: "idle",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

afterEach(() => {
  setUiStateSyncTransport(null);
  clearHostQuotasStoreForTest();
  clearSyncedUiStateForTest();
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    workbenchMode: "work",
    settings: null,
  });
});

describe("Desktop Cross-Device ChatUI/Terminal & Last Focus Sync", () => {
  test("switching view mode syncs via debounced PATCH, remote ui_state updates open tabs without echo loop, and plain shells never overwrite defaultAgentViewMode", async () => {
    const sentPatches: SyncedUiStatePatchV1[] = [];
    let serverState: SyncedUiStateV1 = { version: 1, rev: 0, updatedAt: 0 };

    setUiStateSyncTransport({
      isMockServer: () => false,
      getAuth: () => ({ server: "https://pocket.example.com", token: "tok-a", deviceId: "pc-a" }),
      fetchUiState: async () => serverState,
      patchUiState: async (_s, _t, patch) => {
        sentPatches.push(patch);
        serverState = {
          version: 1,
          rev: serverState.rev + 1,
          defaultAgentViewMode: patch.defaultAgentViewMode ?? serverState.defaultAgentViewMode,
          agentViewModes: {
            ...(serverState.agentViewModes ?? {}),
            ...(patch.agentViewModes as Record<string, "chat" | "terminal"> | undefined),
          },
          updatedAt: Date.now(),
        };
        return serverState;
      },
    });

    const claudeAgent = makeAgent({ key: "host-1/hc:t1", deviceId: "host-1", where: "repo / main" });
    const shellAgent = makeAgent({
      key: "host-1/hc:sh1",
      deviceId: "host-1",
      harness: "zsh",
      isShell: true,
      where: "repo / sh",
    });
    liveStore.set({
      hasSnapshot: true,
      agents: { "host-1": [claudeAgent, shellAgent] },
      spaces: { "host-1": [{ id: "sp-1", name: "repo", tabs: 2, terminals: 2 }] },
    });

    openAgentTab(claudeAgent.key, "term");
    const tab = shellStore.get().tabs.find((t) => t.kind === "agent" && t.agentKey === claudeAgent.key)!;
    const leaf = tabLeaves(tab)[0]!;

    // Switch Claude agent to ChatUI -> sets per-agent AND global defaultAgentViewMode to "chat"
    setPaneAgentMode(tab.id, leaf.id, "chat");
    await flushPendingUiStatePatch();
    assert.equal(sentPatches.length, 1);
    assert.equal(sentPatches[0]?.defaultAgentViewMode, "chat");
    assert.equal(sentPatches[0]?.agentViewModes?.[claudeAgent.key], "chat");

    // Plain shell stays terminal and MUST NOT overwrite defaultAgentViewMode
    recordLocalAgentViewMode(shellAgent.key, "term", { isShell: true });
    assert.equal(syncedUiStateStore.get().state.defaultAgentViewMode, "chat");
    assert.equal(resolveSyncedAgentPaneMode(shellAgent.key, false), "term");
    assert.equal(resolveSyncedAgentPaneMode("host-1/hc:brand-new", true), "chat");

    // Incoming remote ui_state from PC B switching t1 back to terminal updates open tab WITHOUT sending an echo patch
    await flushPendingUiStatePatch();
    const countBeforeRemote = sentPatches.length;
    applyRemoteUiState(
      {
        version: 1,
        rev: 10,
        defaultAgentViewMode: "terminal",
        agentViewModes: { [claudeAgent.key]: "terminal" },
        updatedAt: 99_999,
      },
      { selfDeviceId: "pc-a" },
    );
    const updated = applySyncedAgentViewModes(syncedUiStateStore.get().state);
    assert.equal(updated, true);
    const updatedTab = shellStore.get().tabs.find((t) => t.id === tab.id)!;
    assert.equal(tabLeaves(updatedTab)[0]?.content.kind, "agent");
    if (tabLeaves(updatedTab)[0]?.content.kind === "agent") {
      assert.equal(tabLeaves(updatedTab)[0]!.content.mode, "term");
    }
    await flushPendingUiStatePatch();
    assert.equal(sentPatches.length, countBeforeRemote, "applying remote view mode must emit zero echo patches");
  });

  test("lastFocus restores existing agent/space/workbenchMode on startup and ignores stale/missing targets without yanking active local focus", () => {
    const a1 = makeAgent({ key: "host-1/hc:t1", deviceId: "host-1", where: "alpha / tab" });
    const a2 = makeAgent({ key: "host-1/hc:t2", deviceId: "host-1", where: "beta / tab" });
    const agentsByKey = new Map<string, Agent>([
      [a1.key, a1],
      [a2.key, a2],
    ]);
    const spacesMap = {
      "host-1": [
        { id: "sp-a", name: "alpha", tabs: 1, terminals: 1 },
        { id: "sp-b", name: "beta", tabs: 1, terminals: 1 },
      ],
    };
    liveStore.set({ hasSnapshot: true, agents: { "host-1": [a1, a2] }, spaces: spacesMap });

    // Cold boot: remote focus from Mac A lands on a2 in space beta + ChatUI
    applyRemoteUiState(
      {
        version: 1,
        rev: 3,
        defaultAgentViewMode: "chat",
        agentViewModes: { [a2.key]: "chat" },
        lastFocus: {
          workbenchMode: "work",
          selectedSpaceKey: "host-1\u0000beta",
          selectedAgentKey: a2.key,
          updatedAt: 50_000,
          sourceDeviceId: "mac-a",
        },
        updatedAt: 50_000,
      },
      { selfDeviceId: "mac-b" },
    );

    const pending = syncedUiStateStore.get().pendingRemoteFocus;
    assert.ok(pending);
    assert.equal(applyRemoteFocusPositionToShell(pending!, { agentsByKey, spacesMap }), true);
    assert.equal(shellStore.get().selectedSpace, "host-1\u0000beta");
    assert.equal(shellStore.get().active, `a:${a2.key}`);
    const opened = shellStore.get().tabs.find((t) => t.id === `a:${a2.key}`);
    assert.equal(opened?.kind === "agent" ? opened.mode : null, "chat");

    // Deleted/non-existent agent or space in remote focus must NEVER create ghost tabs
    applyRemoteFocusPositionToShell(
      {
        workbenchMode: "work",
        selectedSpaceKey: "host-ghost\u0000deleted",
        selectedAgentKey: "host-ghost/hc:deleted",
        updatedAt: 55_000,
      },
      { agentsByKey, spacesMap },
    );
    assert.equal(
      shellStore.get().tabs.some((t) => t.id.includes("host-ghost")),
      false,
      "missing agent must never spawn a ghost tab",
    );

    // Local user interacts on Mac B at newer timestamp -> older remote focus MUST NOT yank focus
    setWorkbenchMode("assistant");
    const localTs = syncedUiStateStore.get().localLastInteractionAt;
    assert.ok(localTs > 0);
    applyRemoteUiState(
      {
        version: 1,
        rev: 4,
        lastFocus: {
          workbenchMode: "work",
          selectedAgentKey: a1.key,
          updatedAt: localTs - 500,
          sourceDeviceId: "mac-a",
        },
        updatedAt: localTs - 500,
      },
      { selfDeviceId: "mac-b" },
    );
    assert.equal(
      syncedUiStateStore.get().pendingRemoteFocus,
      null,
      "stale remote focus must not queue focus yank after newer local interaction",
    );
  });
});

describe("Desktop Coalesced Quota Alert Card & Deterministic Seen-Once Suppression", () => {
  test("3+ simultaneous multi-host alerts coalesce into 1 single sleek card, dismissing or viewing QuotasPane suppresses across reloads & devices, and escalation/new resetAt re-triggers", () => {
    const baseNow = Date.UTC(2026, 11, 19, 10, 0, 0);
    const rClaude = baseNow + 5 * DAY_MS + 23 * HOUR_MS;
    const rOpenAi = baseNow + 2 * DAY_MS + 16 * HOUR_MS;
    const rGemini = baseNow + 5 * DAY_MS + 20 * HOUR_MS;

    // Two Macs reporting overlapping subscriptions (mirrors real multi-host screenshot scenario)
    for (const host of [
      { id: "mac-home", name: "家里的 Mac" },
      { id: "mac-book", name: "Crosery 的 MacBook" },
    ]) {
      setHostQuotasSnapshot(
        host.id,
        {
          updatedAt: baseNow,
          sources: ["claude", "codex", "agy"],
          quotas: [
            { provider: "anthropic", source: "claude", label: "周额度", usedPct: 100, windowMinutes: 10080, resetAt: rClaude },
            { provider: "openai", source: "codex", label: "周额度", usedPct: 100, windowMinutes: 10080, resetAt: rOpenAi },
            { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 83, windowMinutes: 10080, resetAt: rGemini },
          ],
        },
        host.name,
      );
    }

    const activeAlerts = quotaAlertCenterStore.get().alerts;
    assert.equal(activeAlerts.length, 3, "duplicate alerts across 2 Macs must coalesce into 3 unique windows");

    // Verify 1 single coalesced top-center capsule renders (never 3 stacked popups!) with zero `知道了` button and 0 emojis.
    const summary = buildCoalescedQuotaAlertSummary(activeAlerts)!;
    assert.equal(summary.severity, "exhausted");
    assert.equal(summary.title, "3 项额度预警");
    assert.equal(summary.previewItems.length, 2);
    assert.equal(summary.overflowCount, 1);

    const html = renderToStaticMarkup(createElement(QuotaAlertDock, { variant: "desktop" }));
    assert.equal((html.match(/data-testid="quota-alert-card"/g) ?? []).length, 1, "must render exactly ONE coalesced pill");
    assert.ok(html.includes("3 项额度预警"));
    assert.ok(html.includes("查看"));
    assert.equal(html.includes("知道了"), false, "must NEVER force user to click 知道了");
    assert.ok(html.includes('role="status"'), "must use polite status role, never error alert");
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(html), false, "zero emojis allowed");

    // Passive auto-dismiss or closing acknowledges all 3 alert windows -> pill disappears immediately
    assert.equal(acknowledgeVisibleQuotaAlerts({ flush: false }), true);
    assert.equal(quotaAlertCenterStore.get().alerts.length, 0);
    assert.equal(renderToStaticMarkup(createElement(QuotaAlertDock, { variant: "desktop" })), "");

    // Re-polling the exact same host quotas (simulating reload/reconnect) MUST NOT re-fire!
    setHostQuotasSnapshot(
      "mac-home",
      {
        updatedAt: baseNow + 60_000,
        sources: ["claude", "codex", "agy"],
        quotas: [
          { provider: "anthropic", source: "claude", label: "周额度", usedPct: 100, windowMinutes: 10080, resetAt: rClaude },
          { provider: "openai", source: "codex", label: "周额度", usedPct: 100, windowMinutes: 10080, resetAt: rOpenAi },
          { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 83, windowMinutes: 10080, resetAt: rGemini },
        ],
      },
      "家里的 Mac",
    );
    assert.equal(quotaAlertCenterStore.get().alerts.length, 0, "already-seen alerts must stay silent on re-poll");

    // Escalation: Gemini drops from 17% remaining (warn) to 0% remaining (exhausted) -> MUST fire again!
    setHostQuotasSnapshot(
      "mac-home",
      {
        updatedAt: baseNow + 120_000,
        sources: ["agy"],
        quotas: [
          { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 100, windowMinutes: 10080, resetAt: rGemini },
        ],
      },
      "家里的 Mac",
    );
    assert.equal(quotaAlertCenterStore.get().alerts.length, 1);
    assert.equal(quotaAlertCenterStore.get().alerts[0]?.severity, "exhausted");

    // Visiting `设置 → 订阅与额度` (`QuotasPane`) acknowledges the escalated alert cleanly.
    acknowledgeQuotaAlerts(quotaAlertCenterStore.get().alerts);
    assert.equal(quotaAlertCenterStore.get().alerts.length, 0);

    // Brand-new resetAt cycle for Gemini -> unlocks and fires cleanly again!
    setHostQuotasSnapshot(
      "mac-home",
      {
        updatedAt: baseNow + 180_000,
        sources: ["agy"],
        quotas: [
          { provider: "google", source: "agy", label: "7d · Gemini", usedPct: 85, windowMinutes: 10080, resetAt: rGemini + 7 * DAY_MS },
        ],
      },
      "家里的 Mac",
    );
    assert.equal(quotaAlertCenterStore.get().alerts.length, 1);
    assert.equal(quotaAlertCenterStore.get().alerts[0]?.severity, "warn");
  });

  test("CSS & source guardrails: zero :has() in new quota alert dock, QuotasPane auto-acknowledges, StatusQuotaStrip no longer spams individual toasts", () => {
    const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
    const dockIdx = appCss.indexOf(".pk-quota-alert-dock");
    assert.ok(dockIdx > 0, "expected .pk-quota-alert-dock styles in app.css");
    const dockEnd = appCss.indexOf(".empty-state", dockIdx);
    const dockCss = dockEnd > dockIdx ? appCss.slice(dockIdx, dockEnd) : appCss.slice(dockIdx);
    assert.equal(dockCss.includes(":has("), false, "new quota alert CSS must not use :has()");

    const stripSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/StatusQuotaStrip.tsx"), "utf8");
    assert.equal(
      stripSrc.includes("subscribeQuotaAlertToast"),
      false,
      "StatusQuotaStrip must not spam per-alert toasts",
    );

    const quotasPaneSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/QuotasPane.tsx"), "utf8");
    assert.match(quotasPaneSrc, /acknowledgeQuotaAlerts\(aggregated\.alerts\)/);
  });
});
