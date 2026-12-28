import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { assertHcTargetAcceptsInput } from "../src/hcTargetGuard.ts";
import { Host } from "../src/host.ts";
import { shouldVerifyPasteSubmit } from "../src/pasteEnterGuard.ts";
import { continueAfterLaunch, wakeEditorReady } from "../src/restartContinue.ts";
import { AgentSessionRestorer, type SessionRestorerDeps } from "../src/sessionRestore.ts";

const address = "restored", harness = "codex", child = 23;
const hint = "\x1b[0;2mAsk Codex to do anything\x1b[0m";
const shortcuts = "← for agents · ? for shortcuts";
const footer = "GPT-6.3 Astra persistent · ~/project";
function isolatedHost(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "auto-continue-"));
  const host = new Host({
    config: { server: "https://pocket.example.com", deviceId: "device", name: "device", token: "sample" },
    configPath: join(dir, "host.json"), restoreStatePath: join(dir, "restore.json"), autoStartUniflo: false, log() {},
  });
  t.after(() => { host.sessionRestorer.stop(); host.hc.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { host, dir };
}

test("error-only blocked is recoverable, but interaction, overlay and ownership still veto", () => {
  const live = { source: "hc", status: "blocked", errored: true, programPid: child } as const;
  const terminal = { foreground: { pid: child, argv: [harness] } };
  assert.doesNotThrow(() => assertHcTargetAcceptsInput(live, terminal));
  assert.throws(() => assertHcTargetAcceptsInput({ ...live, errored: false }, terminal), /blocked/);
  assert.throws(() => assertHcTargetAcceptsInput({ ...live, interaction: { kind: "question", source: "terminal" } }, terminal), /blocked/);
  assert.throws(() => assertHcTargetAcceptsInput({ ...live, subscreen: "viewer" }, terminal), /blocked/);
  assert.throws(() => assertHcTargetAcceptsInput({ ...live, statusKind: "permission" }, terminal), /blocked/);
  assert.throws(() => assertHcTargetAcceptsInput({ ...live, status: "unknown" }, terminal), /unknown/);
  assert.throws(() => assertHcTargetAcceptsInput(live, { foreground: { ...terminal.foreground, pid: child + 1 } }), /changed/);
});

test("compact status is chrome only at a verified footer; generic wakes never trust a collapsed length", () => {
  for (const line of [footer, "gpt-5.4 high · ~/code", "gpt-5.4 high ·\n~/code", "gpt-5.4 high\n· ~/code", "gpt-5.4 high · C:\\workspace"]) {
    assert.ok(wakeEditorReady("› " + hint + "\n\n" + line, harness), line);
  }
  for (const draft of ["my draft · part two", "my draft · ~/code", "gpt-5.4 high · my draft", "a · b · c", "? for shortcuts", "[Pasted Content 232 chars]"]) {
    assert.equal(wakeEditorReady("›\n" + draft + "\n\n" + shortcuts, harness), false, draft);
  }
  const message = "An unrelated user draft";
  assert.equal(wakeEditorReady("› [Pasted Content " + message.length + " chars]\n" + shortcuts, harness, message), false);
  assert.equal(shouldVerifyPasteSubmit({ enter: true, text: message, status: "idle", hasVerifyForeground: true, isShell: false }), false);
});

// Exercise the real Host → hc → paste transport, never a real process or terminal.
function transport(t: TestContext) {
  const { host, dir } = isolatedHost(t);
  t.mock.method(process, "kill", (pid: number, signal: number) => {
    assert.equal(pid, child);
    assert.equal(signal, 0);
    return true;
  });
  const hc = host.hc, channel = hc["screens"];
  channel["activeRaw"].set(address, new Set([{ channel: 7, cols: 40, rows: 24, bracketedPaste: false, automaticInput: false }]));
  return async (scenario: string) => {
    const term: HcTerminal = {
      address, state: "live", keep: true, pid: child - 1, created_ms: 1, turn: 0, argv: ["sh"], cwd: dir,
      foreground: { pid: child, argv: [harness, "resume", randomUUID()] }, status: { app: harness, state: "idle" },
    };
    hc.terminals = new Map([[address, term]]);
    const log: string[] = [];
    let text = "", enters = 0, writes = 0, claims = 0, clock = 0, retryReads = 0;
    const stop = new AbortController();
    const screen = () => {
      let draft = hint;
      if (scenario === "existing") draft = "[Pasted Content 232 chars]";
      if (text) {
        draft = "[Pasted Content " + text.length + " chars]";
        if (scenario === "wrap") draft = draft.replace("Content", "Cont\n ent").replace("chars", "ch\n ars");
        if (scenario === "wrong") draft = "[Pasted Content " + (text.length - 1) + " chars]";
        if (scenario === "mixed") draft += " with changes";
        if (scenario === "literal") draft = text;
      }
      if (enters) {
        retryReads++;
        if (scenario === "late-approval") return "Permission required\n❯ 1. Approve\n  2. Reject";
        if (scenario === "late-draft" || (scenario === "last-moment" && retryReads > 1)) draft = "my own draft";
        if (scenario === "empty") draft = hint;
        if (scenario === "replace") term.foreground!.pid = child + 1;
        if (scenario === "abort") stop.abort();
      }
      return "Conversation interrupted\n› " + draft + "\n\n" + (scenario === "wrap" ? footer : shortcuts);
    };
    hc["oneShot"] = async method => {
      assert.equal(method, "terminal.get");
      if (enters && scenario === "remote-approval") return { result: { ...term, status: { app: harness, state: "attention" } } };
      if (enters && scenario === "remote-done") return { result: { ...term, turn: 1 } };
      if (enters && scenario === "replaced-owner") return { result: { ...term, created_ms: term.created_ms! + 1 } };
      return { result: term };
    };
    channel["send"] = (_ch, _kind, buf) => {
      if (buf.toString() === "\r") {
        enters++;
        if ((enters > 1 && scenario !== "stuck") || scenario === "ok" || scenario === "wrap") {
          text = "";
          term.status!.state = "working";
        }
      } else { writes++; text = buf.toString(); }
      return true;
    };
    const deps: SessionRestorerDeps = {
      ...host.sessionRestorer["deps"], getTerminals: () => hc.terminals, refreshLiveTerminals: async () => {},
      snapshotTerminalTail: async () => screen(), collectAgents: () => [HcAdapter.toAgent(term, "device")],
      sleep: async ms => { clock += ms; await tick(); }, now: () => clock, log: (_, msg) => log.push(msg),
    };
    await continueAfterLaunch(deps, {
      address, harness, initial: { ...term }, turn: 0, active: () => true, matchesSession: () => true,
      pendingInput: () => false, claim: () => { claims++; return undefined; },
    }, stop.signal);
    return { writes, enters, claims, confirmed: log.includes("auto-continued") };
  };
}

test("an interrupted boot submits only the freshly claimed echo, including split placeholders", async t => {
  const simulate = transport(t);
  for (const scenario of ["ok", "wrap"]) {
    assert.deepEqual(await simulate(scenario), { writes: 1, enters: 1, claims: 1, confirmed: true }, scenario);
  }
  assert.deepEqual(await simulate("existing"), { writes: 0, enters: 0, claims: 0, confirmed: false });
  for (const scenario of ["wrong", "mixed"]) {
    assert.deepEqual(await simulate(scenario), { writes: 1, enters: 0, claims: 1, confirmed: false }, scenario);
  }
});

test("swallowed Enter retries on fresh evidence only, never repeats paste or takes over someone else's prompt", async t => {
  const simulate = transport(t);
  for (const scenario of ["swallowed", "literal"]) {
    assert.deepEqual(await simulate(scenario), { writes: 1, enters: 2, claims: 1, confirmed: true }, scenario);
  }
  for (const scenario of ["abort", "late-approval", "late-draft", "empty", "replace", "replaced-owner", "remote-approval", "remote-done", "last-moment"]) {
    assert.deepEqual(await simulate(scenario), { writes: 1, enters: 1, claims: 1, confirmed: false }, scenario);
  }
  assert.deepEqual(await simulate("stuck"), { writes: 1, enters: 3, claims: 1, confirmed: false });
});

test("recovery listing is a read-only local snapshot; a later call can include history", async t => {
  const { host, dir } = isolatedHost(t);
  const statePath = join(dir, "old.json"), sid = randomUUID(), sessionKey = harness + ":" + sid;
  const now = Date.now();
  writeFileSync(statePath, JSON.stringify({ version: 1, bootBucket: 1, bootId: "before", updatedAt: now,
    entries: { [address]: { address, shellPid: child, keep: true, cwd: dir, harness, sessionId: sid,
      sessionKey, lastSeenAt: now, lastStatus: "working" } } }));
  const lookups: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const local = new AgentSessionRestorer({
    ...host.sessionRestorer["deps"], statePath, bootBucket: () => 100, bootId: () => "after", autoResumeEnabled: () => true,
    getTerminals: () => new Map(), collectAgents: () => { lookups.push("collect"); return []; },
    publishedAgents: () => [], unifloReady: () => true,
    installedLaunchers: async () => { lookups.push("installation"); await pending; return [harness]; },
    listAllTerminals: async () => { lookups.push("terminal"); await pending; return []; },
    queryUnifloSessions: async () => {
      lookups.push("history"); await pending;
      return [{ key: harness + ":" + randomUUID(), harness, status: "idle", updatedAt: now }];
    },
  });
  t.after(() => local.stop());
  local["recoveryInFlight"] = true;
  let done = false;
  const listed = local.listRestorable().then(value => { done = true; return value; });
  await tick();
  try {
    assert.deepEqual(lookups, []);
    assert.ok(done, "must not wait for any auxiliary service");
    const result = await listed;
    assert.ok(result.autoResuming);
    assert.equal(result.items[0]?.sessionKey, sessionKey);
    assert.equal(result.interruptedWorkingCount, 1);
    local["recoveryInFlight"] = false;
    const settled = local.listRestorable();
    await tick();
    assert.deepEqual([...lookups].sort(), ["history", "installation", "terminal"]);
    release();
    const fresh = await settled;
    assert.deepEqual(lookups.sort(), ["collect", "history", "installation", "terminal"]);
    assert.equal(fresh.autoResuming, false);
    assert.equal(fresh.items.length, 2);
  } finally { release(); await listed; }
});
