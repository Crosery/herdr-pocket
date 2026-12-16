import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Agent, AgentStatus, SessionInfo } from "@herdr-pocket/protocol";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import { AgentSessionRestorer, type PersistedAgentEntry, type SessionRestorerDeps } from "../src/sessionRestore.ts";

const now = Date.UTC(2026, 0, 3);
function fixture(t: TestContext, count = 1) {
  const root = mkdtempSync(join(tmpdir(), "recovery-count-"));
  const statePath = join(root, "restore.json");
  const entries: Record<string, PersistedAgentEntry> = {};
  const terms = new Map<string, HcTerminal>();
  const history: SessionInfo[] = [];
  const agents: Agent[] = [];
  const finished: HcTerminal[] = [];
  const instances: AgentSessionRestorer[] = [];
  t.after(() => { for (const instance of instances) instance.stop(); rmSync(root, { recursive: true, force: true }); });
  const add = (i: number, status: AgentStatus, sessionId = `session-${i}`) => {
    const address = `t${i}`, sessionKey = `omp:${sessionId}`;
    entries[address] = { address, shellPid: i + 1, lastSeenAt: now, lastStatus: status, harness: "omp", cwd: root,
      sessionId, sessionKey, keep: true, cachedResumeArgv: ["omp", "--resume", sessionId] };
    terms.set(address, { address, pid: 1000 + i, argv: ["zsh"], state: "live", keep: true, cwd: root });
    history.push({ key: sessionKey, harness: "omp", status: "idle", updatedAt: now });
  };
  for (let i = 0; i < count; i++) add(i, "working");
  const save = () => writeFileSync(statePath, JSON.stringify({ version: 1, bootBucket: 1, bootId: "prior", updatedAt: now, entries }));
  const restart = (extra: Partial<SessionRestorerDeps> = {}) => {
    const r = new AgentSessionRestorer({
      statePath, bootBucket: () => 100, bootId: () => "fresh", now: () => now, staggerMs: 0,
      getTerminals: () => terms, collectAgents: () => [...agents, ...Array.from(terms.values(), (term) => HcAdapter.toAgent(term, "fixture"))],
      listAllTerminals: async () => [...terms.values(), ...finished], refreshLiveTerminals: async () => {}, setKeep: async () => {},
      installedLaunchers: async () => ["omp"], snapshotTerminalTail: async () => "local % ",
      sendToTerminal: async () => assert.fail("unexpected command"), respawnTerminal: async () => { throw Error("unexpected spawn"); },
      unifloReady: () => true, listRecentUnifloSessions: async () => history, unifloResume: async () => null, log() {}, ...extra,
    });
    instances.push(r);
    return r;
  };
  save();
  return { root, statePath, add, entries, agents, history, terms, finished, save, restart };
}

test("count unique interrupted work before pagination, excluding live, exited, sleeping, grace-only and historical sessions", async (t) => {
  const f = fixture(t, 3);
  f.add(3, "working", "session-0");
  for (const [i, s] of (["idle", "done", "blocked", "unknown"] as const).entries()) f.add(4 + i, s);
  f.entries.t4!.lastWorkingAt = now - 1;
  f.entries.t1!.exitedToShellAt = now;
  f.terms.delete("t2");
  f.finished.push({ address: "t2", state: "finished", reason: "stopped_by_restart", exit_code: null, finished_ms: now });
  f.add(8, "working");
  f.agents.push({ key: "fixture/hc:other", source: "hc", deviceId: "fixture", localId: "other", sessionKey: "omp:session-8",
    harness: "omp", isShell: false, status: "idle", updatedAt: now });
  f.add(9, "working");
  f.entries.t9!.lastSeenAt -= 7 * 24 * 3600_000;
  f.history.push({ key: "omp:history", harness: "omp", updatedAt: now, status: "idle" });
  f.save();
  const r = f.restart();
  const listed = await r.listRestorable({ includeLive: true, limit: 100 });
  assert.equal(listed.trackedLostCount, 8);
  assert.equal(listed.interruptedWorkingCount, 2);
  assert.ok(listed.items.some((i) => i.source === "live"));
  assert.ok(listed.items.some((i) => i.source === "uniflo_recent"));
  const tiny = await r.listRestorable({ limit: 1 });
  assert.equal(tiny.items.length, 1);
  assert.equal(tiny.interruptedWorkingCount, 2);
  assert.equal((await r.listRestorable({ query: "session-4" })).interruptedWorkingCount, 0);
});

test("a launch acknowledgement clears the counter before the next terminal poll, but a failed launch remains actionable", async (t) => {
  const f = fixture(t, 2);
  const r = f.restart({ sendToTerminal: async (addr) => { if (addr === "t1") throw Error("fixture failure"); } });
  assert.equal((await r.runRecoveryPass()).resumedInPlace, 1);
  assert.equal((await r.listRestorable()).interruptedWorkingCount, 1);
  r.stop();
  assert.equal((await f.restart().listRestorable()).interruptedWorkingCount, 1);
});

test("batch and all persist through rescans and primary loss without clearing live work or unrelated history", async (t) => {
  const f = fixture(t, 128);
  f.add(128, "idle");
  f.add(129, "working");
  f.terms.set("t129", { address: "t129", pid: 9000, status: { app: "omp", state: "working" }, argv: ["omp"] });
  f.history.push({ key: "omp:archived", harness: "omp", updatedAt: now, status: "idle" },
    { key: "omp:unrelated", harness: "omp", updatedAt: now, status: "idle" });
  f.save();
  const r = f.restart();
  const ids = Array.from({ length: 64 }, (_, i) => `term:t${i}`);
  ids.push("term:t0", "term:t129", "uniflo:omp:archived", "term:__proto__");
  assert.equal(r.dismissSession({ ids }), 65);
  assert.equal(r.dismissSession({ ids }), 0);
  assert.equal((await r.listRestorable({ limit: 1 })).interruptedWorkingCount, 64);
  r.stop();
  const after = f.restart();
  const listed = await after.listRestorable({ limit: 100 });
  assert.equal(listed.interruptedWorkingCount, 64);
  assert.deepEqual(listed.items.filter((i) => i.source === "uniflo_recent").map((i) => i.sessionKey), ["omp:unrelated"]);
  assert.equal(after.dismissSession({ all: true }), 65);
  assert.equal(after.dismissSession({ all: true }), 0);
  after.stop();
  writeFileSync(f.statePath, "{");
  const cold = f.restart();
  const final = await cold.listRestorable();
  assert.equal(final.interruptedWorkingCount, 0);
  assert.equal(final.trackedLostCount, 0);
  assert.deepEqual(final.items.map((i) => i.id), ["uniflo:omp:unrelated"]);
  assert.deepEqual(Object.keys(cold.getEntriesSnapshot()), ["t129"]);
});

test("an in-flight history read cannot resurrect a concurrent dismissal, and new activity can legitimately fail again", async (t) => {
  const f = fixture(t);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const r = f.restart({ listRecentUnifloSessions: async () => { entered(); await pending; return f.history; } });
  const listing = r.listRestorable();
  await started;
  assert.equal(r.dismissSession({ id: "term:t0" }), 1);
  release();
  const late = await listing;
  assert.deepEqual(late.items, []);
  assert.equal(late.trackedLostCount, 0);
  assert.equal(late.interruptedWorkingCount, 0);
  const live = { address: "t0", pid: 2000, keep: true, state: "live", status: { app: "omp", state: "working" }, argv: ["omp"] };
  f.terms.set("t0", live);
  r.observe(f.terms, [{ ...HcAdapter.toAgent(live, "fixture"), harness: "omp", sessionKey: "omp:session-0", status: "working", isShell: false }]);
  f.terms.clear();
  f.finished.push({ address: "t0", state: "finished", reason: "stopped_by_restart", exit_code: null, finished_ms: now });
  assert.equal((await r.listRestorable()).interruptedWorkingCount, 1);
});

test("dismiss RPC validates the entire batch, coalesces duplicate requests and never acknowledges a failed save", async (t) => {
  const f = fixture(t, 3);
  const host = new Host({ config: { deviceId: "test", name: "fixture", server: "http://127.0.0.1", token: "fixture" },
    restoreStatePath: join(f.root, "unavailable"), autoStartUniflo: false, log() {} });
  t.after(() => host.stop());
  assert.equal((await host.callLocal("restore.list", {})).interruptedWorkingCount, 0);
  host.sources = ["hc"];
  host.sessionRestorer = f.restart();
  await assert.rejects(host.callLocal("restore.dismiss", { ids: ["term:t0", null] as unknown as string[] }));
  const jobs = await Promise.all(Array.from({ length: 256 }, () => host.callLocal("restore.dismiss", { ids: ["term:t0", "term:t1"] })));
  assert.equal(jobs.reduce((n, j) => n + j.dismissed, 0), 2);
  assert.equal((await host.callLocal("restore.list", {})).interruptedWorkingCount, 1);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.statePath, "utf8")).entries), ["t2"]);
  renameSync(f.statePath, f.statePath + ".saved");
  mkdirSync(f.statePath);
  try {
    await assert.rejects(host.callLocal("restore.dismiss", { all: true }));
    assert.ok(host.sessionRestorer.getEntriesSnapshot().t2);
  } finally {
    rmSync(f.statePath, { recursive: true, force: true });
    renameSync(f.statePath + ".saved", f.statePath);
  }
});

test("a partial dismissal survives a second daemon start without losing the remaining reboot evidence", async (t) => {
  const f = fixture(t, 3);
  f.terms.clear();
  const r = f.restart();
  assert.equal((await r.listRestorable()).interruptedWorkingCount, 3);
  assert.equal(r.dismissSession({ ids: ["term:t1"] }), 1);
  r.stop();
  const remaining = await f.restart().listRestorable();
  assert.equal(remaining.interruptedWorkingCount, 2);
  assert.deepEqual(remaining.items.map((i) => i.id).sort(), ["term:t0", "term:t2"]);
});
