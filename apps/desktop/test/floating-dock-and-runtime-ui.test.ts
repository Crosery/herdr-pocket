/**
 * Comprehensive unit, SSR, chaos, and guardrail test suite for:
 *  1. Collapsible Top-Right Floating Overlay Dock (`floatingDock.ts`, `AiBrowserFloatingPiP.tsx`, `SessionPortalPiP.tsx`)
 *  2. Crowded Ports Filtering, Grouping, Sync `连接中…` Feedback & `perf.port_open` (`InstanceRuntimePopover.tsx`)
 *  3. Multi-Harness Client Fallback Todo Extraction (`extractClientFallbackTodoList` in `ChatRuntimePinBar.tsx`)
 *  4. Per-Instance Running Processes + Todo List UI, Crowded Trigger Folding & `ChatRuntimePinBar` SSR
 *
 * Run via `pnpm --dir apps/desktop test` OR standalone:
 *   node --test apps/desktop/test/floating-dock-and-runtime-ui.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, AgentListeningPort, ConvEvent, PortalItem } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(path.dirname(THIS_FILE), "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "../..");
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

function resolveDesktopPackageJson(): string {
  const localPkg = path.resolve(DESKTOP_ROOT, "package.json");
  if (existsSync(path.resolve(DESKTOP_ROOT, "node_modules"))) {
    return localPkg;
  }
  try {
    const dotGitPath = path.resolve(REPO_ROOT, ".git");
    if (existsSync(dotGitPath) && statSync(dotGitPath).isFile()) {
      const text = readFileSync(dotGitPath, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m?.[1]) {
        const gitDir = path.resolve(REPO_ROOT, m[1].trim());
        const commonDirFile = path.join(gitDir, "commondir");
        const mainRepoRoot = existsSync(commonDirFile)
          ? path.resolve(gitDir, readFileSync(commonDirFile, "utf8").trim(), "..")
          : path.resolve(gitDir, "..", "..", "..");
        const mainPkg = path.resolve(mainRepoRoot, "apps/desktop/package.json");
        if (existsSync(path.resolve(mainRepoRoot, "apps/desktop/node_modules"))) {
          return mainPkg;
        }
      }
    }
  } catch {
    // fall back to local package.json
  }
  return localPkg;
}

const DESKTOP_PKG_PATH = resolveDesktopPackageJson();
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-dock-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-dock-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-dock-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-dock-stub:asset", shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseUrl = new URL(baseSpec!, context.parentURL);
      const baseFs = fileURLToPath(baseUrl);
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }

    if (
      parentIsRepo &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("./") &&
      !specifier.startsWith("../") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("file:") &&
      !specifier.startsWith("herdr-dock-stub:")
    ) {
      try {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL });
      } catch {
        // fall through
      }
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url === "herdr-dock-stub:asset") {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-dock-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function invoke() { return null; }
          export function convertFileSrc(p) { return String(p ?? ""); }
        `,
      };
    }
    if (url === "herdr-dock-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function listen() { return () => {}; }
          export async function emit() {}
        `,
      };
    }
    if (url === "herdr-dock-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }

    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".ts") || cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const sourceText = readFileSync(fsPath, "utf8");
          const out = ts.transpileModule(sourceText, {
            fileName: fsPath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
    }

    return nextLoad(url, context);
  },
});

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");

const {
  AIB_PIP_COLLAPSED_HEIGHT_PX,
  FLOATING_DOCK_STORAGE_KEY,
  FLOATING_DOCK_WORKSPACE_KEY,
  MULTI_OVERLAY_AUTO_TUCK_THRESHOLD,
  clearFloatingAiBrowserLayer,
  clearFloatingPortalLayer,
  computeSecondaryOverlayOffsetPx,
  countTotalActiveFloatingOverlays,
  expandAll,
  floatingDockStore,
  hydrateFloatingDockFromStorage,
  resetFloatingDockForTest,
  selectFloatingOverlaySummary,
  setAgentFloatingTucked,
  shouldAutoTuckFloatingOverlays,
  toggleTuck,
  tuckAll,
  updateFloatingAiBrowserLayer,
  updateFloatingPortalLayer,
} = await import("../src/lib/floatingDock.ts");

const { AiBrowserFloatingPiP } = await import("../src/components/AiBrowserFloatingPiP.tsx");
const { SessionPortalPiP } = await import("../src/components/SessionPortalPiP.tsx");
const {
  CROWDED_PORTS_THRESHOLD,
  CROWDED_PROCESSES_THRESHOLD,
  CROWDED_TRIGGER_FOLD_THRESHOLD,
  InstanceRuntimePopover,
  InstanceRuntimePopoverContent,
  filterAndGroupPorts,
  filterRuntimeProcesses,
  filterTodoItems,
} = await import("../src/components/InstanceRuntimePopover.tsx");
const {
  CHAT_RUNTIME_PIN_STORAGE_KEY,
  ChatRuntimePinBar,
  extractClientFallbackTodoList,
  formatProcessCpu,
  formatProcessElapsed,
  formatProcessRss,
  readPinBarExpanded,
  writePinBarExpanded,
} = await import("../src/components/ChatRuntimePinBar.tsx");
const { ToastProvider, overlayStore } = await import("../src/components/PocketUI.tsx");
const { ingestPortalStreamEvent, resetPortalClientStateForTest } = await import("../src/lib/portalClient.ts");
const { shellStore } = await import("../src/shell/shellStore.ts");
const { settingsStore } = await import("../src/lib/store.ts");

function readDesktopFile(relPath: string): string {
  return readFileSync(path.resolve(DESKTOP_ROOT, relPath), "utf8");
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

function assertCleanPocketHtml(html: string, label: string): void {
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false, `${label} must contain zero emojis`);
  assert.equal(/<select\b(?![^>]*aria-hidden="true")/i.test(html), false, `${label} must not render raw <select>`);
  assert.equal(
    /<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']/i.test(html),
    false,
    `${label} must not render native OS checkbox/radio/range/color/date`,
  );
  assert.equal(/#(?:fff|000|ffffff|000000)\b/i.test(html), false, `${label} must not contain hardcoded #fff/#000`);
}

function installMockSessionStorage(): Map<string, string> {
  const backing = new Map<string, string>();
  const mock: Storage = {
    get length() {
      return backing.size;
    },
    clear() {
      backing.clear();
    },
    getItem(k: string) {
      return backing.has(k) ? backing.get(k)! : null;
    },
    key(i: number) {
      return [...backing.keys()][i] ?? null;
    },
    removeItem(k: string) {
      backing.delete(k);
    },
    setItem(k: string, v: string) {
      backing.set(k, String(v));
    },
  };
  Object.defineProperty(globalThis, "sessionStorage", {
    value: mock,
    configurable: true,
    writable: true,
  });
  return backing;
}

function makeAgent(overrides: Partial<Agent> & { runtime?: Record<string, unknown> } = {}): Agent {
  return {
    key: "host-a/hc:t1",
    deviceId: "host-a",
    source: "hc",
    localId: "t1",
    harness: "claude-code",
    title: "Builder Agent",
    cwd: "/work/herdr-pocket",
    status: "working",
    isShell: false,
    updatedAt: 1_750_000_000_000,
    ...overrides,
  } as Agent;
}

function makeAiBrowserPortal(overrides: Partial<PortalItem> = {}): PortalItem {
  return {
    id: "ptl-aib-1",
    hostId: "host-a",
    agentKey: "host-a/hc:t1",
    kind: "browser",
    title: "AI Research",
    url: "https://docs.example.com/guide",
    canInteract: true,
    aiBrowserSpaceId: "sp-1",
    aiBrowserOwnership: "agentWorking",
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function makeSessionWindowPortal(overrides: Partial<PortalItem> = {}): PortalItem {
  return {
    id: "ptl-win-1",
    hostId: "host-a",
    agentKey: "host-a/hc:t1",
    kind: "window",
    title: "Preview App",
    url: "http://localhost:5173",
    canInteract: true,
    createdAt: 1_100,
    updatedAt: 2_100,
    ...overrides,
  };
}

function makeToolCallEvent(id: string, name: string, input: unknown, tsMs: number, callId = `call-${id}`): ConvEvent {
  return {
    id,
    session: "sess-1",
    ts: tsMs,
    kind: "tool_call",
    call_id: callId,
    name,
    input,
  };
}

function makeToolResultEvent(id: string, callId: string, output: string, tsMs: number): ConvEvent {
  return {
    id,
    session: "sess-1",
    ts: tsMs,
    kind: "tool_result",
    call_id: callId,
    output,
    is_error: false,
  };
}

function resetAll(): void {
  resetFloatingDockForTest();
  resetPortalClientStateForTest();
  overlayStore.set({ open: 0 });
  settingsStore.set({ portalDisplayMode: "fan" });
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
  resetAll();
});

// ===========================================================================
// 1. Collapsible Top-Right Floating Overlay Dock & Zero-Overlap Stacking Math
// ===========================================================================

describe("1. Floating Overlay Coordinator (tuck/expand, auto-tuck, zero-overlap offset & SSR)", () => {
  test("single overlay defaults to expanded floating SSR, manual tuck hides canvas with 0px occlusion, and sessionStorage persists", () => {
    const backing = installMockSessionStorage();
    resetAll();

    // Fresh single-item SSR must stay expanded floating with all protected buttons & dims intact
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeAiBrowserPortal({ agentKey: undefined }),
        at: 1_000,
      },
      "host-a",
    );
    const expandedHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.match(expandedHtml, /data-layout="floating"/);
    assert.match(expandedHtml, /class="[^"]*aib-pip[^"]*is-below-head/);
    assert.match(expandedHtml, /width:352px/);
    assert.match(expandedHtml, /height:248px/);
    assert.match(expandedHtml, /展开标签/);
    assert.match(expandedHtml, /接管/);
    assert.match(expandedHtml, /收起/);
    assert.match(expandedHtml, /关闭浮窗/);
    assert.match(expandedHtml, /data-testid="aib-pip-tuck-btn"/);
    assert.match(expandedHtml, /收入顶栏（不遮挡）/);
    assertCleanPocketHtml(expandedHtml, "Expanded single-item AiBrowserFloatingPiP");

    // Explicit user tuck persists to sessionStorage and renders empty string (0px occlusion)
    const tucked = toggleTuck(FLOATING_DOCK_WORKSPACE_KEY);
    assert.equal(tucked, true);
    assert.ok(backing.get(FLOATING_DOCK_STORAGE_KEY)?.includes(FLOATING_DOCK_WORKSPACE_KEY));

    const tuckedHtml = renderToStaticMarkup(React.createElement(AiBrowserFloatingPiP));
    assert.equal(tuckedHtml, "", "tucked AiBrowserFloatingPiP must render null (0px canvas occlusion)");

    // Simulate reload hydration from sessionStorage
    floatingDockStore.set({ tuckedByAgent: {}, pinnedOpenByAgent: {}, layersByAgent: {} });
    hydrateFloatingDockFromStorage();
    assert.equal(floatingDockStore.get().tuckedByAgent[FLOATING_DOCK_WORKSPACE_KEY], true);

    // Toggle back to expand -> pins open and renders again
    assert.equal(toggleTuck(FLOATING_DOCK_WORKSPACE_KEY), false);
    assert.equal(floatingDockStore.get().pinnedOpenByAgent[FLOATING_DOCK_WORKSPACE_KEY], true);
    const restoredHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(AiBrowserFloatingPiP)),
    );
    assert.match(restoredHtml, /data-testid="ai-browser-floating-pip"/);
  });

  test("multi-overlay auto-tuck, urgentHandoff override, user-pin preservation, tuckAll/expandAll & zero-overlap offset math", () => {
    installMockSessionStorage();
    resetAll();
    const agentKey = "host-a/hc:t1";

    assert.equal(MULTI_OVERLAY_AUTO_TUCK_THRESHOLD, 2);

    // Pure helper matrix
    assert.equal(
      shouldAutoTuckFloatingOverlays({
        aiBrowserCount: 1,
        aiBrowserHeight: 248,
        aiBrowserExpanded: true,
        portalCount: 0,
        urgentHandoff: false,
      }),
      false,
      "single overlay must not auto-tuck",
    );
    assert.equal(
      shouldAutoTuckFloatingOverlays({
        aiBrowserCount: 1,
        aiBrowserHeight: 248,
        aiBrowserExpanded: true,
        portalCount: 1,
        urgentHandoff: false,
      }),
      true,
      "2 simultaneous overlay layers must auto-tuck",
    );
    assert.equal(
      shouldAutoTuckFloatingOverlays({
        aiBrowserCount: 2,
        aiBrowserHeight: 248,
        aiBrowserExpanded: true,
        portalCount: 1,
        urgentHandoff: true,
      }),
      false,
      "urgentHandoff must NEVER auto-tuck",
    );
    assert.equal(
      shouldAutoTuckFloatingOverlays(
        {
          aiBrowserCount: 1,
          aiBrowserHeight: 248,
          aiBrowserExpanded: true,
          portalCount: 1,
          urgentHandoff: false,
        },
        400,
        { pinnedOpen: true },
      ),
      false,
      "explicitly user-pinned overlays must not re-auto-tuck",
    );

    // Offset math prevents pixel collision
    assert.equal(
      computeSecondaryOverlayOffsetPx({
        aiBrowserCount: 0,
        aiBrowserHeight: 248,
        aiBrowserExpanded: true,
        portalCount: 1,
        urgentHandoff: false,
      }),
      0,
    );
    assert.equal(
      computeSecondaryOverlayOffsetPx({
        aiBrowserCount: 1,
        aiBrowserHeight: 248,
        aiBrowserExpanded: true,
        portalCount: 0,
        urgentHandoff: false,
      }),
      0,
    );
    assert.equal(
      computeSecondaryOverlayOffsetPx({
        aiBrowserCount: 1,
        aiBrowserHeight: 248,
        aiBrowserExpanded: true,
        portalCount: 1,
        urgentHandoff: false,
      }),
      254,
      "expanded 248px AI Browser PiP must clear SessionPortalPiP by 254px (12px gap)",
    );
    assert.equal(
      computeSecondaryOverlayOffsetPx({
        aiBrowserCount: 1,
        aiBrowserHeight: 400,
        aiBrowserExpanded: true,
        portalCount: 1,
        urgentHandoff: false,
      }),
      406,
      "portrait 400px AI Browser PiP must clear SessionPortalPiP by 406px",
    );
    assert.equal(
      computeSecondaryOverlayOffsetPx({
        aiBrowserCount: 1,
        aiBrowserHeight: 248,
        aiBrowserExpanded: false,
        portalCount: 1,
        urgentHandoff: false,
      }),
      AIB_PIP_COLLAPSED_HEIGHT_PX + 6,
      "collapsed AI Browser pill still clears SessionPortalPiP cleanly",
    );

    // Register layer 1 (AI Browser) -> stays expanded
    updateFloatingAiBrowserLayer(agentKey, {
      count: 1,
      height: 248,
      expanded: true,
      urgentHandoff: false,
    });
    assert.equal(selectFloatingOverlaySummary(floatingDockStore.get(), agentKey).tucked, false);

    // Register layer 2 (SessionPortal) -> reaches threshold 2 -> auto-tucks!
    updateFloatingPortalLayer(agentKey, { count: 1 });
    let summary = selectFloatingOverlaySummary(floatingDockStore.get(), agentKey);
    assert.equal(summary.totalCount, 2);
    assert.equal(summary.tucked, true);
    assert.equal(summary.secondaryOffsetPx, 0, "tucked layers need 0 canvas offset");

    // Urgent handoff overrides auto-tuck immediately
    updateFloatingAiBrowserLayer(agentKey, {
      count: 1,
      height: 248,
      expanded: true,
      urgentHandoff: true,
    });
    summary = selectFloatingOverlaySummary(floatingDockStore.get(), agentKey);
    assert.equal(summary.tucked, false, "urgentHandoff must surface immediately");
    assert.equal(summary.secondaryOffsetPx, 254);

    // Verify SessionPortalPiP SSR receives --aib-pip-clear-y:254px and 全部收起 button!
    const agent = makeAgent({ key: agentKey });
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: makeSessionWindowPortal({ agentKey }),
        at: 2_500,
      },
      "host-a",
    );
    const portalHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(SessionPortalPiP, {
          agent,
          visible: true,
          excludeAiBrowser: true,
          onExpandPortal: () => {},
        }),
      ),
    );
    assert.match(portalHtml, /has-aib-clear/);
    assert.match(portalHtml, /--aib-pip-clear-y:254px/);
    assert.match(portalHtml, /data-testid="session-portal-tuck-btn"/);
    assert.match(portalHtml, /全部收起/);
    assertCleanPocketHtml(portalHtml, "SessionPortalPiP with zero-overlap clearance");

    // Multi-agent tuckAll & expandAll
    updateFloatingPortalLayer("host-b/hc:t2", { count: 1 });
    assert.equal(countTotalActiveFloatingOverlays(floatingDockStore.get()), 3);
    tuckAll();
    assert.equal(floatingDockStore.get().tuckedByAgent[agentKey], true);
    assert.equal(floatingDockStore.get().tuckedByAgent["host-b/hc:t2"], true);

    const tuckedPortalHtml = renderToStaticMarkup(
      React.createElement(SessionPortalPiP, {
        agent,
        visible: true,
        excludeAiBrowser: true,
        onExpandPortal: () => {},
      }),
    );
    assert.equal(tuckedPortalHtml, "", "tucked SessionPortalPiP must render null");

    expandAll();
    assert.equal(floatingDockStore.get().tuckedByAgent[agentKey], false);
    assert.equal(floatingDockStore.get().tuckedByAgent["host-b/hc:t2"], false);
    assert.equal(floatingDockStore.get().pinnedOpenByAgent[agentKey], true);
  });

  test("2,000-step multi-agent floating overlay chaos stress maintains zero leaks and valid offsets", () => {
    installMockSessionStorage();
    resetAll();
    const rng = makeRng(0x2026_0313);
    const keys = ["h1/hc:a1", "h1/hc:a2", "h2/hc:b1", "h3/hc:c1"];

    for (let step = 0; step < 2_000; step += 1) {
      const key = keys[Math.floor(rng() * keys.length)]!;
      const op = Math.floor(rng() * 6);
      if (op === 0) {
        updateFloatingAiBrowserLayer(key, {
          count: Math.floor(rng() * 4),
          height: 180 + Math.floor(rng() * 320),
          expanded: rng() > 0.25,
          urgentHandoff: rng() > 0.85,
          paneWidth: 320 + Math.floor(rng() * 1200),
        });
      } else if (op === 1) {
        updateFloatingPortalLayer(key, {
          count: Math.floor(rng() * 4),
          paneWidth: 320 + Math.floor(rng() * 1200),
        });
      } else if (op === 2) {
        toggleTuck(key);
      } else if (op === 3) {
        tuckAll();
      } else if (op === 4) {
        expandAll();
      } else {
        clearFloatingAiBrowserLayer(key);
        clearFloatingPortalLayer(key);
      }

      const st = floatingDockStore.get();
      for (const [k, layer] of Object.entries(st.layersByAgent)) {
        assert.ok(layer.aiBrowserCount + layer.portalCount > 0, `step ${step}: empty layer leaked for ${k}`);
        const off = computeSecondaryOverlayOffsetPx(layer);
        assert.ok(Number.isFinite(off) && off >= 0, `step ${step}: invalid offset ${off}`);
        if (layer.aiBrowserCount > 0 && layer.portalCount > 0) {
          assert.ok(off > 0, `step ${step}: dual-layer offset must be positive`);
        }
      }
    }

    // Drain all agents -> layersByAgent must be completely empty
    for (const key of keys) {
      clearFloatingAiBrowserLayer(key);
      clearFloatingPortalLayer(key);
    }
    assert.deepEqual(floatingDockStore.get().layersByAgent, {});
  });
});

// ===========================================================================
// 2. Crowded Ports (20+ Ports) Filtering, Grouping & Sync Feedback
// ===========================================================================

describe("2. Crowded Ports (24 ports) filtering, grouping, sync 连接中… & perf.port_open", () => {
  test("filterAndGroupPorts handles 24 mixed HTTP/TCP direct & cwd ports cleanly and SSR renders search + chips + collapsible group", () => {
    const ports: AgentListeningPort[] = [];
    for (let i = 0; i < 14; i += 1) {
      ports.push({
        pid: 10_000 + i,
        port: 3_000 + i,
        processName: i % 2 === 0 ? "vite" : "next-server",
        host: "127.0.0.1",
        protocol: "http",
        title: `Web Service ${i}`,
        url: `http://localhost:${3_000 + i}`,
      });
    }
    for (let i = 0; i < 10; i += 1) {
      ports.push({
        pid: 20_000 + i,
        port: 5_400 + i,
        processName: i % 2 === 0 ? "postgres" : "redis-server",
        host: "127.0.0.1",
        protocol: i % 3 === 0 ? "http" : "tcp",
        title: i % 3 === 0 ? `Admin UI ${i}` : undefined,
        source: "cwd",
      });
    }

    assert.equal(CROWDED_PORTS_THRESHOLD, 4);
    assert.equal(ports.length, 24);

    const allRes = filterAndGroupPorts(ports, { query: "", protocolFilter: "all" });
    assert.equal(allRes.allFiltered.length, 24);
    assert.equal(allRes.directPorts.length, 14);
    assert.equal(allRes.cwdPorts.length, 10);

    const httpOnly = filterAndGroupPorts(ports, { query: "", protocolFilter: "http" });
    assert.equal(httpOnly.directPorts.length, 14);
    assert.equal(httpOnly.cwdPorts.length, 4);
    assert.ok(httpOnly.allFiltered.every((p) => p.protocol === "http"));

    const tcpOnly = filterAndGroupPorts(ports, { query: "", protocolFilter: "tcp" });
    assert.equal(tcpOnly.directPorts.length, 0);
    assert.equal(tcpOnly.cwdPorts.length, 6);
    assert.ok(tcpOnly.allFiltered.every((p) => p.protocol === "tcp"));

    const byPort = filterAndGroupPorts(ports, { query: ":3005", protocolFilter: "all" });
    assert.deepEqual(
      byPort.allFiltered.map((p) => p.port),
      [3005],
    );

    const byProc = filterAndGroupPorts(ports, { query: "redis", protocolFilter: "tcp" });
    assert.ok(byProc.cwdPorts.length > 0);
    assert.ok(byProc.allFiltered.every((p) => p.processName === "redis-server"));

    // SSR of crowded ports tab with active synchronous opening state
    const html = renderToStaticMarkup(
      React.createElement(InstanceRuntimePopoverContent, {
        agent: makeAgent({ listeningPorts: ports }),
        activeTab: "ports",
        onSelectTab: () => {},
        onRefreshActiveTab: () => {},
        refreshing: false,
        ports,
        portsLoading: false,
        portsUnsupported: false,
        portQuery: "",
        onPortQueryChange: () => {},
        portProtocolFilter: "all",
        onPortProtocolFilterChange: () => {},
        cwdGroupOpen: true,
        onToggleCwdGroup: () => {},
        isLocalHost: false,
        portOpenUi: { openingPort: 3000, statusText: "正在连接端口 :3000…" },
        stoppingPort: null,
        onOpenPreview: () => {},
        onCopyUrl: () => {},
        onStopPort: () => {},
        processes: [],
        procQuery: "",
        onProcQueryChange: () => {},
        runtimeLoading: false,
        runtimeUnsupported: false,
        todoList: null,
        todoFilter: "all",
        onTodoFilterChange: () => {},
        subs: [],
        filteredSubs: [],
        subTotalCount: 0,
        workingCount: 0,
        subsLoading: false,
        showSubsTab: false,
        subQuery: "",
        onSubQueryChange: () => {},
        onlyWorking: false,
        onToggleOnlyWorking: () => {},
        expanded: new Set(),
        childrenMap: {},
        loadingMap: {},
        now: Date.now(),
        onToggleBranch: () => {},
        onSelectSub: () => {},
        onOpenAside: () => {},
        closeMenu: () => {},
      }),
    );

    assert.match(html, /data-testid="crowded-ports-toolbar"/);
    assert.match(html, /全部/);
    assert.match(html, /HTTP/);
    assert.match(html, /TCP/);
    assert.match(html, /data-testid="crowded-ports-cwd-group"/);
    assert.match(html, /项目进程/);
    assert.match(html, /连接中…/);
    assertCleanPocketHtml(html, "Crowded 24-port Inspector SSR");

    // Static invariant verification on InstanceRuntimePopover.tsx
    const instSrc = readDesktopFile("src/components/InstanceRuntimePopover.tsx");
    assert.match(instSrc, /perf\.port_open/);
    assert.match(instSrc, /transitionPortOpenState/);
    assert.equal(instSrc.includes("<Bot "), true);
    assert.equal(instSrc.includes("<Radio "), true);
    assert.equal(instSrc.includes("GitBranch"), false);
    assert.match(instSrc, /p\.source === "cwd"/);
  });
});

// ===========================================================================
// 3. Multi-Harness extractClientFallbackTodoList
// ===========================================================================

describe("3. Multi-harness extractClientFallbackTodoList (Claude, Codex, Antigravity, OpenCode, Gemini, Cline/Roo)", () => {
  test("Claude Code TodoWrite (object + JSON string replacement)", () => {
    const events: ConvEvent[] = [
      makeToolCallEvent(
        "e1",
        "TodoWrite",
        {
          todos: [
            { id: "1", content: "Inspect codebase", status: "in_progress", priority: "high" },
            { id: "2", content: "Write tests", status: "pending" },
          ],
        },
        1_000,
      ),
      makeToolCallEvent(
        "e2",
        "todo_write",
        JSON.stringify({
          todos: [
            { id: "1", content: "Inspect codebase", status: "completed", priority: "high" },
            { id: "2", content: "Write tests", status: "in_progress", activeForm: "Writing tests" },
            { id: "3", content: "Run CI", status: "pending" },
          ],
        }),
        2_000,
      ),
    ];

    const list = extractClientFallbackTodoList(events, "claude-code");
    assert.ok(list);
    assert.equal(list.harness, "claude-code");
    assert.equal(list.source, "todo_write");
    assert.equal(list.updatedAt, 2_000);
    assert.deepEqual(list.summary, { total: 3, completed: 1, inProgress: 1, pending: 1 });
    assert.equal(list.items[1]?.activeForm, "Writing tests");
    assert.equal(list.items[0]?.priority, "high");
  });

  test("Claude Code incremental TaskCreate / TaskUpdate with result ID parsing and deletion", () => {
    const events: ConvEvent[] = [
      makeToolCallEvent(
        "c1",
        "TaskCreate",
        { subject: "Build floating dock", activeForm: "Building floating dock", priority: "p0" },
        1_000,
        "call-tc-1",
      ),
      makeToolResultEvent("r1", "call-tc-1", "Task #1 created successfully", 1_050),
      makeToolCallEvent("c2", "TaskCreate", { subject: "Add crowded ports filter" }, 1_100, "call-tc-2"),
      makeToolResultEvent("r2", "call-tc-2", '{"id":"2"}', 1_150),
      makeToolCallEvent("c3", "TaskCreate", { subject: "Obsolete scratch step" }, 1_200, "call-tc-3"),
      makeToolResultEvent("r3", "call-tc-3", "Task #3 created", 1_250),
      makeToolCallEvent("c4", "TaskUpdate", { taskId: "1", status: "completed" }, 2_000),
      makeToolCallEvent("c5", "TaskUpdate", { taskId: "2", status: "in_progress", activeForm: "Filtering ports" }, 2_100),
      makeToolCallEvent("c6", "TaskUpdate", { taskId: "3", status: "deleted" }, 2_200),
    ];

    const list = extractClientFallbackTodoList(events, "claude-code");
    assert.ok(list);
    assert.equal(list.items.length, 2);
    assert.deepEqual(list.summary, { total: 2, completed: 1, inProgress: 1, pending: 0 });
    assert.equal(list.items[0]?.id, "1");
    assert.equal(list.items[0]?.status, "completed");
    assert.equal(list.items[1]?.id, "2");
    assert.equal(list.items[1]?.status, "in_progress");
    assert.equal(list.items[1]?.activeForm, "Filtering ports");
  });

  test("Codex update_plan, Antigravity update_steps, OpenCode todowrite, Gemini write_todos, and Cline/Roo Markdown update_todo_list", () => {
    // Codex update_plan
    const codex = extractClientFallbackTodoList(
      [
        makeToolCallEvent(
          "cx1",
          "update_plan",
          {
            explanation: "Rolling out runtime dock",
            plan: [
              { step: "Add floatingDock store", status: "completed" },
              { step: "Wire PiP components", status: "in_progress" },
              { step: "Verify guardrails", status: "pending" },
            ],
          },
          3_000,
        ),
      ],
      "codex",
    );
    assert.ok(codex);
    assert.equal(codex.source, "update_plan");
    assert.deepEqual(codex.summary, { total: 3, completed: 1, inProgress: 1, pending: 1 });

    // Antigravity default_api:update_steps (maps done -> completed, skipped/failed -> cancelled)
    const agy = extractClientFallbackTodoList(
      [
        makeToolCallEvent(
          "ag1",
          "default_api:update_steps",
          {
            steps: [
              { title: "Read UI rules", status: "done" },
              { title: "Implement runtime inspector", status: "in_progress" },
              { title: "Legacy fallback", status: "skipped" },
              { title: "Run verification", status: "pending" },
            ],
          },
          4_000,
        ),
      ],
      "antigravity",
    );
    assert.ok(agy);
    assert.equal(agy.source, "update_steps");
    assert.deepEqual(agy.summary, { total: 4, completed: 1, inProgress: 1, pending: 1 });
    assert.equal(agy.items[2]?.status, "cancelled");

    // OpenCode todowrite
    const opencode = extractClientFallbackTodoList(
      [
        makeToolCallEvent(
          "oc1",
          "todowrite",
          {
            todos: [
              { id: "a", content: "Refactor CSS tokens", status: "completed" },
              { id: "b", content: "Check dark mode", status: "in_progress" },
            ],
          },
          5_000,
        ),
      ],
      "opencode",
    );
    assert.ok(opencode);
    assert.equal(opencode.source, "todowrite");
    assert.deepEqual(opencode.summary, { total: 2, completed: 1, inProgress: 1, pending: 0 });

    // Gemini CLI write_todos (`description` field)
    const gemini = extractClientFallbackTodoList(
      [
        makeToolCallEvent(
          "gm1",
          "write_todos",
          {
            todos: [
              { description: "Audit token variables", status: "completed" },
              { description: "Add pin bar tests", status: "in_progress" },
              { description: "Publish release notes", status: "cancelled" },
            ],
          },
          6_000,
        ),
      ],
      "gemini-cli",
    );
    assert.ok(gemini);
    assert.equal(gemini.source, "write_todos");
    assert.equal(gemini.items[0]?.content, "Audit token variables");
    assert.equal(gemini.items[2]?.status, "cancelled");
    assert.deepEqual(gemini.summary, { total: 3, completed: 1, inProgress: 1, pending: 0 });

    // Cline / Roo Code Markdown update_todo_list
    const cline = extractClientFallbackTodoList(
      [
        makeToolCallEvent(
          "cl1",
          "update_todo_list",
          {
            todos: [
              "- [x] Inspect design rules",
              "- [-] Implement ChatRuntimePinBar",
              "- [ ] Run typecheck & tests",
              "4. [!] Cancelled optional step",
            ].join("\n"),
          },
          7_000,
        ),
      ],
      "cline",
    );
    assert.ok(cline);
    assert.equal(cline.source, "update_todo_list");
    assert.deepEqual(
      cline.items.map((it) => [it.content, it.status]),
      [
        ["Inspect design rules", "completed"],
        ["Implement ChatRuntimePinBar", "in_progress"],
        ["Run typecheck & tests", "pending"],
        ["Cancelled optional step", "cancelled"],
      ],
    );
    assert.deepEqual(cline.summary, { total: 4, completed: 1, inProgress: 1, pending: 1 });
  });

  test("handles malformed payloads, empty streams, and 500-item floods safely without throwing", () => {
    assert.equal(extractClientFallbackTodoList([], "claude-code"), null);
    assert.equal(
      extractClientFallbackTodoList([makeToolCallEvent("bad1", "TodoWrite", "{not valid json", 100)], "claude-code"),
      null,
    );
    assert.equal(
      extractClientFallbackTodoList([makeToolCallEvent("empty1", "TodoWrite", { todos: [] }, 200)], "claude-code"),
      null,
    );

    const hugeTodos = Array.from({ length: 500 }, (_, i) => ({
      id: `t-${i}`,
      content: `Step ${i}`,
      status: i < 10 ? "completed" : "pending",
    }));
    const capped = extractClientFallbackTodoList(
      [makeToolCallEvent("big1", "TodoWrite", { todos: hugeTodos }, 300)],
      "claude-code",
    );
    assert.ok(capped);
    assert.equal(capped.items.length, 200, "fallback todo list must cap safely at 200 items");
    assert.equal(capped.summary.completed, 10);
  });
});

// ===========================================================================
// 4. InstanceRuntimePopover, ChatRuntimePinBar SSR & Light/Dark Guardrails
// ===========================================================================

describe("4. InstanceRuntimePopover (4-tab + folding), ChatRuntimePinBar SSR & Design Token Guardrails", () => {
  const sampleProcs = [
    {
      pid: 41001,
      ppid: 41000,
      name: "vite",
      command: "node ./node_modules/.bin/vite --port 5173",
      elapsedSec: 125,
      cpuPct: 4.2,
      rssKb: 131_072,
      state: "S",
      ports: [5173],
    },
    {
      pid: 41002,
      ppid: 41000,
      name: "vitest",
      command: "node ./node_modules/.bin/vitest --watch",
      elapsedSec: 45,
      cpuPct: 18.6,
      rssKb: 262_144,
      state: "R",
    },
    {
      pid: 41003,
      ppid: 41000,
      name: "esbuild",
      command: "esbuild --service=0.25",
      elapsedSec: 3_720,
      cpuPct: 0.4,
      rssKb: 48_000,
      state: "S",
    },
    {
      pid: 41004,
      ppid: 41000,
      name: "tsc",
      command: "node tsc --watch",
      elapsedSec: 12,
      cpuPct: 22.1,
      rssKb: 524_288,
      state: "R",
    },
    {
      pid: 41005,
      ppid: 41000,
      name: "python3",
      command: "python3 -m http.server 8080",
      elapsedSec: 90,
      cpuPct: 1.0,
      rssKb: 24_576,
      state: "S",
      ports: [8080],
    },
  ];

  const sampleTodoList = {
    items: [
      { id: "1", content: "Create floatingDock coordinator", status: "completed" as const },
      {
        id: "2",
        content: "Upgrade InstanceRuntimePopover",
        status: "in_progress" as const,
        activeForm: "Adding 4-tab inspector & crowded ports filter",
        priority: "high",
      },
      { id: "3", content: "Run full desktop verification", status: "pending" as const },
    ],
    source: "TodoWrite",
    harness: "claude-code",
    updatedAt: 1_750_000_000_000,
    summary: { total: 3, completed: 1, inProgress: 1, pending: 1 },
  };

  test("InstanceRuntimePopover trigger renders Floating Overlay Dock capsule and folds >= 3 categories cleanly", () => {
    installMockSessionStorage();
    resetAll();

    // Idle agent with 0 categories & 0 overlays -> renders nothing
    const idleHtml = renderToStaticMarkup(React.createElement(InstanceRuntimePopover, { agent: makeAgent() }));
    assert.equal(idleHtml, "");

    // Overlay-only agent -> renders Floating Overlay Dock capsule (.inst-btn.overlays)
    updateFloatingAiBrowserLayer("host-a/hc:t1", {
      count: 1,
      height: 248,
      expanded: true,
      urgentHandoff: false,
    });
    setAgentFloatingTucked("host-a/hc:t1", true);
    const overlayOnlyHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: makeAgent() })),
    );
    assert.match(overlayOnlyHtml, /data-testid="inst-overlays-dock-btn"/);
    assert.match(overlayOnlyHtml, /inst-btn overlays is-tucked/);
    assertCleanPocketHtml(overlayOnlyHtml, "InstanceRuntimePopover overlay-only capsule");

    // Urgent handoff switches dock capsule to amber .is-urgent
    updateFloatingAiBrowserLayer("host-a/hc:t1", {
      count: 2,
      height: 248,
      expanded: true,
      urgentHandoff: true,
    });
    const urgentOverlayHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: makeAgent() })),
    );
    assert.match(urgentOverlayHtml, /inst-btn overlays is-urgent/);
    assert.match(urgentOverlayHtml, />2</);

    // >= 3 runtime categories folds into single summary capsule + separate overlays capsule
    assert.equal(CROWDED_TRIGGER_FOLD_THRESHOLD, 3);
    const crowdedAgent = makeAgent({
      listeningPorts: [
        { pid: 41001, port: 5173, processName: "vite", host: "127.0.0.1", protocol: "http", title: "App" },
      ],
      subagents: 2,
      runtime: {
        processes: sampleProcs,
        todoList: sampleTodoList,
      },
    });
    const foldedHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: crowdedAgent })),
    );
    assert.match(foldedHtml, /data-testid="inst-summary-folded"/);
    assert.match(foldedHtml, /data-testid="inst-overlays-dock-btn"/);
    assert.match(foldedHtml, /1\/3/);
    assertCleanPocketHtml(foldedHtml, "InstanceRuntimePopover folded summary capsule");

    // 2 runtime categories enables narrow container-query fallback folding
    const dualAgent = makeAgent({
      listeningPorts: [
        { pid: 41001, port: 5173, processName: "vite", host: "127.0.0.1", protocol: "http", title: "App" },
      ],
      subagents: 2,
    });
    const dualHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: dualAgent })),
    );
    assert.match(dualHtml, /can-narrow-fold/);
    assert.match(dualHtml, /data-testid="inst-summary-narrow"/);
    assert.match(dualHtml, /:5173/);
    assertCleanPocketHtml(dualHtml, "InstanceRuntimePopover dual-category narrow-fold");
  });

  test("InstanceRuntimePopoverContent SSR renders Processes tab (>= 5 search + metrics) and Todos tab (filters + progress)", () => {
    assert.equal(CROWDED_PROCESSES_THRESHOLD, 5);
    assert.equal(formatProcessElapsed(125), "2m 5s");
    assert.equal(formatProcessElapsed(3_720), "1h 2m");
    assert.equal(formatProcessRss(131_072), "128 MB");
    assert.equal(formatProcessCpu(4.24), "4.2%");
    assert.equal(filterRuntimeProcesses(sampleProcs, "5173").length, 1);
    assert.equal(filterRuntimeProcesses(sampleProcs, "vitest").length, 1);
    assert.equal(filterTodoItems(sampleTodoList.items, "in_progress").length, 1);
    assert.equal(filterTodoItems(sampleTodoList.items, "completed").length, 1);

    const commonProps = {
      agent: makeAgent(),
      onSelectTab: () => {},
      onRefreshActiveTab: () => {},
      refreshing: false,
      ports: [],
      portsLoading: false,
      portsUnsupported: false,
      portQuery: "",
      onPortQueryChange: () => {},
      portProtocolFilter: "all" as const,
      onPortProtocolFilterChange: () => {},
      cwdGroupOpen: true,
      onToggleCwdGroup: () => {},
      isLocalHost: true,
      portOpenUi: { openingPort: null, statusText: null },
      stoppingPort: null,
      onOpenPreview: () => {},
      onCopyUrl: () => {},
      onStopPort: () => {},
      processes: sampleProcs,
      procQuery: "",
      onProcQueryChange: () => {},
      runtimeLoading: false,
      runtimeUnsupported: false,
      todoList: sampleTodoList,
      todoFilter: "all" as const,
      onTodoFilterChange: () => {},
      subs: [],
      filteredSubs: [],
      subTotalCount: 0,
      workingCount: 0,
      subsLoading: false,
      showSubsTab: false,
      subQuery: "",
      onSubQueryChange: () => {},
      onlyWorking: false,
      onToggleOnlyWorking: () => {},
      expanded: new Set<string>(),
      childrenMap: {},
      loadingMap: {},
      now: Date.now(),
      onToggleBranch: () => {},
      onSelectSub: () => {},
      onOpenAside: () => {},
      closeMenu: () => {},
    };

    const procHtml = renderToStaticMarkup(
      React.createElement(InstanceRuntimePopoverContent, { ...commonProps, activeTab: "processes" }),
    );
    assert.match(procHtml, /筛选运行中进程/);
    assert.match(procHtml, /PID 41001/);
    assert.match(procHtml, /2m 5s/);
    assert.match(procHtml, /4\.2%/);
    assert.match(procHtml, /128 MB/);
    assert.match(procHtml, /:5173/);
    assertCleanPocketHtml(procHtml, "Processes Tab SSR");

    const todoHtml = renderToStaticMarkup(
      React.createElement(InstanceRuntimePopoverContent, { ...commonProps, activeTab: "todos" }),
    );
    assert.match(todoHtml, /TodoWrite/);
    assert.match(todoHtml, /1\/3/);
    assert.match(todoHtml, /进行中 1/);
    assert.match(todoHtml, /待办 1/);
    assert.match(todoHtml, /已完成 1/);
    assert.match(todoHtml, /Adding 4-tab inspector/);
    assert.match(todoHtml, /high/);
    assertCleanPocketHtml(todoHtml, "Todos Tab SSR");
  });

  test("ChatRuntimePinBar hides when empty, renders 1-line collapsed & expanded drawer SSR, supports fallbackTodoList & persists per agent", () => {
    const backing = installMockSessionStorage();

    // Empty -> returns null
    const emptyHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, { agent: makeAgent() }),
    );
    assert.equal(emptyHtml, "");

    // Persistence helpers
    assert.equal(readPinBarExpanded("host-a/hc:t1"), false);
    writePinBarExpanded("host-a/hc:t1", true);
    assert.equal(readPinBarExpanded("host-a/hc:t1"), true);
    assert.ok(backing.get(CHAT_RUNTIME_PIN_STORAGE_KEY)?.includes("host-a/hc:t1"));

    // Process-only agent -> bottom tray stays hidden (processes live in the top segmented rail)
    const procOnlyHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, {
        agent: makeAgent({ runtime: { processes: sampleProcs.slice(0, 2) } }),
      }),
    );
    assert.equal(procOnlyHtml, "");

    // Collapsed 1-line bar using fallbackTodoList (older host without agent.runtime); tasks-only (no process duplication)
    const collapsedHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, {
        agent: makeAgent({ runtime: { processes: sampleProcs.slice(0, 2) } }),
        fallbackTodoList: sampleTodoList,
        defaultExpanded: false,
        onOpenInspector: () => {},
      }),
    );
    assert.match(collapsedHtml, /data-testid="chat-runtime-pin-bar"/);
    assert.doesNotMatch(collapsedHtml, /data-testid="chat-runtime-pin-drawer"/);
    assert.match(collapsedHtml, /任务/);
    assert.match(collapsedHtml, /1\/3/);
    assert.match(collapsedHtml, /Adding 4-tab inspector/);
    assert.doesNotMatch(collapsedHtml, /进程/);
    assertCleanPocketHtml(collapsedHtml, "ChatRuntimePinBar collapsed SSR");

    // Expanded drawer shows full task checklist directly without process tab clutter
    const expandedHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, {
        agent: makeAgent({ runtime: { processes: sampleProcs.slice(0, 2), todoList: sampleTodoList } }),
        defaultExpanded: true,
        onOpenInspector: () => {},
      }),
    );
    assert.match(expandedHtml, /data-testid="chat-runtime-pin-drawer"/);
    assert.match(expandedHtml, /任务清单/);
    assert.doesNotMatch(expandedHtml, /运行进程/);
    assert.match(expandedHtml, /Create floatingDock coordinator/);
    assert.match(expandedHtml, /Upgrade InstanceRuntimePopover/);
    assertCleanPocketHtml(expandedHtml, "ChatRuntimePinBar expanded SSR");
  });

  test("runtime-dock.css and all new/edited UI files obey Light/Dark semantic tokens, zero emojis, zero raw controls & container queries", () => {
    const dockCss = readDesktopFile("src/styles/runtime-dock.css");
    assert.match(dockCss, /@container panehead \(max-width:\s*440px\)/);
    assert.match(dockCss, /height:\s*28px/);
    assert.match(dockCss, /max-height:\s*min\(480px,\s*60vh\)/);
    assert.equal(/#(?:[0-9a-f]{3}|[0-9a-f]{6})\b/i.test(dockCss), false, "runtime-dock.css must use semantic CSS tokens, zero hex literals");

    for (const rel of [
      "src/lib/floatingDock.ts",
      "src/components/InstanceRuntimePopover.tsx",
      "src/components/ChatRuntimePinBar.tsx",
      "src/components/AiBrowserFloatingPiP.tsx",
      "src/components/SessionPortalPiP.tsx",
      "src/styles/runtime-dock.css",
    ]) {
      const src = readDesktopFile(rel);
      assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `${rel} must contain ZERO emojis`);
      assert.equal(/<(?:select|option)\b/.test(src), false, `${rel} must contain ZERO native <select>/<option>`);
      assert.equal(
        /<input\b[^>]*\btype\s*=\s*["'](?:checkbox|radio|range|color|date)["']/.test(src),
        false,
        `${rel} must contain ZERO raw native checkbox/radio/range/color/date inputs`,
      );
      assert.equal(/\bwindow\.(?:confirm|alert|prompt)\s*\(/.test(src), false, `${rel} must contain ZERO native confirm/alert/prompt`);
    }
  });

  test("regression (React #185): selectFloatingOverlaySummary returns referentially stable snapshots for useSyncExternalStore", () => {
    resetFloatingDockForTest();
    const stateA = floatingDockStore.get();
    const s1 = selectFloatingOverlaySummary(stateA, "host-a/hc:t1");
    const s2 = selectFloatingOverlaySummary(stateA, "host-a/hc:t1");
    assert.equal(Object.is(s1, s2), true, "identical state+key must return exact same object reference");

    updateFloatingAiBrowserLayer("host-a/hc:t1", {
      count: 1,
      height: 240,
      expanded: true,
      urgentHandoff: false,
      paneWidth: 900,
    });
    const stateB = floatingDockStore.get();
    const s3 = selectFloatingOverlaySummary(stateB, "host-a/hc:t1");
    const s4 = selectFloatingOverlaySummary(stateB, "host-a/hc:t1");
    assert.equal(Object.is(s3, s4), true, "updated state+key must also be memoized");
    assert.equal(Object.is(s1, s3), false, "new state must produce an updated summary snapshot");
    assert.equal(s3.totalCount, 1);

    // InstanceRuntimePopover must not pass an unmemoized selector directly to floatingDockStore.use
    const popSrc = readDesktopFile("src/components/InstanceRuntimePopover.tsx");
    assert.doesNotMatch(
      popSrc,
      /floatingDockStore\.use\(\s*\(\s*s\s*\)\s*=>\s*selectFloatingOverlaySummary\s*\(/,
      "InstanceRuntimePopover must derive overlaySummary via useMemo rather than allocating inside store.use",
    );

    // SessionPortalPiP must guard secondaryOffsetPx so non-rightmost split panes do not shift downward
    const portalSrc = readDesktopFile("src/components/SessionPortalPiP.tsx");
    assert.match(portalSrc, /AIB_RIGHT_EDGE_OVERLAP_TOLERANCE_PX/);
    assert.match(portalSrc, /sharesMainRightEdge/);
  });
});
