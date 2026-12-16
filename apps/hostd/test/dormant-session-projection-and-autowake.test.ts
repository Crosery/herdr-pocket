import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { Agent, RpcParams } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { peerRef } from "../src/peers.ts";
import { AgentSessionRestorer, buildFallbackResumeArgv, type PersistedAgentEntry, type SessionRestorerDeps } from "../src/sessionRestore.ts";

const launchers = ["omp", "codex", "claude", "antigravity"];
const key = (address: string) => `fixture/hc:${address}`;
const target = key("t0");
const waitBudgetMs = 3_000;
const epoch = Date.UTC(2026, 0, 5);

/** Real host request paths, an isolated inventory, no local daemon, child process or user terminal. */
function setup(t: TestContext, count = 1, change?: (entries: Record<string, PersistedAgentEntry>) => void, readOnly = false) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-dormant-"));
  const statePath = join(dir, "restore.json");
  const entries: Record<string, PersistedAgentEntry> = {};
  const terms = new Map<string, HcTerminal>();
  const launches: string[] = [], writes: string[] = [], reads: string[] = [], screens = new Map<string, string>();
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const address = `t${i}`, sessionId = `session-${i}`, harness = launchers[i % launchers.length]!;
    const entry: PersistedAgentEntry = { address, createdMs: i + 1, lastSeenAt: now, shellPid: 100 + i, keep: true,
      where: `Space / Tab ${i}`, title: `Conversation ${i}`, cwd: dir, model: `model-${i}`, lastStatus: "idle",
      sessionId, sessionKey: `${harness}:${sessionId}`, harness };
    entry.cachedResumeArgv = buildFallbackResumeArgv(entry)!;
    entries[address] = entry;
    terms.set(address, { address, state: "live", created_ms: entry.createdMs, pid: 1000 + i, cwd: dir, keep: true,
      argv: ["zsh"], foreground: { pid: 1000 + i, argv: [i % 2 ? "-zsh" : "zsh"] } });
  }
  change?.(entries);
  writeFileSync(statePath, JSON.stringify({ version: 1, bootBucket: 10, bootId: "old", updatedAt: now, entries }));
  const host = new Host({ config: { server: "http://127.0.0.1:9", token: "fixture", deviceId: "fixture", name: "fixture", autoResumeMode: "working_only" },
    restoreStatePath: statePath, configPath: join(dir, "hostd.json"), readOnly, autoStartUniflo: false, log() {} });
  const hc = host.hc;
  t.after(() => { host.stop(); rmSync(dir, { recursive: true, force: true }); });
  hc.terminals = terms;
  host.sources.push("hc");
  host.procStarts.observe = () => {};
  host["installed"] = async () => launchers;
  host["portal"].observeSubmittedCommand = () => {};
  hc.list = async () => {};
  hc.listAll = async () => [...terms.values()];
  hc.setKeep = async () => assert.fail("already kept");
  hc.label = async () => {};
  hc.keys = async () => assert.fail("no blind keys");
  hc.snapshotText = async a => screens.get(a) ?? "user@device ~ % ";
  hc.snapshotWithMeta = async a => {
    const text = await hc.snapshotText(a);
    return { text, ansi: text, cols: 80, rows: 24 };
  };
  const start = (a: string) => {
    const old = terms.get(a)!, entry = entries[a]!;
    const live = { ...old, foreground: { pid: old.pid! + 100, argv: buildFallbackResumeArgv(entry)! }, status: { app: entry.harness, state: "idle" } };
    terms.set(a, live);
    screens.set(a, "────────\n❯\n────────");
    return live;
  };
  hc.sendShell = async (a, text) => {
    launches.push(text);
    assert.ok(text.includes(entries[a]!.sessionId!), "only the checked launch command can reach the shell");
    start(a);
  };
  hc.send = async (a, text, enter, opts, inspected) => {
    assert.equal(enter, true);
    assert.notEqual(terms.get(a)?.foreground?.pid, terms.get(a)?.pid, "never route to owner shell");
    opts?.checkTarget?.();
    if (inspected) assert.equal(inspected.foreground?.pid, terms.get(a)?.foreground?.pid);
    writes.push(text);
  };
  const deps = host.sessionRestorer["deps"];
  deps.respawnTerminal = async () => assert.fail("wake must stay in place");
  deps.autoResumeMode = () => "working_only";
  deps.autoResumeEnabled = () => !readOnly;
  deps.settleMs = 60_000;
  deps.continueReadyTimeoutMs = waitBudgetMs;
  deps.sleep = async () => { await tick(); };
  deps.unifloResume = async () => null;
  host.uniflo.events = async (session, _limit, before) => {
    reads.push(session);
    return { events: [{ id: "message", ts: epoch, session, kind: "user_message", text: before ? "older" : "recent" }],
      more: !before, nextBefore: before ? null : "earlier" };
  };
  const publish = () => host["publishNow"]();
  const wake = (reason: "send" | "focus" | "activate" = "activate", agent = target) => host.callLocal("session.wake", { agent, reason });
  const send = (text: string) => host.callLocal("terminal.send", { agent: target, text });
  const sender: Agent = { key: "source/hc:s1", deviceId: "source", localId: "s1", source: "hc", harness: "omp", isShell: false,
    sessionKey: "omp:sender", programPid: 100, status: "idle", updatedAt: now };
  host.remoteAgents.set(sender.deviceId, [sender]);
  const peer = (text: string): RpcParams<"agent.peerMessage"> => ({ id: randomUUID(), from: peerRef(sender), to: peerRef(host.agents[0]!), text });
  const tell = (p: RpcParams<"agent.peerMessage">) => host["handlers"]["agent.peerMessage"](p, sender.deviceId);
  return { dir, host, hc, statePath, entries, terms, screens, start, publish, wake, send, peer, tell, launches, writes, reads, deps };
}

test("36 idle terminals survive a working-only boot on their original keys and page through history without starting any process", async t => {
  const f = setup(t, 36, entries => { delete entries.t2!.sessionKey; delete entries.t3!.sessionId; });
  f.host["subscreenByAgent"].set(target, "viewer");
  f.publish();
  assert.equal((await f.host.sessionRestorer.runRecoveryPass()).resumedInPlace, 0);
  const { agents } = await f.host.callLocal("agents.list", { includeShells: false });
  assert.equal(agents.length, 36);
  for (const a of agents) {
    const e = f.entries[a.localId]!;
    assert.deepEqual([a.key, a.harness, a.title, a.model, a.where, a.cwd, a.sessionKey],
      [key(e.address), e.harness, e.title, e.model, e.where, e.cwd, e.sessionKey ?? `${e.harness}:${e.sessionId}`]);
    assert.deepEqual([a.dormant, a.dormantReason, a.status, a.isShell, !!a.exitedToShell, a.programPid, a.statusKind, a.interaction, a.subscreen],
      [true, "reboot", "idle", false, false, undefined, undefined, undefined, undefined]);
    const first = await f.host.callLocal("session.events", { agent: a.key });
    assert.equal(first.sessionKey, a.sessionKey);
    const prior = await f.host.callLocal("session.events", { agent: a.key, before: first.nextBefore! });
    assert.equal(prior.events[0]?.session, a.sessionKey);
    assert.equal(prior.more, false);
  }
  assert.equal(f.reads.length, 72);
  assert.deepEqual([f.launches, f.writes], [[], []]);
});

test("128 simultaneous activation, focus and send wakes share one checked launch and one live binding", async t => {
  const f = setup(t);
  f.publish();
  const wake = t.mock.method(f.host.sessionRestorer, "wakeInPlace");
  const reasons = ["focus", "activate", "send"] as const;
  const results = await Promise.all(Array.from({ length: 128 }, (_, i) => f.wake(reasons[i % reasons.length], i % 2 ? target : "t0")));
  assert.equal(wake.mock.callCount(), 1, "share the readiness checks too, not just the terminal launch lock");
  assert.equal(f.launches.length, 1);
  assert.ok(results.every(r => r.ok && r.agentKey === target && r.sessionKey === "omp:session-0" && r.status === "resumed"));
  assert.equal(f.host.agents[0]?.restoredQuiet, true);
  assert.ok(!f.host.agents[0]?.dormant);
  assert.equal((await f.wake()).status, "live");
  assert.equal(f.launches.length, 1);
  assert.deepEqual(f.writes, []);
});

test("chat, explicit operator and authenticated peer messages join an incomplete wake and are delivered only after the child is ready", async t => {
  const f = setup(t);
  f.publish();
  const message = f.peer("handoff");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let released = false;
  const sendShell = f.hc.sendShell.bind(f.hc);
  f.hc.sendShell = async (a, cmd) => { await gate; released = true; await sendShell(a, cmd); };
  const tasks = [f.send("hello"), f.tell(message), f.host.callLocal("agent.operatorMessage", { target: message.to, text: "operator" }), f.wake("send")];
  const results = Promise.all(tasks);
  await tick();
  assert.equal(released, false);
  assert.equal(f.writes.length, 0);
  release();
  await results;
  await tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.writes.length, 3);
  assert.ok(f.writes.includes("hello") && f.writes.includes("operator") && f.writes.some(text => text.includes("handoff")));
  assert.deepEqual(f.host["peerInbox"].lookup(message.id, peerRef(f.host.agents[0]!)), message.from);
});

test("untracked, invalid, reset, replaced, dismissed and manually occupied shells cannot be taken over", async t => {
  const f = setup(t, 8, entries => {
    delete entries.t1;
    entries.t2!.harness = "unsupported";
    entries.t3!.sessionId = "--bad";
    entries.t4!.createdMs = 9000;
    entries.t5!.sessionKey = "omp:unexpected";
  });
  f.host["sessionClearedByAgent"].set(key("t6"), { at: epoch });
  f.publish();
  assert.deepEqual(f.host.agents.filter(a => a.dormant).map(a => a.localId), ["t0", "t7"]);
  assert.equal((await f.host.callLocal("restore.dismiss", { ids: ["term:t7"] })).dismissed, 1);
  assert.ok(!f.host.agents.find(a => a.localId === "t7")?.dormant);
  const original = f.terms.get("t0")!;
  f.terms.set("t0", { ...original, foreground: { argv: ["vi"], pid: 999 } });
  f.publish();
  f.terms.set("t0", original);
  f.publish();
  assert.ok(!f.host.agents.some(a => a.dormant));
  assert.equal((await f.wake()).status, "noop");
  f.terms.delete("t0");
  f.publish();
  assert.ok(!f.host.agents.some(a => a.key === target));
  assert.equal(f.launches.length, 0);
});

test("reject unauthorized or stale senders before launching, even on a readable dormant session", async t => {
  const f = setup(t);
  f.publish();
  const p = f.peer("hello");
  await assert.rejects(f.tell({ ...p, from: { ...p.from, programPid: 456 } }));
  await assert.rejects(f.tell({ ...p, to: { ...p.to, sessionKey: "omp:other" } }));
  await assert.rejects(f.tell({ ...p, text: "/clear" }));
  const ro = setup(t, 1, undefined, true);
  ro.publish();
  await assert.rejects(ro.wake(), /forbidden/);
  await assert.rejects(ro.send("hello"), /forbidden/);
  assert.deepEqual([f.launches, ro.launches], [[], []]);
});

test("no fallback terminal or user text on a pending command, lost shell, missing owner, or replacement during a slow read", async t => {
  for (const scenario of ["input", "previous command", "closed", "owner", "created", "other program", "read error"]) {
    const f = setup(t);
    f.publish();
    f.hc.snapshotText = async () => {
      const current = f.terms.get("t0")!;
      if (scenario === "read error") throw Error("unavailable");
      if (scenario === "input") return "device ~ % unfinished";
      if (scenario === "previous command") return "device ~ % pwd\n/home\ndevice ~ % ";
      if (scenario === "closed") f.terms.clear();
      if (scenario === "owner") current.pid = 555;
      if (scenario === "created") current.created_ms = 555;
      if (scenario === "other program") current.foreground = { pid: 555, argv: ["vi"] };
      return "device ~ % ";
    };
    await assert.rejects(f.send("not a shell command"), scenario);
    assert.deepEqual([f.launches, f.writes], [[], []], scenario);
  }
});

test("post-launch replacement, foreign session, draft and approvals never receive the pending message", async t => {
  for (const scenario of ["owner", "wrong session", "other program", "approval", "draft", "trust"]) {
    const f = setup(t);
    f.publish();
    f.hc.sendShell = async (a, cmd) => {
      f.launches.push(cmd);
      const live = f.start(a);
      if (scenario === "owner") live.pid = 12345;
      if (scenario === "wrong session") live.foreground.argv = ["omp", "--resume", "other-session"];
      if (scenario === "other program") live.foreground.argv = ["vi"];
      if (scenario === "approval") live.status.state = "blocked";
      if (scenario === "draft") f.screens.set(a, "❯ do not replace");
      if (scenario === "trust") f.screens.set(a, "Trust this folder? [y/n]");
    };
    await assert.rejects(f.send("request"), scenario);
    assert.equal(f.launches.length, 1);
    assert.deepEqual(f.writes, []);
  }
});

test("power cut in the same tick as first work or attention persists identity, restores first, and resumes an independent unfinished turn", async t => {
  const f = setup(t, 0);
  const terms = f.terms;
  const agents: Agent[] = [];
  const launched: string[] = [], continued: string[] = [];
  const deps: SessionRestorerDeps = {
    statePath: f.statePath, respawnTerminal: f.deps.respawnTerminal, now: () => epoch, bootId: () => "new", bootBucket: () => 50, staggerMs: 0,
    getTerminals: () => terms, collectAgents: () => [...terms.values()].map(term => HcAdapter.toAgent(term, "fixture")),
    refreshLiveTerminals: async () => {}, listAllTerminals: async () => [...terms.values()], setKeep: async () => {},
    sendToTerminal: async address => {
      launched.push(address);
      const term = terms.get(address)!;
      term.foreground = { pid: term.pid! + 100, argv: ["omp", "--resume", `session-${address}`] };
      term.status = { app: "omp", state: "idle" };
    },
    sendContinuePrompt: async address => { continued.push(address); terms.get(address)!.status!.state = "working"; },
    snapshotTerminalTail: async (_a, lines) => lines === 0 ? "❯" : "user@device ~ % ",
    installedLaunchers: async () => ["omp"], unifloResume: async () => null, autoResumeMode: () => "working_only",
    sleep: async () => { await tick(); }, readSessionTailEvents: async session => session === "omp:session-t3" ? [{ kind: "tool_call", ts: epoch, session }] : [],
    log() {},
  };
  const before = new AgentSessionRestorer({ ...deps, bootId: () => "first" });
  t.after(() => before.stop());
  for (let i = 0; i < 5; i++) {
    const address = `t${i}`;
    const term = { address, pid: 700 + i, state: "live", created_ms: i + 1, keep: true, status: { app: "omp", state: "idle" },
      foreground: { argv: ["omp", "--resume", `session-${address}`], pid: 900 + i } };
    terms.set(address, term);
    agents.push({ ...HcAdapter.toAgent(term, "fixture"), sessionKey: `omp:session-${address}` });
  }
  agents[0]!.status = "working";
  agents[1]!.status = "blocked";
  terms.get("t2")!.status!.state = "attention";
  before.observe(terms, agents);
  assert.ok(existsSync(`${f.statePath}.running`));
  const sidecar = JSON.parse(readFileSync(`${f.statePath}.running`, "utf8"));
  assert.deepEqual(Object.keys(sidecar.working).sort(), ["t0", "t1", "t2"]);
  for (const [address, term] of terms) terms.set(address, { address, pid: term.pid! + 1000, argv: ["zsh"], created_ms: term.created_ms, state: "live" });
  const boot = new AgentSessionRestorer(deps);
  t.after(() => boot.stop());
  await boot.runRecoveryPass();
  assert.deepEqual(launched.sort(), ["t0", "t1", "t2", "t3"]);
  assert.deepEqual(continued.sort(), launched);
});

test("the original caller receives a reply from the new verified child, but a later child cannot use its ticket", async t => {
  const f = setup(t, 2);
  f.start("t1");
  f.publish();
  const sender = { terminal: "t1" };
  const recipient = { terminal: "t0" };
  const sent = await f.host.peerControl({ action: "tell", hint: sender, target: "t0", text: "ready?" });
  assert.ok("id" in sent && sent.id);
  const id = sent.id;
  const live = f.terms.get("t0")!;
  const pid = live.foreground!.pid!;
  live.foreground!.pid = pid + 1;
  f.publish();
  await assert.rejects(f.host.peerControl({ action: "reply", hint: recipient, id, text: "wrong" }));
  live.foreground!.pid = pid;
  f.publish();
  const reply = await f.host.peerControl({ action: "reply", hint: recipient, id, text: "ready" });
  assert.ok("delivery" in reply && reply.delivery === "reply_received");
  const received = await f.host.peerControl({ action: "status", hint: sender, id });
  assert.ok("reply" in received && received.reply === "ready");
  assert.equal(f.launches.length, 1);
  assert.equal(f.writes.length, 2);
});

test("readiness of four independent launchers does not cross sessions, even after the idle auto-recovery window", async t => {
  const f = setup(t, launchers.length);
  f.deps.abandonedShellRetireMs = 0;
  const prepared: string[] = [];
  f.deps.prepareLaunchFolder = async (folder, harness) => { assert.equal(folder, f.dir); prepared.push(harness); };
  f.publish();
  await f.host.sessionRestorer.runRecoveryPass();
  f.publish();
  f.publish();
  assert.equal(f.host.agents.filter(a => a.dormant).length, launchers.length);
  const results = await Promise.all(launchers.map((_, i) => f.wake("focus", `hc:t${i}`)));
  assert.deepEqual(results.map(r => r.sessionKey), Object.values(f.entries).map(e => e.sessionKey));
  assert.deepEqual(results.map(r => r.status), launchers.map(() => "resumed"));
  assert.deepEqual(prepared.sort(), [...launchers].sort());
  assert.equal(f.launches.length, launchers.length);
  assert.equal(f.writes.length, 0);
});

test("the real paste path verifies the current child, pending input and approval again before Enter", async t => {
  t.mock.method(process, "kill", (_pid: number, signal: number) => { assert.equal(signal, 0); return true; });
  for (const scenario of ["ok", "swap", "draft", "approval", "session"]) {
    const f = setup(t);
    f.publish();
    const transport = f.hc["screens"];
    const wire: string[] = [];
    transport["activeRaw"].set("t0", new Set([{ channel: 8, cols: 80, rows: 24, bracketedPaste: false, automaticInput: false }]));
    f.hc.send = HcAdapter.prototype.send.bind(f.hc);
    f.hc["oneShot"] = async method => {
      assert.equal(method, "terminal.get");
      const live = f.terms.get("t0")!;
      return { result: wire.length && scenario === "swap" ? { ...live, pid: 9876 } : live };
    };
    transport["send"] = (_channel, _kind, data) => {
      wire.push(data.toString());
      f.screens.set("t0", scenario === "draft" ? "❯ message new input" : scenario === "approval" ? "Approve? [y/n]" : "❯ message");
      if (scenario === "session") f.terms.get("t0")!.foreground!.argv = ["omp", "--resume", "other-session"];
      return true;
    };
    if (scenario === "ok") await f.send("message");
    else await assert.rejects(f.send("message"), scenario);
    assert.deepEqual(wire, scenario === "ok" ? ["message", "\r"] : ["message"], scenario);
  }
});

test("the protocol send alias cannot execute a message in an unrelated empty shell", async t => {
  const f = setup(t, 2, entries => { delete entries.t1; });
  f.publish();
  const raw = f.host.callLocal.bind(f.host) as (method: string, args: object) => Promise<unknown>;
  await assert.rejects(raw("agent.send", { agent: key("t1"), text: "not a command" }));
  assert.equal(f.launches.length, 0);
  await raw("agent.send", { agent: target, text: "user message" });
  assert.deepEqual(f.writes, ["user message"]);
});

test("a replacement before the first refresh, clear during a pending launch and an unavailable folder all fail closed", async t => {
  for (const scenario of ["owner", "clear", "folder", "session", "program"]) {
    const f = setup(t);
    f.publish();
    if (scenario === "owner") f.terms.get("t0")!.pid = 777;
    f.deps.prepareLaunchFolder = async () => {
      if (scenario === "folder") throw Error("unavailable");
      if (scenario === "clear") f.host["sessionClearedByAgent"].set(target, { at: epoch });
      if (scenario === "session") f.host.sessionRestorer.getEntriesSnapshot().t0!.sessionId = "unexpected";
      if (scenario === "program") f.terms.get("t0")!.foreground = { pid: 9000, argv: ["vi"] };
    };
    assert.equal((await f.wake()).ok, false, scenario);
    assert.deepEqual([f.launches, f.writes], [[], []]);
  }
});

test("a reset observed while the owner shell is already back cannot reappear after host restart", async t => {
  const f = setup(t);
  f.publish();
  f.host["sessionClearedByAgent"].set(target, { at: epoch });
  f.publish();
  const restarted = new AgentSessionRestorer(f.deps);
  t.after(() => restarted.stop());
  const term = f.terms.get("t0")!;
  assert.ok(!restarted.projectDormant(HcAdapter.toAgent(term, "fixture"), term).dormant);
  assert.equal(f.launches.length, 0);
});

test("a session running in another terminal is never projected twice or relaunched", async t => {
  const f = setup(t, 2, entries => {
    Object.assign(entries.t1!, { harness: "omp", sessionId: "session-0", sessionKey: "omp:session-0" });
  });
  f.start("t1");
  f.publish();
  assert.equal(f.host.agents.filter(a => a.dormant).length, 0);
  assert.equal((await f.wake()).status, "noop");
  assert.equal(f.launches.length, 0);
});

test("launching a fresh program in a revived terminal must not inherit the prior session on exit", t => {
  for (const harness of ["omp", "claude"]) {
    const f = setup(t);
    f.publish();
    const shell = f.terms.get("t0")!;
    f.terms.set("t0", { ...shell, foreground: { pid: 9000, argv: [harness] }, status: { app: harness, state: "idle" } });
    f.publish();
    f.terms.set("t0", shell);
    f.publish();
    assert.ok(!f.host.agents[0]?.dormant, harness);
    assert.equal(f.host.sessionRestorer.getEntriesSnapshot().t0?.sessionKey, undefined);
  }
});

test("a restored turn counter is not a new task, but real attention blocks delivery and releases the wake", async t => {
  for (const state of ["idle", "attention"]) {
    const f = setup(t);
    f.publish();
    f.hc.sendShell = async a => {
      const live = f.start(a);
      f.terms.set(a, { ...live, turn: state === "idle" ? 18 : 0, status: { ...live.status, state } });
    };
    if (state === "idle") await f.send("hello");
    else await assert.rejects(f.send("hello"));
    assert.deepEqual(f.writes, state === "idle" ? ["hello"] : []);
    assert.equal(f.host["waking"].size, 0);
    assert.ok(!f.host.agents[0]?.dormant, "the live child replaces the sleeping view even when input is withheld");
  }
});

test("a slash reset submitted to a dormant session keeps both the guarded write and reset boundary", async t => {
  const f = setup(t);
  f.publish();
  f.host.uniflo.triggerRefreshSoon = () => {};
  const sent = f.hc.send.bind(f.hc);
  f.hc.send = async (a, text, enter, options, inspected) => {
    assert.ok(inspected && options?.checkTarget && options.verifyForeground);
    assert.ok(!options.clearPrompt);
    return sent(a, text, enter, options, inspected);
  };
  const result = await f.send("/clear");
  assert.equal(result.commandEffect?.kind, "session_cleared");
  assert.deepEqual(f.writes, ["/clear"]);
});

test("a peer can address the original sleeping binding while its child has appeared but readiness is pending", async t => {
  const f = setup(t);
  f.publish();
  const message = f.peer("arrived during startup");
  let resolve!: () => void;
  const held = new Promise<void>(r => { resolve = r; });
  f.deps.sleep = async () => { f.publish(); await held; };
  const ready = f.wake();
  await tick();
  assert.ok(f.host.agents[0]?.programPid);
  const delivery = f.tell(message);
  resolve();
  const [, receipt] = await Promise.all([ready, delivery]);
  assert.equal(receipt.delivery, "submitted");
  assert.equal(f.launches.length, 1);
  assert.equal(f.writes.length, 1);
});

test("a malformed record cannot crash inventory or hide healthy neighboring terminals", t => {
  const f = setup(t, 4, entries => {
    Object.assign(entries.t0!, { sessionKey: { bad: true } });
    Object.assign(entries.t1!, { sessionId: 12345, sessionKey: undefined });
    Object.assign(entries.t2!, { sessionKey: "claude:session-2-other" });
  });
  f.publish();
  assert.deepEqual(f.host.agents.filter(a => a.dormant).map(a => a.localId), ["t3"]);
});

test("boot recovery and an explicit first message cannot both paste into the same restored turn", async t => {
  for (const action of ["message", "focus"]) {
    const f = setup(t, 1, entries => { entries.t0!.lastStatus = "working"; });
    f.deps.ensureUnifloReady = async () => false;
    f.deps.autoContinueEnabled = () => true;
    f.deps.onRecoveryCompleted = () => {};
    f.deps.continueConfirmTimeoutMs = 5;
    const continued: string[] = [];
    f.deps.sendContinuePrompt = async address => { continued.push(address); };
    let open!: () => void, entered!: () => void;
    const waiting = new Promise<void>(r => { entered = r; });
    const gate = new Promise<void>(r => { open = r; });
    const launch = f.hc.sendShell.bind(f.hc);
    f.hc.sendShell = async (address, text) => { entered(); await gate; await launch(address, text); };
    f.publish();
    const boot = f.host.sessionRestorer.runRecoveryPass();
    await Promise.race([waiting, boot.then(() => assert.fail("no boot launch"))]);
    const explicit = action === "message" ? f.send("continue here") : f.wake("focus");
    open();
    await Promise.all([boot, explicit]);
    assert.equal(f.launches.length, 1);
    assert.deepEqual(f.writes, action === "message" ? ["continue here"] : []);
    assert.deepEqual(continued, action === "message" ? [] : ["t0"]);
  }
});

test("a terminal error closes work evidence immediately and quiet startup does not force repeated publishes", t => {
  const f = setup(t);
  const terminal = f.start("t0");
  terminal.status.state = "working";
  assert.equal(f.host.sessionRestorer.hasActivityEdge(f.terms), true);
  f.publish();
  assert.equal(f.host.sessionRestorer.hasActivityEdge(f.terms), false);
  const sidecar = () => JSON.parse(readFileSync(`${f.statePath}.running`, "utf8"));
  assert.ok(sidecar().working.t0);
  terminal.status.state = "error";
  f.publish();
  assert.deepEqual(sidecar().working, {});
  assert.deepEqual(sidecar().recentWorking.working, {});
  f.host["quietRestoredByAddr"].set("t0", { harness: "omp" });
  terminal.status.state = "attention";
  f.publish();
  assert.equal(f.host.sessionRestorer.hasActivityEdge(f.terms), false);
});

test("seeded generation and inventory churn cannot turn a missing or changed terminal into a dormant session", t => {
  const f = setup(t);
  const shell = f.terms.get("t0")!;
  const agent = HcAdapter.toAgent(shell, "fixture");
  let seed = 0x334c1;
  const n = 1_000;
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const term = { ...shell, foreground: { ...shell.foreground! } };
    const view = { ...agent };
    if (seed & 1) term.created_ms = undefined;
    if (seed & 2) term.foreground.pid = 888;
    if (seed & 4) term.state = "finished";
    if (seed & 8) view.sessionClearedAt = epoch;
    if (seed & 16) term.address = "other";
    if (seed & 32) term.foreground.argv = ["vi"];
    const projected = f.host.sessionRestorer.projectDormant(view, term);
    assert.equal(Boolean(projected.dormant), (seed & 63) === 0, `iteration ${i}`);
  }
  assert.deepEqual([f.launches, f.writes, f.reads], [[], [], []]);
});

test("an entirely sleeping inventory does not trigger background process discovery or shell snapshots", async t => {
  const f = setup(t, 36);
  let probes = 0;
  f.host["readProcessTable"] = async () => { probes++; throw Error("unexpected process scan"); };
  f.host.procStarts.observe = batch => { probes += Array.from(batch).length; };
  f.hc.snapshotText = async () => { probes++; throw Error("unexpected snapshot"); };
  f.publish();
  await f.host["refreshRuntimeBackground"]();
  await f.host["refreshListeningPorts"]();
  await f.host["refreshScreenQueues"]();
  assert.equal(probes, 0);
  assert.equal(f.hc.terminals.size, 36);
  assert.equal(f.launches.length, 0);
});

test("a native change persists a first working or attention edge before the next event loop tick", async t => {
  const f = setup(t, 2);
  f.host.sources.length = 0;
  f.hc.available = async () => true;
  f.host.herdr.available = f.host.uniflo.available = async () => false;
  f.hc.start = () => {};
  f.host["refreshNames"] = async () => {};
  f.host["portal"].observeTerminalsUpdated = () => {};
  await f.host.findSources();
  f.start("t0").status.state = "working";
  f.hc.emit("change");
  const working = () => Object.keys(JSON.parse(readFileSync(`${f.statePath}.running`, "utf8")).working).sort();
  assert.deepEqual(working(), ["t0"]);
  f.start("t1").status.state = "attention";
  f.hc.emit("change");
  assert.deepEqual(working(), ["t0", "t1"]);
});

test("an ID-only record uses the same canonical key for history and unfinished-turn recovery", async t => {
  const f = setup(t, 2, entries => { delete entries.t0!.sessionKey; });
  f.publish();
  const key = f.host.agents[0]!.sessionKey!;
  const probes: string[] = [];
  f.deps.unifloReady = () => true;
  f.deps.onRecoveryCompleted = () => {};
  f.deps.autoContinueEnabled = () => false;
  f.deps.listRecentUnifloSessions = async () => [];
  f.deps.readSessionTailEvents = async session => {
    probes.push(session);
    return [{ kind: session === key ? "tool_call" : "assistant_message", session, ts: Date.now() }];
  };
  const boot = await f.host.sessionRestorer.runRecoveryPass();
  assert.ok(probes.includes(key));
  assert.equal(boot.resumedInPlace, 1);
  assert.equal(f.launches.length, 1);
  assert.ok(f.launches[0]!.includes("session-0"));
  f.publish();
  assert.equal(f.host.agents[0]!.sessionKey, key);
  assert.ok(f.host.agents[1]?.dormant);
});
