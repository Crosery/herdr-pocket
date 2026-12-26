import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, HerdrDoc, HerdrDocNode } from "@herdr-pocket/protocol";
import { seeded } from "../../../tests/_seed.ts";
import { interactiveAgentPtyArgv, ptyLauncher, ptyLaunchGeneration, waitingForAgent } from "../src/agentPty.ts";
import { SessionBindings, selfHintFromEnv } from "../src/sessionBinding.ts";
import { HRP_INSTANCE_ENV, inPlaceLaunch } from "../src/hrpLaunch.ts";
import { HerdrApp, NoDesktopApp } from "../src/create.ts";
import { Host } from "../src/host.ts";
import { controlAddress } from "../src/platform.ts";
import { lineSplitter } from "../src/util.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const deviceId = "local";
const folder = "/workspace/demo";
const block = (a: Agent): HerdrDocNode => ({ type: "block", id: "p-" + a.localId, content: { terminal: a.localId } });
const agent = (localId: string, pid: number): Agent => ({
  deviceId, source: "hc", key: deviceId + "/hc:" + localId, localId, cwd: folder,
  harness: "codex", sessionKey: "codex:" + randomUUID(), programPid: pid, status: "idle",
  where: "workspace / shared", title: "PRIVATE_TITLE", preview: "PRIVATE_TEXT", isShell: false, updatedAt: Date.now(),
});
const marker = (a: Agent) => ({ CODEX_THREAD_ID: a.sessionKey!.split(":")[1]! });
const unbound = (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "UNBOUND_INSTANCE" && "changed" in e && e.changed === false;

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "hrp-bind-"));
  process.env.HERDR_POCKET_HOME = process.env.HRP_SKILL_HOME = home;
  const config = { deviceId, name: "fixture", token: "fixture", server: "https://pocket.example.com" };
  writeFileSync(join(home, "hostd.json"), JSON.stringify(config));
  writeFileSync(join(home, "config.json"), "{}");
  const host = new Host({ config, autoStartUniflo: false, log() {} });
  t.after(() => { host.stop(); rmSync(home, { recursive: true, force: true }); });
  const [self, peer, other] = ["caller", "neighbor", "outsider"].map((name, i) => agent(name, process.pid + i + 1)) as [Agent, Agent, Agent];
  host.agents = [self, peer, other];
  host.collect = () => host.agents;
  host["readProcessTable"] = async () => new Map();
  host.hc.list = async () => {};
  host.hc.label = async () => {};
  host["refreshNames"] = async () => {};
  const layout = (neighbors: Agent[], revision: number) => {
    const doc: HerdrDoc = { spaces: [{ id: "space", name: "workspace", folder, tabs: [
      { id: "bound", name: "shared", root: { id: "row", type: "row", children: [self, ...neighbors].map(block) } },
      { id: "focused", name: "shared", active: true, root: block(other) },
    ] }] };
    host.hc.docGet = async () => ({ value: doc, version: revision });
    host.hc.docSetCas = async () => ({ ok: true, version: revision + 1 });
  };
  layout([peer], 1);
  const writes: string[] = [];
  host.hc.send = async a => { writes.push(a); };
  host.hc.keys = async a => { writes.push(a); };
  host.hc.sendShell = async (_addr, cmd) => { writes.push(cmd); };
  return { home, host, self, peer, other, layout, writes };
}

async function control(t: TestContext, home: string, host: Host) {
  const server = createServer(sock => {
    sock.on("data", lineSplitter(async line => {
      try {
        const req = JSON.parse(line);
        assert.equal(req.op, "peer");
        sock.end(JSON.stringify({ ok: true, result: await host.peerControl(req) }) + "\n");
      } catch (e) {
        sock.end(JSON.stringify({ ok: false, ...(e as object), error: (e as Error).message }) + "\n");
      }
    }));
  });
  await new Promise<void>(resolve => server.listen(controlAddress(home), resolve));
  t.after(() => { server.close(); });
  return (args: string[], env: Record<string, string>) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: home, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, HERDR_POCKET_HOME: home, ...env },
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", b => { stdout += b; });
    child.stderr.on("data", b => { stderr += b; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

test("CLI native thread recovers the exact instance, peers --ai only projects its tab and is silent alone", async t => {
  const { host, home, self, peer, other, layout, writes } = fixture(t);
  const run = await control(t, home, host);
  const where = await run(["--json", "where"], marker(self));
  assert.equal(where.code, 0, where.stdout + where.stderr);
  const result = JSON.parse(where.stdout).data;
  assert.equal(result.self.target, self.key);
  assert.deepEqual(result.peers.map((p: {target: string}) => p.target), [peer.key]);
  const brief = await run(["peers", "--ai"], marker(self));
  assert.equal(brief.code, 0, brief.stdout + brief.stderr);
  assert.ok(brief.stdout.includes(peer.key));
  assert.ok(brief.stdout.includes(result.peers[0].threadPointer));
  assert.doesNotMatch(brief.stdout, /PRIVATE|outsider|workspace|\x1b/);
  assert.equal(brief.stdout.trim().split("\n").length, 1);
  layout([], 2);
  const quiet = await run(["--ai", "peers"], marker(self));
  assert.deepEqual(quiet, { code: 0, stdout: "", stderr: "" });
  other.sessionKey = self.sessionKey;
  const ambiguous = await run(["peers", "--json"], marker(self));
  assert.equal(JSON.parse(ambiguous.stdout).error.code, "UNBOUND_INSTANCE");
  assert.deepEqual(writes, []);
});

test("where never adds same-directory outsiders, cross-device twins, shells or sleeping sessions", async t => {
  const { host, self, peer, other, layout, writes } = fixture(t);
  const remote = { ...peer, deviceId: "remote", key: "remote/hc:" + peer.localId };
  host.remoteAgents.set(remote.deviceId, [remote]);
  const pick = seeded(0x0347);
  const excluded = [{ dormant: true }, { isShell: true }, { exitedToShell: true }];
  for (const flags of excluded) {
    const invalid = { ...other, ...flags, localId: "excluded", key: deviceId + "/hc:excluded" };
    const order = [self, peer, other, invalid];
    const offset = pick(order.length);
    host.agents = [...order.slice(offset), ...order.slice(0, offset)];
    layout([invalid, peer], pick(Number.MAX_SAFE_INTEGER));
    const info = await host.peerControl({ action: "where", hint: { terminal: self.key } });
    assert.ok("peers" in info && Array.isArray(info.peers));
    assert.deepEqual(info.peers.map(p => p.target), [peer.key]);
  }
  assert.deepEqual(writes, []);
});

test("a native clue, unknown instance, conflicting child session or cwd by itself never authorizes a mutation", async t => {
  const { host, self, peer, writes } = fixture(t);
  host.hc.spawnTerminal = async () => { writes.push("spawn"); return "wrong"; };
  host.hc.docSetCas = async () => { writes.push("cas"); return { ok: true, version: 1 }; };
  const weak = [
    { nativeSession: self.sessionKey }, { cwd: folder }, { terminal: self.key, session: peer.sessionKey },
    { terminal: self.key, nativeSession: peer.sessionKey }, { terminal: self.key, generation: randomUUID() },
  ];
  for (const hint of weak) await assert.rejects(host.peerControl({ action: "split", hint }), unbound);
  assert.deepEqual(writes, []);
});

test("controlled restore, split and in-place wake launch unique, non-secret child-only identities; opt-out disables them", async t => {
  const { host, self, home, writes } = fixture(t);
  host.app.open = async () => { throw new NoDesktopApp(); };
  const starts: string[][] = [];
  Object.assign(host.hc, { oneShot: async (method: string, params: {argv: string[]}) => {
    assert.equal(method, "terminal.run");
    starts.push(params.argv);
    return { result: { address: "spawn-" + starts.length } };
  } });
  const restore = host["sessionRestorer"]["deps"];
  const launch = () => restore.respawnTerminal({ argv: ["omp", "--resume", "fixture"], folder: home });
  await launch();
  await host.peerControl({ action: "split", hint: { terminal: self.key }, harness: "omp" });
  await restore.sendToTerminal(self.localId, "omp --resume fixture");
  const commands = [...starts.map(argv => argv.join(" ")), ...writes];
  assert.equal(commands.length, 3);
  const generations = commands.map(cmd => {
    assert.doesNotMatch(cmd, /PRIVATE|pocket\.example\.com|outsider/);
    const generation = /HERDR_POCKET_INSTANCE=['"]?([a-f\d-]+)/i.exec(cmd)?.[1];
    assert.ok(generation, cmd);
    return generation;
  });
  assert.equal(new Set(generations).size, commands.length);
  writeFileSync(join(home, "config.json"), JSON.stringify({ experimental: { hrpAutoCollab: false } }));
  host.checkSettings();
  await launch();
  assert.doesNotMatch(starts.at(-1)!.join(" "), /HERDR_POCKET_INSTANCE/);
});

test("actual desktop argv injects only a locator into the new child, not its returned shell or next command", t => {
  if (process.platform === "win32") return;
  const { home } = fixture(t);
  const generation = randomUUID();
  const script = "process.stdout.write(process.env.HERDR_POCKET_INSTANCE + '\\n' + (process.env.HERDR_POCKET_PTY_PID === String(process.ppid)) + '\\n')";
  const argv = interactiveAgentPtyArgv([process.execPath, "-e", script], process.platform, "/bin/sh", generation);
  const env = { HOME: home, PATH: process.env.PATH };
  const owner = 'printf "shell:%s\\n" "$HERDR_POCKET_INSTANCE"\nexit\n';
  const actual = execFileSync(argv[0]!, argv.slice(1), {
    cwd: home, env, encoding: "utf8", input: owner, stdio: "pipe",
  });
  assert.deepEqual(actual.trimEnd().split("\n"), [generation, "true", "shell:"]);
  const restore = inPlaceLaunch('printf "child:%s\\n" "$HERDR_POCKET_INSTANCE"', generation, "sh");
  const resumed = execFileSync("/bin/sh", ["-c", restore + "; " + owner], { cwd: home, env, encoding: "utf8" });
  assert.deepEqual(resumed.trimEnd().split("\n"), ["child:" + generation, "shell:"]);
});

test("desktop app open/create preserve the launcher, task and generation in argv on every host platform", async t => {
  const { host, home } = fixture(t);
  const receipt = { terminal: "new-local", space: "space", tab: "tab" };
  const launches: Array<{ generation?: string; argv: string[]; task?: string }> = [];
  host.app.open = async o => { launches.push(o); return receipt; };
  await host["sessionRestorer"]["deps"].respawnTerminal({ argv: ["omp", "--resume", "fixture"], folder: home });
  const current = launches[0]!;
  assert.ok(current.generation);
  for (const platform of ["linux", "darwin", "win32"] as const) {
    const shell = platform === "win32" ? "CMD.EXE" : "/bin/sh";
    const argv = interactiveAgentPtyArgv(current.argv, platform, shell, current.generation);
    const t = { argv, address: receipt.terminal };
    assert.equal(ptyLauncher(t), "omp");
    assert.equal(ptyLaunchGeneration(t), current.generation);
    assert.ok(argv.some(arg => arg.includes("fixture")));
    assert.throws(() => interactiveAgentPtyArgv(current.argv, platform, shell, "unsafe;echo"));
  }
  if (process.platform !== "win32") {
    const bin = join(home, "app");
    writeFileSync(bin, '#!/bin/sh\nprintf "%s" "$3" > "$0.payload"\necho \'{"terminal":"local"}\'\n', { mode: 0o700 });
    const app = new HerdrApp(bin);
    await app.create({ generation: current.generation, launcher: "omp", task: "keep the first request", folder: home });
    const payload = JSON.parse(readFileSync(bin + ".payload", "utf8"));
    assert.equal(payload.task, "keep the first request");
    assert.equal(ptyLaunchGeneration({ address: "local", argv: payload.argv }), current.generation);
  }
});

test("seeded generation checks: an inherited marker, stale process, stale session, clear or PTY reuse never becomes a writer", () => {
  const pick = seeded(0x0347);
  const caller = agent("original", process.pid);
  const sibling = agent("child", process.pid + 1);
  const generation = randomUUID();
  const argv = interactiveAgentPtyArgv(["codex"], "linux", "/bin/sh", generation);
  const owner = { address: caller.localId, argv, pid: process.ppid, created_ms: Date.now(), foreground: { pid: caller.programPid } };
  const terminals = new Map([[caller.localId, owner]]);
  const subjects = [caller, sibling];
  const bindings = new SessionBindings(subjects.length);
  // Simulate hostd restart: no in-memory receipt, only retained PTY and foreground.
  bindings.observe(subjects, terminals);
  const hint = { ...selfHintFromEnv({ [HRP_INSTANCE_ENV]: generation, ...marker(caller) }), pid: caller.programPid };
  const liveProcesses = subjects.map(a => [a.programPid!, { ppid: owner.pid, name: a.harness }] as const);
  const lookup = { deviceId, agents: subjects, hint, terminals, writing: true, processes: new Map(liveProcesses) };
  assert.equal(bindings.locate(lookup).key, caller.key);
  assert.throws(() => bindings.locate({ ...lookup, hint: { ...hint, ptyOwner: String(owner.pid + 1) } }), unbound);
  const childPid = sibling.programPid! + 1;
  const inherited = { ...hint, pid: childPid };
  const chain = (name: string, ppid: number) => new Map([...liveProcesses, [childPid, { name, ppid }] as const]);
  assert.equal(bindings.locate({ ...lookup, hint: inherited, processes: chain("sh", caller.programPid!) }).key, caller.key);
  const remote = selfHintFromEnv({ [HRP_INSTANCE_ENV]: generation, SSH_TTY: "remote", ...marker(caller) });
  assert.throws(() => bindings.locate({ ...lookup, hint: { ...remote, pid: caller.programPid } }), unbound);
  for (const processes of [chain("sshd", caller.programPid!), chain("codex", caller.programPid!), chain("sh", sibling.programPid!), chain("sh", childPid)]) {
    assert.throws(() => bindings.locate({ ...lookup, hint: inherited, processes }), unbound);
  }
  const changes = [
    { programPid: sibling.programPid! + 1 }, { sessionKey: sibling.sessionKey }, { sessionClearedAt: Date.now() },
    { isShell: true }, { dormant: true }, { exitedToShell: true },
  ];
  for (const change of changes) {
    const next = { ...caller, ...change };
    const agents = pick(2) ? [next, sibling] : [sibling, next];
    const changed = { ...hint, nativeSession: next.sessionKey, pid: next.programPid };
    assert.throws(() => bindings.locate({ ...lookup, agents, hint: changed }), unbound);
  }
  const reused = new Map([[caller.localId, { ...owner, created_ms: owner.created_ms + 1 }]]);
  assert.throws(() => bindings.locate({ ...lookup, terminals: reused }), unbound);
  const replacement = randomUUID();
  bindings.attach(caller.localId, replacement, owner);
  assert.throws(() => bindings.locate(lookup), unbound);
  assert.equal(bindings.locate({ ...lookup, hint: { ...hint, generation: replacement } }).key, caller.key);
});

test("layout reads cannot combine an old caller with a replacement; split never mutates after a clear", async t => {
  const { host, self, writes } = fixture(t);
  const get = host.hc.docGet;
  let revision = Date.now();
  host.hc.docGet = async name => {
    const doc = await get(name);
    const live = host.agents[0]!;
    host.agents[0] = { ...live, sessionClearedAt: ++revision };
    return doc;
  };
  host.hc.spawnTerminal = async () => { writes.push("spawn"); return "wrong"; };
  host.hc.docSetCas = async () => { writes.push("cas"); return { ok: true, version: revision }; };
  for (const action of ["where", "peers", "split"]) {
    await assert.rejects(host.peerControl({ action, hint: { terminal: self.key } }), unbound);
  }
  assert.deepEqual(writes, []);
});

test("duplicate live tab ownership is never resolved by choosing the first matching pane", async t => {
  const { self, other, host, writes } = fixture(t);
  const doc: HerdrDoc = { spaces: [{ id: "space", name: "workspace", folder, tabs: [
    { id: "first", name: "same", root: block(self) },
    { id: "next", name: "same", root: { type: "row", id: "row", children: [block(self), block(other)] } },
  ] }] };
  host.hc.docGet = async () => ({ value: doc, version: 1 });
  host.hc.spawnTerminal = async () => { writes.push("spawn"); return "wrong"; };
  await assert.rejects(host.peerControl({ action: "split", hint: { terminal: self.key } }), unbound);
  assert.deepEqual(writes, []);
});

test("checked app pane.split gets a distinct managed launcher; a shell split stays untouched", async t => {
  const { host } = fixture(t);
  host.sources = ["hc"];
  host["installed"] = async () => ["omp", "shell"];
  host["publishNow"] = () => {};
  const starts: Array<{ argv?: string[] }> = [];
  host.app.command = async (_, args) => {
    starts.push(args);
    return { terminal: "split-" + starts.length };
  };
  for (const launcher of ["omp", "omp", "shell"]) {
    await host.callLocal("herdr.command", { command: "pane.split", args: { pane: "caller", direction: "down", launcher } });
  }
  const generations = starts.slice(0, 2).map((start, i) => {
    const term = { address: "split-" + (i + 1), argv: start.argv };
    assert.equal(ptyLauncher(term), "omp");
    assert.ok(ptyLaunchGeneration(term));
    return ptyLaunchGeneration(term);
  });
  assert.notEqual(generations[0], generations[1]);
  assert.equal(starts[2]!.argv, undefined);
});

test("in-place restart and post-clear discovery rebind only a live child; stale writes cannot perform the rebind", () => {
  const self = agent("retained", process.pid);
  const generation = randomUUID();
  const hint = { pid: self.programPid, generation, nativeSession: self.sessionKey };
  const term = { address: self.localId, pid: process.ppid, created_ms: Date.now(), foreground: { pid: self.programPid } };
  const terminals = new Map([[self.localId, term]]);
  const processes = new Map([[self.programPid!, { ppid: term.pid, name: self.harness }]]);
  const agents = [self];
  const bindings = new SessionBindings(agents.length);
  const lookup = { deviceId, agents, hint, terminals, processes, writing: true };
  assert.throws(() => bindings.locate(lookup), unbound);
  assert.equal(bindings.locate({ ...lookup, writing: false }).key, self.key);
  assert.equal(bindings.locate(lookup).key, self.key);
  const afterClear = { ...self, sessionKey: "codex:" + randomUUID(), sessionClearedAt: Date.now() };
  const next = { ...lookup, agents: [afterClear], hint: { ...hint, nativeSession: afterClear.sessionKey } };
  assert.throws(() => bindings.locate(next), unbound);
  assert.equal(bindings.locate({ ...next, writing: false }).sessionKey, afterClear.sessionKey);
  assert.equal(bindings.locate(next).sessionKey, afterClear.sessionKey);
  assert.throws(() => bindings.locate({ ...next, hint }), unbound);
});

test("a contradictory marker is not bypassed by the pure peer identity helper", async () => {
  const { identifySelf } = await import("../src/peers.ts");
  const caller = agent("caller", process.pid);
  const child = agent("child", process.pid + 1);
  const agents = [caller, child];
  assert.throws(() => identifySelf(agents, { terminal: caller.key, session: child.sessionKey }));
  assert.throws(() => identifySelf(agents, { terminal: caller.key, nativeSession: child.sessionKey }));
  assert.equal(identifySelf(agents, { nativeSession: child.sessionKey }), child);
});

test("Windows cmd /K generation wrapper preserves native cmd path, rejects forged strings, and never delivers tasks to intermediate shims", () => {
  const generation = randomUUID();
  const simple = interactiveAgentPtyArgv([String.raw`C:\Users\demo\.local\bin\claude.cmd`], "win32", String.raw`C:\Windows\System32\cmd.exe`, generation);
  assert.equal(simple[0], String.raw`C:\Windows\System32\cmd.exe`);
  assert.deepEqual(simple.slice(1, 4), ["/D", "/V:OFF", "/K"]);
  assert.equal(simple.length, 5);
  const cmdStr = simple[4]!;
  assert.equal(cmdStr, `set HERDR_POCKET_PTY_PID=&set HERDR_POCKET_INSTANCE=${generation}&C:\\Users\\demo\\.local\\bin\\claude.cmd&set HERDR_POCKET_INSTANCE=&set HERDR_POCKET_PTY_PID=`);
  assert.doesNotMatch(cmdStr, /\s&|call\b|%PID%|powershell/i);
  assert.equal(ptyLauncher({ address: "t2", argv: simple }), "claude");
  assert.equal(ptyLaunchGeneration({ address: "t2", argv: simple }), generation);
  // Portal wrapper offset preserves launcher + generation
  const portalWrapped = ["herdr-pocket-exec", ...simple];
  assert.equal(ptyLauncher({ address: "t2", argv: portalWrapped }), "claude");
  assert.equal(ptyLaunchGeneration({ address: "t2", argv: portalWrapped }), generation);
  // Complex path with spaces still falls back cleanly to PowerShell wrapper
  const spaced = interactiveAgentPtyArgv([String.raw`C:\Program Files\Claude\claude.cmd`], "win32", "cmd.exe", generation);
  assert.equal(spaced[0], "powershell.exe");
  assert.equal(ptyLauncher({ address: "t2", argv: spaced }), "claude");
  assert.equal(ptyLaunchGeneration({ address: "t2", argv: spaced }), generation);
  // Legacy unwrapped cmd /K keeps launcher detection with no forged generation
  const legacy = [String.raw`C:\Windows\System32\cmd.exe`, "/D", "/V:OFF", "/K", "claude.cmd"];
  assert.equal(ptyLauncher({ address: "t2", argv: legacy }), "claude");
  assert.equal(ptyLaunchGeneration({ address: "t2", argv: legacy }), undefined);
  // Forged / tampered cmd /K strings are strictly rejected
  for (const forged of [
    [String.raw`C:\Windows\System32\cmd.exe`, "/D", "/V:OFF", "/K", cmdStr + " "],
    [String.raw`C:\Windows\System32\cmd.exe`, "/D", "/V:OFF", "/K", cmdStr.replace("claude.cmd", "claude.cmd & echo evil")],
    [String.raw`C:\Windows\System32\cmd.exe`, "/D", "/V:OFF", "/K", cmdStr.replace(generation, "not-a-uuid")],
    [String.raw`C:\Windows\System32\cmd.exe`, "/D", "/V:OFF", "/K", cmdStr, "extra"],
    [String.raw`C:\Windows\System32\cmd.exe`, "/D", "/V:OFF", "/K", `set HERDR_POCKET_PTY_PID=&set HERDR_POCKET_INSTANCE=${generation}&claude.cmd`],
  ]) {
    assert.equal(ptyLauncher({ address: "t2", argv: forged }), undefined);
    assert.equal(ptyLaunchGeneration({ address: "t2", argv: forged }), undefined);
  }
  // Intermediate cmd.exe shim foreground must remain waitingForAgent=true (never accepts first task)
  assert.equal(waitingForAgent({
    address: "t2", pid: 41, created_ms: 11, argv: simple, state: "live",
    foreground: { pid: 99, argv: [String.raw`C:\Windows\System32\cmd.exe`, "/c", "claude.cmd"] },
  }), true);
  // Direct node.exe child foreground unblocks waitingForAgent
  assert.equal(waitingForAgent({
    address: "t2", pid: 41, created_ms: 11, argv: simple, state: "live",
    foreground: { pid: 100, argv: ["node.exe", "fake-agent.mjs"] },
  }), false);
});
