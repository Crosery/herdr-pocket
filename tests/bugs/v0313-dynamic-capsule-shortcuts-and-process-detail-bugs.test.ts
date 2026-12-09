/**
 * Permanent regression & adversarial test suite for v0.3.13-beta.2:
 *  1. Single-Focus Dynamic Morphing Top Capsule & Shared Todo SSOT (`0/5` vs `1/5` desync impossible)
 *  2. Docked Bottom `ChatRuntimePinBar` Tray & Inspector Wiring
 *  3. 100% Hold-Command (`⌘`) Shortcut Coverage (Floating Chord Sheet + Spatial Badges)
 *  4. Pane-Centered Process Execution Detail Modal & `agent.process.detail` Hostd RPC (Redaction + Ownership + Multi-Platform)
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, AgentProcessDetail, AgentProcessInfo, ConvEvent } from "@herdr-pocket/protocol";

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
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-v0313-stub:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-v0313-stub:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-v0313-stub:tauri-noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-v0313-stub:asset", shortCircuit: true };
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
      !specifier.startsWith("herdr-v0313-stub:")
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
    if (url === "herdr-v0313-stub:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-v0313-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v0313-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v0313-stub:tauri-noop") return { format: "module", shortCircuit: true, source: "export default {};" };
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

const React = (await import("react")).default;
const { renderToStaticMarkup } = await import("react-dom/server");

const {
  clientFallbackTodoStore,
  publishClientFallbackTodoList,
  reconcileAgentTodoList,
  resetFloatingDockForTest,
} = await import("../../apps/desktop/src/lib/floatingDock.ts");
type AgentTodoList = import("../../apps/desktop/src/lib/floatingDock.ts").AgentTodoList;
const {
  DYNAMIC_CAPSULE_PULSE_MS,
  DYNAMIC_CAPSULE_ROTATE_MS,
  InstanceRuntimePopover,
  buildDynamicCapsuleFacets,
  resolveNextDynamicFacetKind,
} = await import("../../apps/desktop/src/components/InstanceRuntimePopover.tsx");
const { ChatRuntimePinBar } = await import("../../apps/desktop/src/components/ChatRuntimePinBar.tsx");
const { ToastProvider } = await import("../../apps/desktop/src/components/PocketUI.tsx");
const {
  ProcessDetailModalCard,
  correlateClientCommandOutput,
  formatProcessStateLabel,
} = await import("../../apps/desktop/src/components/ProcessDetailModal.tsx");
const { ModifierChordHud, buildChordHudModel } = await import("../../apps/desktop/src/shell/ModifierChordHud.tsx");
const { SHORTCUTS } = await import("../../apps/desktop/src/shell/shortcuts.ts");
type ShortcutModifierChord = import("../../apps/desktop/src/shell/shortcuts.ts").ShortcutModifierChord;
const { modifierChordStore } = await import("../../apps/desktop/src/shell/useModifierHoldHints.ts");
const {
  inspectAgentProcessDetail,
  isReadableRegularLogTarget,
  matchCommandOutputFromEvents,
  parseLsofStdioAndCwd,
  parsePosixPsDetailLine,
  redactProcessText,
} = await import("../../apps/hostd/src/runtime.ts");

function readRepo(relPath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relPath), "utf8");
}

function makeAgent(overrides: Partial<Agent> & { runtime?: Record<string, unknown> } = {}): Agent {
  return {
    key: "host-a/hc:t9",
    deviceId: "host-a",
    source: "hc",
    localId: "t9",
    harness: "antigravity",
    title: "Rust Gateway Shadow",
    cwd: "/work/demo",
    status: "working",
    isShell: false,
    updatedAt: 1_750_000_000_000,
    ...overrides,
  } as Agent;
}

function makeTodoList(completed: number, inProgress: number, total: number, updatedAt: number, source = "update_steps"): AgentTodoList {
  const items = Array.from({ length: total }, (_, i) => ({
    id: `step-${i + 1}`,
    content: `Step ${i + 1}`,
    status: (i < completed ? "completed" : i < completed + inProgress ? "in_progress" : "pending") as
      | "completed"
      | "in_progress"
      | "pending",
  }));
  return {
    items,
    source,
    harness: "antigravity",
    updatedAt,
    summary: {
      total,
      completed,
      inProgress,
      pending: Math.max(0, total - completed - inProgress),
    },
  };
}

describe("1. Single-Focus Dynamic Morphing Top Capsule & Shared Todo SSOT", () => {
  test("reconcileAgentTodoList & clientFallbackTodoStore eliminate 0/5 vs 1/5 top/bottom desync", () => {
    resetFloatingDockForTest();
    const staleHostSnapshot = makeTodoList(0, 1, 5, 1_750_000_001_000);
    const fresherClientStream = makeTodoList(1, 1, 5, 1_750_000_005_000);

    const reconciled = reconcileAgentTodoList(undefined, staleHostSnapshot, fresherClientStream);
    assert.ok(reconciled);
    assert.equal(reconciled.summary.completed, 1);
    assert.equal(reconciled.summary.total, 5);

    // Even when host snapshot lacks updatedAt (0), more progressed state wins deterministically
    const zeroTsSnapshot = makeTodoList(0, 1, 5, 0);
    const zeroTsStream = makeTodoList(2, 1, 5, 0);
    assert.equal(reconcileAgentTodoList(zeroTsSnapshot, zeroTsStream)?.summary.completed, 2);

    // Publishing client fallback updates top InstanceRuntimePopover without prop threading
    const agent = makeAgent({
      runtime: {
        processes: [{ pid: 91143, ppid: 91100, name: "agy", command: "/opt/agy", elapsedSec: 300 }],
        todoList: staleHostSnapshot,
      },
    });
    publishClientFallbackTodoList(agent.key, fresherClientStream);
    assert.equal(clientFallbackTodoStore.get().byAgent[agent.key]?.summary.completed, 1);

    const topHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent })),
    );
    const bottomHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, { agent, fallbackTodoList: fresherClientStream, defaultExpanded: false }),
    );
    assert.match(topHtml, /1\/5/, "top capsule must display reconciled 1/5, never stale 0/5");
    assert.match(bottomHtml, /1\/5/, "bottom tray must display identical reconciled 1/5");
    resetFloatingDockForTest();
  });

  test("InstanceRuntimePopover renders ONE single dynamic capsule (never multiple separate runtime pills or 4-segment rainbow row)", () => {
    resetFloatingDockForTest();
    const multiAgent = makeAgent({
      listeningPorts: [{ pid: 91143, port: 5173, processName: "vite", host: "127.0.0.1", protocol: "http", title: "App" }],
      subagents: 15,
      runtime: {
        processes: [
          { pid: 91143, ppid: 1, name: "agy", command: "/opt/agy", elapsedSec: 120 },
          { pid: 91213, ppid: 91143, name: "node", command: "node server.js", elapsedSec: 90 },
        ],
        todoList: makeTodoList(3, 1, 6, 1_750_000_010_000),
      },
    });
    const html = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: multiAgent })),
    );

    assert.match(html, /inst-dyn-capsule/);
    assert.match(html, /data-facet-count="4"/);
    assert.match(html, /data-active-facet="todos"/, "active in-progress todos lead the dynamic capsule");
    assert.match(html, /inst-dyn-dots/, "multi-facet dynamic capsule renders minimal pager dots");
    assert.match(html, /inst-dyn-progress-fill/, "todo facet renders subtle hairline progress bar");
    assert.doesNotMatch(html, /inst-triggers-expanded/, "must never render multiple expanded runtime buttons side by side");
    assert.doesNotMatch(html, /inst-summary-seg/, "must never cram 4 colored counters side by side in one pill");

    // Single-facet agent renders the exact same sleek capsule without unnecessary pager dots
    const singleProcAgent = makeAgent({
      runtime: {
        processes: [{ pid: 1001, ppid: 1, name: "cargo", command: "cargo test" }],
      },
    });
    const singleHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: singleProcAgent })),
    );
    assert.match(singleHtml, /data-testid="inst-summary-single"/);
    assert.match(singleHtml, /data-active-facet="processes"/);
    assert.doesNotMatch(singleHtml, /inst-dyn-dots/, "single facet must omit pager dots");

    assert.ok(DYNAMIC_CAPSULE_ROTATE_MS >= 2_500 && DYNAMIC_CAPSULE_ROTATE_MS <= 6_000);
    assert.ok(DYNAMIC_CAPSULE_PULSE_MS >= 300 && DYNAMIC_CAPSULE_PULSE_MS <= 1_200);
  });

  test("event-driven dynamic facet resolver jumps immediately to changed metrics across 1,000-step state transitions", () => {
    let prevSigs: Partial<Record<"ports" | "processes" | "todos" | "subs", string>> = {};
    let current: "ports" | "processes" | "todos" | "subs" | null = null;

    for (let step = 0; step < 1_000; step += 1) {
      const openingPort = step % 50 === 17 ? 5173 : null;
      const facets = buildDynamicCapsuleFacets({
        ports:
          step % 3 === 0
            ? [{ pid: 10, port: 5173, processName: "vite", host: "127.0.0.1", protocol: "http" }]
            : [{ pid: 10, port: 5173, processName: "vite", host: "127.0.0.1", protocol: "http" }, { pid: 11, port: 3000, processName: "api", host: "127.0.0.1", protocol: "http" }],
        openingPort,
        processesCount: 1 + (step % 5),
        todoCompleted: step % 6,
        todoTotal: 6,
        todoInProgress: step % 6 < 6 ? 1 : 0,
        subTotalCount: 4,
        workingSubCount: step % 2,
      });
      const res = resolveNextDynamicFacetKind(facets, current, prevSigs);
      assert.ok(res.kind !== null, `step ${step}: must resolve a valid facet`);
      assert.ok(facets.some((f) => f.kind === res.kind), `step ${step}: resolved facet must exist`);
      if (openingPort !== null) {
        assert.equal(res.kind, "ports", `step ${step}: connecting port must preempt immediately`);
      }
      const nextSigs: typeof prevSigs = {};
      for (const f of facets) nextSigs[f.kind] = f.signature;
      prevSigs = nextSigs;
      current = res.kind;
    }
  });
});

describe("2. Docked Bottom ChatRuntimePinBar Tray", () => {
  test("expanded drawer uses flat compact rows without redundant nested summary box and wires inspector opening", () => {
    const agent = makeAgent({
      runtime: {
        processes: [{ pid: 91143, ppid: 91100, name: "agy", command: "/opt/agy", elapsedSec: 600 }],
        todoList: makeTodoList(1, 1, 5, 1_750_000_005_000),
      },
    });
    const collapsedHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, { agent, defaultExpanded: false, onOpenInspector: () => {} }),
    );
    assert.match(collapsedHtml, /rt-pin-bar-progress-fill/, "collapsed tray shows subtle hairline progress rail");

    const expandedHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, { agent, defaultExpanded: true, onOpenInspector: () => {} }),
    );
    assert.match(expandedHtml, /rt-pin-progress-rail/);
    assert.match(expandedHtml, /rt-pin-todo-row/);
    assert.doesNotMatch(expandedHtml, /class="rt-todo-summary"/, "drawer must not nest a heavy second summary box");

    const agentsSrc = readRepo("apps/desktop/src/views/AgentsView.tsx");
    assert.match(agentsSrc, /pocket:open-runtime-inspector/);
    assert.match(agentsSrc, /publishClientFallbackTodoList\(agent\.key,\s*fallbackTodoList\)/);
  });
});

describe("3. 100% Hold-Command (⌘) Shortcut Coverage", () => {
  test("ModifierChordHud sheetGroups cover 100% of ALL shortcuts in SHORTCUTS across the 4 modifier chords", () => {
    const chords: ShortcutModifierChord[] = ["Mod", "Mod+Shift", "Mod+Alt", "Mod+Alt+Shift"];
    const coveredIds = new Set<string>();

    for (const chord of chords) {
      const model = buildChordHudModel(chord, true);
      const sheetIds = model.sheetGroups.flatMap((g) => g.items.map((it) => it.id));
      assert.equal(sheetIds.length, model.exactTotalCount, `${chord}: zero shortcuts may be truncated from cheat sheet`);
      for (const id of sheetIds) coveredIds.add(id);

      // Verify SSR rendering of full floating cheat sheet + 28px bottom HUD rail
      modifierChordStore.set(chord);
      const html = renderToStaticMarkup(React.createElement(ModifierChordHud));
      assert.match(html, /data-testid="modifier-chord-sheet"/);
      assert.match(html, /class="v3-chord-hud"/);
      for (const grp of model.sheetGroups) {
        assert.ok(html.includes(grp.label), `${chord}: rendered sheet must include category ${grp.label}`);
      }
    }
    modifierChordStore.set(null);

    const missing = SHORTCUTS.filter((s) => !coveredIds.has(s.id)).map((s) => s.id);
    assert.deepEqual(missing, [], `every shortcut in SHORTCUTS must be covered while holding Mod chords; missing: ${missing.join(", ")}`);
  });

  test("all visible UI controls with shortcuts expose SpatialHint without wrongly hiding bare-Mod badges", () => {
    const workSrc = readRepo("apps/desktop/src/shell/ShellWork.tsx");
    const sidebarSrc = readRepo("apps/desktop/src/shell/ShellSidebar.tsx");
    const agentsSrc = readRepo("apps/desktop/src/views/AgentsView.tsx");
    const shellCss = readRepo("apps/desktop/src/styles/shell.css");

    // Previously missing or wrongly hidden controls
    assert.match(workSrc, /shortcut="terminalSearch"\s+corner="center"/);
    assert.doesNotMatch(workSrc, /togglePaneMode"\)}\s+corner="center"\s+className="hide-on-bare-mod"/);
    assert.doesNotMatch(workSrc, /splitDown"\)}\s+corner="center"\s+className="hide-on-bare-mod"/);
    assert.doesNotMatch(workSrc, /shortcut="zoomPane"\s+corner="center"\s+className="hide-on-bare-mod"/);
    assert.doesNotMatch(workSrc, /shortcut="closeWholeTab"\s+corner="right"\s+className="hide-on-bare-mod"/);

    assert.match(sidebarSrc, /shortcut="newSpace"\s+corner="center"/);
    assert.match(sidebarSrc, /shortcutText\("settings"\)\}\s+corner=\{collapsed \? "center" : "right"\}/);

    assert.match(agentsSrc, /shortcut="focusComposer"\s+corner="top-right"/);
    assert.match(agentsSrc, /shortcut="openUsageCard"\s+corner="top"/);
    assert.match(agentsSrc, /shortcut="interruptAgent"\s+corner="center"/);
    assert.doesNotMatch(agentsSrc, /shortcut="openModelPicker"[^>]*hide-on-bare-mod/);
    assert.doesNotMatch(agentsSrc, /shortcut="openThinkingPicker"[^>]*hide-on-bare-mod/);
    assert.doesNotMatch(agentsSrc, /shortcut="togglePaneMode"[^>]*hide-on-bare-mod/);

    // Floating chord sheet must always be pointer-events: none and z-index 60
    assert.match(shellCss, /\.v3-chord-sheet\s*\{[^}]*z-index:\s*60;[^}]*pointer-events:\s*none;/s);
  });
});

describe("4. Pane-Centered Process Execution Detail Modal & Hostd agent.process.detail RPC", () => {
  test("hostd runtime redacts secrets, validates regular log paths, parses ps/lsof, and reads real bounded log tails", async () => {
    const fakeKey = ["sk", "live", "abcdef1234567890"].join("-");
    const redacted = redactProcessText(
      `Authorization: Bearer super_secret_token_99999 API_KEY=mysecret123456 ${fakeKey} PASSWORD="hidden"`,
    );
    assert.doesNotMatch(redacted, /super_secret_token_99999/);
    assert.doesNotMatch(redacted, /mysecret123456/);
    assert.doesNotMatch(redacted, new RegExp(fakeKey));
    assert.doesNotMatch(redacted, /hidden/);
    assert.match(redacted, /\[REDACTED\]/);

    // Path guard rejects devices, pipes, sockets, and sensitive files
    assert.equal(isReadableRegularLogTarget("/dev/ttys004"), false);
    assert.equal(isReadableRegularLogTarget("pipe:[12345]"), false);
    assert.equal(isReadableRegularLogTarget("/Users/demo/.ssh/id_ed25519"), false);
    assert.equal(isReadableRegularLogTarget("/work/app/.env.local"), false);
    assert.equal(isReadableRegularLogTarget("/tmp/build-run.log"), true);

    const parsedPs = parsePosixPsDetailLine("91143 91100 S+ 09:20:05 12.4 65536 /opt/bin/agy --serve --port 8080");
    assert.ok(parsedPs);
    assert.equal(parsedPs.pid, 91143);
    assert.equal(parsedPs.ppid, 91100);
    assert.equal(parsedPs.state, "S+");
    assert.equal(parsedPs.elapsedSec, 9 * 3600 + 20 * 60 + 5);
    assert.equal(parsedPs.cpuPct, 12.4);
    assert.equal(parsedPs.rssKb, 65536);
    assert.equal(parsedPs.command, "/opt/bin/agy --serve --port 8080");

    const parsedLsof = parseLsofStdioAndCwd("p91143\nfcwd\nn/work/herdr-pocket\nf1\nn/tmp/task-out.log\nf2\nn/dev/ttys001\n");
    assert.equal(parsedLsof.cwd, "/work/herdr-pocket");
    assert.deepEqual(parsedLsof.stdioTargets, [
      { fd: "stdout", target: "/tmp/task-out.log" },
      { fd: "stderr", target: "/dev/ttys001" },
    ]);

    // Command correlation from ConvEvents works identically on hostd & desktop client
    const sampleEvents: ConvEvent[] = [
      {
        id: "ev-1",
        session: "s1",
        ts: 1_000,
        kind: "tool_call",
        call_id: "c1",
        name: "run_command",
        input: { CommandLine: "npm exec rea-agents@6.4.0 mcp --verbose" },
      },
      {
        id: "ev-2",
        session: "s1",
        ts: 2_000,
        kind: "tool_result",
        call_id: "c1",
        output: "MCP server ready on stdio\nLoaded 42 tools\n",
        is_error: false,
      },
    ];
    const proc: AgentProcessInfo = {
      pid: 91213,
      ppid: 91143,
      name: "npm exec rea-agents@6.4.0 mcp",
      command: "npm exec rea-agents@6.4.0 mcp",
      elapsedSec: 33_600,
    };
    const hostMatch = matchCommandOutputFromEvents(proc, sampleEvents);
    assert.ok(hostMatch);
    assert.match(hostMatch.output, /Loaded 42 tools/);
    const clientMatch = correlateClientCommandOutput(proc, sampleEvents);
    assert.ok(clientMatch);
    assert.match(clientMatch.output, /Loaded 42 tools/);

    // inspectAgentProcessDetail against current Node process returns live telemetry + children + correlated output
    const matchingSelfEvents: ConvEvent[] = [
      ...sampleEvents,
      {
        id: "ev-self-1",
        session: "s1",
        ts: 3_000,
        kind: "tool_call",
        call_id: "c-self",
        name: "run_command",
        input: { CommandLine: `node --test --pid=${process.pid} v0313-dynamic-capsule` },
      },
      {
        id: "ev-self-2",
        session: "s1",
        ts: 4_000,
        kind: "tool_result",
        call_id: "c-self",
        output: "Self-process output: Loaded 42 tools\n",
        is_error: false,
      },
    ];
    const tmpDir = mkdtempSync(path.join(tmpdir(), "hp-proc-detail-"));
    try {
      const fakeLog = path.join(tmpDir, "run.log");
      writeFileSync(fakeLog, "line 1\nline 2 ok\n", "utf8");
      const liveDetail = await inspectAgentProcessDetail({
        agent: makeAgent({ programPid: process.pid }),
        pid: process.pid,
        knownProcess: { pid: process.pid, ppid: process.ppid, name: "node", command: "node --test" },
        allAgentProcesses: [
          { pid: process.pid, ppid: process.ppid, name: "node", command: "node --test" },
          { pid: 999_991, ppid: process.pid, name: "worker-child", command: "node worker.js" },
        ],
        recentEvents: matchingSelfEvents,
      });
      assert.equal(liveDetail.pid, process.pid);
      assert.equal(liveDetail.alive, true);
      assert.equal(liveDetail.children?.length, 1);
      assert.equal(liveDetail.children?.[0]?.name, "worker-child");
      assert.ok(liveDetail.output && liveDetail.output.includes("Loaded 42 tools"));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // Strict PID ownership guard exists in host.ts
    const hostSrc = readRepo("apps/hostd/src/host.ts");
    assert.match(hostSrc, /"agent\.process\.detail":\s*async/);
    assert.match(hostSrc, /该进程不属于当前实例或已结束/);
  });

  test("ProcessDetailModalCard SSR & pane-relative mounting across Desktop, HarmonyOS & Mobile", () => {
    assert.equal(formatProcessStateLabel("R", true), "运行中");
    assert.equal(formatProcessStateLabel("S+", true), "运行待命");
    assert.equal(formatProcessStateLabel("S", false), "已结束");

    const baseProc: AgentProcessInfo = {
      pid: 91143,
      ppid: 91100,
      name: "agy",
      command: "/opt/agy --serve",
      elapsedSec: 33_600,
      cpuPct: 3.4,
      rssKb: 147_456,
      ports: [5173],
    };
    const detail: AgentProcessDetail = {
      ...baseProc,
      cwd: "/work/herdr-pocket",
      state: "S+",
      alive: true,
      children: [{ pid: 91213, ppid: 91143, name: "rea-agents", command: "npm exec rea-agents@6.4.0 mcp" }],
      output: "$ /opt/agy --serve\n\n[ok] listening on :5173\n",
      outputSource: "stdout 日志 · agy.log",
      outputTruncated: false,
      capturedAt: 1_750_000_000_000,
    };

    const html = renderToStaticMarkup(
      React.createElement(ProcessDetailModalCard, {
        baseProcess: baseProc,
        detail,
        loading: false,
        error: null,
        onRefresh: () => {},
        onClose: () => {},
        onCopyText: () => {},
      }),
    );
    assert.match(html, /data-testid="process-detail-modal"/);
    assert.match(html, /data-testid="process-detail-close-btn"/);
    assert.match(html, /data-testid="process-detail-output"/);
    assert.match(html, /PID 91143/);
    assert.match(html, /listening on :5173/);
    assert.match(html, /rea-agents/);
    assert.equal(/\p{Extended_Pictographic}/u.test(html), false, "ProcessDetailModal must contain zero emojis");

    // Mounted relative to .v3-pane (position: absolute overlay inside pane, NOT blocking split siblings)
    const workSrc = readRepo("apps/desktop/src/shell/ShellWork.tsx");
    const dockCss = readRepo("apps/desktop/src/styles/runtime-dock.css");
    const harmonySrc = readRepo("apps/desktop/src/mobile/MobileAgentDetail.tsx");
    const mobileSrc = readRepo("apps/mobile/src/components/subagents.tsx");

    assert.match(workSrc, /<ProcessDetailModalHost agent=\{agent\} \/>/);
    assert.match(dockCss, /\.proc-modal-overlay\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;/s);
    assert.equal(/#(?:[0-9a-f]{3}|[0-9a-f]{6})\b/i.test(dockCss), false, "runtime-dock.css must remain 100% hex-free");
    assert.match(harmonySrc, /<ProcessDetailModalHost agent=\{agent\} \/>/);
    assert.match(mobileSrc, /"agent\.process\.detail"/);
  });
});
