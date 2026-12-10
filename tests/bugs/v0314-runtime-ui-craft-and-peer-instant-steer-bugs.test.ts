/**
 * Permanent regression, adversarial race, and end-to-end CLI suite for v0.3.14:
 *
 * - B-314-UI-01: Zero horizontal scrollbar inside `.rt-pin-drawer` and `.sub-pop-body` even under 500-char process paths.
 * - B-314-UI-02: Top 4-cell segmented rail removes bottom underline, renders left-side animated radial ring beside `N/M`,
 *   and distinguishes running vs idle states across ports, processes, tasks, and subagents with live GPU icon motion.
 * - B-314-UI-03: Bottom `ChatRuntimePinBar` & floating drawer follow T3Code/Codex/DeepSeek visual craft (zero horizontal
 *   bars, zero completed strikethrough, proportional typography, quiet borderless tabs, left-side radial progress ring).
 * - B-314-PEER-01: Sub-ms PTY-direct `HcAdapter.keys()` + screen-verified active steering with bounded retry, approval-race
 *   hard veto, and honest queue-drain reporting.
 * - B-314-PEER-02: Verified multi-poll/multi-round interrupt-and-send (`--interrupt` / `--mode restart`) + `terminal.send`
 *   `delivery: "steer"` Antigravity `alt+m` injection.
 * - B-314-PEER-03: End-to-end T3Code-parity `hrp agents tell` & same-machine `hrp agents send` CLI (`--mode auto|steer|restart|queue`)
 *   and <= 40-line `SKILL.md` peer routing coverage.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path, { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { HcAdapter, encodeFastPtyKeys } from "../../apps/hostd/src/hc.ts";
import { Host, type HostOptions } from "../../apps/hostd/src/host.ts";
import { renderHrpSkillBundle } from "../../apps/hostd/src/hrpSkill.ts";
import {
  PEER_INTERRUPT_MAX_ROUNDS,
  PEER_STEER_VERIFY_MAX_RETRIES,
  parsePeerDeliveryMode,
  resolvePeerDeliveryFlags,
} from "../../apps/hostd/src/peers.ts";
import { controlAddress } from "../../apps/hostd/src/platform.ts";
import { lineSplitter } from "../../apps/hostd/src/util.ts";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(dirname(THIS_FILE), "../..");
const DESKTOP_ROOT = resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = resolve(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const PROTO_URL = pathToFileURL(resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(resolve(REPO_ROOT, "packages/update/src/index.ts")).href;
const CLI_PATH = join(REPO_ROOT, "apps/hostd/src/cli.ts");

const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");
const React = desktopRequire("react") as typeof import("react");
const { renderToStaticMarkup } = desktopRequire("react-dom/server") as typeof import("react-dom/server");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") return { url: PROTO_URL, shortCircuit: true };
    if (specifier === "@herdr-pocket/update") return { url: UPDATE_URL, shortCircuit: true };
    if (specifier === "@tauri-apps/api/core") return { url: "herdr-v0314:tauri-core", shortCircuit: true };
    if (specifier === "@tauri-apps/api/event") return { url: "herdr-v0314:tauri-event", shortCircuit: true };
    if (specifier.startsWith("@tauri-apps/")) return { url: "herdr-v0314:tauri-noop", shortCircuit: true };
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)$/i.test(specifier)) {
      return { url: "herdr-v0314:asset", shortCircuit: true };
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
      !specifier.startsWith("herdr-v0314:")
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
    if (url === "herdr-v0314:asset") return { format: "module", shortCircuit: true, source: 'export default "";' };
    if (url === "herdr-v0314:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source: 'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v0314:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v0314:tauri-noop") return { format: "module", shortCircuit: true, source: "export default {};" };
    if (url.startsWith("file://") && !url.includes("/node_modules/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".tsx")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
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
    return nextLoad(url, context);
  },
});

function readRepo(rel: string): string {
  return readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function runCli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const cleanEnv: Record<string, string | undefined> = { ...process.env };
  for (const key of [
    "HERDR_POCKET_HOME",
    "HERDR_POCKET_AGENT_KEY",
    "HERDR_AGENT_KEY",
    "HERDR_POCKET_TERMINAL",
    "HC_TERMINAL_ID",
    "HC_TERMINAL",
    "HERDR_TERMINAL_ID",
    "HERDR_TERMINAL",
    "HERDR_PANE",
    "HERDR_POCKET_SESSION_KEY",
    "UNIFLO_SESSION_KEY",
  ]) {
    delete cleanEnv[key];
  }
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [CLI_PATH, ...args],
      {
        cwd: REPO_ROOT,
        env: { ...cleanEnv, ...env },
        timeout: 15_000,
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as NodeJS.ErrnoException & { code?: number }).code === "number"
            ? ((err as NodeJS.ErrnoException & { code?: number }).code as number)
            : err
              ? 1
              : 0;
        resolvePromise({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

function makeHostFixture(
  deviceId: string,
  opts: {
    harness?: string;
    status?: Agent["status"];
    localId?: string;
    programPid?: number;
  } = {},
) {
  const localId = opts.localId ?? "pane";
  const harness = opts.harness ?? "antigravity";
  const status = opts.status ?? "working";
  const programPid = opts.programPid ?? 7101;
  const hostOpts: HostOptions = {
    config: { deviceId, name: deviceId, token: "fixture", server: "http://localhost:9" },
    readOnly: false,
    autoStartUniflo: false,
    peerSteerSettleMs: 0,
    peerSteerVerifyIntervalMs: 0,
    peerInterruptPollMs: 0,
    log: () => {},
  };
  const h = new Host(hostOpts);
  const a: Agent = {
    deviceId,
    key: `${deviceId}/hc:${localId}`,
    localId,
    source: "hc",
    harness,
    status,
    isShell: false,
    updatedAt: 0,
    programPid,
    sessionKey: `${harness}:fixture-${localId}`,
  };
  const events: string[] = [];
  const writes: string[] = [];
  const keyCalls: Array<{ id: string; keys: string[] }> = [];
  const interrupts = { count: 0 };

  h.agents = [a];
  h["selfByKey"].set(a.key, a);
  h["selfByLocal"].set(a.localId, a);
  h.hc.terminals.set(a.localId, {
    address: a.localId,
    foreground: { pid: programPid, name: harness },
    status: { state: status, app: harness },
  } as never);
  h.hc.send = async (_id, text) => {
    events.push("send");
    writes.push(text);
  };
  h.hc.keys = async (id, keys) => {
    events.push(`keys:${keys.join(",")}`);
    keyCalls.push({ id, keys: [...keys] });
  };
  h.hc.list = async () => {};
  h.hc.snapshotText = async () => "";
  h.hc.interrupt = async () => {
    interrupts.count += 1;
    events.push("interrupt");
    a.status = "idle";
    const term = h.hc.terminals.get(a.localId);
    if (term?.status) term.status.state = "idle";
    return "stopped";
  };
  h.collect = () => h.agents;

  return { h, a, events, writes, keyCalls, interrupts };
}

function wirePair(sender: Host, receiver: Host): void {
  sender.call = (async (to: string, method: string, params: RpcParams<"agent.peerMessage">) => {
    assert.equal(to, receiver.deviceId);
    let result: unknown;
    await receiver["handleRpc"]({ type: "rpc", id: "fixture-rpc", from: sender.deviceId, method: method as never, params }, (reply) => {
      assert.equal(reply.type, "rpc_result");
      if (reply.type === "rpc_result") {
        if (reply.error) throw new Error(reply.error.message);
        result = reply.result;
      }
    });
    return result;
  }) as Host["call"];
}

describe("B-314-UI-01..03: Zero Horizontal Scrollbar, Top-Rail Live Icons & T3Code-Grade Task Drawer", () => {
  test("runtime-dock.css and chat-tools.css lock overflow-x: hidden, remove underlines & strikethrough, and use zero hex literals", () => {
    const dockCss = readRepo("apps/desktop/src/styles/runtime-dock.css");
    const chatToolsCss = readRepo("apps/desktop/src/styles/chat-tools.css");

    // 1. Horizontal scrollbar is physically impossible in both `.rt-pin-drawer` and `.sub-pop-body`.
    assert.match(dockCss, /\.rt-pin-drawer\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s);
    assert.match(dockCss, /\.rt-pin-drawer::-webkit-scrollbar\s*\{[^}]*height:\s*0;/s);
    assert.match(dockCss, /\.rt-pin-proc-row\s*\{[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;/s);
    assert.match(dockCss, /\.rt-proc-row\s*\{[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;/s);
    assert.match(dockCss, /\.rt-proc-cmd\s*\{[^}]*max-width:\s*100%;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/s);
    assert.match(chatToolsCss, /\.sub-pop-body\s*\{[^}]*overflow-x:\s*hidden;[^}]*overflow-y:\s*auto;/s);

    // 2. Zero awkward horizontal underline under top-rail todos and zero thick green horizontal rail in drawer.
    assert.doesNotMatch(dockCss, /\.inst-dyn-progress\s*\{/, "top-rail horizontal underline rule must be removed");
    assert.doesNotMatch(dockCss, /\.rt-pin-bar-progress\s*\{/, "collapsed bottom horizontal bar rule must be removed");
    assert.doesNotMatch(dockCss, /\.rt-pin-progress-rail\s*\{[^}]*height:\s*3\.5px;/s, "expanded drawer thick horizontal bar must be removed");

    // 3. Completed task rows must never use harsh strikethrough (T3Code/Codex/DeepSeek calm muted ink).
    assert.doesNotMatch(dockCss, /text-decoration:\s*line-through/, "completed task rows must not use harsh strikethrough");

    // 4. Live GPU animations for ports, processes, tasks, expanded in-progress rows, and subagents + reduced-motion + zero hex literals.
    assert.match(dockCss, /@keyframes\s+instRailBeacon/);
    assert.match(dockCss, /@keyframes\s+instRailWave/);
    assert.match(dockCss, /@keyframes\s+instRailAgentLive/);
    assert.match(dockCss, /@keyframes\s+rtTodoRowSheen\s*\{[^}]*translate3d/s);
    assert.match(
      dockCss,
      /\.rt-todo-ic\.is-active,\s*\.rt-todo-ic\.spin[^{]*\{[^}]*animation:\s*rtPinSpin\s+900ms\s+linear\s+infinite;/s,
      "B-314-UI-04: expanded task list in-progress spinner must actively rotate via rtPinSpin (never frozen static!)",
    );
    assert.match(
      dockCss,
      /\.rt-todo-row\.is-active::after,\s*\.rt-pin-todo-row\.is-active::after\s*\{[^}]*animation:\s*rtTodoRowSheen/s,
      "B-314-UI-04: expanded active task rows must render live GPU shimmer sweep",
    );
    assert.match(dockCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.rt-ic-live-port[^}]*\.rt-ic-live-proc[^}]*\.rt-ic-live-sub/s);
    assert.doesNotMatch(dockCss, /#[0-9a-f]{3,8}\b/i, "runtime-dock.css must use semantic CSS tokens only");
  });

  test("Top 4-cell segmented rail renders left-side radial progress ring (zero underline) and live vs idle icon animations", async () => {
    const popMod = await import(path.join(REPO_ROOT, "apps/desktop/src/components/InstanceRuntimePopover.tsx"));
    const uiMod = await import(path.join(REPO_ROOT, "apps/desktop/src/components/PocketUI.tsx"));
    const { InstanceRuntimePopover } = popMod;
    const { ToastProvider } = uiMod;

    // Case A: All 4 active — ports listening, processes running, tasks 2/5 in-progress, subagents 3/23 working
    const activeAgent = {
      key: "dev-1/hc:t1",
      deviceId: "dev-1",
      localId: "t1",
      source: "hc" as const,
      harness: "antigravity",
      name: "ActiveAgent",
      status: "working" as const,
      listeningPorts: [{ pid: 9001, port: 3000, processName: "node", host: "127.0.0.1", protocol: "http" as const }],
      subagents: 23,
      subagentsWorking: 3,
      runtime: {
        processes: [
          { pid: 9001, ppid: 1, name: "node", command: "node server.js", elapsedSec: 42 },
        ],
        todoList: {
          source: "update_steps",
          harness: "antigravity",
          updatedAt: Date.now(),
          summary: { total: 5, completed: 2, inProgress: 1, pending: 2 },
          items: [
            { id: "1", content: "Done 1", status: "completed" as const },
            { id: "2", content: "Done 2", status: "completed" as const },
            { id: "3", content: "Run live board stress", status: "in_progress" as const },
            { id: "4", content: "Pending 1", status: "pending" as const },
            { id: "5", content: "Pending 2", status: "pending" as const },
          ],
        },
      },
    };

    const activeHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: activeAgent as never })),
    );
    assert.doesNotMatch(activeHtml, /class="inst-dyn-progress"/, "must not render underline bar under N/M");
    assert.match(activeHtml, /class="rt-radial-svg"/, "todos facet must render SVG radial progress ring to the left of N/M");
    assert.match(activeHtml, /inst-dyn-progress-fill/, "SVG radial arc preserves inst-dyn-progress-fill");
    assert.match(activeHtml, /rt-radial-orbit rt-pin-spin/, "live in-progress radial ring must orbit smoothly");
    assert.match(activeHtml, /rt-ic-live-port/, "listening ports cell must animate with mint beacon");
    assert.match(activeHtml, /rt-ic-live-proc/, "running processes cell must animate with sky pulse");
    assert.match(activeHtml, /rt-ic-live-sub/, "working subagents cell (3/23) must animate with warm accent motion");
    assert.match(activeHtml, /data-facet-kind="subs"[^>]*data-state="running"/);

    // Case B: Idle subagents (0/23) & completed todos (5/5) must stay calm (zero live spin/bounce!)
    const calmAgent = {
      ...activeAgent,
      subagentsWorking: 0,
      runtime: {
        processes: [],
        todoList: {
          source: "update_steps",
          harness: "antigravity",
          updatedAt: Date.now(),
          summary: { total: 2, completed: 2, inProgress: 0, pending: 0 },
          items: [
            { id: "1", content: "Done 1", status: "completed" as const },
            { id: "2", content: "Done 2", status: "completed" as const },
          ],
        },
      },
    };

    const calmHtml = renderToStaticMarkup(
      React.createElement(ToastProvider, null, React.createElement(InstanceRuntimePopover, { agent: calmAgent as never })),
    );
    assert.match(calmHtml, /rt-radial-check/, "all-done todos must show crisp mint check ring");
    assert.match(calmHtml, /data-facet-kind="todos"[^>]*data-state="done"/);
    assert.match(calmHtml, /data-facet-kind="subs"[^>]*data-state="idle"/);
    assert.doesNotMatch(calmHtml, /rt-ic-live-sub/, "idle subagents must not animate");
    assert.doesNotMatch(calmHtml, /rt-radial-orbit/, "all-done todos must not spin");
  });

  test("ChatRuntimePinBar expanded drawer renders left-side radial ring, hides noisy source pill, and safely truncates 500-char process paths", async () => {
    const pinMod = await import(path.join(REPO_ROOT, "apps/desktop/src/components/ChatRuntimePinBar.tsx"));
    const { ChatRuntimePinBar } = pinMod;
    const longCmd = `/${"extremely-long-segment/".repeat(22)}known-good/agy --mcp=agents@6.4.0 --verbose`;
    assert.ok(longCmd.length > 500);

    const agent = {
      key: "dev-1/hc:t2",
      deviceId: "dev-1",
      localId: "t2",
      source: "hc" as const,
      harness: "antigravity",
      name: "PinAgent",
      status: "working" as const,
      runtime: {
        processes: [
          { pid: 14310, ppid: 1, name: "agents@6.4.0 mcp", command: longCmd, elapsedSec: 120, cpuPct: 1.2, rssKb: 84_000 },
        ],
        todoList: {
          source: "update_steps",
          harness: "antigravity",
          updatedAt: Date.now(),
          summary: { total: 3, completed: 1, inProgress: 1, pending: 1 },
          items: [
            { id: "1", content: "Audit layout", status: "completed" as const },
            { id: "2", content: "Fix drawer aesthetics", status: "in_progress" as const },
            { id: "3", content: "Ship stable build", status: "pending" as const },
          ],
        },
      },
    };

    const expandedTodosHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, { agent: agent as never, defaultExpanded: true, onOpenInspector: () => {} }),
    );
    assert.match(expandedTodosHtml, /rt-radial-svg/, "drawer header must render left-side radial progress ring");
    assert.doesNotMatch(expandedTodosHtml, /class="rt-pin-drawer-source"/, "must not clutter drawer header with raw update_steps badge");
    assert.match(expandedTodosHtml, /title="任务清单（来源 update_steps）"/, "source metadata stays accessible in tooltip");
    assert.doesNotMatch(expandedTodosHtml, /运行进程/, "bottom tray is dedicated to tasks only; processes live in the top rail");
    assert.match(expandedTodosHtml, /rt-todo-ic is-active rt-pin-spin spin/, "expanded in-progress todo item icon must carry live GPU spin class");

    const procOnlyAgent = { ...agent, runtime: { processes: agent.runtime.processes } };
    const procOnlyPinHtml = renderToStaticMarkup(
      React.createElement(ChatRuntimePinBar, { agent: procOnlyAgent as never, defaultExpanded: true }),
    );
    assert.equal(procOnlyPinHtml, "", "process-only agents must not show the bottom task tray");

    const popMod = await import(path.join(REPO_ROOT, "apps/desktop/src/components/InstanceRuntimePopover.tsx"));
    const expandedProcsHtml = renderToStaticMarkup(
      React.createElement(popMod.InstanceRuntimePopoverContent, {
        agent: procOnlyAgent as never,
        activeTab: "processes",
        onSelectTab: () => {},
        onRefreshActiveTab: () => {},
        refreshing: false,
        ports: [],
        portsLoading: false,
        portsUnsupported: false,
        portQuery: "",
        onPortQueryChange: () => {},
        portProtocolFilter: "all",
        onPortProtocolFilterChange: () => {},
        cwdGroupOpen: true,
        onToggleCwdGroup: () => {},
        isLocalHost: true,
        portOpenUi: { port: null, phase: "idle" },
        stoppingPort: null,
        onOpenPreview: () => {},
        onCopyUrl: () => {},
        onStopPort: () => {},
        processes: agent.runtime.processes as never,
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
    assert.match(expandedProcsHtml, /rt-proc-live-dot/, "running process row displays live sky status dot in top inspector");
    assert.match(expandedProcsHtml, /class="rt-proc-cmd mono truncate"/, "long process command uses strict single-line ellipsis");
  });
});

describe("B-314-PEER-01..02: Sub-ms Fast PTY Keys, Screen-Verified Steer Retries & Verified Interrupt-and-Send", () => {
  test("encodeFastPtyKeys maps hot chords cleanly and HcAdapter.keys() uses open PTY screens.input before CLI fallback", async () => {
    assert.equal(encodeFastPtyKeys(["alt+m"]), "\x1bm");
    assert.equal(encodeFastPtyKeys(["esc"]), "\x1b");
    assert.equal(encodeFastPtyKeys(["ctrl+c"]), "\x03");
    assert.equal(encodeFastPtyKeys(["enter"]), "\r");
    assert.equal(encodeFastPtyKeys(["up", "enter"]), "\x1b[A\r");
    assert.equal(encodeFastPtyKeys(["f2"]), null);

    const hc = new HcAdapter("/nonexistent-hc-bin-should-not-spawn");
    hc.terminals.set("t1", { address: "t1", cols: 120, rows: 40 } as never);
    const ptyWrites: Array<{ addr: string; data: string }> = [];
    (hc as unknown as { screens: { input: (a: string, d: string) => Promise<void> } }).screens.input = async (addr, data) => {
      ptyWrites.push({ addr, data });
    };

    await hc.keys("t1", ["alt+m"]);
    assert.deepEqual(ptyWrites, [{ addr: "t1", data: "\x1bm" }]);

    // Unknown key still rejects deterministically before touching PTY or CLI.
    await assert.rejects(() => hc.keys("t1", ["invalid_chord_xyz"]), /unknown key/);
  });

  test("Adversarial slow TUI paint: retries alt+m deterministically until Antigravity queued bullet drains", async () => {
    const sender = makeHostFixture("sender", { harness: "codex", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      let altMCount = 0;
      target.h.hc.keys = async (id, keys) => {
        altMCount += 1;
        target.keyCalls.push({ id, keys: [...keys] });
      };
      // Simulate Antigravity dropping the 1st alt+m while python3 paints, then draining cleanly on the 2nd alt+m.
      target.h.hc.snapshotText = async () => {
        if (altMCount < 2) {
          return [
            "⠹ Running python3 stress.py",
            "▸ {\"type\":\"peer_message\",\"text\":\"hi\"} (alt+m to send immediately)",
            "────────────────────────",
            "> ",
            "────────────────────────",
            "40% ctx · working",
          ].join("\n");
        }
        return [
          "⠹ Thinking...",
          "────────────────────────",
          "> ",
          "────────────────────────",
          "40% ctx · working",
        ].join("\n");
      };

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Immediate update during heavy python3 run",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.steered, true);
      assert.equal(res.steerMode, "steer_active");
      assert.equal(altMCount, 2, "must verify screen queue and retry alt+m once until drained");
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("Adversarial stuck queue: after bounded retries, honestly reports steered: false without leaking message text", async () => {
    const sender = makeHostFixture("sender", { harness: "codex", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      target.h.hc.snapshotText = async () =>
        "▸ stuck peer message (alt+m to send immediately)\n────────────────────────\n> \n40% ctx · working";

      const secret = "TOP_SECRET_PEER_PAYLOAD_991";
      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: secret,
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.delivery, "submitted");
      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "queued_after_turn");
      assert.equal(target.keyCalls.length, 1 + PEER_STEER_VERIFY_MAX_RETRIES);
      const logsText = JSON.stringify(target.h.logs.take(50));
      assert.match(logsText, /did not drain terminal queue/);
      assert.equal(logsText.includes(secret), false, "peer message body must never leak into logs");
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("Adversarial approval dialog race during steer retry: immediately aborts alt+m when target enters blocked state", async () => {
    const sender = makeHostFixture("sender", { harness: "codex", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      let snapshots = 0;
      target.h.hc.snapshotText = async () => {
        snapshots += 1;
        if (snapshots === 1) {
          // Right after first snapshot shows queued, target pops an interactive permission prompt.
          target.a.status = "blocked";
          const term = target.h.hc.terminals.get(target.a.localId);
          if (term?.status) term.status.state = "blocked";
        }
        return "▸ pending msg (alt+m to send immediately)";
      };

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Do not fire into approval modal",
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.steered, false);
      assert.equal(res.steerMode, "queued_after_turn");
      assert.equal(target.keyCalls.length, 1, "must NOT fire a second alt+m after target becomes blocked");
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("Verified interrupt-and-send waits cleanly for slow tool unwind AND escalates to round 2 when needed", async () => {
    const sender = makeHostFixture("sender", { harness: "codex", status: "idle" });
    const target = makeHostFixture("target", { harness: "antigravity", status: "working" });
    try {
      sender.h.remoteAgents.set(target.a.deviceId, [target.a]);
      target.h.remoteAgents.set(sender.a.deviceId, [sender.a]);
      wirePair(sender.h, target.h);

      let listPolls = 0;
      let interruptRound = 0;
      target.h.hc.interrupt = async () => {
        interruptRound += 1;
        target.interrupts.count += 1;
        target.events.push(`interrupt:${interruptRound}`);
        return "sent";
      };
      // Round 1 does not stop the python3 tool; Round 2 unwinds cleanly on poll #2.
      target.h.hc.list = async () => {
        listPolls += 1;
        if (interruptRound >= 2 && listPolls >= 15) {
          target.a.status = "idle";
          const term = target.h.hc.terminals.get(target.a.localId);
          if (term?.status) term.status.state = "idle";
        }
      };

      const res = (await sender.h.peerControl({
        action: "tell",
        hint: { terminal: "pane" },
        target: target.a.key,
        text: "Hard restart with new instructions",
        interrupt: true,
      })) as RpcResult<"agent.peerMessage"> & { id: string };

      assert.equal(res.ok, true);
      assert.equal(res.steerMode, "interrupted");
      assert.equal(target.interrupts.count, PEER_INTERRUPT_MAX_ROUNDS);
      assert.deepEqual(target.events, ["interrupt:1", "interrupt:2", "send"]);
    } finally {
      sender.h.stop();
      target.h.stop();
    }
  });

  test("terminal.send with delivery: 'steer' fires verified alt+m on busy Antigravity (fixes Desktop soft-steer queueing)", async () => {
    const target = makeHostFixture("local-host", { harness: "antigravity", status: "working" });
    try {
      const sendRes = await target.h.callLocal("terminal.send", {
        agent: target.a.key,
        text: "Soft steer straight into active turn",
        enter: true,
        delivery: "steer",
      });
      assert.equal(sendRes.ok, true);
      // Wait for microtask drainSendQueue to finish
      for (let i = 0; i < 30 && target.keyCalls.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.deepEqual(target.writes, ["Soft steer straight into active turn"]);
      assert.deepEqual(target.keyCalls, [{ id: "pane", keys: ["alt+m"] }]);
    } finally {
      target.h.stop();
    }
  });
});

describe("B-314-PEER-03: T3Code-Parity CLI Modes (--mode auto|steer|restart|queue) & Same-Machine hrp agents send", () => {
  test("parsePeerDeliveryMode & resolvePeerDeliveryFlags validate all modes and reject typos", () => {
    assert.equal(parsePeerDeliveryMode(undefined), "auto");
    assert.equal(parsePeerDeliveryMode("AUTO"), "auto");
    assert.equal(parsePeerDeliveryMode("steer"), "steer");
    assert.equal(parsePeerDeliveryMode("restart"), "restart");
    assert.equal(parsePeerDeliveryMode("queue"), "queue");
    assert.throws(() => parsePeerDeliveryMode("force"), /invalid --mode/);

    assert.deepEqual(resolvePeerDeliveryFlags({ mode: "restart" }), { mode: "restart", interrupt: true, queueOnly: false });
    assert.deepEqual(resolvePeerDeliveryFlags({ restart: true }), { mode: "restart", interrupt: true, queueOnly: false });
    assert.deepEqual(resolvePeerDeliveryFlags({ interrupt: true }), { mode: "restart", interrupt: true, queueOnly: false });
    assert.deepEqual(resolvePeerDeliveryFlags({ mode: "queue" }), { mode: "queue", interrupt: false, queueOnly: true });
    assert.deepEqual(resolvePeerDeliveryFlags({ mode: "steer" }), { mode: "steer", interrupt: false, queueOnly: false });
    assert.deepEqual(resolvePeerDeliveryFlags({}), { mode: "auto", interrupt: false, queueOnly: false });
  });

  test("End-to-end CLI supports --mode restart/steer/queue AND same-machine hrp agents send (never refusing local targets)", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hrp-v0314-cli-"));
    const sockPath = controlAddress(tmpDir);
    writeFileSync(
      join(tmpDir, "hostd.json"),
      JSON.stringify({ deviceId: "local-mac", name: "local-mac", token: "fixture", server: "http://localhost:9" }),
    );
    const host = new Host({
      config: { deviceId: "local-mac", name: "local-mac", token: "fixture", server: "http://localhost:9" },
      readOnly: false,
      autoStartUniflo: false,
      peerSteerSettleMs: 0,
      peerSteerVerifyIntervalMs: 0,
      peerInterruptPollMs: 0,
      log: () => {},
    });

    const selfAgent: Agent = {
      deviceId: "local-mac",
      key: "local-mac/hc:self-pane",
      localId: "self-pane",
      source: "hc",
      harness: "codex",
      status: "idle",
      isShell: false,
      updatedAt: 0,
      programPid: 2001,
      sessionKey: "codex:self",
    };
    const busyPeer: Agent = {
      deviceId: "local-mac",
      key: "local-mac/hc:peer-pane",
      localId: "peer-pane",
      source: "hc",
      harness: "antigravity",
      status: "working",
      isShell: false,
      updatedAt: 0,
      programPid: 2002,
      sessionKey: "antigravity:peer",
    };

    const keyCalls: Array<{ id: string; keys: string[] }> = [];
    const sendCalls: Array<{ id: string; text: string }> = [];
    let interruptCount = 0;

    host.agents = [selfAgent, busyPeer];
    host.devices.set("local-mac", { id: "local-mac", name: "local-mac", kind: "host", online: true });
    host["selfByKey"].set(selfAgent.key, selfAgent);
    host["selfByLocal"].set(selfAgent.localId, selfAgent);
    host["selfByKey"].set(busyPeer.key, busyPeer);
    host["selfByLocal"].set(busyPeer.localId, busyPeer);
    host.hc.terminals.set(selfAgent.localId, {
      address: selfAgent.localId,
      foreground: { pid: 2001, name: "codex" },
      status: { state: "idle", app: "codex" },
    } as never);
    host.hc.terminals.set(busyPeer.localId, {
      address: busyPeer.localId,
      foreground: { pid: 2002, name: "agy" },
      status: { state: "working", app: "antigravity" },
    } as never);
    host.hc.send = async (id, text) => {
      sendCalls.push({ id, text });
    };
    host.hc.keys = async (id, keys) => {
      keyCalls.push({ id, keys: [...keys] });
    };
    host.hc.list = async () => {};
    host.hc.snapshotText = async () => "";
    host.hc.interrupt = async () => {
      interruptCount += 1;
      busyPeer.status = "idle";
      const t = host.hc.terminals.get(busyPeer.localId);
      if (t?.status) t.status.state = "idle";
      return "stopped";
    };
    host.collect = () => host.agents;

    const server = createServer((sock) => {
      sock.on(
        "data",
        lineSplitter(async (line) => {
          let req: any;
          try {
            req = JSON.parse(line);
          } catch {
            return;
          }
          try {
            if (req.op === "state") {
              sock.end(
                `${JSON.stringify({
                  ok: true,
                  deviceId: host.deviceId,
                  connected: true,
                  sources: ["hc"],
                  local: host.agents.length,
                  devices: [...host.devices.values()],
                  agents: host.stateAgents(),
                })}\n`,
              );
            } else if (req.op === "peer") {
              const result = await host.peerControl(req);
              sock.end(`${JSON.stringify({ ok: true, result })}\n`);
            } else if (req.op === "call") {
              const result = await host.call(req.to, req.method, req.params);
              sock.end(`${JSON.stringify({ ok: true, result })}\n`);
            } else {
              sock.end(`${JSON.stringify({ ok: false, error: "unsupported op" })}\n`);
            }
          } catch (e) {
            sock.end(`${JSON.stringify({ ok: false, error: (e as Error).message })}\n`);
          }
        }),
      );
      sock.on("error", () => {});
    });
    await new Promise<void>((r) => server.listen(sockPath, r));

    const peerEnv = { HERDR_POCKET_HOME: tmpDir, HERDR_TERMINAL: "self-pane" };
    const humanEnv = { HERDR_POCKET_HOME: tmpDir };

    try {
      // 1. `hrp agents tell --mode restart` interrupts busy peer and delivers immediately
      const restartRun = await runCli(["agents", "tell", "--json", "--mode", "restart", busyPeer.key, "Stop", "and", "pivot"], peerEnv);
      assert.equal(restartRun.code, 0, `stderr=${restartRun.stderr}`);
      const restartJson = JSON.parse(restartRun.stdout) as { ok: boolean; data: RpcResult<"agent.peerMessage"> };
      assert.equal(restartJson.ok, true);
      assert.equal(restartJson.data.steerMode, "interrupted");
      assert.equal(interruptCount, 1);

      // Reset target back to working
      busyPeer.status = "working";
      host.hc.terminals.get(busyPeer.localId)!.status!.state = "working";

      // 2. `hrp agents send <target> --interrupt <text>` (flag AFTER target!) routes through peer interrupt-and-send
      const postFlagRun = await runCli(["agents", "send", "--json", busyPeer.key, "--interrupt", "Flag", "after", "target"], peerEnv);
      assert.equal(postFlagRun.code, 0, `stderr=${postFlagRun.stderr}`);
      const postFlagJson = JSON.parse(postFlagRun.stdout) as { ok: boolean; data: RpcResult<"agent.peerMessage"> };
      assert.equal(postFlagJson.ok, true);
      assert.equal(postFlagJson.data.steerMode, "interrupted");
      assert.equal(interruptCount, 2);

      // Reset target back to working
      busyPeer.status = "working";
      host.hc.terminals.get(busyPeer.localId)!.status!.state = "working";

      // 3. Same-machine `hrp agents send local-mac/peer-pane <text>` from outside a terminal succeeds via callLocal + auto-steers!
      const localSendRun = await runCli(["agents", "send", "--json", "local-mac/peer-pane", "Direct", "local", "steer"], humanEnv);
      assert.equal(localSendRun.code, 0, `local hrp agents send must never refuse local targets: stderr=${localSendRun.stderr}`);
      const localSendJson = JSON.parse(localSendRun.stdout) as { ok: boolean; data: { method: string } };
      assert.equal(localSendJson.ok, true);
      assert.equal(localSendJson.data.method, "terminal.send");
      // Allow drainSendQueue microtask to fire alt+m
      for (let i = 0; i < 30 && keyCalls.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.deepEqual(keyCalls, [{ id: "peer-pane", keys: ["alt+m"] }]);

      // 4. Invalid --mode rejects cleanly with usage exit code 2
      const badModeRun = await runCli(["agents", "tell", "--mode", "bogus", busyPeer.key, "hi"], peerEnv);
      assert.equal(badModeRun.code, 2);
      assert.match(badModeRun.stderr, /invalid --mode/);

      // 5. Dynamic SKILL.md stays strictly <= 40 lines AND explicitly documents `hrp agents tell` + `--mode restart`
      const bundle = renderHrpSkillBundle();
      assert.ok(bundle.lines <= 40, `SKILL.md must stay <= 40 lines (got ${bundle.lines})`);
      assert.match(bundle.skillMd, /hrp agents tell/);
      assert.match(bundle.skillMd, /--mode restart/);
      assert.match(bundle.references["reference/platform.md"] ?? "", /--mode auto\|steer\|restart\|queue/);
    } finally {
      server.close();
      host.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
