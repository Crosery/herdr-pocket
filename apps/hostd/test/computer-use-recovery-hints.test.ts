import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { ComputerUseEngine, normalizeOpenCuToolInvocation, OPENCU_DESKTOP_TOOLS } from "../src/computerUseEngine.ts";
import { getComputerUseStatus } from "../src/computerUsePlugin.ts";
import { computeOpenCuNeedsSetup, runComputerUseDoctor } from "../src/computerUseRuntime.ts";

function installation(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "hp-readiness-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function add(path: string) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "fixture", { mode: 0o755 });
  }
  add("src/server.mjs");
  add(".build/OpenCU.app/Contents/MacOS/opencu-engine");
  const deps = { platform: "darwin" as const, arch: "arm64", homeDir: root, installDir: root, env: {}, skipCodesignVerify: true };
  return { deps, add };
}

test("doctor distinguishes a locked screen from missing permissions without running setup", async t => {
  const { deps } = installation(t);
  const healthy = { accessibility: true, screenRecording: true, ownPermissions: true, screenLocked: false };
  async function doctor(fault: Partial<typeof healthy> | string) {
    const result = await runComputerUseDoctor({ enabled: true, deps: {
      ...deps,
      execBin: async (_cmd, args) => {
        if (args.includes("--doctor")) return { code: 0, stdout: typeof fault === "string" ? fault : JSON.stringify({ ...healthy, ...fault }), stderr: "" };
        assert.ok(args.includes("devices"));
        return { code: 0, stdout: "", stderr: "" };
      },
    } });
    const check = result.checks.find(c => c.id === "macos_permissions");
    assert.ok(check);
    const screen = result.checks.find(c => c.id === "macos_screen_lock");
    return { ...check, screen, needsSetup: computeOpenCuNeedsSetup(result) };
  }
  const ready = await doctor({});
  assert.equal(ready.status, "ok");
  assert.equal(ready.fix, undefined);
  assert.equal(ready.needsSetup, false);
  const empty = await doctor("");
  assert.equal(empty.status, "warn");
  assert.match(empty.fix ?? "", /重新检查/);
  const locked = await doctor({ screenLocked: true });
  assert.equal(locked.status, "ok");
  assert.equal(locked.screen?.status, "warn");
  assert.match(locked.screen?.fix ?? "", /解锁/);
  assert.doesNotMatch(locked.screen?.fix ?? "", /setup|授权/i);
  assert.equal(locked.needsSetup, false);
  const both = await doctor({ screenLocked: true, accessibility: false });
  assert.equal(both.screen?.status, "warn");
  assert.equal(both.needsSetup, true);
  for (const fault of [{ accessibility: false }, { screenRecording: false }, { ownPermissions: false }]) {
    const warning = await doctor(fault);
    assert.equal(warning.status, "warn");
    assert.equal(warning.needsSetup, true);
    assert.match(warning.fix ?? "", /设置.*插件中心.*OpenCU.*一键/);
    assert.ok(!warning.fix?.includes(deps.installDir));
  }
});

test("read-only status reports independent desktop and mobile runtime capabilities without a process", async t => {
  const { deps, add } = installation(t);
  const engine = new ComputerUseEngine({ runtimeDeps: deps, enableMacEventSock: false });
  t.after(() => engine.shutdown());
  const status = () => getComputerUseStatus({ engine, inHostd: true, enabledOverride: true, includeDevices: false });
  const desktop = await status();
  assert.deepEqual([desktop.installed, desktop.desktopReady, desktop.androidReady], [true, true, false]);
  add("native-android/launcher.mjs");
  add(".build/android/opencu-android.jar");
  const both = await status();
  assert.deepEqual([both.installed, both.desktopReady, both.androidReady], [true, true, true]);
  assert.deepEqual(both.sessions, []);
});

test("aliases resolve to real desktop tools and a human stop holds across queued read attempts", async t => {
  for (const [alias, name] of Object.entries({
    launch_app: "get_app_state", screenshot: "get_app_state", ui_tree: "get_app_state",
    list_windows: "list_apps", type: "type_text", hotkey: "press_key", open_url: "run_actions",
  })) {
    const { tool } = normalizeOpenCuToolInvocation(alias, { app: "示例", url: "https://example.test/" }, "macos");
    assert.equal(tool, name);
    assert.ok(OPENCU_DESKTOP_TOOLS.some(item => item === tool));
  }
  let spawned = 0;
  const engine = new ComputerUseEngine({
    enableMacEventSock: false,
    spawnOpenCu() { spawned++; throw new Error("no runtime may start in this test"); },
  });
  t.after(() => engine.shutdown());
  const { sessionId } = await engine.act({ agentKey: "__assistant__", tool: "handoff" });
  await engine.stop({ actor: "user", sessionId });
  const results = await Promise.all(Array.from({ length: 128 }, () => engine.act({ sessionId, tool: "list_apps" })));
  assert.ok(results.every(r => !r.ok && r.errorCode === "STOPPED_BY_PERSON" && r.ownership === "stoppedByPerson"));
  assert.equal(spawned, 0);
});

test("a supplied session id cannot redirect a different owner or target, even with padding", async t => {
  const engine = new ComputerUseEngine({
    enableMacEventSock: false,
    spawnOpenCu() { throw new Error("no process expected"); },
  });
  t.after(() => engine.shutdown());
  const owner = "local/hc:reader";
  const initial = await engine.act({ tool: "handoff", agentKey: owner, args: { reason: "first" } });
  const { sessionId } = initial;
  const previous = engine.getSession(sessionId);
  for (const other of [
    { sessionId, agentKey: "__assistant__" },
    { sessionId: ` ${sessionId} `, agentKey: "__assistant__" },
    { sessionId, agentKey: owner, target: "android:fixture" },
  ]) {
    await assert.rejects(engine.act({ ...other, tool: "handoff", args: { reason: "other" } }), { code: "forbidden" });
    await assert.rejects(engine.listSessionTools(other), { code: "forbidden" });
    assert.deepEqual(engine.listSessions(), [previous]);
  }
  assert.ok((await engine.act({ sessionId, agentKey: owner, tool: "handoff" })).ok);
});

test("the default owner and structured target keys cannot alias named sessions", async t => {
  const engine = new ComputerUseEngine({ enableMacEventSock: false });
  t.after(() => engine.shutdown());
  const ids = new Set<string>();
  for (const owner of [
    {}, { agentKey: "cli" },
    { agentKey: "reader|android:device", target: "android:other" },
    { agentKey: "reader", target: "android:device|android:other" },
  ]) {
    const open = () => engine.act({ tool: "handoff", ...owner });
    const { sessionId } = await open();
    assert.ok(!ids.has(sessionId));
    ids.add(sessionId);
    assert.equal((await open()).sessionId, sessionId);
  }
  assert.equal(engine.listSessions().length, ids.size);
});
