import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { ComputerUseEngine, normalizeOpenCuToolInvocation } from "../src/computerUseEngine.ts";
import { getComputerUseStatus } from "../src/computerUsePlugin.ts";
import { discoverOpenCuRuntime, runComputerUseDoctor } from "../src/computerUseRuntime.ts";

type Call = { name: string; arguments: Record<string, unknown> };
const app = "Google Chrome";
const url = "https://example.test/read?a=1&b=2";
const state = (title: string) => ({ content: [{ type: "text", text: `App: Chrome\nWindow: "${title}"` }] });

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Exercise the real stdio framing, queue and session gates without launching a browser or sending input.
function fixture(t: TestContext, reply: (call: Call) => unknown = () => state("New Tab")) {
  const calls: Call[] = [];
  const engine = new ComputerUseEngine({
    runtimeDeps: { platform: "darwin", homeDir: tmpdir(), env: {} },
    spawnOpenCu() {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() });
      stdin.on("data", async (line: Buffer) => {
        const req = JSON.parse(line.toString());
        if (req.id === undefined) return;
        const call = req.params as Call;
        if (req.method === "tools/call") calls.push(call);
        const result = req.method === "tools/call" ? await reply(call) : {};
        stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
      });
      stdin.on("finish", () => { stdout.end(); child.emit("exit", 0); });
      return child as unknown as ChildProcess;
    },
  });
  t.after(() => engine.shutdown());
  return { engine, calls };
}

test("desktop paste defaults to text including batch actions, without mutating caller data or Android", () => {
  const args = { text: " hello " };
  assert.deepEqual(normalizeOpenCuToolInvocation("paste", args, "macos").args, { ...args, format: "text" });
  const actions = [{ method: "paste", ...args }, { method: "paste", text: "<b>x</b>", format: "html" }];
  assert.deepEqual(normalizeOpenCuToolInvocation("run_actions", { app, actions }, "linux").args.actions,
    [{ ...actions[0], format: "text" }, actions[1]]);
  assert.deepEqual(actions[0], { method: "paste", text: " hello " });
  assert.deepEqual(normalizeOpenCuToolInvocation("paste", args, "android").args, { text: " hello " });
});

test("omitted app resolves in queue order, independently per session, without overriding explicit targets", async t => {
  const { engine, calls } = fixture(t);
  const act = (tool: string, args: Record<string, unknown>, agentKey = "one") => engine.act({ tool, args, agentKey });
  await act("get_app_state", { app: "Notes" }, "two");
  const inputs = ["hotkey", "type_text", "paste", "click", "scroll", "set_value", "run_actions"];
  const results = await Promise.all([
    act("launch_app", { name: app }),
    ...inputs.map(tool => act(tool, tool === "hotkey" ? { keys: ["super", "l"] } : {})),
    act("press_key", { app: "Safari", key: "Escape" }),
    act("paste", { text: "new" }),
  ]);
  assert.ok(results.every(r => r.ok));
  assert.deepEqual(calls.slice(2).map(c => c.arguments.app), [...inputs.map(() => app), "Safari", "Safari"]);
  await act("paste", { text: "another" }, "two");
  assert.deepEqual(calls.at(-1)?.arguments, { app: "Notes", text: "another", format: "text" });
  await act("list_apps", {});
  assert.deepEqual(calls.at(-1)?.arguments, {});
});

test("open_url observes, activates and submits once, waiting in the same batch before the final observation", async t => {
  const { engine, calls } = fixture(t);
  const r = await engine.act({ tool: "open_url", args: { app, url } });
  assert.ok(r.ok);
  assert.deepEqual(calls.map(c => c.name), ["get_app_state", "activate_app", "run_actions"]);
  assert.ok(calls.every(c => c.arguments.app === app));
  assert.deepEqual(calls[2]?.arguments.actions, [
    { method: "press_key", key: "super+l" },
    { method: "paste", format: "text", text: url },
    { method: "press_key", key: "Return" },
    { method: "wait", ms: 1200 },
  ]);
  await engine.act({ tool: "scroll", args: { direction: "down" } });
  assert.equal(calls.at(-1)?.arguments.app, app);
  assert.ok(!JSON.stringify(engine.listSessions()).includes(url));
});

test("virtual desktop navigation never activates the physical desktop", async t => {
  const { engine, calls } = fixture(t);
  await engine.act({ tool: "agent_desktop", args: { action: "start" } });
  const r = await engine.act({ tool: "open_url", args: { app, url } });
  assert.equal(r.mode, "agent-desktop");
  assert.deepEqual(calls.map(c => c.name), ["agent_desktop", "get_app_state", "run_actions"]);
});

test("navigation aborts on preflight error, uncertain outcome, human stop or takeover, never replaying input", async t => {
  for (const [stage, result, code] of [
    ["get_app_state", { isError: true, content: [{ type: "text", text: "PERSON_ACTIVE: wait" }] }, "PERSON_ACTIVE"],
    ["activate_app", { _meta: { "opencu/actionOutcome": "unknown" } }, "OBSERVATION_REQUIRED"],
    ["activate_app", { _meta: { "opencu/stop": "USER_STOPPED" } }, "USER_STOPPED"],
    ["get_app_state", { _meta: { "opencu/error": "SCREEN_LOCKED" } }, "SCREEN_LOCKED"],
  ] as const) {
    const { engine, calls } = fixture(t, call => call.name === stage ? result : state("New Tab"));
    const r = await engine.act({ tool: "open_url", args: { app, url } });
    assert.equal(r.ok, false);
    assert.equal(r.errorCode, code);
    assert.equal(calls.at(-1)?.name, stage);
    assert.ok(!calls.some(c => c.name === "run_actions"));
  }
  const entered = barrier();
  const held = barrier();
  const { engine, calls } = fixture(t, async () => { entered.resolve(); await held.promise; return state("New Tab"); });
  const opening = engine.act({ tool: "open_url", args: { app, url } });
  await entered.promise;
  await engine.takeover({ sessionId: engine.listSessions()[0]!.sessionId, actor: "user" });
  held.resolve();
  assert.equal((await opening).errorCode, "USER_TAKEN_OVER");
  assert.deepEqual(calls.map(c => c.name), ["get_app_state"]);
});

test("unchanged background Chromium Return produces a navigation hint only, never a second keystroke", async t => {
  let title = "New Tab";
  const { engine, calls } = fixture(t, () => state(title));
  for (const browser of [app, "Chromium", "Microsoft Edge", "Arc", "Brave Browser"]) {
    await engine.act({ tool: "get_app_state", args: { app: browser } });
    const r = await engine.act({ tool: "press_key", args: { key: "Return" } });
    assert.match(JSON.stringify(r.content), /open_url/);
    assert.equal(r.ok, true);
    title += " changed";
    const moved = await engine.act({ tool: "press_key", args: { key: "Enter" } });
    assert.doesNotMatch(JSON.stringify(moved.content), /open_url/);
  }
  const other = await engine.act({ tool: "press_key", args: { app: "Notes", key: "Return" } });
  assert.doesNotMatch(JSON.stringify(other.content), /open_url/);
  assert.equal(calls.filter(c => c.name === "press_key").length, 11);
  assert.ok(calls.every(c => ["get_app_state", "press_key"].includes(c.name)));
});

function installation(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "hp-opencu-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "managed");
  const file = (path: string, content = "fixture") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  const enginePath = join(root, ".build/OpenCU.app/Contents/MacOS/opencu-engine");
  const deps = { homeDir: home, installDir: root, platform: "darwin" as const, arch: "arm64", env: {} };
  file(join(root, "src/server.mjs"));
  file(join(root, "native-android/launcher.mjs"));
  file(join(root, ".build/android/opencu-android.jar"));
  return { home, root, enginePath, deps, file };
}

test("Android assets and a JS shell cannot make host cu.status green, even after removing a working engine", async t => {
  const { deps, file, enginePath } = installation(t);
  const engine = new ComputerUseEngine({ runtimeDeps: deps, enableMacEventSock: false });
  t.after(() => engine.shutdown());
  const status = () => getComputerUseStatus({ engine, inHostd: true, enabledOverride: true });
  const discovered = discoverOpenCuRuntime(deps);
  assert.equal(discovered.androidReady, true);
  assert.equal(discovered.desktopReady, false);
  assert.equal(discovered.installed, false);
  assert.equal((await status()).installed, false);
  assert.equal((await engine.act({ tool: "get_app_state", args: { app } })).errorCode, "NOT_INSTALLED");
  assert.equal((await runComputerUseDoctor({ deps, enabled: true, target: "android:fixture" })).installed, true);
  mkdirSync(enginePath, { recursive: true });
  assert.equal((await status()).installed, false);
  rmSync(enginePath, { recursive: true });
  file(enginePath);
  if (process.platform !== "win32") {
    chmodSync(enginePath, 0o644);
    assert.equal((await status()).installed, false);
  }
  chmodSync(enginePath, 0o755);
  assert.equal((await status()).installed, true);
  rmSync(enginePath);
  assert.equal((await status()).installed, false);
});

test("a JS launcher manifest missing its native engine never shadows a working desktop installation", t => {
  const { home, root, file, deps } = installation(t);
  file(join(root, "opencu.json"), JSON.stringify({ mcp: { command: "node", args: ["src/server.mjs"] } }));
  const system = { ...deps, installDir: join(home, "none"), env: { OPENCU_HOME: root } };
  assert.equal(discoverOpenCuRuntime(system).desktopReady, false);
  const other = join(home, ".npm-global/lib/node_modules/@z10/opencu");
  file(join(other, "src/server.mjs"));
  const bin = join(other, ".build/OpenCU.app/Contents/MacOS/opencu-engine");
  file(bin);
  chmodSync(bin, 0o755);
  const found = discoverOpenCuRuntime(system);
  assert.equal(found.enginePath, bin);
  assert.equal(found.androidReady, true);
});

test("navigation rejects missing observations, pending consent and changed app/window identity before input", async t => {
  const runtimeState = (id: string, windowId: number) => ({ ...state("New Tab"),
    _meta: { "opencu/app": { id }, "opencu/window": { id: windowId } } });
  for (const second of [
    {}, { content: [] }, { ...state("New Tab"), _meta: { "opencu/agentDesktop": { consentPending: true } } },
    runtimeState("other", 1), runtimeState("browser", 2),
  ]) {
    const { engine, calls } = fixture(t, ({ name }) => name === "get_app_state" ? runtimeState("browser", 1) : second);
    const result = await engine.act({ tool: "open_url", args: { app, url } });
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, "OBSERVATION_REQUIRED");
    assert.deepEqual(calls.map(c => c.name), ["get_app_state", "activate_app"]);
    assert.equal((await engine.act({ tool: "press_key", args: { app, key: "Return" } })).errorCode, "OBSERVATION_REQUIRED");
  }
  const { engine, calls } = fixture(t);
  for (const href of ["file:///tmp/not-web", "javascript:void(0)", "https://", "https://example.test/\nmore"]) {
    assert.equal((await engine.act({ tool: "open_url", args: { app, href } })).errorCode, "INVALID_ARGUMENT");
  }
  assert.equal(calls.length, 0);
});

test("unchanged open_url reports an unverified navigation and a partial batch requires fresh state", async t => {
  for (const unknown of [false, true]) {
    const { engine, calls } = fixture(t, ({ name }) => name === "run_actions" && unknown
      ? { ...state("New Tab"), _meta: { "opencu/actionOutcome": "unknown", "opencu/actionsAttempted": 2 } }
      : state("New Tab"));
    const r = await engine.act({ tool: "open_url", args: { app, url } });
    if (unknown) {
      assert.equal(r.errorCode, "OBSERVATION_REQUIRED");
      assert.equal((await engine.act({ tool: "open_url", args: { app, url } })).errorCode, "OBSERVATION_REQUIRED");
    } else {
      assert.equal(r.ok, true);
      assert.match(JSON.stringify(r.content), /get_app_state/);
    }
    assert.equal(calls.filter(c => c.name === "run_actions").length, 1);
  }
});

test("inferred targets share the explicit lock across 128 competing sessions and cannot leak across desktop switches", async t => {
  const entered = barrier();
  const release = barrier();
  const { engine, calls } = fixture(t, async call => {
    if (call.name === "paste") { entered.resolve(); await release.promise; }
    return state("New Tab");
  });
  const who = (i: number) => `viewer-${i}`;
  const agents = Array.from({ length: 128 }, (_, i) => who(i));
  await Promise.all(agents.map(agentKey => engine.act({ tool: "get_app_state", args: { app }, agentKey })));
  const first = engine.act({ tool: "paste", args: { text: "once" }, agentKey: who(0) });
  await entered.promise;
  try {
    const collisions = await Promise.all(agents.slice(1).map(agentKey =>
      engine.act({ tool: "press_key", args: { key: "Return" }, agentKey })));
    assert.ok(collisions.every(r => r.errorCode === "CONCURRENT_SESSION_CONFLICT"));
    assert.equal(calls.filter(c => c.name === "press_key").length, 0);
  } finally { release.resolve(); }
  assert.ok((await first).ok);
  await engine.act({ tool: "agent_desktop", args: { action: "start" }, agentKey: who(0) });
  const stale = await engine.act({ tool: "press_key", args: { key: "Return" }, agentKey: who(0) });
  assert.equal(stale.errorCode, "OBSERVATION_REQUIRED");
  assert.equal(calls.at(-1)?.name, "agent_desktop");
});

test("stopping a virtual desktop during navigation cannot redirect a pending batch to the physical screen", async t => {
  const reading = barrier();
  const release = barrier();
  const { engine, calls } = fixture(t, async ({ name }) => {
    if (name === "get_app_state") { reading.resolve(); await release.promise; }
    return state("New Tab");
  });
  await engine.act({ tool: "agent_desktop", args: { action: "start" } });
  const opening = engine.act({ tool: "open_url", args: { app, url } });
  await reading.promise;
  try {
    assert.ok((await engine.act({ tool: "agent_desktop", args: { action: "stop" } })).ok);
  } finally { release.resolve(); }
  assert.equal((await opening).errorCode, "OBSERVATION_REQUIRED");
  assert.deepEqual(calls.map(c => c.name), ["agent_desktop", "get_app_state", "agent_desktop"]);
});

test("a failed app switch cannot silently send the next paste to the previous target", async t => {
  const { engine, calls } = fixture(t, call => call.arguments.app === "Missing"
    ? { ...state("Error"), _meta: { "opencu/error": "NO_ACCESSIBLE_WINDOW" } } : state("New Tab"));
  await engine.act({ tool: "get_app_state", args: { app } });
  const failed = await engine.act({ tool: "get_app_state", args: { app: "Missing" } });
  assert.equal(failed.ok, false);
  assert.equal(failed.errorCode, "NO_ACCESSIBLE_WINDOW");
  assert.equal((await engine.act({ tool: "paste", args: { text: "draft" } })).errorCode, "OBSERVATION_REQUIRED");
  assert.equal(calls.length, 2);
});

test("unsent batch actions require observation even when the server supplied a successful state", async t => {
  const { engine, calls } = fixture(t, call => call.name === "run_actions"
    ? { ...state("New Tab"), _meta: { "opencu/actionsNotSent": 2 } } : state("New Tab"));
  const result = await engine.act({ tool: "open_url", args: { app, url } });
  assert.equal(result.errorCode, "OBSERVATION_REQUIRED");
  assert.equal(result.meta?.["opencu/actionsNotSent"], 2);
  assert.equal((await engine.act({ tool: "press_key", args: { app, key: "Return" } })).ok, false);
  assert.equal(calls.length, 3);
  assert.ok((await engine.act({ tool: "get_app_state", args: { app } })).ok);
  assert.ok((await engine.act({ tool: "press_key", args: { key: "Escape" } })).ok);
});
