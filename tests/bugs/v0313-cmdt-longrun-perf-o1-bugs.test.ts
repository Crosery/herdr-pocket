/**
 * Permanent regression & adversarial stress suite for v0.3.13-beta.2:
 * Long-run `Cmd+T` O(1) speed, bounded hot-DOM mounting, zero-reflow geometry cache,
 * zero-no-op store broadcasts, honest `perf.cmd_t` telemetry, and `hostd` spawn/spaces stability.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "../..");
const DESKTOP_ROOT = path.resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = path.resolve(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-o1-stub:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-o1-stub:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-o1-stub:tauri-noop", shortCircuit: true };
    if (specifier === "@xterm/xterm") return { url: "herdr-o1-stub:xterm", shortCircuit: true };
    if (specifier.startsWith("@xterm/addon-")) return { url: "herdr-o1-stub:xterm-addon", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-o1-stub:asset", shortCircuit: true };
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
      const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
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
      !specifier.startsWith("herdr-o1-stub:")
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
    if (url === "herdr-o1-stub:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-o1-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-o1-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-o1-stub:tauri-noop") return { format: "module", shortCircuit: true, source: "export default {};" };
    if (url === "herdr-o1-stub:xterm") {
      return { format: "module", shortCircuit: true, source: "export class Terminal { constructor() {} }" };
    }
    if (url === "herdr-o1-stub:xterm-addon") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          "export class FitAddon {} export class SearchAddon {} export class Unicode11Addon {} export class WebLinksAddon {} export class WebglAddon {} export class ImageAddon {} export default {};",
      };
    }
    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".ts") || cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const out = ts.transpileModule(readFileSync(fsPath, "utf8"), {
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

const { createStore, getAgentByKeyIndex, allAgents, lookupAgentByKey } = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/store.ts")).href
)) as typeof import("../../apps/desktop/src/lib/store");

const {
  recordActiveTerminalPaneBox,
  getCachedActiveTerminalPaneBox,
  invalidateActiveTerminalPaneBox,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/terminalGrid.ts")).href
)) as typeof import("../../apps/desktop/src/lib/terminalGrid");

const {
  MAX_HOT_MOUNTED_AGENT_TABS,
  MAX_HOT_MOUNTED_NON_AGENT_TABS,
  TAB_FLIP_MAX_ANIMATED_TABS,
  selectHotMountedTabIds,
  shouldSkipTabStripFlip,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/shell/ShellWork.tsx")).href
)) as typeof import("../../apps/desktop/src/shell/ShellWork");

const {
  startCmdTTrace,
  markCmdTJsCommit,
  markCmdTOptimisticPaint,
  markCmdTRpcDone,
  markCmdTTerminalAttached,
  completeCmdTFirstPaint,
  failCmdTTrace,
  getRecentCmdTTraces,
  resetCmdTTracesForTest,
} = (await import(
  pathToFileURL(path.resolve(DESKTOP_ROOT, "src/lib/perfTelemetry.ts")).href
)) as typeof import("../../apps/desktop/src/lib/perfTelemetry");

function makeAgent(hostId: string, idx: number): Agent {
  return {
    key: `${hostId}/hc:t${idx}`,
    deviceId: hostId,
    source: "hc",
    localId: `t${idx}`,
    harness: idx % 3 === 0 ? "claude" : "zsh",
    title: `Agent ${idx}`,
    where: `space-${idx % 4}`,
    cwd: `/tmp/ws-${idx % 4}`,
    status: idx % 5 === 0 ? "working" : "idle",
    statusSince: 1_700_000_000_000 + idx,
    isShell: idx % 3 !== 0,
    updatedAt: 1_700_000_000_000 + idx,
  };
}

describe("v0.3.13-beta.2 long-run Cmd+T O(1) performance & memory invariants", () => {
  test("1. createStore.set suppresses no-op notifications across 10,000 updates and getAgentByKeyIndex is O(1) WeakMap-cached", () => {
    const store = createStore({ count: 0, label: "steady", nested: { a: 1 } });
    let notifications = 0;
    const unsub = store.subscribe(() => {
      notifications += 1;
    });

    const initialRef = store.get();
    for (let i = 0; i < 5_000; i += 1) {
      store.set((prev) => prev);
      store.set({ count: 0, label: "steady" });
    }
    assert.equal(notifications, 0, "10,000 no-op patches/updaters must emit 0 listener notifications");
    assert.equal(store.get(), initialRef, "no-op set must preserve exact state object reference");

    store.set({ count: 1 });
    assert.equal(notifications, 1, "genuine state change must notify exactly once");
    assert.equal(store.get().count, 1);

    // Build 500 agents across 5 hosts and stress O(1) WeakMap cache reuse.
    const byHost: Record<string, Agent[]> = {};
    for (let h = 0; h < 5; h += 1) {
      const hid = `host-${h}`;
      byHost[hid] = Array.from({ length: 100 }, (_, i) => makeAgent(hid, i));
    }
    const idx1 = getAgentByKeyIndex(byHost);
    const idx2 = getAgentByKeyIndex(byHost);
    assert.equal(idx1, idx2, "getAgentByKeyIndex must return cached Map identity for unchanged agentsByHost");
    assert.equal(idx1.size, 500);

    const flat1 = allAgents(byHost);
    const flat2 = allAgents(byHost);
    assert.deepEqual(
      flat1.map((a) => a.key),
      flat2.map((a) => a.key),
      "allAgents must return identically sorted results from WeakMap cache",
    );
    // Mutating returned copy must never corrupt the shared WeakMap cache.
    flat1.pop();
    assert.equal(allAgents(byHost).length, 500, "mutating returned allAgents slice must not corrupt cached order");

    const t0 = performance.now();
    for (let i = 0; i < 50_000; i += 1) {
      const hostIdx = i % 5;
      const agentIdx = i % 100;
      const found = lookupAgentByKey(byHost, `host-${hostIdx}/hc:t${agentIdx}`);
      assert.ok(found);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 250, `50,000 O(1) indexed lookups should stay ultra-fast (got ${elapsedMs.toFixed(1)}ms)`);

    // Replacing byHost invalidates WeakMap cleanly.
    const nextByHost = { ...byHost, "host-0": [...byHost["host-0"]!, makeAgent("host-0", 999)] };
    const idx3 = getAgentByKeyIndex(nextByHost);
    assert.notEqual(idx3, idx1);
    assert.equal(idx3.size, 501);
    assert.ok(lookupAgentByKey(nextByHost, "host-0/hc:t999"));
    unsub();
  });

  test("2. selectHotMountedTabIds strictly bounds live DOM tabs across 1 -> 15 -> 50 -> 100 logical tabs and 200 Cmd+T churn cycles", () => {
    assert.ok(MAX_HOT_MOUNTED_AGENT_TABS <= 10, `expected bounded hot agent tabs <= 10, got ${MAX_HOT_MOUNTED_AGENT_TABS}`);
    assert.ok(MAX_HOT_MOUNTED_NON_AGENT_TABS <= 8, `expected bounded hot non-agent tabs <= 8, got ${MAX_HOT_MOUNTED_NON_AGENT_TABS}`);

    // Before boot hydration: strictly mount only active tab.
    const bootSet = selectHotMountedTabIds({
      activeId: "tab-42",
      bootHydrated: false,
      keptAgentIds: Array.from({ length: 64 }, (_, i) => `tab-${i}`),
      keptNonAgentIds: ["file-1", "file-2"],
    });
    assert.deepEqual([...bootSet], ["tab-42"]);

    // Simulate 200-step long-run Cmd+T open/switch/close churn scaling up to 100 logical tabs.
    const logicalAgentTabs: string[] = [];
    const logicalNonAgentTabs: string[] = [];
    let keptAgentIds: string[] = [];
    let keptNonAgentIds: string[] = [];
    let activeId: string | null = null;

    for (let step = 0; step < 200; step += 1) {
      if (step < 100 || step % 2 === 0) {
        const id = `agent-tab-${step}`;
        logicalAgentTabs.push(id);
        activeId = id;
        keptAgentIds = [id, ...keptAgentIds.filter((x) => x !== id)].slice(0, 64);
      } else {
        // Switch back to an older tab or open a non-agent tab.
        if (step % 5 === 0) {
          const nid = `file-tab-${step}`;
          logicalNonAgentTabs.push(nid);
          activeId = nid;
          keptNonAgentIds = [nid, ...keptNonAgentIds.filter((x) => x !== nid)].slice(0, 6);
        } else {
          const pick = logicalAgentTabs[step % logicalAgentTabs.length]!;
          activeId = pick;
          keptAgentIds = [pick, ...keptAgentIds.filter((x) => x !== pick)].slice(0, 64);
        }
      }

      const mounted = selectHotMountedTabIds({
        activeId,
        bootHydrated: true,
        keptAgentIds,
        keptNonAgentIds,
      });

      assert.ok(activeId && mounted.has(activeId), `step ${step}: active tab ${activeId} must always be mounted`);
      let mountedAgentCount = 0;
      let mountedNonAgentCount = 0;
      for (const id of mounted) {
        if (id.startsWith("agent-tab-")) mountedAgentCount += 1;
        else mountedNonAgentCount += 1;
      }
      assert.ok(
        mountedAgentCount <= MAX_HOT_MOUNTED_AGENT_TABS,
        `step ${step}: mounted agent tabs ${mountedAgentCount} exceeded O(1) cap ${MAX_HOT_MOUNTED_AGENT_TABS}`,
      );
      assert.ok(
        mountedNonAgentCount <= MAX_HOT_MOUNTED_NON_AGENT_TABS,
        `step ${step}: mounted non-agent tabs ${mountedNonAgentCount} exceeded O(1) cap ${MAX_HOT_MOUNTED_NON_AGENT_TABS}`,
      );
    }
  });

  test("3. shouldSkipTabStripFlip eliminates O(N) FLIP DOM reads on Cmd+T tail-append, tail-remove, and large strips", () => {
    assert.ok(TAB_FLIP_MAX_ANIMATED_TABS <= 24);
    assert.equal(shouldSkipTabStripFlip([], ["t0"]), true, "initial mount skips FLIP");
    assert.equal(shouldSkipTabStripFlip(["t0"], []), true, "clearing strip skips FLIP");

    for (const n of [1, 5, 15, 20, 39, 64, 100]) {
      const prev = Array.from({ length: n }, (_, i) => `t${i}`);
      const appended = [...prev, `t${n}`];
      assert.equal(
        shouldSkipTabStripFlip(prev, appended),
        true,
        `tail-append (Cmd+T) at N=${n} must skip FLIP layout reads`,
      );
      const removedTail = prev.slice(0, -1);
      assert.equal(
        shouldSkipTabStripFlip(prev, removedTail),
        true,
        `tail-remove at N=${n} must skip FLIP layout reads`,
      );
    }

    // Large strip reorder (> 20) must skip FLIP.
    const largePrev = Array.from({ length: 25 }, (_, i) => `t${i}`);
    const largeReordered = [largePrev[1]!, largePrev[0]!, ...largePrev.slice(2)];
    assert.equal(shouldSkipTabStripFlip(largePrev, largeReordered), true);

    // Small strip genuine drag-reorder (<= 20) keeps smooth FLIP animation enabled.
    const smallPrev = ["t0", "t1", "t2", "t3", "t4"];
    const smallReordered = ["t0", "t2", "t1", "t3", "t4"];
    assert.equal(shouldSkipTabStripFlip(smallPrev, smallReordered), false);
  });

  test("4. terminalGrid passive pane-box cache serves Cmd+T with zero reflow and invalidates on viewport resize", () => {
    invalidateActiveTerminalPaneBox();
    assert.equal(getCachedActiveTerminalPaneBox(1440, 900), null);

    // Rejects degenerate dimensions.
    recordActiveTerminalPaneBox(40, 40, 1440, 900);
    recordActiveTerminalPaneBox(Number.NaN, 500, 1440, 900);
    assert.equal(getCachedActiveTerminalPaneBox(1440, 900), null);

    // Accepts real terminal pane geometry.
    recordActiveTerminalPaneBox(1120, 740, 1440, 900);
    assert.deepEqual(getCachedActiveTerminalPaneBox(1440, 900), { width: 1120, height: 740 });

    // Viewport change invalidates cached box automatically.
    assert.equal(getCachedActiveTerminalPaneBox(1280, 900), null);
    assert.equal(getCachedActiveTerminalPaneBox(1440, 820), null);

    // Explicit invalidation clears cache.
    invalidateActiveTerminalPaneBox();
    assert.equal(getCachedActiveTerminalPaneBox(1440, 900), null);
  });

  test("5. perf.cmd_t tracks jsCommitMs + hostSpawnMs and never marks first_paint_timeout as ok:true", () => {
    resetCmdTTracesForTest();
    const id = startCmdTTrace({
      hostId: "local-host",
      remote: false,
      split: false,
      linkKind: "local",
      startedAt: 1000,
    });
    markCmdTJsCommit(id, 1004);
    markCmdTOptimisticPaint(id, 1012);
    markCmdTRpcDone(id, {
      agentKey: "local-host/hc:t-fast",
      rpcMs: 11,
      hostSpawnMs: 7,
      spacesRpcMs: 0,
      linkKind: "local",
    });
    markCmdTTerminalAttached("local-host/hc:t-fast", 1018);
    const done = completeCmdTFirstPaint("local-host/hc:t-fast", 1024);
    assert.ok(done);
    assert.equal(done.ok, true);
    assert.equal(done.jsCommitMs, 4);
    assert.equal(done.optimisticPaintMs, 12);
    assert.equal(done.rpcMs, 11);
    assert.equal(done.hostSpawnMs, 7);
    assert.equal(done.firstPaintMs, 24);

    // Failed trace stays ok: false.
    const failId = startCmdTTrace({ hostId: "remote-host", remote: true, linkKind: "relay", startedAt: 2000 });
    const failed = failCmdTTrace(failId, "spawn_failed");
    assert.ok(failed);
    assert.equal(failed.ok, false);
    assert.equal(failed.error, "spawn_failed");
    assert.equal(getRecentCmdTTraces().length, 2);

    // Source-level guardrail: safety timeout ALWAYS passes ok=false.
    const telemetrySrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/lib/perfTelemetry.ts"), "utf8");
    assert.match(telemetrySrc, /flushCmdTTrace\(entry,\s*false,\s*"first_paint_timeout"\)/);
    resetCmdTTracesForTest();
  });

  test("6. Structural guardrails lock root isolation, lazy ImageAddon, hidden-tab quietness, and hostd spawn/spaces O(1) hygiene", () => {
    const desktopShellSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/shell/DesktopShell.tsx"), "utf8");
    const rootFnStart = desktopShellSrc.indexOf("export function DesktopShell(");
    assert.ok(rootFnStart > 0, "DesktopShell export must exist");
    const rootFnBody = desktopShellSrc.slice(rootFnStart);
    assert.equal(
      /\bliveStore\.use\s*\(/.test(rootFnBody),
      false,
      "Root DesktopShell must NEVER subscribe to liveStore.use() directly (isolated in DesktopShellLiveSync / DesktopPaletteHost / DesktopCreateAgentHost)",
    );
    assert.match(desktopShellSrc, /getCachedActiveTerminalPaneBox\(\)/, "measureTerminalGrid must consult cached pane box first");
    assert.match(desktopShellSrc, /markCmdTJsCommit\(/, "Cmd+T path must record synchronous JS commit time");

    const termSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/components/TerminalSurface.tsx"), "utf8");
    const lazyFnStart = termSrc.indexOf("const ensureImageAddonLoaded = () =>");
    const lazyFnEnd = termSrc.indexOf("term.loadAddon(fitAddon);", lazyFnStart);
    assert.ok(lazyFnStart > 0 && lazyFnEnd > lazyFnStart, "TerminalSurface must define lazy ensureImageAddonLoaded before mount loadAddon calls");
    const eagerSectionAfter = termSrc.slice(lazyFnEnd);
    assert.equal(
      /new ImageAddon\s*\(/.test(eagerSectionAfter),
      false,
      "TerminalSurface must NOT allocate ImageAddon outside ensureImageAddonLoaded",
    );
    assert.equal(
      /ensureImageAddonLoaded\(\)/.test(termSrc.slice(lazyFnEnd, lazyFnEnd + 400)),
      false,
      "TerminalSurface must NOT invoke ensureImageAddonLoaded() eagerly on mount",
    );
    assert.match(termSrc, /ensureImageAddonLoaded\(\)/, "TerminalSurface must lazy-load ImageAddon on first Sixel/IIP sequence");
    assert.match(termSrc, /if \(!activeRef\.current\) return;/, "TerminalSurface must gate background timers on activeRef.current");
    assert.match(termSrc, /recordActiveTerminalPaneBox\(/, "TerminalSurface must passively record active pane box");

    const shellWorkSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8");
    assert.match(shellWorkSrc, /const MAX_KEPT_AGENT_TABS = 64;/, "preserve 64-tab logical keep-alive history");
    assert.match(shellWorkSrc, /export const ShellStatus = memo\(/, "ShellStatus must be memoized");
    assert.match(shellWorkSrc, /export const PeekOverlay = memo\(/, "PeekOverlay must be memoized");
    const shellTabsStart = shellWorkSrc.indexOf("export const ShellTabs = memo(");
    const shellTabsEnd = shellWorkSrc.indexOf("// Panes ---", shellTabsStart);
    assert.ok(shellTabsStart > 0 && shellTabsEnd > shellTabsStart);
    const shellTabsBody = shellWorkSrc.slice(shellTabsStart, shellTabsEnd);
    assert.equal(
      /scrollIntoView\s*\(/.test(shellTabsBody),
      false,
      "ShellTabs must use container-local scrollLeft math instead of scrollIntoView()",
    );

    const webglPoolSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/lib/terminalWebglPool.ts"), "utf8");
    assert.match(webglPoolSrc, /export const MAX_WEBGL_POOL = 14;/);
    const decayMatch = webglPoolSrc.match(/const IDLE_WARM_DECAY_MS = (\d[\d_]*);/);
    assert.ok(decayMatch, "IDLE_WARM_DECAY_MS constant must exist");
    assert.ok(Number(decayMatch[1]!.replace(/_/g, "")) <= 20_000, "IDLE_WARM_DECAY_MS must stay <= 20s");

    const agentsViewSrc = readFileSync(path.resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8");
    const minEventsMatch = agentsViewSrc.match(/const CHAT_DOM_HIBERNATE_MIN_EVENTS = (\d[\d_]*);/);
    const domIdleMatch = agentsViewSrc.match(/const CHAT_DOM_HIBERNATE_IDLE_MS = (\d[\d_]*);/);
    const streamIdleMatch = agentsViewSrc.match(/const STREAM_HIBERNATE_IDLE_MS = (\d[\d_]*);/);
    assert.ok(minEventsMatch && domIdleMatch && streamIdleMatch);
    assert.ok(Number(minEventsMatch[1]!.replace(/_/g, "")) <= 150);
    assert.ok(Number(domIdleMatch[1]!.replace(/_/g, "")) <= 300_000);
    assert.ok(Number(streamIdleMatch[1]!.replace(/_/g, "")) <= 90_000);

    const hostSrc = readFileSync(path.resolve(REPO_ROOT, "apps/hostd/src/host.ts"), "utf8");
    const backoffMatch = hostSrc.match(/const HERDR_WINDOW_CLOSED_BACKOFF_MS = (\d[\d_]*);/);
    const ttlMatch = hostSrc.match(/const HERDR_WORKSPACES_REFRESH_TTL_MS = (\d[\d_]*);/);
    assert.ok(backoffMatch && ttlMatch, "hostd must define named HERDR_WINDOW_CLOSED_BACKOFF_MS and HERDR_WORKSPACES_REFRESH_TTL_MS constants");
    assert.ok(Number(backoffMatch[1]!.replace(/_/g, "")) >= 10_000);
    assert.ok(Number(ttlMatch[1]!.replace(/_/g, "")) >= 3_000);
    assert.match(hostSrc, /postCreateRefreshInFlight/, "hostd must coalesce burst post-create refreshes");
    assert.match(hostSrc, /hostSpawnMs/, "hostd agent.create must measure and return hostSpawnMs");
  });
});
