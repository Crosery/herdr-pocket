/**
 * Permanent regression suite for Mobile Cross-Device ChatUI/Terminal View Mode & Focus Sync
 * + Deterministic Seen-Once Quota Alert Deduplication.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { SyncedUiStatePatchV1, SyncedUiStateV1 } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}
interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const urlSpec = "node:url";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

function readMobileText(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const virtualModules = new Map<string, string>([
  [
    "react-native",
    `
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
    `,
  ],
  [
    "@react-native-async-storage/async-storage",
    `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, String(v)); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (virtualModules.has(specifier)) {
      return { url: `pocket-mob-sync-test:${specifier}`, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/protocol") {
      return { url: protoUrl, shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      context.parentURL?.startsWith("file:") &&
      !/\.[cm]?[jt]sx?$|\.json$/i.test(specifier)
    ) {
      for (const ext of [".ts", ".tsx", ".js", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(specifier + ext, context.parentURL);
        if (nodeFs.existsSync(fileURLToPath(candidate))) {
          return { url: candidate.href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("pocket-mob-sync-test:")) {
      const key = url.slice("pocket-mob-sync-test:".length);
      return { format: "module", source: virtualModules.get(key)!, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const proto = (await import(protoUrl)) as typeof import("@herdr-pocket/protocol");
const uiStateSync = (await import("../src/lib/uiStateSync.ts")) as typeof import("../src/lib/uiStateSync.ts");

function resetMobileSyncTestState(): void {
  uiStateSync.setMobileUiStateSyncTransport(null);
  uiStateSync.clearMobileSyncedUiStateForTest();
}

describe("Mobile Cross-Device UI State Sync & Quota Alert Ack", () => {
  test("PC ChatUI/Terminal mode hydrates cleanly on Mobile and Mobile switches sync upward via debounced PATCH", async () => {
    resetMobileSyncTestState();
    try {
    const patches: SyncedUiStatePatchV1[] = [];
    let serverState: SyncedUiStateV1 = { version: 1, rev: 0, updatedAt: 0 };

    uiStateSync.setMobileUiStateSyncTransport({
      isMockServer: () => false,
      getAuth: () => ({ server: "https://pocket.example.com", token: "tok-m", deviceId: "iphone-1" }),
      fetchUiState: async () => serverState,
      patchUiState: async (_s, _t, patch) => {
        patches.push(patch);
        serverState = proto.mergeSyncedUiState(serverState, patch, {
          nowMs: Date.now(),
          sourceDeviceId: "iphone-1",
        });
        return serverState;
      },
    });

    // PC A sets defaultAgentViewMode="terminal" and per-agent override for t2="chat"
    uiStateSync.applyMobileRemoteUiState(
      {
        version: 1,
        rev: 5,
        defaultAgentViewMode: "terminal",
        agentViewModes: { "mac-a/hc:t2": "chat" },
        lastFocus: {
          workbenchMode: "work",
          selectedAgentKey: "mac-a/hc:t2",
          updatedAt: 20_000,
          sourceDeviceId: "mac-a",
        },
        updatedAt: 20_000,
      },
      { selfDeviceId: "iphone-1" },
    );

    assert.equal(uiStateSync.resolveMobileAgentSurfaceMode("mac-a/hc:t2", true), "chat");
    assert.equal(uiStateSync.resolveMobileAgentSurfaceMode("mac-a/hc:t9", true), "terminal");
    assert.equal(uiStateSync.resolveMobileAgentSurfaceMode("mac-a/hc:sh", false), "terminal");
    assert.equal(uiStateSync.useSyncedUiState.getState().pendingRemoteFocus?.selectedAgentKey, "mac-a/hc:t2");

    // User switches t9 to ChatUI on Mobile -> syncs back to Relay
    uiStateSync.recordMobileAgentViewMode("mac-a/hc:t9", "chat", { isShell: false });
    await uiStateSync.flushMobilePendingUiStatePatch();
    assert.equal(patches.length, 1);
    assert.equal(patches[0]?.defaultAgentViewMode, "chat");
    assert.equal(patches[0]?.agentViewModes?.["mac-a/hc:t9"], "chat");

    // Plain shell must not overwrite defaultAgentViewMode
    uiStateSync.recordMobileAgentViewMode("mac-a/hc:sh", "terminal", { isShell: true });
    assert.equal(uiStateSync.useSyncedUiState.getState().state.defaultAgentViewMode, "chat");
    } finally {
      resetMobileSyncTestState();
    }
  });

  test("Mobile quota alert acknowledgments sync bidirectionally with Desktop and respect monotonic severity escalation", async () => {
    resetMobileSyncTestState();
    try {
    const patches: SyncedUiStatePatchV1[] = [];
    uiStateSync.setMobileUiStateSyncTransport({
      isMockServer: () => false,
      getAuth: () => ({ server: "https://pocket.example.com", token: "tok-m", deviceId: "iphone-1" }),
      fetchUiState: async () => null,
      patchUiState: async (_s, _t, patch) => {
        patches.push(patch);
        return proto.mergeSyncedUiState(uiStateSync.useSyncedUiState.getState().state, patch, {
          nowMs: Date.now(),
        });
      },
    });

    const resetAt = Date.UTC(2026, 11, 22, 0, 0, 0);
    const alerts = proto.evaluateQuotaAlerts(
      [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 86, windowMinutes: 300, resetAt }],
      { warnRemainingPct: 20, nowMs: Date.UTC(2026, 11, 19, 0, 0, 0) },
    );
    assert.equal(alerts.length, 1);

    // Viewing MobileQuotasModal acknowledges alerts and flushes PATCH to Relay
    assert.equal(uiStateSync.acknowledgeMobileQuotaAlerts(alerts, { flush: true }), true);
    await uiStateSync.flushMobilePendingUiStatePatch();
    assert.ok(patches.length >= 1);

    const acked = uiStateSync.useSyncedUiState.getState().state.acknowledgedQuotaAlerts;
    assert.deepEqual(proto.filterEligibleQuotaAlerts(alerts, acked), []);

    // Escalation to exhausted unlocks alert again
    const exhausted = proto.evaluateQuotaAlerts(
      [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 100, windowMinutes: 300, resetAt }],
      { warnRemainingPct: 20, nowMs: Date.UTC(2026, 11, 19, 0, 0, 0) },
    );
    assert.equal(proto.filterEligibleQuotaAlerts(exhausted, acked).length, 1);
    } finally {
      resetMobileSyncTestState();
    }
  });

  test("Mobile screens wire synced view modes, focus restoration, and quota modal acknowledgments", () => {
    const agentDetail = readMobileText("src/app/agent/[key].tsx");
    const quotasModal = readMobileText("src/components/MobileQuotasModal.tsx");
    const tabsLayout = readMobileText("src/app/(tabs)/_layout.tsx");
    const settingsScreen = readMobileText("src/app/(tabs)/settings.tsx");
    const relaySrc = readMobileText("src/lib/relay.ts");

    assert.match(agentDetail, /resolveMobileAgentSurfaceMode/);
    assert.match(agentDetail, /recordMobileAgentViewMode/);
    assert.match(agentDetail, /recordMobileFocusPosition/);
    assert.match(quotasModal, /acknowledgeMobileQuotaAlerts/);
    assert.match(tabsLayout, /pendingRemoteFocus/);
    assert.match(settingsScreen, /filterEligibleQuotaAlerts/);
    assert.match(relaySrc, /case "ui_state":/);
  });
});
