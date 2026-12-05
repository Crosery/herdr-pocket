/**
 * Permanent cross-package regression & adversarial stress suite for v0.3.3
 * covering ALL Desktop & Mobile UI / portalClient / direct / extensions fixes
 * from GitHub Issue #19 (OpenCU v0.9.2 audit by Daily-AC).
 *
 * Paired ledger: `tests/bugs/v033-opencu-issue19-ui-bugs.md`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/v033-opencu-issue19-ui-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { BrowserCursorOverlay, PortalItem } from "@herdr-pocket/protocol";
import { validatePluginPack } from "../../packages/protocol/src/extensions.ts";

const DESKTOP_PKG_URL = new URL("../../apps/desktop/package.json", import.meta.url);
const MOBILE_PKG_URL = new URL("../../apps/mobile/package.json", import.meta.url);
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const THIS_FILE_URL = import.meta.url;

const desktopRequire = createRequire(DESKTOP_PKG_URL);
const ts = desktopRequire("typescript") as typeof import("typescript");

// Lightweight virtual stubs for React Native / Expo modules so we can import & execute
// real exported logic directly from `apps/mobile/src/components/MobilePortalModal.tsx`
// and `apps/mobile/src/lib/extensions.ts` under pure Node.js without any bundler!
const VIRTUAL_PREFIX = "virtual:issue19-stub/";
const VIRTUAL_MODULES = new Map<string, string>([
  [
    "react-native",
    `
export const Animated = {
  Value: class { constructor(v) { this._v = v; } setValue(v) { this._v = v; } },
  View: () => null,
  timing: () => ({ start: () => {} }),
  parallel: () => ({ start: () => {} }),
  sequence: () => ({ start: () => {} }),
  delay: () => ({ start: () => {} }),
};
export const Easing = { out: (f) => f, quad: (t) => t, cubic: (t) => t };
export const Image = () => null;
export const Linking = { openURL: async () => true };
export const Modal = () => null;
export const PanResponder = { create: () => ({ panHandlers: {} }) };
export const Pressable = () => null;
export const ScrollView = () => null;
export const TextInput = () => null;
export const View = () => null;
export const Platform = { OS: "ios", select: (o) => o?.ios ?? o?.default };
export const Dimensions = { get: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }) };
export const AppState = { currentState: "active", addEventListener: () => ({ remove: () => {} }) };
export const Appearance = { getColorScheme: () => "light", addChangeListener: () => ({ remove: () => {} }) };
export const StyleSheet = { create: (s) => s, hairlineWidth: 1 };
`,
  ],
  ["react-native-paper", `export const Text = () => null;`],
  [
    "react-native-safe-area-context",
    `export const useSafeAreaInsets = () => ({ top: 0, bottom: 0, left: 0, right: 0 });`,
  ],
  [
    "expo-clipboard",
    `export const getStringAsync = async () => ""; export const setStringAsync = async () => true;`,
  ],
  ["@expo/vector-icons", `export const MaterialCommunityIcons = () => null;`],
  ["react-native-svg", `export default () => null; export const Path = () => null;`],
  [
    "@react-native-async-storage/async-storage",
    `
const m = new Map();
export default {
  getItem: async (k) => (m.has(k) ? m.get(k) : null),
  setItem: async (k, v) => { m.set(k, String(v)); },
  removeItem: async (k) => { m.delete(k); },
};
`,
  ],
  [
    "expo-secure-store",
    `export const getItemAsync = async () => null; export const setItemAsync = async () => {}; export const deleteItemAsync = async () => {};`,
  ],
  ["expo-constants", `export default { expoConfig: { version: "0.3.3" } };`],
  ["expo-haptics", `export const impactAsync = async () => {}; export const ImpactFeedbackStyle = { Light: 0, Medium: 1 };`],
  [
    "@noble/ciphers/chacha.js",
    `export const chacha20poly1305 = () => ({ encrypt: (b) => b, decrypt: (b) => b });`,
  ],
]);

// Stub mobile UI sibling modules imported by MobilePortalModal.tsx (we test MobilePortalModal's own real code!)
const MOBILE_STUB_REL = new Set([
  "/apps/mobile/src/lib/relay.ts",
  "/apps/mobile/src/lib/session.ts",
  "/apps/mobile/src/lib/store.ts",
  "/apps/mobile/src/theme/theme.tsx",
  "/apps/mobile/src/theme/tokens.ts",
  "/apps/mobile/src/components/pocket.tsx",
  "/apps/mobile/src/components/ui.tsx",
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (VIRTUAL_MODULES.has(specifier)) {
      return { url: `${VIRTUAL_PREFIX}${specifier}`, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL &&
      !context.parentURL.startsWith(VIRTUAL_PREFIX)
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        try {
          return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL.href });
        } catch {
          return nextResolve(specifier, { ...context, parentURL: MOBILE_PKG_URL.href });
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith(VIRTUAL_PREFIX)) {
      const key = url.slice(VIRTUAL_PREFIX.length);
      return { format: "module", shortCircuit: true, source: VIRTUAL_MODULES.get(key) ?? "export default {};" };
    }
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.startsWith("file://")) {
      const filePath = fileURLToPath(url);
      const posix = filePath.replace(/\\/g, "/");
      for (const stubSuffix of MOBILE_STUB_REL) {
        if (posix.endsWith(stubSuffix)) {
          if (stubSuffix.endsWith("/relay.ts")) {
            return {
              format: "module",
              shortCircuit: true,
              source: `
export const call = async () => ({});
export const ensureDirectLinkNow = () => {};
export const getDirectEndpoint = () => null;
export const getDirectTransportInfo = () => ({ isDirect: false, label: "中继转发", rttMs: null });
export const subscribe = () => () => {};
`,
            };
          }
          if (stubSuffix.endsWith("/session.ts")) {
            return { format: "module", shortCircuit: true, source: `export const friendlyError = (e) => String(e);` };
          }
          if (stubSuffix.endsWith("/store.ts")) {
            return {
              format: "module",
              shortCircuit: true,
              source: `
const mem = new Map();
export const safeAsyncStorage = {
  getItem: async (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: async (k, v) => { mem.set(k, String(v)); },
  removeItem: async (k) => { mem.delete(k); },
};
export const useLive = (sel) => sel({ direct: {}, rttMs: null });
export const useSettings = (sel) => sel({ portalDisplayMode: "expanded" });
`,
            };
          }
          if (stubSuffix.endsWith("/theme.tsx")) {
            return { format: "module", shortCircuit: true, source: `export const usePalette = () => ({});` };
          }
          if (stubSuffix.endsWith("/tokens.ts")) {
            return {
              format: "module",
              shortCircuit: true,
              source: `export const fonts = { body: "sans", bodyBold: "sans", cute: "sans", mono: "mono" }; export const radius = { sm: 6, md: 10, card: 12, pill: 999 }; export const space = { xs: 4, sm: 8, md: 12, lg: 16, xxl: 24 };`,
            };
          }
          if (stubSuffix.endsWith("/pocket.tsx")) {
            return { format: "module", shortCircuit: true, source: `export const PocketButton = () => null; export const PocketSpinner = () => null;` };
          }
          if (stubSuffix.endsWith("/ui.tsx")) {
            return { format: "module", shortCircuit: true, source: `export const Card = () => null; export const PageBackground = () => null;` };
          }
        }
      }
      if ((url.endsWith(".tsx") || url.endsWith(".ts")) && !url.includes("/node_modules/") && url !== THIS_FILE_URL) {
        const sourceText = readFileSync(filePath, "utf8");
        const out = ts.transpileModule(sourceText, {
          fileName: filePath,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
          },
        });
        return { format: "module", shortCircuit: true, source: out.outputText };
      }
    }
    return nextLoad(url, context);
  },
});

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");
const {
  canSendPortalInputForItem,
  filterHostPortalModalItems,
  filterVisiblePortalItems,
  ingestPortalStreamEvent,
  mergePortalItemUpdatedAt,
  portalStore,
  reconcilePortalItemsForHost,
  resetPortalClientStateForTest,
  shouldUseLocalMacWindowCapture,
} = await import("../../apps/desktop/src/lib/portalClient.ts");
const {
  DirectLink,
  WEBRTC_LONG_SERVER_METHODS,
  WEBRTC_SLOW_RPC_MS,
} = await import("../../apps/desktop/src/lib/direct.ts");
const {
  formatComputerUseModeLabel,
  isPortraitComputerUseFrame,
  selectFloatingAiBrowserItems,
} = await import("../../apps/desktop/src/lib/aiBrowserPip.ts");
const { AiBrowserFloatingPiP } = await import("../../apps/desktop/src/components/AiBrowserFloatingPiP.tsx");
const {
  AiBrowserCursorOverlay,
  classifyCursorOp,
} = await import("../../apps/desktop/src/components/AiBrowserCursorOverlay.tsx");
const { PortalTabPane } = await import("../../apps/desktop/src/components/PortalTabPane.tsx");
const { ToastProvider, overlayStore } = await import("../../apps/desktop/src/components/PocketUI.tsx");
const { shellStore } = await import("../../apps/desktop/src/shell/shellStore.ts");
const {
  canSendMobilePortalInput,
  classifyMobileCursorOp,
  cuPlatformModeLabel,
  isFreshAiCursor,
  isPortalVisibleForMobileAgent,
  normalizeIncomingPortalItemCursor,
  normalizeMobilePortalCursorClock,
} = await import("../../apps/mobile/src/components/MobilePortalModal.tsx");
type MobileCursorClockEntry = { sig: string; normalizedAt: number };
const {
  MOBILE_BUILTIN_COMPUTER_USE_PACK,
  OPENCU_UPSTREAM_ATTRIBUTION,
} = await import("../../apps/mobile/src/lib/extensions.ts");

function readRepo(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function makeCuPortal(overrides: Partial<PortalItem> = {}): PortalItem {
  return {
    id: "ptl-cu-sess-1",
    hostId: "host-mac",
    agentKey: "host-mac/hc:t1",
    kind: "window",
    title: "macOS 桌面操作",
    windowId: "win:101",
    canInteract: true,
    width: 1280,
    height: 800,
    computerUse: {
      sessionId: "sess-1",
      platform: "macos",
      mode: "background",
      ownership: "agentWorking",
      targetApp: "Notes",
      statusText: "正在操作备忘录",
    },
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function resetStores(): void {
  resetPortalClientStateForTest();
  overlayStore.set({ open: 0 });
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    panel: null,
    panelBySpace: {},
    panelWidth: 368,
    subagentAside: null,
    settings: null,
    settingsSubTab: null,
    palette: false,
    peek: null,
    browserHubOpen: false,
    recoveryOpen: false,
  });
}

afterEach(() => {
  resetStores();
});

// ===========================================================================
// B-330-UI-01: Local macOS capture fast-path must NEVER hijack OpenCU/Android
// ===========================================================================
describe("B-330-UI-01 [P1-8]: portalClient.ts guards local macOS capture fast-path with !item.computerUse", () => {
  test("regular local macOS window uses local fast-path, while macOS OpenCU & Android ADB portals strictly bypass it", () => {
    const regularMacWin = {
      kind: "window" as const,
      windowId: "win:42",
      computerUse: undefined,
    };
    const macBackgroundCu = makeCuPortal({
      windowId: "win:99",
      computerUse: { sessionId: "s-mac-bg", platform: "macos", mode: "background", ownership: "agentWorking" },
    });
    const macVirtualDesktopCu = makeCuPortal({
      windowId: "display:42",
      computerUse: { sessionId: "s-mac-vd", platform: "macos", mode: "agent-desktop", displayId: "42", ownership: "agentWorking" },
    });
    const androidAdbCu = makeCuPortal({
      id: "ptl-cu-android",
      windowId: "android:emulator-5554",
      computerUse: {
        sessionId: "s-android",
        platform: "android",
        mode: "foreground",
        displayId: "0",
        androidSerial: "emulator-5554",
        ownership: "agentWorking",
      },
    });

    const baseOpts = {
      localBinaryCaptureSupported: true,
      isTauriApp: true,
      platform: "macos",
      localHostId: "host-mac",
      hostId: "host-mac",
    };

    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, item: regularMacWin }), true);
    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, item: macBackgroundCu }), false);
    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, item: macVirtualDesktopCu }), false);
    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, item: androidAdbCu }), false);
    // Remote host / non-macOS / non-Tauri / missing windowId
    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, hostId: "host-remote", item: regularMacWin }), false);
    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, platform: "windows", item: regularMacWin }), false);
    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, isTauriApp: false, item: regularMacWin }), false);
    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, item: { kind: "browser", windowId: "win:42" } }), false);
    assert.equal(shouldUseLocalMacWindowCapture({ ...baseOpts, item: null }), false);

    // Ensure subscribePortalFrames wires shouldUseLocalMacWindowCapture and !opts.item.computerUse
    const portalClientSrc = readRepo("apps/desktop/src/lib/portalClient.ts");
    assert.match(portalClientSrc, /!opts\.item\.computerUse/);
    assert.match(portalClientSrc, /const isLocalMacWindow = shouldUseLocalMacWindowCapture\(/);
  });
});

// ===========================================================================
// B-330-UI-02: portalClient.ts updates updatedAt across all 3 merge paths
// ===========================================================================
describe("B-330-UI-02 [P2-5]: portalClient.ts propagates monotonic updatedAt on updated events, reconcile & portal.list", () => {
  test("agentHandoff re-surfaces after dismiss, PiP sorting tracks updatedAt, and openedAtById keeps tab stack stable", () => {
    resetStores();
    const p1 = makeCuPortal({
      id: "ptl-cu-1",
      updatedAt: 10_000,
      computerUse: { sessionId: "s1", platform: "macos", mode: "background", ownership: "agentWorking" },
    });
    const p2 = makeCuPortal({
      id: "ptl-cu-2",
      updatedAt: 11_000,
      computerUse: { sessionId: "s2", platform: "macos", mode: "background", ownership: "agentWorking" },
    });

    ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: p1, at: 10_000 }, "host-mac");
    ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item: p2, at: 11_000 }, "host-mac");

    // 1) Update p1 -> agentHandoff with newer updatedAt (20_000)
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "updated",
        item: {
          ...p1,
          updatedAt: 20_000,
          computerUse: { ...p1.computerUse!, ownership: "agentHandoff", handoffReason: "需要验证码" },
        },
        at: 20_000,
      },
      "host-mac",
    );
    assert.equal(portalStore.get().itemsById["ptl-cu-1"]?.updatedAt, 20_000);
    // openedAtById stays anchored at original open time (10_000), keeping filterVisiblePortalItems stack order intact!
    assert.equal(portalStore.get().openedAtById["ptl-cu-1"], 10_000);
    const stackOrder = filterVisiblePortalItems({
      itemsById: portalStore.get().itemsById,
      dismissedIds: portalStore.get().dismissedIds,
      openedAtById: portalStore.get().openedAtById,
      agent: { deviceId: "host-mac", key: "host-mac/hc:t1" },
    }).map((x) => x.id);
    assert.deepEqual(stackOrder, ["ptl-cu-2", "ptl-cu-1"]);

    // Simulate user dismissing handoff at updatedAt = 20_000, then a NEW handoff arrives at updatedAt = 30_000
    const dismissedHandoffAt = portalStore.get().itemsById["ptl-cu-1"]!.updatedAt;
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "updated",
        item: {
          ...p1,
          updatedAt: 30_000,
          computerUse: { ...p1.computerUse!, ownership: "agentHandoff", handoffReason: "需要二次确认" },
        },
        at: 30_000,
      },
      "host-mac",
    );
    assert.ok(
      portalStore.get().itemsById["ptl-cu-1"]!.updatedAt > dismissedHandoffAt,
      "subsequent agentHandoff must strictly advance updatedAt so PiP re-surfaces cleanly",
    );

    // 2) reconcilePortalItemsForHost advances updatedAt and never regresses backward on stale snapshot
    const reconciledForward = reconcilePortalItemsForHost(portalStore.get().itemsById, "host-mac", [
      { ...p1, updatedAt: 45_000 },
      { ...p2, updatedAt: 50_000 },
    ]);
    assert.equal(reconciledForward["ptl-cu-1"]?.updatedAt, 45_000);
    assert.equal(reconciledForward["ptl-cu-2"]?.updatedAt, 50_000);

    const reconciledStale = reconcilePortalItemsForHost(reconciledForward, "host-mac", [
      { ...p1, updatedAt: 12_000 },
      { ...p2, updatedAt: 11_000 },
    ]);
    assert.equal(reconciledStale["ptl-cu-1"]?.updatedAt, 45_000, "stale snapshot must not regress updatedAt");
    assert.equal(reconciledStale["ptl-cu-2"]?.updatedAt, 50_000, "stale snapshot must not regress updatedAt");

    // PiP sorting among equal-priority items tracks updatedAt (p2: 50_000 before p1: 45_000)
    const pipSorted = selectFloatingAiBrowserItems({
      portalItems: Object.values(reconciledForward) as unknown as Array<Record<string, unknown>>,
    });
    assert.deepEqual(
      pipSorted.items.map((x) => x.id),
      ["ptl-cu-2", "ptl-cu-1"],
    );

    // 3) Verify portalClient.ts has ZERO remaining `updatedAt: prevItem.updatedAt` freeze sites
    const src = readRepo("apps/desktop/src/lib/portalClient.ts");
    assert.doesNotMatch(src, /updatedAt:\s*prevItem\.updatedAt/);

    // 4) 1,000-step adversarial out-of-order merge storm: updatedAt is strictly non-decreasing
    const rng = makeRng(0x3300_0002);
    let cur = p1;
    let maxSeen = cur.updatedAt;
    for (let i = 0; i < 1_000; i += 1) {
      const candidateTs = i % 3 === 0 ? maxSeen + Math.floor(rng() * 500) + 1 : Math.floor(rng() * maxSeen);
      const next = mergePortalItemUpdatedAt(
        cur,
        {
          ...cur,
          updatedAt: candidateTs,
          computerUse: {
            ...cur.computerUse!,
            ownership: i % 4 === 0 ? "agentHandoff" : "agentWorking",
          },
        },
        candidateTs,
      );
      assert.ok(next.updatedAt >= maxSeen, `step ${i}: updatedAt regressed from ${maxSeen} to ${next.updatedAt}`);
      maxSeen = next.updatedAt;
      cur = next;
    }
  });
});

// ===========================================================================
// B-330-UI-03: direct.ts WEBRTC_LONG_SERVER_METHODS includes cu.act/install/doctor
// ===========================================================================
describe("B-330-UI-03 [P2-3]: direct.ts exempts cu.act, cu.install & cu.doctor from WebRTC slow-RPC downgrade", () => {
  test("WEBRTC_LONG_SERVER_METHODS contains cu.act, cu.install, cu.doctor and slow responses do not degrade WebRTC", () => {
    for (const m of ["agent.create", "tools.update", "sessions.resume", "cu.act", "cu.install", "cu.doctor"] as const) {
      assert.equal(WEBRTC_LONG_SERVER_METHODS.has(m), true, `WEBRTC_LONG_SERVER_METHODS must include ${m}`);
    }

    // Exercise real DirectLink.handleFrame logic via controlled WebRTC instance
    const degradedReasons: string[] = [];
    const fakeLink = Object.create(DirectLink.prototype) as Record<string, unknown>;
    fakeLink.to = "host-remote";
    fakeLink.transportKind = "webrtc";
    fakeLink.closed = false;
    fakeLink.degradedNotified = false;
    fakeLink.slowRpcCount = 0;
    fakeLink.lastSlowRpcAt = 0;
    fakeLink.udpLossRate = 0;
    fakeLink.iceRttMs = 20;
    fakeLink.rttMs = 20;
    fakeLink.rollingAppRttMs = 20;
    fakeLink.missedPongs = 0;
    fakeLink.consecutiveTimeouts = 0;
    fakeLink.lastBidirectionalRxAt = 0;
    fakeLink.handlers = {
      onStream: () => {},
      onClose: () => {},
      onDegraded: (_link: unknown, reason: string) => degradedReasons.push(reason),
    };
    const pending = new Map<string, Record<string, unknown>>();
    fakeLink.pending = pending;
    fakeLink.clearPongTimers = () => {};

    const now = Date.now();
    // Simulate 2,500ms responses (> WEBRTC_SLOW_RPC_MS = 600ms) for cu.act, cu.install, cu.doctor
    for (const [idx, method] of (["cu.act", "cu.install", "cu.doctor"] as const).entries()) {
      const id = `req-cu-${idx}`;
      let resolved: unknown;
      const timer = setTimeout(() => {}, 60_000);
      timer.unref?.();
      pending.set(id, {
        resolve: (v: unknown) => {
          resolved = v;
        },
        reject: (e: Error) => {
          throw e;
        },
        timer,
        startedAt: now - (WEBRTC_SLOW_RPC_MS + 2_000),
        method,
      });
      // In-flight check must NOT treat cu.* long methods as transport stalls
      assert.equal((fakeLink.hasSlowInFlightRpc as (t: number) => boolean)(now), false, `${method} in-flight must not flag slow`);
      (fakeLink.onDecodedFrame as (f: unknown) => void)({ type: "rpc_result", id, result: { ok: true } });
      assert.deepEqual(resolved, { ok: true });
    }
    assert.equal(fakeLink.slowRpcCount, 0, "cu.act/cu.install/cu.doctor must never increment slowRpcCount");
    assert.deepEqual(degradedReasons, [], "cu.act/cu.install/cu.doctor must never degrade WebRTC P2P back to Relay");

    // Control check: a non-exempt fast RPC (portal.list) taking >600ms STILL degrades as designed!
    const ctrlTimer = setTimeout(() => {}, 60_000);
    ctrlTimer.unref?.();
    pending.set("req-slow-ctrl", {
      resolve: () => {},
      reject: () => {},
      timer: ctrlTimer,
      startedAt: now - (WEBRTC_SLOW_RPC_MS + 250),
      method: "portal.list",
    });
    assert.equal((fakeLink.hasSlowInFlightRpc as (t: number) => boolean)(now), true);
    (fakeLink.onDecodedFrame as (f: unknown) => void)({ type: "rpc_result", id: "req-slow-ctrl", result: { items: [] } });
    assert.equal(fakeLink.slowRpcCount, 1);
    assert.equal(degradedReasons.length, 1);
    assert.match(degradedReasons[0]!, /^slow-rpc:portal\.list:/);
  });
});

// ===========================================================================
// B-330-UI-04: OpenCU platform/mode labels (Desktop & Mobile parity)
// ===========================================================================
describe("B-330-UI-04 [P1-8]: Accurate Windows foreground, Android Display 0 vs virtual screen, and no dead Linux virtual desktop", () => {
  test("Desktop formatComputerUseModeLabel and Mobile cuPlatformModeLabel match across all platforms/modes/displayIds", () => {
    const cases: Array<{
      platform: "macos" | "windows" | "linux" | "android";
      mode: "background" | "foreground" | "agent-desktop";
      displayId?: string;
      expected: string;
    }> = [
      // macOS
      { platform: "macos", mode: "background", expected: "macOS 后台" },
      { platform: "macos", mode: "foreground", expected: "macOS 前台" },
      { platform: "macos", mode: "agent-desktop", expected: "macOS 虚拟桌面" },
      // Windows: foreground must NEVER be labeled "Windows 虚拟桌面"
      { platform: "windows", mode: "foreground", expected: "Windows 前台" },
      { platform: "windows", mode: "background", expected: "Windows 后台" },
      { platform: "windows", mode: "agent-desktop", expected: "Windows 虚拟桌面" },
      // Linux: NO dead "Linux 虚拟桌面" branch
      { platform: "linux", mode: "foreground", expected: "Linux X11" },
      { platform: "linux", mode: "background", expected: "Linux X11" },
      { platform: "linux", mode: "agent-desktop", expected: "Linux X11" },
      // Android: Display 0 vs Virtual Display (> 0)
      { platform: "android", mode: "foreground", expected: "Android 主屏" },
      { platform: "android", mode: "foreground", displayId: "0", expected: "Android 主屏" },
      { platform: "android", mode: "agent-desktop", displayId: "0", expected: "Android 主屏" },
      { platform: "android", mode: "agent-desktop", expected: "Android 虚拟屏" },
      { platform: "android", mode: "agent-desktop", displayId: "2", expected: "Android 虚拟屏" },
      { platform: "android", mode: "agent-desktop", displayId: "display:3", expected: "Android 虚拟屏" },
      { platform: "android", mode: "foreground", displayId: "2", expected: "Android 虚拟屏" },
    ];

    for (const c of cases) {
      const desktopLabel = formatComputerUseModeLabel(c.platform, c.mode, c.displayId);
      const mobileLabel = cuPlatformModeLabel({
        platform: c.platform,
        mode: c.mode,
        ...(c.displayId !== undefined ? { displayId: c.displayId } : {}),
      });
      assert.equal(
        desktopLabel,
        c.expected,
        `Desktop label mismatch for (${c.platform}, ${c.mode}, displayId=${c.displayId ?? "none"})`,
      );
      assert.equal(
        mobileLabel,
        c.expected,
        `Mobile label mismatch for (${c.platform}, ${c.mode}, displayId=${c.displayId ?? "none"})`,
      );
    }

    // Dead branch must be completely absent from desktop & mobile sources
    assert.doesNotMatch(readRepo("apps/desktop/src/lib/aiBrowserPip.ts"), /Linux 虚拟桌面/);
    assert.doesNotMatch(readRepo("apps/mobile/src/components/MobilePortalModal.tsx"), /Linux 虚拟桌面/);
  });
});

// ===========================================================================
// B-330-UI-05: Desktop PiP, PortalTabPane & PortalViewerModal P1-8 & P2-5
// ===========================================================================
describe("B-330-UI-05 [P1-8 & P2-5]: stoppedByPerson never renders clickable 交还 AI, landscape Android PiP, input gating & CLI CU sessions", () => {
  test("AiBrowserFloatingPiP hides clickable 交还 AI button on stoppedByPerson and respects landscape Android frame aspect ratio", () => {
    // 1) stoppedByPerson: NO clickable <button> with 交还 AI or 停止; static note rendered
    resetStores();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          id: "ptl-cu-stopped",
          agentKey: undefined,
          width: 720,
          height: 1560,
          computerUse: {
            sessionId: "sess-stopped",
            platform: "android",
            mode: "foreground",
            displayId: "0",
            ownership: "stoppedByPerson",
            targetApp: "Settings",
            stopCode: "STOPPED_BY_PERSON",
          },
        }),
        at: 1_000,
      },
      "host-mac",
    );
    const stoppedHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.doesNotMatch(
      stoppedHtml,
      /<button\b[^>]*>[\s\S]*?交还 AI[\s\S]*?<\/button>/i,
      "stoppedByPerson PiP must NEVER render a clickable 交还 AI button",
    );
    assert.doesNotMatch(
      stoppedHtml,
      /<button\b[^>]*>[\s\S]*?停止[\s\S]*?<\/button>/i,
      "stoppedByPerson PiP must not render a redundant 停止 button",
    );
    assert.match(stoppedHtml, /data-testid="aib-pip-stopped-note"/);
    assert.match(stoppedHtml, /Android 主屏/);
    assert.doesNotMatch(stoppedHtml, /Android 虚拟屏/);

    // 2) ownership === "user": clickable 交还 AI button IS rendered
    resetStores();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          id: "ptl-cu-user",
          agentKey: undefined,
          computerUse: {
            sessionId: "sess-user",
            platform: "windows",
            mode: "foreground",
            ownership: "user",
            targetApp: "Notepad",
          },
        }),
        at: 2_000,
      },
      "host-mac",
    );
    const userHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.match(userHtml, /<button\b[^>]*>[\s\S]*?交还 AI[\s\S]*?<\/button>/i);
    assert.match(userHtml, /Windows 前台/);
    assert.doesNotMatch(userHtml, /Windows 虚拟桌面/);

    // 3) Landscape Android (1920x1080 item / 1560x720 live frame) must NOT hard-lock 224x400 portrait!
    resetStores();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          id: "ptl-cu-android-land",
          agentKey: undefined,
          width: 1920,
          height: 1080,
          computerUse: {
            sessionId: "sess-android-land",
            platform: "android",
            mode: "agent-desktop",
            displayId: "2",
            ownership: "agentWorking",
            targetApp: "YouTube",
          },
        }),
        at: 3_000,
      },
      "host-mac",
    );
    const landAndroidHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.doesNotMatch(landAndroidHtml, /class="[^"]*is-portrait/, "landscape Android must NOT set .is-portrait");
    assert.match(landAndroidHtml, /width:352px/, "landscape Android must use landscape 352px width");
    assert.match(landAndroidHtml, /height:248px/, "landscape Android must use landscape 248px height");
    assert.match(landAndroidHtml, /Android 虚拟屏/);

    // Live frame rotating portrait -> landscape overrides stale portrait item dims
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          id: "ptl-cu-android-rot",
          agentKey: undefined,
          width: 720,
          height: 1560,
          computerUse: {
            sessionId: "sess-android-rot",
            platform: "android",
            mode: "foreground",
            displayId: "0",
            ownership: "agentWorking",
          },
        }),
        at: 4_000,
      },
      "host-mac",
    );
    ingestPortalStreamEvent(
      {
        kind: "portal_frame",
        portalId: "ptl-cu-android-rot",
        seq: 1,
        mime: "image/jpeg",
        data: "AA==",
        width: 1560,
        height: 720,
        at: 4_100,
      },
      "host-mac",
    );
    const rotatedHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.doesNotMatch(rotatedHtml, /class="[^"]*is-portrait/);
    assert.match(rotatedHtml, /width:352px/);

    // Pure aspect-ratio matrix & 200-step orientation fuzz
    assert.equal(isPortraitComputerUseFrame("android", undefined, undefined), true);
    assert.equal(isPortraitComputerUseFrame("android", 0, 0), true);
    assert.equal(isPortraitComputerUseFrame("android", 720, 1560), true);
    assert.equal(isPortraitComputerUseFrame("android", 1560, 720), false);
    assert.equal(isPortraitComputerUseFrame("android", 1080, 1080), false);
    assert.equal(isPortraitComputerUseFrame("macos", 1280, 800), false);
    assert.equal(isPortraitComputerUseFrame("macos", 500, 900), true);
    const rng = makeRng(0x3300_0005);
    for (let i = 0; i < 200; i += 1) {
      const w = 320 + Math.floor(rng() * 2000);
      const h = 320 + Math.floor(rng() * 2000);
      assert.equal(isPortraitComputerUseFrame("android", w, h), h > w);
    }
  });

  test("PortalTabPane & PortalViewerModal hide 交还 AI on stoppedByPerson, gate portal.input on user ownership, and include unowned CLI CU sessions", () => {
    // 1) PortalTabPane SSR under stoppedByPerson: zero clickable 交还 AI button
    resetStores();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeCuPortal({
          id: "ptl-tab-stopped",
          hostId: "host-mac",
          agentKey: "host-mac/hc:t1",
          computerUse: {
            sessionId: "sess-tab-stop",
            platform: "windows",
            mode: "foreground",
            ownership: "stoppedByPerson",
            stopCode: "STOPPED_BY_PERSON",
          },
        }),
        at: 1_000,
      },
      "host-mac",
    );
    const tabStoppedHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(PortalTabPane, {
          hostId: "host-mac",
          agentKey: "host-mac/hc:t1",
          activePortalId: "ptl-tab-stopped",
          onSelectPortalId: () => {},
          onExpandModal: () => {},
        }),
      ),
    );
    assert.doesNotMatch(tabStoppedHtml, /<button\b[^>]*>[\s\S]*?交还 AI[\s\S]*?<\/button>/i);
    assert.match(tabStoppedHtml, /data-testid="portal-tab-cu-stopped-note"/);
    assert.match(tabStoppedHtml, /Windows 前台/);

    // 2) PortalTabPane SSR under user ownership: clickable 交还 AI button IS present
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "updated",
        item: makeCuPortal({
          id: "ptl-tab-stopped",
          hostId: "host-mac",
          agentKey: "host-mac/hc:t1",
          updatedAt: 2_000,
          computerUse: {
            sessionId: "sess-tab-stop",
            platform: "windows",
            mode: "foreground",
            ownership: "user",
          },
        }),
        at: 2_000,
      },
      "host-mac",
    );
    const tabUserHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(PortalTabPane, {
          hostId: "host-mac",
          agentKey: "host-mac/hc:t1",
          activePortalId: "ptl-tab-stopped",
          onSelectPortalId: () => {},
          onExpandModal: () => {},
        }),
      ),
    );
    assert.match(tabUserHtml, /<button\b[^>]*>[\s\S]*?交还 AI[\s\S]*?<\/button>/i);

    // 3) PortalViewerModal filterHostPortalModalItems includes unowned CLI Computer Use sessions
    //    while preserving strict isolation against other agents and unowned regular windows!
    const itemsMap: Record<string, PortalItem> = {
      "own-win": {
        id: "own-win",
        hostId: "host-mac",
        agentKey: "host-mac/hc:t1",
        kind: "window",
        title: "Own Window",
        canInteract: true,
        createdAt: 100,
        updatedAt: 100,
      },
      "other-win": {
        id: "other-win",
        hostId: "host-mac",
        agentKey: "host-mac/hc:t2",
        kind: "window",
        title: "Other Agent Window",
        canInteract: true,
        createdAt: 100,
        updatedAt: 500,
      },
      "unowned-regular": {
        id: "unowned-regular",
        hostId: "host-mac",
        kind: "window",
        title: "Random Unowned Window",
        canInteract: true,
        createdAt: 100,
        updatedAt: 600,
      },
      "cli-cu": makeCuPortal({
        id: "cli-cu",
        hostId: "host-mac",
        agentKey: undefined,
        updatedAt: 900,
      }),
      "other-agent-cu": makeCuPortal({
        id: "other-agent-cu",
        hostId: "host-mac",
        agentKey: "host-mac/hc:t2",
        updatedAt: 950,
      }),
      "other-host-cli-cu": makeCuPortal({
        id: "other-host-cli-cu",
        hostId: "host-other",
        agentKey: undefined,
        updatedAt: 990,
      }),
    };
    const visibleModal = filterHostPortalModalItems(itemsMap, "host-mac", "host-mac/hc:t1", null);
    assert.deepEqual(
      visibleModal.map((x) => x.id),
      ["cli-cu", "own-win"],
      "PortalViewerModal must include unowned CLI CU sessions + own agent portals, sorted by updatedAt desc",
    );

    // 4) canSendPortalInputForItem strictly gates interactive inputs on ownership === "user"
    const regularPortal = itemsMap["own-win"]!;
    assert.equal(canSendPortalInputForItem(regularPortal, { type: "pointer" }), true);

    for (const blockedOwnership of ["agentWorking", "agentHandoff", "stoppedByPerson"] as const) {
      const cuItem = makeCuPortal({
        computerUse: { sessionId: "s", platform: "macos", mode: "background", ownership: blockedOwnership },
      });
      for (const interactiveType of ["pointer", "wheel", "key", "text", "navigate", "clipboard"] as const) {
        assert.equal(
          canSendPortalInputForItem(cuItem, { type: interactiveType }),
          false,
          `${interactiveType} must be blocked in ownership=${blockedOwnership}`,
        );
      }
      // Stream control actions MUST remain allowed
      for (const ctrlType of ["ack", "config", "promptPermission"] as const) {
        assert.equal(
          canSendPortalInputForItem(cuItem, { type: ctrlType }),
          true,
          `${ctrlType} must stay allowed in ownership=${blockedOwnership}`,
        );
      }
    }
    const cuUserItem = makeCuPortal({
      computerUse: { sessionId: "s", platform: "macos", mode: "background", ownership: "user" },
    });
    for (const interactiveType of ["pointer", "wheel", "key", "text", "navigate", "clipboard"] as const) {
      assert.equal(canSendPortalInputForItem(cuUserItem, { type: interactiveType }), true);
    }

    // Verify PortalViewerModal source wiring (stoppedByPerson guard, filterHostPortalModalItems, canSendPortalInputForItem)
    const modalSrc = readRepo("apps/desktop/src/components/PortalViewerModal.tsx");
    assert.match(modalSrc, /filterHostPortalModalItems\(/);
    assert.match(modalSrc, /canSendPortalInputForItem\(/);
    assert.match(modalSrc, /data-testid="portal-modal-cu-stopped-note"/);
    assert.match(modalSrc, /cu\.ownership === "user"\s*\?/);
  });
});

// ===========================================================================
// B-330-UI-06: OpenCU cursor op classification (Desktop & Mobile parity)
// ===========================================================================
describe("B-330-UI-06 [P2-5]: AiBrowserCursorOverlay & MobilePortalModal classify all OpenCU cursor ops", () => {
  test("type_text, input_text, paste, press_key, key, set_value, perform_secondary_action & swipe map accurately", () => {
    const expectedMap: Record<string, string> = {
      type_text: "type",
      input_text: "type",
      paste: "type",
      press_key: "type",
      key: "type",
      set_value: "type",
      perform_secondary_action: "click",
      right_click: "click",
      secondary: "click",
      swipe: "drag",
      // Existing ops remain intact
      click: "click",
      tap: "click",
      dblclick: "dblclick",
      double_click: "dblclick",
      fill: "type",
      type: "type",
      press: "type",
      scroll: "scroll",
      wheel: "scroll",
      drag: "drag",
      drag_and_drop: "drag",
      hover: "hover",
      unknown_op: "move",
    };

    for (const [op, expected] of Object.entries(expectedMap)) {
      assert.equal(classifyCursorOp(op), expected, `Desktop classifyCursorOp(${op})`);
      assert.equal(classifyCursorOp(op.toUpperCase()), expected, `Desktop classifyCursorOp(${op.toUpperCase()})`);
      assert.equal(classifyMobileCursorOp(op), expected, `Mobile classifyMobileCursorOp(${op})`);
    }

    // SSR verify data-op & animations for OpenCU ops (zero SVG trail lines!)
    const now = Date.now();
    const stageRect = { left: 0, top: 0, width: 640, height: 400, scaleX: 1, scaleY: 1 };
    for (const [op, expectedKind] of [
      ["type_text", "type"],
      ["paste", "type"],
      ["press_key", "type"],
      ["set_value", "type"],
      ["perform_secondary_action", "click"],
      ["swipe", "drag"],
    ] as const) {
      const html = renderToStaticMarkup(
        React.createElement(AiBrowserCursorOverlay, {
          cursor: { x: 200, y: 150, viewportW: 640, viewportH: 400, op, label: "操作", at: now - 50 },
          ownership: "agentWorking",
          stageRect,
          surface: "full",
          portalId: "ptl-cu-op",
        }),
      );
      assert.match(html, new RegExp(`data-op="${expectedKind}"`), `SSR data-op for ${op}`);
      if (expectedKind === "type") assert.match(html, /aib-ghost-typing/);
      if (expectedKind === "click") assert.match(html, /aib-ghost-ripple/);
      assert.doesNotMatch(html, /aib-ghost-trail|<line\b|<circle\b/);
    }
  });
});

// ===========================================================================
// B-330-UI-07: MobilePortalModal clock-skew fix, input gating & CLI CU sessions
// ===========================================================================
describe("B-330-UI-07 [P1-8 & P2-5]: MobilePortalModal cursor clock-skew expiry, portal.input gate & unowned CLI CU visibility", () => {
  test("lastRawCursorByKey prevents skewed unchanged cursors from living forever, while fresh moves update cleanly", () => {
    const cache = new Map<string, MobileCursorClockEntry>();
    const t0 = 1_750_000_000_000;
    const skewedRemoteCursor: BrowserCursorOverlay = {
      x: 400,
      y: 300,
      viewportW: 1000,
      viewportH: 1000,
      op: "type_text",
      label: "输入文本",
      at: t0 - 45_000, // host clock 45s behind mobile clock!
    };

    // 1) First arrival at t0: clamped to t0 -> fresh & visible!
    const first = normalizeMobilePortalCursorClock(skewedRemoteCursor, "ptl-m1:cu", cache, t0);
    assert.equal(first?.at, t0);
    assert.equal(isFreshAiCursor(first, "agentWorking", t0 + 100), true);

    // 2) Same UNCHANGED raw remote cursor arrives again at t0 + 3000ms and t0 + 6000ms:
    //    MUST reuse cached normalizedAt (t0), NEVER re-stamp to t0+3000 or t0+6000!
    const repeat3s = normalizeMobilePortalCursorClock(skewedRemoteCursor, "ptl-m1:cu", cache, t0 + 3_000);
    assert.equal(repeat3s?.at, t0, "unchanged raw host cursor at +3s must preserve original normalizedAt");
    assert.equal(isFreshAiCursor(repeat3s, "agentWorking", t0 + 3_000), true);

    const repeat6s = normalizeMobilePortalCursorClock(skewedRemoteCursor, "ptl-m1:cu", cache, t0 + 6_000);
    assert.equal(repeat6s?.at, t0, "unchanged raw host cursor at +6s must NOT refresh timestamp");
    assert.equal(
      isFreshAiCursor(repeat6s, "agentWorking", t0 + 6_000),
      false,
      "idle skewed cursor must expire cleanly after 5,500ms instead of staying visible forever",
    );

    // 3) Genuine new cursor move arrives at t0 + 7000ms (still skewed -45s): re-stamps to t0 + 7000ms!
    const movedCursor: BrowserCursorOverlay = {
      ...skewedRemoteCursor,
      x: 520,
      y: 380,
      at: t0 - 38_000,
    };
    const afterMove = normalizeMobilePortalCursorClock(movedCursor, "ptl-m1:cu", cache, t0 + 7_000);
    assert.equal(afterMove?.at, t0 + 7_000);
    assert.equal(isFreshAiCursor(afterMove, "agentWorking", t0 + 7_100), true);

    // 4) normalizeIncomingPortalItemCursor normalizes BOTH computerUse.cursor & aiBrowserCursor
    const itemCache = new Map<string, MobileCursorClockEntry>();
    const cuPortal = makeCuPortal({
      id: "ptl-m-item",
      computerUse: {
        sessionId: "s-m",
        platform: "android",
        mode: "foreground",
        displayId: "0",
        ownership: "agentWorking",
        cursor: { ...skewedRemoteCursor },
      },
    });
    const norm1 = normalizeIncomingPortalItemCursor(cuPortal, itemCache, t0);
    assert.equal(norm1.computerUse?.cursor?.at, t0);
    const norm2 = normalizeIncomingPortalItemCursor(cuPortal, itemCache, t0 + 6_500);
    assert.equal(norm2.computerUse?.cursor?.at, t0);
    assert.equal(isFreshAiCursor(norm2.computerUse?.cursor, "agentWorking", t0 + 6_500), false);

    // 5) 500-step adversarial clock-skew storm (±2h, NaN, duplicate burst replays)
    const stormCache = new Map<string, MobileCursorClockEntry>();
    const rng = makeRng(0x3300_0007);
    for (let i = 0; i < 500; i += 1) {
      const baseLocal = t0 + i * 10_000;
      const skew = (i % 2 === 0 ? -1 : 1) * (1_000 + Math.floor(rng() * 7_200_000));
      const raw: BrowserCursorOverlay = {
        x: i,
        y: i + 1,
        viewportW: 1000,
        viewportH: 1000,
        op: "click",
        at: i % 17 === 0 ? Number.NaN : baseLocal + skew,
      };
      const firstNorm = normalizeMobilePortalCursorClock(raw, "storm:cu", stormCache, baseLocal);
      assert.equal(firstNorm?.at, baseLocal);
      // Duplicate replay 6,000ms later must NOT refresh!
      const replay = normalizeMobilePortalCursorClock(raw, "storm:cu", stormCache, baseLocal + 6_000);
      assert.equal(replay?.at, baseLocal);
      assert.equal(isFreshAiCursor(replay, "agentWorking", baseLocal + 6_000), false);
    }
  });

  test("MobilePortalModal gates portal.input on ownership === 'user' and includes unowned CLI Computer Use sessions", () => {
    const cuAgent = makeCuPortal({
      computerUse: { sessionId: "s", platform: "android", mode: "foreground", displayId: "0", ownership: "agentWorking" },
    });
    const cuHandoff = makeCuPortal({
      computerUse: { sessionId: "s", platform: "android", mode: "foreground", displayId: "0", ownership: "agentHandoff" },
    });
    const cuStopped = makeCuPortal({
      computerUse: { sessionId: "s", platform: "android", mode: "foreground", displayId: "0", ownership: "stoppedByPerson" },
    });
    const cuUser = makeCuPortal({
      computerUse: { sessionId: "s", platform: "android", mode: "foreground", displayId: "0", ownership: "user" },
    });

    for (const blocked of [cuAgent, cuHandoff, cuStopped]) {
      assert.equal(canSendMobilePortalInput(blocked, { type: "pointer" }), false);
      assert.equal(canSendMobilePortalInput(blocked, { type: "key" }), false);
      assert.equal(canSendMobilePortalInput(blocked, { type: "text" }), false);
      assert.equal(canSendMobilePortalInput(blocked, { type: "wheel" }), false);
      assert.equal(canSendMobilePortalInput(blocked, { type: "clipboard" }), false);
      // Stream control remains allowed
      assert.equal(canSendMobilePortalInput(blocked, { type: "ack" }), true);
      assert.equal(canSendMobilePortalInput(blocked, { type: "config" }), true);
      assert.equal(canSendMobilePortalInput(blocked, { type: "promptPermission" }), true);
    }
    assert.equal(canSendMobilePortalInput(cuUser, { type: "pointer" }), true);
    assert.equal(canSendMobilePortalInput(cuUser, { type: "key" }), true);
    assert.equal(canSendMobilePortalInput(cuUser, { type: "text" }), true);

    // Unowned CLI Computer Use visibility vs strict regular portal isolation
    assert.equal(
      isPortalVisibleForMobileAgent({ agentKey: undefined, computerUse: cuAgent.computerUse }, "h1/hc:t1"),
      true,
      "unowned CLI Computer Use session must surface on mobile",
    );
    assert.equal(
      isPortalVisibleForMobileAgent({ agentKey: "h1/hc:t1", computerUse: undefined }, "h1/hc:t1"),
      true,
    );
    assert.equal(
      isPortalVisibleForMobileAgent({ agentKey: "h1/hc:t2", computerUse: cuAgent.computerUse }, "h1/hc:t1"),
      false,
      "other agent's Computer Use session must stay isolated",
    );
    assert.equal(
      isPortalVisibleForMobileAgent({ agentKey: undefined, computerUse: undefined }, "h1/hc:t1"),
      false,
      "unowned regular non-CU window must stay isolated",
    );

    const mobileSrc = readRepo("apps/mobile/src/components/MobilePortalModal.tsx");
    assert.match(mobileSrc, /lastRawCursorByKeyRef/);
    assert.match(mobileSrc, /canSendMobilePortalInput\(/);
    assert.match(mobileSrc, /isPortalVisibleForMobileAgent\(/);
    // Preserve zero-emoji visual rule on mobile
    assert.equal(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(mobileSrc), false, "MobilePortalModal must contain zero emojis");
  });
});

// ===========================================================================
// B-330-UI-08: Mobile built-in wrapper pack license AGPL-3.0-only + MIT upstream
// ===========================================================================
describe("B-330-UI-08 [P2-5]: Mobile built-in Computer Use wrapper pack declares AGPL-3.0-only with MIT upstream", () => {
  test("MOBILE_BUILTIN_COMPUTER_USE_PACK has license='AGPL-3.0-only', upstream.license='MIT', and passes validatePluginPack", () => {
    assert.equal(MOBILE_BUILTIN_COMPUTER_USE_PACK.license, "AGPL-3.0-only");
    assert.equal(MOBILE_BUILTIN_COMPUTER_USE_PACK.upstream?.name, "Daily-AC/opencu");
    assert.equal(MOBILE_BUILTIN_COMPUTER_USE_PACK.upstream?.license, "MIT");
    assert.equal(OPENCU_UPSTREAM_ATTRIBUTION.license, "MIT");

    const validated = validatePluginPack(MOBILE_BUILTIN_COMPUTER_USE_PACK);
    assert.equal(validated.ok, true, `validatePluginPack failed: ${validated.ok ? "" : validated.errors.join("; ")}`);

    // Consistent with plugins/pocket/computer-use/README.md
    const readme = readRepo("plugins/pocket/computer-use/README.md");
    assert.match(readme, /AGPL-3\.0-only/);
    assert.match(readme, /MIT License/);
  });
});
