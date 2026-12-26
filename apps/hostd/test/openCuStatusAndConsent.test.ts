import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ComputerUseSessionSummary, RpcMethods } from "@herdr-pocket/protocol";
import { ComputerUseEngine } from "../src/computerUseEngine.ts";
import {
  getComputerUseStatus, startResidentComputerUseBridge, stopResidentComputerUseBridge,
} from "../src/computerUsePlugin.ts";
import { OPENCU_CURRENT_UPSTREAM, type ComputerUseRuntimeDeps, type RuntimeExecFn } from "../src/computerUseRuntime.ts";
import { readComputerUseStatus, setWindowMoveConsent, STATUS_PROBE_BUDGET_MS } from "../src/openCuStatus.ts";

const CURRENT = "0.9.5";
const KEY = ["dev.opencu.engine", "AlwaysAllowWindowMoves"];
const allow = { actor: "user", windowMoveConsentAlways: true } as const;
const ask = { actor: "user", windowMoveConsentAlways: false } as const;
const fresh = { enabled: true, forceRefresh: true };
const attached = { enabled: true, includeDevices: true };
const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
const no = (stderr: string) => ({ code: 1, stdout: "", stderr });
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

function fixture(t: TestContext, execBin: RuntimeExecFn, version: string = CURRENT) {
  const root = mkdtempSync(join(tmpdir(), "cu-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, ".build/OpenCU.app/Contents/MacOS/opencu-engine");
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, "never executed", { mode: 0o755 });
  writeFileSync(join(root, ".engine-version"), version);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "server.mjs"), "// legacy Node launcher");
  const adb = join(root, "adb");
  writeFileSync(adb, "never executed");
  const deps: ComputerUseRuntimeDeps = {
    platform: "darwin", arch: "arm64", homeDir: root, installDir: root, env: { ADB: adb, PATH: "" }, execBin,
  };
  const sessions: ComputerUseSessionSummary[] = [];
  const source = { listSessions: () => [...sessions] };
  const read = (opts: Parameters<typeof readComputerUseStatus>[1]) => readComputerUseStatus(source, opts, deps);
  const set = (params: RpcMethods["cu.setWindowMoveConsent"]["params"], kind = "viewer") =>
    setWindowMoveConsent(source, kind, params, deps);
  return { root, deps, read, sessions, set };
}

test("cu.status: cold/expired polls never await ADB, forced polls join one scan and return a fresh copy", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  let gate = barrier();
  const calls: string[][] = [];
  const { deps, root } = fixture(t, async (_cmd, args) => {
    calls.push(args);
    if (args[0] === "devices") {
      await gate.promise;
      return ok("List of devices attached\nfixture device model:Mock_phone");
    }
    return ok("34\n14");
  }, "0.9.2");
  const engine = new ComputerUseEngine({ runtimeDeps: deps, enableMacEventSock: false });
  const bridgePath = join(root, "bridge.json");
  const bridge = await startResidentComputerUseBridge(engine, { bridgePath, enabledOverride: true, runtimeDeps: deps });
  t.after(async () => { gate.resolve(); await stopResidentComputerUseBridge(); await engine.shutdown(); });
  const status = (forceRefresh = false) => getComputerUseStatus({
    engine, inHostd: true, enabledOverride: true, includeDevices: true, forceRefresh,
  });
  assert.equal((await engine.getStatus(fresh)).devices, undefined);
  assert.deepEqual(calls, []);
  const [cold, concurrent] = await Promise.all([status(), status()]);
  assert.equal(cold.installed, true);
  assert.equal(cold.refreshing, true);
  assert.equal(concurrent.devices, undefined);
  await turn();
  assert.deepEqual(calls, [["devices", "-l"]]);
  const waiters = Promise.all([status(true), status(true)]);
  assert.equal((await status()).refreshing, true);
  gate.resolve();
  const [one, two] = await waiters;
  assert.deepEqual(calls.map(args => args[0]), ["devices", "-s"]);
  assert.equal(one.refreshing, undefined);
  assert.equal(one.devices?.at(-1)?.id, "android:fixture");
  one.devices!.at(-1)!.supported = false;
  assert.equal(two.devices?.at(-1)?.supported, true);
  assert.equal((await status()).devices?.at(-1)?.supported, true);
  assert.equal((await engine.getStatus({ enabled: false })).devices, undefined);
  assert.equal(calls.length, 2);

  t.mock.timers.tick(STATUS_PROBE_BUDGET_MS);
  gate = barrier();
  const stale = await status();
  assert.equal(stale.refreshing, true);
  assert.deepEqual(stale.devices, two.devices);
  await turn();
  assert.equal(calls.length, 3);
  gate.resolve();
  await status(true);
  assert.equal(calls.length, 4);
  const bridged = await getComputerUseStatus({ bridgePath, includeDevices: true, forceRefresh: true });
  assert.deepEqual(bridged.devices, two.devices);
  assert.equal(calls.length, 6);
  const denial = await fetch(`http://127.0.0.1:${bridge.port}/v1/cu/act`, {
    method: "POST", headers: { Authorization: `Bearer ${bridge.token}` },
    body: JSON.stringify({ tool: "cu.setWindowMoveConsent", ...allow }),
  });
  assert.equal(denial.status, 403);
  assert.equal(calls.length, 6);
});

test("cu status --force --devices waits in standalone and resident CLI paths", async t => {
  let scans = 0;
  const { root, deps } = fixture(t, async () => {
    scans++;
    return ok("bridge offline");
  }, "0.9.2");
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const invoke = async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "cu", "status", "--devices", "--force", "--json"], {
      env: { HOME: root, USERPROFILE: root, HERDR_POCKET_HOME: root, HERDR_POCKET_CU_DIR: root, PATH: "" },
    });
    return JSON.parse(stdout).data;
  };
  const local = await invoke();
  assert.equal(local.refreshing, undefined);
  assert.equal(local.devices?.[0]?.kind, "host");
  assert.equal(scans, 0);
  const engine = new ComputerUseEngine({ runtimeDeps: deps, enableMacEventSock: false });
  await startResidentComputerUseBridge(engine, {
    bridgePath: join(root, "hostd-cu.json"), enabledOverride: true, runtimeDeps: deps,
  });
  t.after(async () => { await stopResidentComputerUseBridge(); await engine.shutdown(); });
  const resident = await invoke();
  assert.equal(resident.refreshing, undefined);
  assert.equal(resident.devices?.at(-1)?.serial, "bridge");
  assert.equal(scans, 1);
});

test("readiness, enablement and ownership remain live during a stalled background probe", async t => {
  const gate = barrier();
  const { read, sessions, root } = fixture(t, async () => { await gate.promise; return ok(""); }, "0.9.2");
  assert.equal((await read(attached)).installed, true);
  sessions.push({
    sessionId: "local", target: "host", platform: "macos", mode: "background",
    ownership: "stoppedByPerson", createdAt: Date.now(), updatedAt: Date.now(),
  });
  rmSync(join(root, ".build"), { recursive: true });
  const live = await read({ ...attached, enabled: false });
  assert.equal(live.enabled, false);
  assert.equal(live.sessions[0]?.ownership, "stoppedByPerson");
  assert.equal(live.desktopReady, false);
  gate.resolve();
  await read({ ...attached, forceRefresh: true });
});

test("ADB failures back off without erasing a good snapshot or crossing engines", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  let calls = 0;
  const { read } = fixture(t, async () => ++calls === 1 ? ok("phone offline") : no("offline"), "0.9.2");
  const other = fixture(t, async () => ok("tablet offline"), "0.9.2");
  const forced = { ...attached, forceRefresh: true };
  assert.equal((await read(forced)).devices?.at(-1)?.serial, "phone");
  assert.equal((await other.read(forced)).devices?.at(-1)?.serial, "tablet");
  t.mock.timers.tick(STATUS_PROBE_BUDGET_MS);
  assert.equal((await read(attached)).refreshing, true);
  const failed = await read(forced);
  assert.equal(failed.devices, undefined);
  assert.match(failed.note ?? "", /刷新失败/);
  const stale = await read(attached);
  assert.equal(stale.devices?.at(-1)?.serial, "phone");
  assert.equal(stale.refreshing, undefined);
  await turn();
  assert.equal(calls, 2);
});

test("status uses one elapsed ADB budget for all phones, not one per getprop", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const budgets: number[] = [];
  const { read } = fixture(t, async (_cmd, args, timeout) => {
    budgets.push(timeout!);
    now += STATUS_PROBE_BUDGET_MS / 2;
    return ok(args[0] === "devices" ? "one device\ntwo device" : "34\n14");
  }, "0.9.2");
  await read({ ...attached, forceRefresh: true });
  assert.deepEqual(budgets, [STATUS_PROBE_BUDGET_MS, STATUS_PROBE_BUDGET_MS / 2]);
});

test("macOS native consent: exact domain/key, typed Boolean, explicit viewer opt-in and revocation", async t => {
  assert.equal(OPENCU_CURRENT_UPSTREAM.version, CURRENT);
  let value: boolean | undefined;
  const commands: string[][] = [];
  const { read, set } = fixture(t, async (cmd, args) => {
    commands.push([cmd, ...args]);
    if (args[0] === "write") { value = args[4] === "true"; return ok(""); }
    if (value === undefined) return no("The domain/default pair does not exist");
    if (args[0] === "read-type") return ok("Type is boolean\n");
    return ok(value ? "1\n" : "0\n");
  }, "0.9.4");
  const cold = await read({ enabled: true });
  assert.equal(cold.refreshing, true);
  assert.equal(cold.windowMoveConsentAlways, undefined);
  assert.equal((await read(fresh)).windowMoveConsentAlways, false);
  for (const request of [allow, ask]) {
    const wanted = request.windowMoveConsentAlways;
    assert.deepEqual(await set(request), { ok: true, windowMoveConsentAlways: wanted });
    assert.equal((await read({ enabled: true })).windowMoveConsentAlways, wanted);
  }
  assert.deepEqual(commands, [
    ["/usr/bin/defaults", "read-type", ...KEY],
    ...["true", "false"].flatMap(v => [
      ["/usr/bin/defaults", "write", ...KEY, "-bool", v],
      ["/usr/bin/defaults", "read-type", ...KEY],
      ["/usr/bin/defaults", "read", ...KEY],
    ]),
  ]);
});

test("consent requires a viewer and explicit human Boolean; no IO on unauthorized/unsupported calls", async t => {
  let calls = 0;
  const exec = async () => { calls++; return no("unexpected"); };
  const { set, deps } = fixture(t, exec);
  await assert.rejects(set(allow, "agent"), { code: "forbidden" });
  await assert.rejects(set(allow, "host"), { code: "forbidden" });
  await assert.rejects(set({ ...allow, actor: "agent" } as never), { code: "forbidden" });
  for (const invalid of [undefined, null, "false", 1]) {
    await assert.rejects(set({ ...allow, windowMoveConsentAlways: invalid } as never), { code: "bad_request" });
  }
  for (const version of ["0.9.2", "0.9.3", "unknown"]) {
    const legacy = fixture(t, exec, version);
    assert.equal((await legacy.read(fresh)).windowMoveConsentAlways, undefined);
    await assert.rejects(legacy.set(allow), { code: "unsupported" });
  }
  deps.platform = "linux";
  await assert.rejects(set(allow), { code: "unsupported" });
  assert.equal(calls, 0);
});

test("consent: malformed values never grant; failed write, failed verification and mismatches are not success", async t => {
  for (const type of ["integer", "string"]) {
    const { read } = fixture(t, async (_cmd, args) => ok(args[0] === "read-type" ? `Type is ${type}` : "1"));
    assert.equal((await read(fresh)).windowMoveConsentAlways, false);
  }
  for (const failed of ["write", "read-type", "read", "mismatch"]) {
    const { set } = fixture(t, async (_cmd, args) => {
      if (args[0] === failed) return no("private detail");
      return ok(args[0] === "read-type" ? "Type is boolean" : "0");
    });
    await assert.rejects(set(allow), { code: "internal", message: /^(?!.*private detail).*授权/ });
  }
});

test("consent: an old in-flight read cannot revert a verified write; overlapping writes conflict", async t => {
  const staleRead = barrier();
  const writing = barrier();
  let first = true;
  const { read, set } = fixture(t, async (_cmd, args) => {
    if (args[0] === "write") await writing.promise;
    if (args[0] === "read-type") return ok("Type is boolean");
    if (first) { first = false; await staleRead.promise; return ok("0"); }
    return ok("1");
  });
  const stale = read(fresh);
  await turn();
  assert.equal(first, false);
  const saved = set(allow);
  await assert.rejects(set(ask), { code: "conflict" });
  writing.resolve();
  await saved;
  staleRead.resolve();
  await stale;
  assert.equal((await read({ enabled: true })).windowMoveConsentAlways, true);
});

test("consent: a failed recheck never presents a previously granted preference as verified", async t => {
  let failure = false;
  const { read } = fixture(t, async (_cmd, args) =>
    failure ? no("access denied") : ok(args[0] === "read-type" ? "Type is boolean" : "1"));
  assert.equal((await read(fresh)).windowMoveConsentAlways, true);
  failure = true;
  const status = await read(fresh);
  assert.equal(status.windowMoveConsentAlways, undefined);
  assert.match(status.note ?? "", /未能读取窗口移入授权/);
  assert.doesNotMatch(status.note ?? "", /access denied/);
});

test("an OpenCU status suggests only the next user action for this host", async t => {
  const { read, root } = fixture(t, async () => no("does not exist"));
  assert.equal((await read({ enabled: false })).repairAction, "enable_opencu");
  assert.equal((await read(fresh)).repairAction, undefined);
  rmSync(join(root, ".build"), { recursive: true });
  rmSync(join(root, "src"), { recursive: true });
  assert.equal((await read(fresh)).repairAction, "install_opencu");
});

test("a non-cooperative device scan cannot hold forced refresh forever or publish over a newer scan", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = barrier();
  let scans = 0;
  const { read } = fixture(t, async () => {
    if (++scans === 1) { await stalled.promise; return ok("old offline"); }
    return ok("current offline");
  }, "0.9.2");
  const forced = { ...attached, forceRefresh: true };
  const first = read(forced);
  await turn();
  assert.equal(scans, 1);
  t.mock.timers.tick(STATUS_PROBE_BUDGET_MS);
  await turn();
  const settled = await Promise.race([first, turn().then(() => null)]);
  assert.ok(settled, "forced refresh must finish even if a platform helper never settles");
  assert.equal(settled.devices, undefined);
  assert.match(settled.note ?? "", /刷新失败/);
  assert.equal((await read(forced)).devices?.at(-1)?.serial, "current");
  stalled.resolve();
  await turn();
  assert.equal((await read(attached)).devices?.at(-1)?.serial, "current");
  assert.equal(scans, 2);
});
