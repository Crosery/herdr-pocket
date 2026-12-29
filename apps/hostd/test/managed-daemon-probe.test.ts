import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { defaultListProcessParents, type ExecPsFn } from "../src/ports.ts";
import { SessionBindings } from "../src/sessionBinding.ts";

// PID 1 is init. The second client is NOT an ancestor of the tool shell.
const [owner, launcher, subject, daemon, shell] = [2, 3, 4, 5, 6] as const;
const deviceId = "local";
const markers = { terminal: "second", nativeSession: "codex:second", pid: shell };
const exe = "/Applications/Demo App.app/Contents/Resources/codex";
const command = "app-server --managed-daemon";

function fixture() {
  const client = (localId: string, programPid: number): Agent => ({
    deviceId, localId, programPid, key: deviceId + "/hc:" + localId, source: "hc",
    harness: "codex", sessionKey: "codex:" + localId, isShell: false, status: "working",
    title: "Demo", where: "workspace", preview: "", updatedAt: 0,
  });
  const agent = client(markers.terminal, subject);
  const agents = [client("first", launcher), agent];
  const terminal = { address: agent.localId, pid: owner, foreground: { pid: subject }, state: "live" };
  const terminals = new Map([[agent.localId, terminal]]);
  const binding = new SessionBindings(agents.length);
  const lookup = { deviceId, agents, hint: markers, terminals };
  return { agent, binding, lookup };
}

function ps(options: { path?: string; argv?: string; degraded?: boolean; subjectRow?: string } = {}) {
  const path = options.path ?? exe;
  const rows = new Map<number, string>([
    [launcher, launcher + " 1 codex"],
    [subject, options.subjectRow ?? subject + " " + owner + " codex"],
    [daemon, daemon + " " + launcher + " " + path],
    [shell, shell + " " + daemon + " sh"],
  ]);
  const probes: number[] = [];
  const execFile: ExecPsFn = async (_, args) => {
    if (args[0] === "-axo") {
      if (options.degraded) throw new Error("process table unavailable");
      return { stdout: [...rows.values()].join("\n") };
    }
    if (args.includes("pid=,args=")) return { stdout: daemon + " " + (options.argv ?? path + " " + command) };
    const pid = Number(args.at(-1));
    probes.push(pid);
    return { stdout: rows.get(pid) ?? "" };
  };
  return { probes, execFile };
}

test("T-060: macOS unquoted argv0 containing spaces must match the process executable exactly", async () => {
  const { binding, lookup, agent } = fixture();
  for (const argv of [exe + " " + command, '"' + exe + '" ' + command]) {
    const { probes, execFile } = ps({ argv });
    const processes = await defaultListProcessParents("darwin", { targetPid: shell, foregroundPid: subject, execFile });
    assert.equal(processes.get(daemon)?.managedDaemon, true);
    assert.deepEqual(probes, []);
    for (const writing of [false, true]) assert.equal(binding.locate({ ...lookup, writing, processes }), agent);
  }
});

test("T-060: never search prompt text, other paths or the executable itself for daemon evidence", async () => {
  const { binding, lookup } = fixture();
  for (const options of [
    { argv: exe + " exec " + exe + " " + command },
    { argv: exe + ".other " + command },
    { argv: "/bin/sh -c " + exe + " " + command },
    { argv: "/other/codex " + command },
    { argv: "/Different App/bin/codex " + command },
    { argv: exe + " app-server -- --managed-daemon" },
    { argv: exe + ' app-server --listen "x --managed-daemon y"' },
    { path: "/Applications/ --managed-daemon /codex", argv: "/Applications/ --managed-daemon /codex app-server" },
    { path: "/bin/sh", argv: exe + " " + command },
  ]) {
    const processes = await defaultListProcessParents("darwin", { targetPid: shell, execFile: ps(options).execFile });
    assert.equal(processes.get(daemon)?.managedDaemon, undefined);
    for (const writing of [false, true]) {
      assert.throws(() => binding.locate({ ...lookup, writing, processes }), /UNBOUND_INSTANCE/);
    }
  }
});

test("T-060: a failed full scan can still verify the other pane without following its ancestry", async () => {
  const { binding, lookup, agent } = fixture();
  const foregroundPid = binding.daemonForegroundPid(markers, lookup.agents, deviceId, lookup.terminals);
  assert.equal(foregroundPid, subject);
  for (const platform of ["darwin", "linux"] as const) {
    const { execFile, probes } = ps({ path: platform === "darwin" ? exe : "codex", degraded: true });
    const processes = await defaultListProcessParents(platform, { targetPid: shell, foregroundPid, execFile });
    assert.deepEqual(probes, [shell, daemon, launcher, subject]);
    for (const writing of [false, true]) assert.equal(binding.locate({ ...lookup, writing, processes }), agent);
  }
});

test("T-060: the probe target requires both unique local markers and an active terminal", () => {
  const { binding, lookup, agent } = fixture();
  for (const change of [
    { terminal: undefined }, { terminal: "first" }, { nativeSession: undefined },
    { nativeSession: "codex:first" }, { session: "codex:first" }, { remote: true },
  ]) {
    assert.equal(binding.daemonForegroundPid({ ...markers, ...change }, lookup.agents, deviceId, lookup.terminals), undefined);
  }
  for (const agents of [
    [...lookup.agents, agent], [{ ...agent, dormant: true }], [{ ...agent, deviceId: "remote" }],
  ]) assert.equal(binding.daemonForegroundPid(markers, agents, deviceId, lookup.terminals), undefined);
  assert.equal(binding.daemonForegroundPid(markers, lookup.agents, deviceId, new Map()), undefined);
});

test("T-060: a missing or changed foreground never gains access from a stale terminal snapshot", async () => {
  const { binding, lookup } = fixture();
  for (const degraded of [true, false]) {
    for (const subjectRow of ["", launcher + " 1 codex", subject + " " + owner + " sh", subject + " " + owner + " claude"]) {
      const { execFile } = ps({ degraded, subjectRow });
      const processes = await defaultListProcessParents("darwin", { targetPid: shell, foregroundPid: subject, execFile });
      for (const writing of [false, true]) {
        assert.throws(() => binding.locate({ ...lookup, writing, processes }), /UNBOUND_INSTANCE/);
      }
    }
  }
});

test("T-060: do not probe a sibling PID without confirmed managed-daemon ancestry", async () => {
  const { execFile, probes } = ps({ degraded: true, argv: exe + " app-server" });
  await defaultListProcessParents("darwin", { targetPid: shell, foregroundPid: subject, execFile });
  assert.ok(!probes.includes(subject));
});

test("T-060: an isolated generic runtime PID is not proof of a live Codex client", async () => {
  const { binding, lookup } = fixture();
  for (const runtime of ["node", "bun"]) {
    const { execFile } = ps({ degraded: true, subjectRow: subject + " " + owner + " " + runtime });
    const processes = await defaultListProcessParents("darwin", { targetPid: shell, foregroundPid: subject, execFile });
    assert.throws(() => binding.locate({ ...lookup, writing: true, processes }), /UNBOUND_INSTANCE/);
  }
});
