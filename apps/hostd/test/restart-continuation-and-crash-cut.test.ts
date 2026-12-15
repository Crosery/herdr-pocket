import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { Agent, SessionInfo } from "@herdr-pocket/protocol";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { Host, type HostOptions } from "../src/host.ts";
import {
  AgentSessionRestorer, buildFallbackResumeArgv, HOST_DEFAULT_MAX_RESUMES_PER_BOOT,
  type PersistedAgentEntry, type RestoreStateFile, type SessionRestorerDeps,
} from "../src/sessionRestore.ts";

const NOW = 1_797_300_000_000;
const BEFORE = "previous-boot";
const BOOT = "current-boot";
const HARNESSES = ["codex", "omp", "claude", "antigravity"] as const;
const PROMPT = "Herdr restarted while you were in the middle of a task, and this conversation was restored. Check what already completed or is still running before redoing anything, then continue the unfinished work until done or genuinely blocked.";
const id = (i: number) => `session-${String(i).padStart(5, "0")}`;
const addr = (i: number) => `terminal-${i}`;
const key = (i: number) => `${HARNESSES[i % HARNESSES.length]}:${id(i)}`;
const owner = (i: number) => 1000 + i;
const screen = (i: number) => [
  `Conversation interrupted\n› \x1b[0;2mAsk ${HARNESSES[0]} to do anything\x1b[0m\n? for shortcuts`,
  "──────────────\n❯\n──────────────\n24% ctx · idle",
  "──────────────\n❯\n──────────────\nshift+tab to cycle",
  "──────────────\n>\n──────────────\n32% ctx · idle",
][i % HARNESSES.length]!;

function folder(t: TestContext, onClose?: () => void) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-restart-"));
  t.after(() => {
    try { onClose?.(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return dir;
}

function fixture(t: TestContext, count = 1, working = count) {
  const sessions: AgentSessionRestorer[] = [];
  const dir = folder(t, () => sessions.forEach(r => r.stop()));
  const statePath = join(dir, "agent-restore.json");
  const clock = { now: NOW };
  const entries: Record<string, PersistedAgentEntry> = {};
  const terms = new Map<string, HcTerminal>();
  const screens = new Map<string, string>();
  const launches: string[] = [], prompts: string[] = [], quiet: string[] = [], waits: number[] = [];
  const logs: Array<{ msg: string; data?: Record<string, unknown> }> = [];
  const writes: Array<{ address: string; text: string; harness: string; receipt?: string }> = [];
  const state: RestoreStateFile = { version: 1, bootBucket: 1000, bootId: BEFORE, updatedAt: NOW, entries };
  const save = () => writeFileSync(statePath, JSON.stringify(state));
  const read = () => JSON.parse(readFileSync(statePath, "utf8")) as RestoreStateFile;
  const start = (i: number, address = addr(i)) => {
    const e = entries[addr(i)]!;
    const term: HcTerminal = {
      address, pid: owner(i), created_ms: i + 1, state: "live", keep: true, turn: 0,
      foreground: { argv: buildFallbackResumeArgv(e)!, pid: 2000 + i },
      status: { app: e.harness, state: "idle" },
    };
    terms.set(address, term);
    screens.set(address, screen(i));
    return term;
  };
  for (let i = 0; i < count; i++) {
    const address = addr(i);
    entries[address] = {
      address, shellPid: 100 + i, createdMs: i + 1, cwd: dir, harness: HARNESSES[i % HARNESSES.length]!,
      sessionId: id(i), sessionKey: key(i), lastSeenAt: NOW, lastStatus: i < working ? "working" : "idle",
    };
    terms.set(address, { address, pid: owner(i), created_ms: i + 1, state: "live", keep: true, cwd: dir, argv: ["zsh"], turn: 0 });
  }
  save();
  const agents = (): Agent[] => Array.from(terms.values(), term => HcAdapter.toAgent(term, "device"));
  const deps: SessionRestorerDeps = {
    statePath, bootId: () => BOOT, bootBucket: () => 1100, now: () => clock.now,
    staggerMs: 0, saveDebounceMs: 0, maxResumesPerBoot: HOST_DEFAULT_MAX_RESUMES_PER_BOOT,
    sleep: async ms => { waits.push(ms); clock.now += ms; await tick(); },
    getTerminals: () => terms, collectAgents: agents, refreshLiveTerminals: async () => {},
    listAllTerminals: async () => [...terms.values()], setKeep: async () => {},
    snapshotTerminalTail: async address => screens.get(address) ?? "user@device ~ % ",
    sendToTerminal: async address => { launches.push(address); start(Number(address.split("-")[1])); },
    respawnTerminal: async () => { throw Error("unexpected spawn"); },
    sendContinuePrompt: async (address, text, harness) => {
      prompts.push(address);
      writes.push({ address, text, harness, receipt: read().entries[address]?.lastContinueKey });
      const term = terms.get(address)!;
      term.status!.state = "working";
    },
    installedLaunchers: async () => [...HARNESSES], unifloResume: async () => null,
    onQuietSessionRestored: e => quiet.push(e.address), log: (_level, msg, data) => logs.push({ msg, data }),
  };
  const restore = (overrides: Partial<SessionRestorerDeps> = {}) => {
    const r = new AgentSessionRestorer({ ...deps, ...overrides });
    sessions.push(r);
    return r;
  };
  return { state, entries, terms, screens, dir, clock, save, read, start, deps, restore, agents, launches, prompts, writes, quiet, logs, waits, statePath };
}

test("working launches wait for a stable foreground, persist before typing and confirm once per turn", async t => {
  const f = fixture(t, HARNESSES.length);
  let polls = 0;
  const r = f.restore({
    sendToTerminal: async a => { f.launches.push(a); },
    refreshLiveTerminals: async () => {
      if (!f.launches.length) return;
      if (++polls === 2) HARNESSES.forEach((_, i) => f.start(i));
    },
  });
  const result = await r.runRecoveryPass();
  assert.equal(result.resumedInPlace, HARNESSES.length);
  assert.equal(f.writes.length, HARNESSES.length);
  for (const [i, harness] of HARNESSES.entries()) {
    assert.deepEqual(f.writes.find(w => w.address === addr(i)), {
      address: addr(i), text: PROMPT, harness, receipt: `${BOOT}:${owner(i)}:${id(i)}`,
    });
  }
  assert.ok(f.waits.includes(350));
  assert.equal(f.logs.filter(l => l.msg === "auto-continued").length, HARNESSES.length);
  r.observe(f.terms, f.agents());
  r.flushSave(true);
  await r.runRecoveryPass();
  assert.equal(f.writes.length, HARNESSES.length);
  for (const [i] of HARNESSES.entries()) assert.equal(f.read().entries[addr(i)]?.lastContinueKey, `${BOOT}:${owner(i)}:${id(i)}`);
});

test("a respawn binds the new address and PID and confirms on turn growth alone", async t => {
  const f = fixture(t);
  f.terms.clear();
  const r = f.restore({
    listAllTerminals: async () => [{ address: addr(0), state: "finished", reason: "stopped_by_restart", exit_code: null }],
    respawnTerminal: async () => { f.start(0, "replacement"); return { terminal: "replacement", space: "space", tab: "tab" }; },
    sendContinuePrompt: async (address, text, harness, guard) => {
      await f.deps.sendContinuePrompt!(address, text, harness, guard);
      Object.assign(f.terms.get(address)!, { turn: 1, status: { app: harness, state: "idle" } });
    },
  });
  assert.equal((await r.runRecoveryPass()).respawned, 1);
  assert.deepEqual(f.prompts, ["replacement"]);
  assert.equal(f.writes[0]?.receipt, `${BOOT}:${owner(0)}:${id(0)}`);
  assert.equal(f.read().entries[addr(0)], undefined);
  assert.equal(f.logs.filter(l => l.msg === "auto-continued").length, 1);
});

test("approval, trust, auth, draft, changing screens, shells and independent work never receive input", async t => {
  const cases = [
    "Permission required\nAllow once? [y/n]\n❯", "Do you trust this workspace?\n> Yes", "Sign in to continue\n›",
    "› unsent note\n? for shortcuts", "❯     private draft", "> pending\n────────────\n32% ctx · idle",
    "›\nsecond line\n? for shortcuts", "user@device ~ % draft", "Loading…", "", "Working · esc to interrupt\n›",
    "授权确认\n是否允许执行？\n> ", "❯ 1. Approve\n2. Cancel", "› Ask a follow-up question with extras",
  ];
  for (const value of [...cases, "shell", "busy", "advanced", "blocked", "changed", "foreign", "foreign-session", "late-busy", "replacement"]) {
    const f = fixture(t);
    let reads = 0;
    const r = f.restore({
      continueReadyTimeoutMs: 1800,
      sendToTerminal: async a => {
        if (value === "shell") return;
        const term = f.start(0);
        if (value === "busy") term.status!.state = "working";
        if (value === "advanced") term.turn = 1;
        if (value === "blocked") term.status!.state = "blocked";
        if (value === "foreign") term.foreground!.argv = ["vim"];
        if (value === "foreign-session") term.foreground!.argv = [HARNESSES[0], "resume", id(1)];
        if (cases.includes(value)) f.screens.set(a, value);
      },
      snapshotTerminalTail: async a => {
        if (f.screens.has(a)) {
          if (value === "changed") return `${++reads}\n›`;
          if (value === "late-busy") f.terms.get(a)!.status!.state = "working";
          if (value === "replacement") f.terms.get(a)!.pid = owner(1);
        }
        return f.deps.snapshotTerminalTail(a);
      },
    });
    await r.runRecoveryPass();
    assert.deepEqual(f.prompts, [], value);
    const held = f.logs.find(l => l.msg === "continueWithheld");
    assert.ok(held?.data?.reason, value);
    if (["busy", "advanced", "late-busy"].includes(value)) assert.equal(held.data.reason, "already_running");
    assert.equal(f.read().entries[addr(0)]?.lastContinueKey, undefined);
    assert.ok(!JSON.stringify(f.logs).includes("private draft"));
  }
});

test("continuation opt-out and shutdown during the wait do not block launching or deliver later", async t => {
  for (const stop of [false, true]) {
    const f = fixture(t);
    const r = f.restore({ autoContinueEnabled: () => stop, sleep: async () => r.stop() });
    assert.equal((await r.runRecoveryPass()).resumedInPlace, 1);
    assert.equal(f.prompts.length, 0);
    assert.equal(f.read().entries[addr(0)]?.lastContinueKey, undefined);
  }
});

test("a failed durable claim vetoes writes; an uncertain send survives a crash and is never replayed", async t => {
  for (const outcome of ["disk", "lost-reply", "no-turn"]) {
    const f = fixture(t);
    const bare = f.terms.get(addr(0))!;
    const r = f.restore({
      continueConfirmTimeoutMs: 750,
      sendToTerminal: async a => {
        await f.deps.sendToTerminal(a, "");
        if (outcome === "disk") { renameSync(f.statePath, `${f.statePath}.old`); mkdirSync(f.statePath); }
      },
      sendContinuePrompt: async a => {
        f.prompts.push(a);
        if (outcome === "lost-reply") throw Error("unknown write outcome");
      },
    });
    await r.runRecoveryPass();
    if (outcome === "disk") {
      assert.deepEqual(f.prompts, []);
      assert.ok(f.logs.some(l => l.msg === "continueWithheld" && l.data?.reason === "persistence_failed"));
      continue;
    }
    assert.deepEqual(f.prompts, [addr(0)]);
    assert.equal(f.logs.filter(l => l.msg === "auto-continue-unconfirmed").length, 1);
    const snapshot = f.read();
    const entry = snapshot.entries[addr(0)]!;
    assert.equal(entry.lastContinueKey, `${BOOT}:${owner(0)}:${id(0)}`);
    // Simulate loss of the launch marker independently of the durable send receipt.
    delete entry.lastResumeKey;
    entry.shellPid = 100;
    entry.lastStatus = "working";
    writeFileSync(f.statePath, JSON.stringify(snapshot));
    f.terms.set(addr(0), bare);
    f.screens.clear();
    f.clock.now += 1000;
    await f.restore().runRecoveryPass();
    assert.equal(f.launches.length, 2);
    assert.deepEqual(f.prompts, [addr(0)]);
  }
});

test("crash cuts adopt only recent, unclosed root turns and exact work statuses", async t => {
  const fresh = NOW - 20 * 60_000;
  const tails = [
    [{ kind: "tool_call", ts: fresh }], [{ kind: "tool_result", ts: NOW / 1000 }],
    [{ kind: "thinking", ts: NOW }], [{ kind: "reasoning", ts: NOW }], [{ kind: "user_message", ts: NOW }],
    [{ kind: "system", text: "Conversation interrupted", ts: NOW }], [{ kind: "turn_aborted", ts: NOW }],
    [{ kind: "turn_end", reason: "turn_aborted", ts: NOW }], [], [],
    [{ kind: "tool_call", ts: NOW }, { kind: "assistant_message", ts: NOW, text: "done" }],
    [{ kind: "tool_result", ts: fresh - 1 }], [{ kind: "user_message", ts: NOW, text: "/exit" }],
    [{ kind: "tool_call", ts: NOW }, { kind: "turn_end", ts: NOW }], [{ kind: "thinking", ts: NOW + 1 }],
    [{ kind: "tool_call", ts: NOW, session: key(0) }], [{ kind: "user_message", ts: NOW, synthetic: true }],
    [{ kind: "tool_call", ts: NOW }], [{ kind: "tool_call", ts: NOW }], [],
  ];
  const f = fixture(t, tails.length, 0);
  f.entries[addr(17)]!.exitedToShellAt = NOW;
  f.save();
  const status = (i: number, status: string, parent?: string) => ({ key: key(i), status, parent, updatedAt: NOW, harness: HARNESSES[i % HARNESSES.length] }) as SessionInfo;
  const r = f.restore({
    autoResumeMode: () => "working_only",
    listRecentUnifloSessions: async () => [status(8, "work"), status(9, "working"), status(17, "working"), status(18, "working", key(1)), status(29, "working")],
    readSessionTailEvents: async session => tails.find((_, i) => session === key(i)) ?? [],
  });
  await r.runRecoveryPass();
  const expected = Array.from({ length: 10 }, (_, i) => addr(i)).sort();
  assert.deepEqual(f.launches.sort(), expected);
  assert.deepEqual(f.prompts.sort(), expected);
  assert.equal(f.quiet.length, 0);
});

test("crash discovery has one shared deadline, bounds concurrency and ignores late results", async t => {
  const f = fixture(t, 64, 0);
  let resolve!: () => void;
  const gate = new Promise<void>(done => { resolve = done; });
  let calls = 0;
  const r = f.restore({
    autoResumeMode: () => "working_only", crashCutTimeoutMs: 25,
    listRecentUnifloSessions: async () => { await gate; return []; },
    readSessionTailEvents: async () => { calls++; await gate; return [{ kind: "user_message", ts: NOW }]; },
  });
  const recovery = r.runRecoveryPass();
  const timer = setTimeout(resolve, 1000);
  try {
    assert.equal((await recovery).resumedInPlace, 0);
    assert.ok(calls > 0 && calls <= 4);
  } finally { clearTimeout(timer); resolve(); }
  await tick();
  assert.ok(calls <= 4);
  assert.equal(f.launches.length, 0);
  assert.ok(Object.values(r.getEntriesSnapshot()).every(e => e.lastStatus === "idle"));
});

test("rolling activity survives partial idle transitions and hard cuts without reviving explicit exits", async t => {
  const f = fixture(t, 5, 0);
  for (let i = 0; i < 5; i++) f.start(i).status!.state = "working";
  const r = f.restore({ bootId: () => BEFORE });
  r.observe(f.terms, f.agents());
  r.flushSave(true);
  f.clock.now += 1000;
  f.terms.get(addr(1))!.status!.state = "idle";
  f.terms.get(addr(2))!.status!.state = "idle";
  f.terms.get(addr(3))!.status!.state = "done";
  f.terms.set(addr(4), { address: addr(4), pid: owner(4), created_ms: 5, argv: ["zsh"], state: "live" });
  r.observe(f.terms, f.agents());
  f.clock.now += 120_000;
  f.terms.get(addr(2))!.status!.state = "working";
  r.observe(f.terms, f.agents());
  await new Promise(resolve => setTimeout(resolve, 20));
  const after = f.restore(); // no clean stop before loading
  const loaded = after.getEntriesSnapshot();
  assert.equal(loaded[addr(0)]?.lastStatus, "working");
  assert.equal(loaded[addr(1)]?.lastStatus, "working");
  assert.equal(loaded[addr(2)]?.lastStatus, "working");
  assert.notEqual(loaded[addr(3)]?.lastStatus, "working");
  assert.notEqual(loaded[addr(4)]?.lastStatus, "working");
  f.clock.now += 60_000;
  assert.notEqual(f.restore().getEntriesSnapshot()[addr(1)]?.lastStatus, "working");
});

test("abandoned PID protection is scoped to its boot, including legacy markers and reused owner PIDs", async t => {
  for (const boot of [undefined, BEFORE, BOOT]) {
    const f = fixture(t);
    const e = f.entries[addr(0)]!;
    e.observedBareShellPid = owner(0);
    e.observedBareShellBootKey = boot;
    if (boot === BEFORE) e.shellPid = owner(0);
    f.save();
    const r = f.restore();
    r.observe(f.terms, f.agents());
    await r.runRecoveryPass();
    assert.equal(f.prompts.length, boot === BOOT ? 0 : 1);
  }
  const f = fixture(t);
  f.screens.set(addr(0), "user@device ~ % unfinished");
  await f.restore().runRecoveryPass();
  assert.equal(f.read().entries[addr(0)]?.observedBareShellBootKey, BOOT);
  f.screens.clear();
  await f.restore().runRecoveryPass();
  assert.equal(f.launches.length, 0);
});

test("32 working and 64 background recoveries handle overlapping calls, failed probes and slow consumers", async t => {
  const f = fixture(t, 96, 32);
  let peak = 0, active = 0;
  const r = f.restore({
    readSessionTailEvents: async () => { throw Error("offline"); },
    listRecentUnifloSessions: async () => { throw Error("offline"); },
    sendContinuePrompt: async (...args) => {
      peak = Math.max(peak, ++active);
      await tick();
      try { await f.deps.sendContinuePrompt!(...args); } finally { active--; }
    },
  });
  const results = await Promise.all(Array.from({ length: 64 }, () => r.runRecoveryPass()));
  assert.equal(results.reduce((n, v) => n + v.resumedInPlace, 0), 96);
  assert.equal(new Set(f.launches).size, 96);
  assert.equal(f.prompts.length, 32);
  assert.deepEqual(new Set(f.prompts), new Set(f.launches.slice(0, 32)));
  assert.deepEqual(new Set(f.quiet), new Set(f.launches.slice(32)));
  assert.ok(peak > 1 && peak <= 4);
  assert.equal(f.logs.filter(l => l.msg === "auto-continued").length, 32);
});

test("restore settings are live, validated, pairing-safe and durable, including the disconnected list", async t => {
  const dir = folder(t);
  const configPath = join(dir, "hostd.json");
  const config = { server: "http://127.0.0.1:9", deviceId: "fixture", token: "fixture", name: "fixture", direct: false };
  writeFileSync(configPath, JSON.stringify({ ...config, extra: "preserved" }));
  const options: HostOptions = { config, configPath, restoreStatePath: join(dir, "state.json"), autoStartUniflo: false, log: () => {} };
  const host = new Host(options);
  t.after(() => host.sessionRestorer.stop());
  const rpc = host.callLocal.bind(host) as (method: string, params: unknown) => Promise<Record<string, unknown>>;
  const names = ["HERDR_POCKET_AUTO_RESUME", "HERDR_POCKET_AUTO_RESUME_MODE", "HERDR_POCKET_AUTO_CONTINUE"];
  for (const name of names) {
    const original = process.env[name];
    t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
    delete process.env[name];
  }
  const read = () => JSON.parse(readFileSync(configPath, "utf8"));
  const initial = await rpc("restore.settings.get", {});
  assert.equal(initial.autoContinueOnRestart, true);
  assert.equal(initial.autoResume, true);
  assert.equal(initial.autoResumeMode, "working_first");
  assert.ok(!("token" in initial));
  const patch = { autoContinueOnRestart: false, autoResumeMode: "working_only", autoResume: true };
  const next = await rpc("restore.settings.set", patch);
  for (const [k, v] of Object.entries(patch)) assert.equal(next[k], v);
  assert.equal(read().extra, "preserved");
  assert.equal(read().direct, false);
  assert.equal(read().autoContinueOnRestart, false);
  if (process.platform !== "win32") assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.equal((await rpc("restore.list", {})).autoContinueOnRestart, false);
  host.sources.push("hc");
  host.hc.list = async () => {};
  host.hc.listAll = async () => [];
  host["installed"] = async () => [];
  const live = await rpc("restore.list", { includeUnifloRecent: false });
  assert.equal(live.autoResumeMode, "working_only");
  assert.equal(live.autoContinueOnRestart, false);
  const saved = readFileSync(configPath, "utf8");
  for (const invalid of [{ autoResume: 1 }, { autoContinueOnRestart: "false" }, { autoResumeMode: "all" }, { token: "other" }, []]) {
    await assert.rejects(rpc("restore.settings.set", invalid), /bad_request/);
  }
  assert.equal(readFileSync(configPath, "utf8"), saved);
  process.env.HERDR_POCKET_AUTO_CONTINUE = "0";
  process.env.HERDR_POCKET_AUTO_RESUME = "0";
  process.env.HERDR_POCKET_AUTO_RESUME_MODE = "working_first";
  const locked = await rpc("restore.settings.get", {});
  assert.equal(locked.autoContinueLocked, true);
  assert.equal(locked.autoResumeLocked, true);
  assert.equal(locked.autoResumeModeLocked, true);
  assert.equal(locked.autoResumeMode, "working_first");
  assert.equal(locked.autoResume, false);
  await assert.rejects(rpc("restore.settings.set", { autoContinueOnRestart: true }), /forbidden/);
  for (const name of names) delete process.env[name];
  const ro = new Host({ ...options, readOnly: true });
  t.after(() => ro.sessionRestorer.stop());
  await assert.rejects(ro.callLocal("restore.settings.set" as never, {} as never), /forbidden/);
  assert.equal(readFileSync(configPath, "utf8"), saved);
  writeFileSync(configPath, JSON.stringify({ ...config, token: "repaired" }));
  await assert.rejects(rpc("restore.settings.set", { autoResume: false }));
  assert.equal(read().token, "repaired");
  writeFileSync(configPath, "{");
  await assert.rejects(rpc("restore.settings.set", { autoResume: false }));
  assert.equal(readFileSync(configPath, "utf8"), "{");
});

test("the host paste path vetoes late changes before text and again before Enter without falling back", async t => {
  // In-memory transport only. Even the foreground existence probe is isolated.
  t.mock.method(process, "kill", (_pid: number, signal: number) => { assert.equal(signal, 0); return true; });
  const dir = folder(t);
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "fixture", deviceId: "fixture", name: "fixture" },
    configPath: join(dir, "hostd.json"), restoreStatePath: join(dir, "restore.json"), autoStartUniflo: false, log: () => {},
  });
  const hc = host.hc;
  t.after(() => { host.sessionRestorer.stop(); hc.stop(); });
  const transport = hc["screens"];
  const address = addr(0);
  transport["activeRaw"].set(address, new Set([{ channel: 7, cols: 80, rows: 24, bracketedPaste: false, automaticInput: false }]));
  for (const scenario of ["normal", "late-draft", "late-approval", "late-enter-draft", "late-enter-approval", "replacement", "already-working"]) {
    const f = fixture(t);
    hc.terminals = f.terms;
    const wire: string[] = [];
    let probes = 0;
    let screens = 0;
    hc["oneShot"] = async method => {
      assert.equal(method, "terminal.get");
      if (++probes === 2 && scenario === "replacement") return { result: { ...f.terms.get(address), pid: owner(1) } };
      return { result: f.terms.get(address) };
    };
    transport["send"] = (_channel, _kind, data) => {
      const text = data.toString();
      wire.push(text);
      if (text === "\r" || scenario === "already-working") f.terms.get(address)!.status!.state = "working";
      return true;
    };
    const r = f.restore({
      sendContinuePrompt: host.sessionRestorer["deps"].sendContinuePrompt,
      snapshotTerminalTail: async a => {
        if (f.screens.has(a)) {
          screens++;
          if ((screens === 3 && scenario === "late-approval") || (wire.length && scenario === "late-enter-approval")) return "Permission required\n❯ 1. Yes\n2. No";
          if (screens === 3 && scenario === "late-draft") return "› pending draft";
          if (wire.length && scenario === "late-enter-draft") return `› ${PROMPT}extra draft\n? for shortcuts`;
          if (wire.length) return `› ${PROMPT.slice(0, 64)}\n${PROMPT.slice(64)}\n? for shortcuts`;
        }
        return f.deps.snapshotTerminalTail(a);
      },
    });
    await r.runRecoveryPass();
    assert.deepEqual(wire, scenario === "normal" ? [PROMPT, "\r"] : ["late-draft", "late-approval"].includes(scenario) ? [] : [PROMPT], scenario);
    assert.equal(f.logs.filter(l => l.msg === "auto-continued").length, scenario === "normal" ? 1 : 0);
  }
});

test("an unresolved binding can appear later; a replaced foreground, reset session or early autonomous turn cannot accept a prompt", async t => {
  for (const scenario of ["bind", "replacement", "cleared", "started"]) {
    const f = fixture(t);
    let afterLaunch = 0;
    const r = f.restore({
      continueReadyTimeoutMs: 3000,
      sendToTerminal: async () => { f.start(0).foreground!.argv = [HARNESSES[0]]; },
      collectAgents: () => f.agents().map(a => ({ ...a,
        ...(afterLaunch >= 2 ? { sessionKey: key(0) } : {}),
        ...(scenario === "cleared" && afterLaunch >= 3 ? { sessionClearedAt: NOW } : {}),
      })),
      refreshLiveTerminals: async () => {
        if (!f.screens.size) return;
        const term = f.terms.get(addr(0))!;
        ++afterLaunch;
        if (scenario === "replacement" && afterLaunch === 2) term.foreground!.pid!++;
        if (scenario === "started" && afterLaunch === 2) term.turn = 1;
      },
    });
    await r.runRecoveryPass();
    assert.equal(f.prompts.length, scenario === "bind" ? 1 : 0, scenario);
  }
});

test("a new terminal is bound to the original creation proof even before its first listing", async t => {
  for (const change of ["created", "owner", "launcher", "turn", "none"]) {
    const f = fixture(t);
    f.terms.clear();
    const r = f.restore({
      listAllTerminals: async () => [{ address: addr(0), state: "finished", reason: "stopped_by_restart", exit_code: null }],
      respawnTerminal: async () => {
        const live = f.start(0, "replacement");
        const receipt: HcTerminal = { address: live.address, pid: live.pid, created_ms: live.created_ms, labels: { "pocket.launcher": HARNESSES[0] } };
        live.labels = { ...receipt.labels };
        if (change === "created") live.created_ms!++;
        if (change === "owner") live.pid!++;
        if (change === "launcher") live.labels["pocket.launcher"] = HARNESSES[1];
        if (change === "turn") live.turn = 1;
        return { terminal: live.address, space: "space", tab: "tab", receipt };
      },
    });
    await r.runRecoveryPass();
    assert.equal(f.prompts.length, change === "none" ? 1 : 0, change);
  }
});

test("a stalled screen read consumes only the readiness budget, never sending after a late resolution", async t => {
  const f = fixture(t);
  let release!: (value: string) => void;
  const stuck = new Promise<string>(done => { release = done; });
  const r = f.restore({
    continueReadyTimeoutMs: 35,
    snapshotTerminalTail: async a => f.screens.has(a) ? stuck : f.deps.snapshotTerminalTail(a),
  });
  await r.runRecoveryPass();
  release(screen(0));
  await tick();
  assert.ok(f.logs.some(l => l.msg === "continueWithheld" && l.data?.reason === "timeout"));
  assert.equal(f.prompts.length, 0);
});

test("an intervening structural save preserves a correlated, recent activity edge without reviving another session", async t => {
  const f = fixture(t, 3, 0);
  const workAt = NOW - 120_000;
  f.entries[addr(0)]!.lastWorkingAt = workAt;
  f.entries[addr(1)]!.lastWorkingAt = workAt - 1;
  f.entries[addr(2)]!.lastWorkingAt = workAt;
  f.entries[addr(2)]!.exitedToShellAt = NOW;
  f.save();
  const recent = { [addr(0)]: workAt, [addr(1)]: workAt, [addr(2)]: workAt };
  writeFileSync(`${f.statePath}.running`, JSON.stringify({
    version: 1, updatedAt: NOW - 1, working: {}, recentWorking: { capturedAt: NOW - 1, working: recent },
  }));
  await f.restore({ autoResumeMode: () => "working_only" }).runRecoveryPass();
  assert.deepEqual(f.prompts, [addr(0)]);
});

test("a terminal exit in a recorded tail vetoes both tiers even with stale work status and delayed tool cleanup", async t => {
  const f = fixture(t, 3, 1);
  await f.restore({
    listRecentUnifloSessions: async () => [0, 1].map(i => ({ key: key(i), status: "working", harness: HARNESSES[i]!, updatedAt: NOW })),
    readSessionTailEvents: async session => [
      { kind: "user_message", text: "/exit", ts: NOW },
      session === key(2) ? { kind: "user_message", text: "new task", ts: NOW } : { kind: "tool_result", ts: NOW },
    ],
  }).runRecoveryPass();
  assert.deepEqual(f.launches, [addr(2)]);
  assert.deepEqual(f.prompts, [addr(2)]);
});

test("a receipt survives a newly resolved session ID and the primary file becoming unreadable", async t => {
  const f = fixture(t);
  delete f.entries[addr(0)]!.sessionId;
  f.save();
  const r = f.restore();
  await r.runRecoveryPass();
  assert.equal(f.prompts.length, 1);
  r.observe(f.terms, f.agents());
  r.flushSave(true);
  writeFileSync(f.statePath, "{");
  const recovered = f.restore().getEntriesSnapshot()[addr(0)];
  assert.equal(recovered?.lastContinueKey, `${BOOT}:${owner(0)}:${id(0)}`);
});

test("the host distinguishes dim editor hints from identical drafts and multiline text resembling a footer", async t => {
  const dir = folder(t);
  const host = new Host({
    config: { server: "http://127.0.0.1:9", token: "fixture", deviceId: "fixture", name: "fixture" },
    configPath: join(dir, "hostd.json"), restoreStatePath: join(dir, "restore.json"), autoStartUniflo: false, log: () => {},
  });
  t.after(() => { host.sessionRestorer.stop(); host.hc.stop(); });
  const hint = `Ask ${HARNESSES[0]} to do anything`;
  const cases: [string, boolean][] = [
    [`\x1b[0;2;48;2;241;241;241m${hint}\x1b[0m`, true],
    [hint, false], [`\x1b[0;48;2;241;241;241m${hint}\x1b[0m`, false],
    [`\x1b[0;38;5;2m${hint}\x1b[0m`, false], ["\nPress ? for shortcuts tomorrow", false],
    ["\nmy draft · part two", false], ["\n? for shortcuts", false],
  ];
  const outcomes: boolean[] = [];
  for (const [input] of cases) {
    const f = fixture(t);
    const ansi = `› ${input}\n\n← for agents · ? for shortcuts`;
    const text = ansi.replace(/\x1b\[[\d;]*m/g, "");
    host.hc.snapshotText = async () => text;
    host.hc.snapshotWithMeta = async () => ({ text, ansi, cols: 80, rows: 24 });
    await f.restore({
      snapshotTerminalTail: (a, lines) => f.screens.has(a)
        ? host.sessionRestorer["deps"].snapshotTerminalTail(a, lines) : f.deps.snapshotTerminalTail(a, lines),
    }).runRecoveryPass();
    outcomes.push(f.prompts.length === 1);
  }
  assert.deepEqual(outcomes, cases.map(([, accepted]) => accepted));
});

test("an owner posing as a child or a changed child between the launch receipt and first poll cannot be claimed", async t => {
  for (const variant of ["owner", "negative", "changed", "working-at-launch"]) {
    const f = fixture(t);
    f.terms.clear();
    await f.restore({
      continueReadyTimeoutMs: 1000,
      listAllTerminals: async () => [{ address: addr(0), state: "finished", reason: "stopped_by_restart", exit_code: null }],
      respawnTerminal: async () => {
        const live = f.start(0, "replacement");
        const receipt = structuredClone(live);
        if (variant === "working-at-launch") receipt.status!.state = "working";
        else live.foreground!.pid = variant === "owner" ? live.pid : variant === "negative" ? -1 : owner(1);
        return { terminal: live.address, space: "space", tab: "tab", receipt };
      },
    }).runRecoveryPass();
    assert.equal(f.prompts.length, 0, variant);
    assert.equal(f.read().entries.replacement?.lastContinueKey, undefined, variant);
  }
});

test("a boxed input needs an empty editor, and evidence arriving beyond the readiness deadline is never accepted", async t => {
  const outcomes: string[][] = [];
  for (const scenario of ["empty", "draft", "late"]) {
    const f = fixture(t, 2, 2);
    let reads = 0;
    await f.restore({
      continueReadyTimeoutMs: 3000,
      snapshotTerminalTail: async a => {
        if (!f.screens.has(a)) return f.deps.snapshotTerminalTail(a);
        if (a === addr(1)) return `╭──────────────╮\n│ ❯ ${scenario === "draft" ? "my draft" : ""} │\n╰──────────────╯\nπ > ready`;
        if (scenario === "late" && ++reads === 2) f.clock.now += 30_000;
        return screen(0);
      },
    }).runRecoveryPass();
    outcomes.push(f.prompts.sort());
  }
  assert.deepEqual(outcomes.slice(0, 2), [[addr(0), addr(1)], [addr(0)]]);
  assert.ok(!outcomes[2]!.includes(addr(0)));
});
