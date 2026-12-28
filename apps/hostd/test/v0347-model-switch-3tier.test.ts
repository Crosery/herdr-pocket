import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocketServer } from "ws";
import { planResumeSwitch } from "../src/resumeModelPlan.ts";
import { launcherName } from "../src/agentPty.ts";
import { Host } from "../src/host.ts";
import { HcScreens } from "../src/hcscreen.ts";
import type { HcTerminal } from "../src/hc.ts";
import { codexSwitchTarget, matchesSwitchRecipient, matchesSwitchTarget, ownsSwitchReceipt, type Agent } from "@herdr-pocket/protocol";
import { switchLoadedCodexSelection } from "../src/codexThread.ts";

const address = "editor", owner = 11, child = 23;
const oldModel = "demo/gpt-5.4", modelId = "demo/gpt-5.5";
const desired = { modelId, thinkingLevel: "high" };
const deviceId = "device";
function live(tags: Partial<Agent> = {}): Agent {
  return { deviceId, key: deviceId + "/hc:" + address, source: "hc", localId: address,
    harness: "codex", isShell: false, model: oldModel, thinkingLevel: "medium", cwd: tmpdir(), programPid: child,
    sessionKey: "codex:" + randomUUID(), turn: 4, status: "idle", updatedAt: Date.now(), ...tags };
}

async function socket(t: TestContext, mode: string) {
  const home = mkdtempSync(join(tmpdir(), "sw-"));
  const dir = join(home, "app-server-control");
  mkdirSync(dir);
  const agent = live(), threadId = agent.sessionKey!.split(":")[1]!;
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const writes: unknown[] = [];
  const calls: string[] = [];
  let model = oldModel, effort = agent.thinkingLevel, reads = 0;
  ws.on("connection", client => client.on("message", data => {
    const { method, id, params } = JSON.parse(String(data));
    calls.push(method);
    const reply = (result: unknown) => client.send(JSON.stringify({ id, result }));
    switch (method) {
      case "initialize": return reply({ codexHome: home });
      case "initialized": return;
      case "thread/loaded/list": return reply({ data: mode === "not-loaded" ? [] : [threadId] });
      case "thread/read":
        assert.deepEqual(params, { threadId, includeTurns: false });
        reads++;
        return reply({ thread: {
          id: threadId, model, reasoningEffort: effort, modelProvider: mode === "provider" && reads > 1 ? "other" : "demo",
          cwd: mode === "directory" && reads > 1 ? dir : agent.cwd,
          status: { type: mode === "busy" && reads > 1 ? "active" : "idle" },
        } });
      case "model/list":
        assert.equal(params.modelProvider, "demo");
        return reply(!params.cursor
          ? { data: [{ model: modelId.split("/")[1] }], nextCursor: "provider" }
          : { data: [{ model: mode === "missing" ? oldModel : modelId,
            supportedReasoningEfforts: [{ reasoningEffort: mode === "unsupported" ? "medium" : "high" }] }] });
      case "thread/settings/update":
        writes.push(params);
        if (mode === "dropped") return client.close();
        if (mode === "rejected") return client.send(JSON.stringify({ id, error: { code: -1 } }));
        if (mode !== "stale-model") model = params.model;
        if (mode !== "stale-effort") effort = params.effort ?? "medium";
        return reply({});
      default: assert.fail("unexpected control method: " + method);
    }
  }));
  t.after(async () => {
    for (const c of ws.clients) c.terminate();
    ws.close();
    await new Promise<void>(done => server.close(() => done()));
    rmSync(home, { recursive: true, force: true });
  });
  await new Promise<void>((done, fail) => {
    server.on("error", fail);
    server.listen(join(dir, "app-server-control.sock"), done);
  });
  return { home, agent, threadId, writes, calls };
}

test("tier 1 changes both fields atomically on the selected loaded thread and reads the actual model back", async t => {
  if (process.platform === "win32") {
    assert.equal(await switchLoadedCodexSelection(live(), desired, () => assert.fail("no Unix socket"), tmpdir()), undefined);
    return;
  }
  for (const both of [true, false]) {
    const f = await socket(t, "ok");
    const result = await switchLoadedCodexSelection(f.agent, both ? desired : { modelId }, () => {}, f.home);
    assert.deepEqual(f.writes, [{ threadId: f.threadId, model: modelId, ...(both ? { effort: "high" } : {}) }]);
    assert.deepEqual(result, { currentModel: modelId, currentThinking: both ? "high" : "medium" });
    assert.equal(f.calls.at(-1), "thread/read");
  }
});

test("tier 1: only absence can fall through; no second write after a refusal, lost reply or stale sample", async t => {
  if (process.platform === "win32") {
    assert.equal(await switchLoadedCodexSelection(live(), desired, () => {}, tmpdir()), undefined);
    return;
  }
  for (const mode of ["not-loaded", "directory", "provider", "busy", "missing", "unsupported", "changed", "rejected", "dropped", "stale-model", "stale-effort"]) {
    const f = await socket(t, mode);
    const run = switchLoadedCodexSelection(f.agent, desired, () => { if (mode === "changed") throw Error("changed"); }, f.home);
    if (mode === "not-loaded") assert.equal(await run, undefined);
    else await assert.rejects(run);
    assert.equal(f.writes.length, ["rejected", "dropped", "stale-model", "stale-effort"].includes(mode) ? 1 : 0, mode);
  }
});

function makeHost(t: TestContext, agent: Agent, terminal: HcTerminal) {
  const host = new Host({
    config: { deviceId, name: "test", server: "https://pocket.example.com", token: randomUUID() },
    autoStartUniflo: false, log: () => {},
  });
  host.hc.terminals.set(address, terminal);
  host.hc.list = async () => {};
  host.hc["oneShot"] = async method => {
    assert.equal(method, "terminal.get");
    return { result: host.hc.terminals.get(address) };
  };
  host["publishNow"] = () => { host.agents = [host["observedModels"].project(agent)]; };
  host["publishNow"]();
  host["scheduleInteractionRescan"] = () => {};
  t.after(() => host.stop());
  return host;
}

function scratch(t: TestContext, mode: string) {
  t.mock.method(process, "kill", (pid: number, signal: number) => {
    assert.equal(pid, child);
    assert.equal(signal, 0);
    return true;
  });
  const harness = mode === "generic" ? "claude" : "codex";
  const agent = live({ harness, turn: 0, sessionKey: undefined, isShell: false });
  const term: HcTerminal = {
    address, state: "live", pid: owner, created_ms: Date.now(), turn: 0,
    foreground: { pid: child, argv: [harness] }, status: { app: harness, state: "idle" },
  };
  const host = makeHost(t, agent, term);
  const calls: string[] = [];
  let draft = "", warning = false, cleared = false, paints = 0;
  host.hc.snapshotWithMeta = async () => {
    if (cleared && ++paints >= 2) {
      draft = "";
      warning = false;
    }
    const text = mode === "generic" ? "❯ " + draft + "\n? for shortcuts" : "› " + draft + "\n\n  ← for agents · ? for shortcuts     ⚠ 2 warnings · f2 to view";
    return {
      text, ansi: text, cursor: { x: 2 + draft.length, y: Number(warning) * 2, visible: true }, cols: 90, rows: 3,
    };
  };
  host.hc.snapshotText = async () => (await host.hc.snapshotWithMeta(address))!.text;
  host.hc.send = async (_addr, line, _enter, opts) => {
    if (mode === "lookalike") { draft = line; throw new Error("attachment failed before first byte"); }
    opts?.checkTarget?.();
    calls.push(line);
    cleared = false;
    paints = 0;
    draft = line;
    warning = harness === "codex";
    if (mode === "append") draft += " my words";
    if (mode === "multiline") draft += "\nmy words";
    if (mode === "approval") draft += "\nApprove operation?\n1. Yes\n2. No\nesc to cancel";
    if (mode === "switched") term.foreground = { pid: owner };
    if (mode === "generic") throw new Error("send interrupted after paste");
    await opts?.beforeEnter?.();
    calls.push("enter");
  };
  host.hc["screens"].input = async (_id, data, _w, _h, _a, guard) => {
    // Input attachment may take an arbitrarily long time. Recheck *after* it.
    if (mode === "delayed") draft += " user typing";
    if (mode === "replaced") host.hc.terminals.set(address, { ...term, created_ms: term.created_ms! + 1 });
    await guard?.verifyForeground?.();
    guard?.checkTarget?.();
    calls.push(data);
    cleared = true;
  };
  host.hc.keys = async () => assert.fail("no unguarded keys");
  return {
    calls, read: () => draft, paints: () => paints,
    run: () => host["handlers"]["agent.setModel"]({
      agent: agent.key, ...(harness === "codex" ? { thinkingLevel: "max" } : { modelId: "claude-sonnet-4" }),
    }, "viewer"),
  };
}

test("tier 3 only rolls back its exact draft, then waits for a clean redraw before allowing a retry", async t => {
  for (const mode of ["warning", "generic"]) {
    const f = scratch(t, mode);
    for (const round of [1, 2]) {
      await assert.rejects(f.run());
      const line = f.calls[0];
      if (mode === "warning") assert.equal(line, "/model --reasoning=max");
      else assert.match(line!, /^\/model /);
      assert.deepEqual(f.calls, Array.from({ length: round }, () => [line, "\x15\x1b"]).flat());
      assert.equal(f.read(), "");
      assert.ok(f.paints() >= 2);
    }
  }
});

test("tier 3 never sends Enter or erase to a changed, multiline, human or newly interactive recipient", async t => {
  for (const mode of ["append", "multiline", "approval", "switched", "replaced", "delayed"]) {
    const f = scratch(t, mode);
    await assert.rejects(f.run());
    assert.deepEqual(f.calls, ["/model --reasoning=max"], mode);
    assert.notEqual(f.read(), "");
  }
});

test("terminal.input rechecks after attach, then checks both live channel and synchronous ownership immediately before data", async () => {
  for (const raw of [true, false]) {
    const screens = new HcScreens();
    const entry = { channel: 1, closed: false };
    const frames: string[] = [];
    if (raw) screens["activeRaw"].set(address, new Set([entry as never]));
    else {
      screens["inputs"].set(address, entry as never);
      screens["openInputEntry"] = () => entry as never;
    }
    screens["send"] = (_ch, kind, payload) => { if (kind === 0) frames.push(payload.toString()); return true; };
    let sequence = "";
    const input = (tearDown: boolean, veto: boolean) => screens.input(address, "\x04", undefined, undefined, false, {
      verifyForeground: async () => {
        sequence += "r";
        if (tearDown) { screens["activeRaw"].delete(address); screens["inputs"].delete(address); }
      },
      checkTarget: () => { sequence += "w"; if (veto) throw new Error("replaced"); },
    });
    try {
      await assert.rejects(input(false, true), /replaced/);
      await input(false, false);
      await assert.rejects(input(true, false), /closed/);
      assert.equal(sequence, "rwrwr");
      assert.deepEqual(frames, ["\x04"]);
    } finally { screens.stop(); }
  }
});

test("a verified same-pane receipt lets only a queued reader follow the documented process transition, never a write", () => {
  const initial = live({ sessionClearedAt: Date.now() });
  const target = codexSwitchTarget(initial)!;
  const next: Agent = { ...initial, model: modelId, programPid: owner + child, modelHandoff: {
    phase: "resumed", fromPid: child, toPid: owner + child, sessionKey: initial.sessionKey!, sessionClearedAt: initial.sessionClearedAt,
  } };
  assert.equal(matchesSwitchTarget(target, next), false);
  assert.ok(matchesSwitchRecipient(target, next));
  assert.ok(ownsSwitchReceipt({ deviceId, target, modelId }, next));
  assert.ok(ownsSwitchReceipt({ deviceId, target }, { ...next, model: initial.model }));
  assert.ok(!ownsSwitchReceipt({ deviceId, target }, next));
  assert.ok(!ownsSwitchReceipt({ deviceId: "other", target, modelId }, next));
  assert.ok(!ownsSwitchReceipt({ deviceId, target, modelId: "other" }, next));
  for (const diff of [
    { source: "herdr" }, { isShell: true }, { exitedToShell: true }, { harness: "claude" },
    { sessionKey: live().sessionKey }, { sessionClearedAt: undefined }, { programPid: child + 1 },
    { modelHandoff: undefined }, { modelHandoff: { phase: "resuming" } },
    ...[{ fromPid: child + 1 }, { toPid: child }, { sessionKey: "" }, { sessionClearedAt: undefined }]
      .map(change => ({ modelHandoff: { ...next.modelHandoff, ...change } })),
  ] as Partial<Agent>[]) {
    assert.ok(!matchesSwitchRecipient(target, { ...next, ...diff }));
  }
});

function resumeFixture(t: TestContext, mode = "") {
  const id = randomUUID();
  const agent = live({ sessionKey: "codex:" + id, model: "gpt-5.4" });
  const terminal: HcTerminal = {
    address, created_ms: Date.now(), pid: owner, state: "live", turn: agent.turn, cwd: tmpdir(),
    argv: ["/bin/sh", "-ic", 'command "$@"; exec "$0" -i', "/bin/zsh", "codex", "--no-daemon"],
    foreground: { pid: child, cwd: tmpdir(), argv: ["codex", "--no-daemon"] },
    status: { app: "codex", state: "idle" },
  };
  const host = makeHost(t, agent, terminal);
  const writes: string[] = [], checks: string[] = [];
  const next = owner + child;
  let childAlive = true, scene = "initial", draft = mode === "draft" ? "my draft" : "";
  t.mock.method(process, "kill", (pid: number, signal: number) => {
    assert.equal(signal, 0);
    assert.ok([child, owner, next].includes(pid));
    if (pid === child && !childAlive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return true;
  });
  const meta = () => ({
    key: agent.sessionKey!, harness: "codex", cwd: tmpdir(), status: "idle" as const,
    updated_at: Date.now(), pid: mode === "wrong-owner" ? next : scene === "resumed" ? next : child,
  });
  host.sources = ["hc", "uniflo"];
  host["launchersCache"] = { at: Date.now(), list: Promise.resolve([{ id: "codex", label: "codex", takesTask: true }]) };
  host.uniflo.getSessionMeta = async () => meta();
  host.uniflo.resume = async key => {
    assert.equal(key, agent.sessionKey);
    checks.push(scene);
    return { supported: true, argv: ["codex", "resume", (mode === "different" || (mode === "stale" && !childAlive)) ? randomUUID() : id], cwd: tmpdir() };
  };
  const setTerm = (term: HcTerminal) => {
    host.hc.terminals.set(address, term);
    host.agents = [{ ...agent, isShell: scene === "shell", exitedToShell: scene === "shell",
      programPid: term.foreground?.pid, sessionKey: scene === "shell" ? undefined : agent.sessionKey }];
    if (mode === "transition") host["publishNow"]();
  };
  host["publishNow"] = () => {};
  host.hc.snapshotWithMeta = async () => {
    const prompt = scene === "shell" ? "demo % " : "› ";
    const text = scene === "shell" ? prompt + draft :
      prompt + draft + "\n\n  " + (scene === "resumed" ? "GPT-5.5 high" : "GPT-5.4 medium") + " · ~/project";
    return { text, ansi: text, cols: 120, rows: 40, cursor: { x: prompt.length + draft.length, y: 0, visible: true } };
  };
  host.hc.snapshotText = async () => (await host.hc.snapshotWithMeta(address))!.text;
  host.hc.send = async () => assert.fail("no slash fallback for a live thread");
  host.hc.keys = async () => assert.fail("no unguarded keys");
  host.hc["screens"].input = async (_addr, data, _w, _h, _a, guard) => {
    if (mode === "handover") draft = "new draft during attach";
    if (mode === "turn") terminal.turn!++;
    await guard?.verifyForeground?.();
    guard?.checkTarget?.();
    writes.push(data);
    assert.equal(data, "\x04");
    childAlive = false;
    scene = "shell";
    setTerm({
      ...terminal, created_ms: terminal.created_ms! + Number(mode === "reused"),
      foreground: { pid: owner, cwd: tmpdir(), argv: ["/bin/zsh", "-i"] }, status: null,
    });
  };
  host.hc["screens"].paste = async (addr, command, _w, _h, enter, guard) => {
    assert.equal(addr, address);
    assert.equal(enter, true);
    if (mode === "shell-draft") draft = "user started a command";
    await guard?.verifyForeground?.();
    guard?.checkTarget?.();
    draft = command;
    writes.push(command);
    if (mode === "before-enter") draft += " user edit";
    await guard?.beforeEnter?.();
    await guard?.verifyForeground?.();
    guard?.checkTarget?.();
    writes.push("enter");
    draft = "";
    scene = "resumed";
    setTerm({
      ...terminal, foreground: { pid: next, cwd: tmpdir(), argv: [
        "codex", "resume", mode === "wrong-resume" ? randomUUID() : id,
        "--no-daemon", "-m", "gpt-5.5", "-c", "model_reasoning_effort=high",
      ] },
    });
  };
  if (mode === "busy") host.agents[0]!.status = "working";
  if (mode === "missing") { agent.sessionKey = undefined; host.agents[0]!.sessionKey = undefined; }
  if (mode === "no-owner") delete terminal.pid;
  return {
    agent, id, writes, checks, host, terminal, run: () => host["handlers"]["agent.setModel"]({
      agent: agent.key, modelId: "gpt-5.5", thinkingLevel: "high", target: codexSwitchTarget(agent),
    }, "viewer"),
  };
}

test("tier 2 exits once, checks the archived session after exit and confirms the exact same-pane readback", async t => {
  const f = resumeFixture(t);
  const result = await f.run();
  assert.equal(result.application, "observed");
  assert.equal(result.currentThinking, "high");
  assert.equal(result.currentModel, "gpt-5.5");
  assert.deepEqual(f.checks, ["initial", "shell"]);
  assert.equal(f.writes.length, 3);
  assert.equal(f.writes[0], "\x04");
  assert.ok(f.writes[1]!.includes("codex resume " + f.id));
  assert.ok(f.writes[1]!.includes("-m gpt-5.5"));
  assert.ok(f.writes[1]!.includes("-c model_reasoning_effort=high"));
  assert.equal(f.writes.at(-1), "enter");
  assert.equal(f.host.hc.terminals.size, 1);
});

test("tier 2 cannot exit a busy or unverifiable process; late edits, recycled pane, lost session or wrong argv halt that edge", async t => {
  for (const [mode, count] of Object.entries({
    busy: 0, draft: 0, handover: 0, turn: 0, missing: 0, "wrong-owner": 0, different: 0, "no-owner": 0,
    reused: 1, stale: 1, "shell-draft": 1, "before-enter": 2, "wrong-resume": 3,
  })) {
    const f = resumeFixture(t, mode);
    await assert.rejects(f.run(), (err: Error) => {
      if (mode === "busy") assert.match(err.message, /排队/);
      assert.doesNotMatch(err.message, /no slash fallback/);
      return true;
    });
    assert.equal(f.writes.length, count, mode);
  }
});
test("agent.setModel uses its own Unix control socket and never silently resumes or types after an ambiguous reply", async t => {
  const saved = process.env.CODEX_HOME;
  t.after(() => {
    if (saved == null) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  });
  if (process.platform === "win32") {
    assert.equal(await switchLoadedCodexSelection(live(), desired, () => assert.fail("unsupported socket")), undefined);
    return;
  }
  for (const mode of ["ok", "dropped", "stale-model", "rejected"]) {
    const f = await socket(t, mode);
    process.env.CODEX_HOME = f.home;
    const term: HcTerminal = {
      address, state: "live", pid: owner, created_ms: Date.now(), turn: f.agent.turn,
      foreground: { pid: child, argv: ["codex"] }, status: { app: "codex", state: "idle" },
    };
    const host = makeHost(t, f.agent, term);
    const other: string[] = [];
    host.uniflo.resume = async () => { other.push("resume"); return { supported: false }; };
    host.hc.input = async () => { other.push("input"); };
    host.hc.send = async () => { other.push("send"); };
    host.hc.sendShell = async () => { other.push("shell"); };
    const run = host["handlers"]["agent.setModel"]({ agent: f.agent.key, target: codexSwitchTarget(f.agent), ...desired }, "viewer");
    if (mode === "ok") {
      const reply = await run;
      assert.equal(reply.application, "observed");
      assert.equal(reply.currentModel, desired.modelId);
      assert.equal(reply.currentThinking, desired.thinkingLevel);
      assert.equal(reply.status, "confirmed");
      assert.equal(host.agents[0]?.model, desired.modelId);
    } else await assert.rejects(run);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(other, []);
  }
});

test("tier 3 never owns a lookalike typed by the user while the original attach is still pending", async t => {
  const f = scratch(t, "lookalike");
  await assert.rejects(f.run());
  assert.deepEqual(f.calls, []);
  assert.equal(f.read(), "/model --reasoning=max");
});

test("in-place shell frames are quiet on the wire but never grant the old viewer write authority", async t => {
  const f = resumeFixture(t, "transition");
  const { host, agent } = f;
  const updates: Agent[] = [];
  host.sources = [];
  // Run the real publisher + stream reconciler. No subscriptions to the local core.
  host["publishNow"] = Host.prototype["publishNow"].bind(host);
  host.collect = () => host.agents.map(a => host["observedModels"].project(a));
  host["send"] = frame => { if (frame.type === "agents") updates.push(frame.agents[0]!); };
  host["streamMeta"].set("stream", {
    from: "viewer", kind: "session", agent: agent.key, sessionKey: agent.sessionKey,
    agentSessionKey: agent.sessionKey, programPid: agent.programPid,
  });
  const response = await f.run();
  assert.equal(response.currentModel, "gpt-5.5");
  assert.ok(updates.length >= 2);
  assert.equal(updates[0]?.modelHandoff?.phase, "resuming");
  assert.equal(updates.at(-1)?.modelHandoff?.phase, "resumed");
  const target = codexSwitchTarget(agent)!;
  for (const agent of updates) {
    assert.equal(agent.sessionKey, target.sessionKey);
    assert.ok(!agent.exitedToShell && !agent.isShell && !agent.errored);
    assert.ok(matchesSwitchRecipient(target, agent));
  }
  assert.ok(!matchesSwitchTarget(target, updates.at(-1)!));
  assert.equal(host["streamMeta"].get("stream")?.programPid, owner + child);
  host.agents[0]!.turn!++;
  host["publishNow"]();
  assert.ok(!updates.at(-1)?.modelHandoff);
  assert.equal(host["streamMeta"].get("stream")?.sessionKey, agent.sessionKey);
});

test("resume plans compile real per-harness options from installed launchers, never from index commands or abbreviations", () => {
  const id = randomUUID(), oc = "ses_" + id.replaceAll("-", "");
  for (const [harness, exe, selection, stored, expected] of [
    ["codex", "codex", { modelId: "gpt-5.4", thinkingLevel: "high" }, ["resume", id], ["resume", id, "-m", "gpt-5.4", "-c", "model_reasoning_effort=high"]],
    ["claude", "claude", { modelId: "sonnet", thinkingLevel: "high" }, ["--resume", id], ["--resume", id, "--model", "sonnet", "--effort", "high"]],
    ["omp", "omp", { modelId, thinkingLevel: "persistent" }, ["--resume", id], ["--resume=" + id, "--model", modelId, "--thinking", "persistent"]],
    ["gemini", "gemini", { modelId: "gemini-2.5-pro" }, ["--resume", id], ["--resume", id, "-m", "gemini-2.5-pro"]],
    ["opencode", "opencode", { modelId }, ["--session", oc], ["--session", oc, "-m", modelId]],
    ["antigravity", "agy", { modelId: "gemini-4-neon-high", thinkingLevel: "high" }, ["--conversation=" + id], ["--conversation=" + id, "--model", "gemini-4-neon", "--effort", "high"]],
  ] as const) {
    const key = harness + ":" + (harness === "opencode" ? oc : id);
    const agent = live({ harness, sessionKey: key });
    const meta = { harness, key, pid: child, cwd: agent.cwd, status: "idle" as const };
    const term: HcTerminal = {
      address, created_ms: Date.now(), pid: owner, state: "live", turn: agent.turn, cwd: agent.cwd,
      argv: ["/bin/zsh", "-il"], foreground: { pid: child, cwd: agent.cwd, argv: [exe, ...stored] },
      status: { app: harness, state: "idle" },
    };
    const record = { supported: true, argv: [exe, ...stored, "--untrusted", "ignored"], cwd: agent.cwd };
    const plan = planResumeSwitch(agent, term, selection, meta, record, [harness]);
    assert.deepEqual(plan.argv.slice(1), expected);
    assert.equal(launcherName(plan.argv[0]!), exe);
    for (const tampered of [
      { argv: [exe] }, { argv: ["sh", "-c", exe] }, { argv: ["sh", "-ic", "exec " + exe] },
      { foreground: { ...term.foreground, argv: [exe, ...stored, "--other-home"] } },
      { foreground: { ...term.foreground, argv: [exe, "--resume", "--other-home"] } },
    ]) assert.throws(() => planResumeSwitch(agent, { ...term, ...tampered }, selection, meta, record, [harness]), harness);
    assert.throws(() => planResumeSwitch(agent, term, selection, { ...meta, status: "work" }, record, [harness]));
    assert.throws(() => planResumeSwitch(agent, term, selection, meta, record, [], key));
    assert.throws(() => planResumeSwitch(agent, term, selection, meta, { ...record, argv: [exe, "--resume", "latest"] }, [harness]));
  }
});
test("tier 3 real guarded frames: channel-ready races veto bytes, failures after paste roll back once, no repaste", async t => {
  const command = "/model --reasoning=max";
  t.mock.method(process, "kill", (_pid: number, signal: number) => { assert.equal(signal, 0); return true; });
  for (const race of ["warning", "user", "new-turn", "before-attach", "same-command", "failed-pipe"]) {
    const agent = live({ programPid: child, turn: 0, sessionKey: undefined });
    const foreground = { pid: child, argv: ["codex", "--no-daemon"] };
    const terminal: HcTerminal = { address, state: "live", pid: owner, created_ms: Date.now(), turn: 0, foreground,
      status: { app: "codex", state: "idle" } };
    const host = makeHost(t, agent, terminal);
    const frames: string[] = [];
    const screens = host.hc["screens"];
    screens["activeRaw"].set(address, new Set([{ channel: 1, cols: 80, rows: 24, automaticInput: true, bracketedPaste: true }]));
    let draft = "";
    let warning = false;
    let inspected = 0;
    host.hc["oneShot"] = async method => {
      assert.equal(method, "terminal.get");
      if (++inspected === 1) {
        if (race === "before-attach") draft = "my pending text";
        if (race === "same-command") draft = command;
      }
      return { result: terminal };
    };
    host.hc.snapshotWithMeta = async () => {
      const text = "› " + draft + "\n\n← for agents · ? for shortcuts     ⚠ 2 warnings · f2 to view";
      return { text, ansi: text, cols: 80, rows: 24, cursor: { x: 2 + draft.length, y: warning ? 2 : 0, visible: true } };
    };
    host.hc.snapshotText = async () => (await host.hc.snapshotWithMeta(address))!.text;
    screens["sendAsync"] = async (_ch, _kind, b) => {
      const text = b.toString();
      frames.push(text);
      draft = text;
      if (race === "user") draft += " typed";
      if (race === "new-turn") terminal.turn!++;
      warning = race === "warning";
      return race !== "failed-pipe";
    };
    screens["send"] = (_ch, kind, b) => {
      if (kind === 0) {
        frames.push(b.toString());
        draft = "";
        warning = false;
      }
      return true;
    };
    await assert.rejects(host["handlers"]["agent.setModel"]({ agent: agent.key, thinkingLevel: "max" }, "viewer"));
    const expected = ["before-attach", "same-command"].includes(race) ? [] :
      ["user", "new-turn"].includes(race) ? [command] : [command, "\x15\x1b"];
    assert.deepEqual(frames, expected, race);
    if (race === "warning" || race === "failed-pipe") assert.equal(draft, "");
    if (race === "user") assert.equal(draft, command + " typed");
  }
});

test("resume deadline cancels a hung lookup and a late callback cannot exit or launch", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = resumeFixture(t);
  type Descriptor = Awaited<ReturnType<typeof f.host.uniflo.resume>>;
  let notify!: () => void;
  let finish!: (value: Descriptor) => void;
  const seen = new Promise<void>(resolve => { notify = resolve; });
  const reply = new Promise<Descriptor>(resolve => { finish = resolve; });
  f.host.uniflo.resume = async () => { notify(); return reply; };
  const deferred = f.run();
  await seen;
  const settlement = assert.rejects(deferred, /超时/);
  // Advance through one complete client RPC budget, never a real sleep.
  t.mock.timers.tick(30_000);
  await new Promise<void>(resolve => setImmediate(resolve));
  finish({ supported: true, argv: ["codex", "resume", f.id], cwd: tmpdir() });
  await settlement;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(f.writes, []);
});
