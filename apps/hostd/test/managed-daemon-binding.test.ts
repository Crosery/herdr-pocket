import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Rng, hashSeed } from "../../../tests/_pbt.ts";
import type { Agent } from "@herdr-pocket/protocol";
import { defaultListProcessParents, type ProcessInfo } from "../src/ports.ts";
import { SessionBindings, selfHintFromEnv } from "../src/sessionBinding.ts";

// T-060: two unrelated panes sharing the first pane's daemon. Process numbers are
// symbolic, not the IDs of installed processes.
const deviceId = "local";
const [owner, first, second, daemon, bridge, caller] = [2, 3, 4, 5, 6, 7] as const;
function fixture() {
  const agent = (localId: string, programPid: number): Agent => ({
    deviceId, localId, key: deviceId + "/hc:" + localId, programPid, source: "hc",
    harness: "codex", isShell: false, sessionKey: "codex:" + localId, status: "working", updatedAt: 0,
    title: "Demo", where: "workspace", preview: "", cwd: "/workspace/demo",
  });
  const launcher = agent("t5s9", first), subject = agent("t5s6", second);
  const terminal = { address: subject.localId, pid: owner as number, foreground: { pid: second }, state: "live" };
  const peers = [launcher, subject];
  const processes = new Map<number, ProcessInfo>([
    [first, { ppid: 1, name: "codex" }], [second, { ppid: owner, name: "codex" }],
    [daemon, { ppid: first, name: "codex", helperToken: "app-server", managedDaemon: true }],
    [bridge, { ppid: daemon, name: "codex-code-mode-host" }], [caller, { ppid: bridge, name: "sh" }],
  ]);
  const hint = { ...selfHintFromEnv({ HC_TERMINAL_ID: subject.localId, CODEX_THREAD_ID: subject.sessionKey!.split(":")[1] }), pid: caller };
  const lookup = { deviceId, agents: peers, terminals: new Map([[subject.localId, terminal]]), processes, hint, writing: true };
  return { bindings: new SessionBindings(peers.length), lookup, launcher, subject, terminal };
}

const blocked = (err: unknown) => err instanceof Error && /UNBOUND_INSTANCE/.test(err.message)
  && "changed" in err && err.changed === false;

test("T-060: shared daemon is a boundary, not the first pane's agent; receipt recovery is discovery-only", () => {
  const { bindings, lookup, subject, terminal } = fixture();
  for (const writing of [false, true]) {
    assert.equal(bindings.locate({ ...lookup, writing }), subject);
    assert.equal(bindings.locate({ ...lookup, writing, ticketed: true }), subject);
  }
  const hint = { ...lookup.hint, generation: randomUUID(), ptyOwner: String(owner) };
  assert.throws(() => bindings.locate({ ...lookup, hint }), blocked);
  assert.equal(bindings.locate({ ...lookup, hint, writing: false }), subject);
  assert.equal(bindings.locate({ ...lookup, hint }), subject);
  for (const writing of [false, true]) {
    for (const change of [{ generation: randomUUID() }, { ptyOwner: String(first) }]) {
      assert.throws(() => bindings.locate({ ...lookup, hint: { ...hint, ...change }, writing }), blocked);
    }
  }
  terminal.pid = first;
  assert.throws(() => bindings.locate(lookup), blocked);
  assert.throws(() => bindings.locate({ ...lookup, hint }), blocked);
});

test("T-060: both independent markers and the same live local Codex foreground are mandatory", () => {
  for (const writing of [false, true]) {
    const { bindings, lookup, subject, launcher, terminal } = fixture();
    for (const change of [
      { terminal: undefined }, { nativeSession: undefined }, { terminal: launcher.localId },
      { nativeSession: launcher.sessionKey }, { remote: true }, { session: launcher.sessionKey },
    ]) {
      assert.throws(() => bindings.locate({ ...lookup, hint: { ...lookup.hint, ...change }, writing }), blocked);
    }
    assert.throws(() => bindings.locate({ ...lookup, hint: { ...lookup.hint, terminal: launcher.localId }, writing }),
      (e: Error) => /terminal.*nativeSession/.test(e.message) && !e.message.includes(launcher.localId));
    for (const change of [{ dormant: true }, { exitedToShell: true }, { isShell: true }, { harness: "claude" }, { deviceId: "remote" }]) {
      assert.throws(() => bindings.locate({ ...lookup, agents: [launcher, { ...subject, ...change }], writing }), blocked);
    }
    for (const change of [{ state: "finished" }, { foreground: undefined }, { foreground: { pid: first } }]) {
      assert.throws(() => bindings.locate({ ...lookup, terminals: new Map([[subject.localId, { ...terminal, ...change }]]), writing }), blocked);
    }
    for (const name of ["codex", "claude", "sshd"]) {
      const processes = new Map(lookup.processes).set(bridge, { name, ppid: daemon });
      assert.throws(() => bindings.locate({ ...lookup, processes, writing }), blocked);
    }
    lookup.processes.delete(second);
    assert.throws(() => bindings.locate({ ...lookup, writing }), blocked);
  }
});

test("T-060: unverified ancestry, ordinary app-server, or code mode alone never grants cross-pane access", () => {
  const { bindings, lookup } = fixture();
  for (const row of [
    { name: "codex", ppid: first, helperToken: "app-server" },
    { name: "codex", ppid: first, commPath: "/app-server-daemon/bin/codex" },
    { name: "other", ppid: first, helperToken: "app-server", managedDaemon: true as const },
  ]) {
    lookup.processes.set(daemon, row);
    assert.throws(() => bindings.locate(lookup), blocked);
  }
  lookup.processes.delete(daemon);
  assert.throws(() => bindings.locate(lookup), blocked);
  assert.throws(() => bindings.locate({ ...lookup, processes: undefined }), blocked);
});

for (const platform of ["darwin", "linux", "win32"] as const) {
  test("T-060: " + platform + " extracts only allowlisted daemon evidence, never prompt text", async () => {
    const win = platform === "win32";
    const exe = win ? '"C:\\Program Files\\bin\\codex.exe"' : "/opt/bin/codex";
    const scan = async (tail: string) => defaultListProcessParents(platform, {
      targetPid: caller,
      execFile: async (_, args) => {
        if (args[0] === "-axo" || (win && !args.at(-1)?.includes("CommandLine"))) {
          return { stdout: [caller + " " + daemon + " sh", daemon + " " + first + (win ? " codex.exe" : " codex")].join("\n") };
        }
        if (!win) assert.ok(args.includes("-ww"));
        return { stdout: daemon + " " + exe + " " + tail };
      },
    });
    const server = "app-server --listen unix:// --analytics-default-enabled";
    const proc = (await scan(server + " --managed-daemon")).get(daemon)!;
    assert.equal(proc.helperToken, "app-server");
    assert.equal(proc.managedDaemon, true);
    assert.doesNotMatch(JSON.stringify(proc), /unix:|analytics/);
    for (const tail of [server, server + " --managed-daemon-extra", server + " -- --managed-daemon",
      "exec /bin/codex app-server --managed-daemon", "resume --managed-daemon", "sandbox --managed-daemon"]) {
      const row = (await scan(tail)).get(daemon);
      assert.ok(row && !row.managedDaemon);
      if (tail.startsWith("exec ")) assert.equal(row.helperToken, undefined);
    }
  });
}


test("T-060: seeded client identity is independent of the daemon parent and enumeration order", () => {
  const rng = new Rng(hashSeed("T-060"));
  const rounds = 1_000; // Repository acceptance floor for a seeded invariant.
  const { bindings, lookup, launcher, subject } = fixture();
  for (let i = 0; i < rounds; i++) {
    const terminal = rng.pick([undefined, subject.localId, launcher.localId]);
    const nativeSession = rng.pick([undefined, subject.sessionKey, launcher.sessionKey]);
    const parent = rng.pick([first, second, 1]);
    lookup.processes.get(daemon)!.ppid = parent;
    const opts = { ...lookup, writing: rng.bool(), agents: rng.bool() ? lookup.agents : [...lookup.agents].reverse(),
      hint: { ...lookup.hint, terminal, nativeSession } };
    if (terminal === subject.localId && nativeSession === subject.sessionKey) assert.equal(bindings.locate(opts), subject);
    else assert.throws(() => bindings.locate(opts), blocked);
  }
});
