import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { matchesPeerInstance, type Agent, type ConvEvent, type PeerAgentRef } from "@herdr-pocket/protocol";
import { AntigravityWorkerIdentity } from "../src/antigravityWorkerIdentity.ts";
import { HcAdapter } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import { PeerInbox } from "../src/peers.ts";
import { ProcessStarts } from "../src/procstart.ts";
import { SessionRpcReader } from "../src/sessionRpc.ts";
import { sessionOwner } from "../src/sessionReadPolicy.ts";
import {
  NAMED_SESSION_BACKOFF_STEPS_MS,
  NamedSessionBackoff,
  UNBOUND_AGENT_BIND_BACKOFF_STEPS_MS,
  UnboundAgentBindEscalator,
  computeStreamCatchupDelivery,
  isSessionInAgentBirthWindow,
  shouldRunFollowupDarwinFdProbe,
} from "../src/sessionSyncHelpers.ts";
import { SPATIAL_ERROR_CODES, SpatialControlError } from "../src/spatialLayout.ts";
import type { UnifloSession } from "../src/uniflo.ts";
import { resolveUnifloRequestPriority } from "../src/unifloTransport.ts";

function makeEvent(id: string, pos: string, ts: number, text = id): ConvEvent {
  return { id, pos, ts, kind: "assistant_message", session: "antigravity:sess-1", text } as ConvEvent;
}

test("NamedSessionBackoff uses fast exponential ladder capped at 10s and clears immediately on SSE", () => {
  let now = 10_000;
  const backoff = new NamedSessionBackoff(() => now);
  const delays: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    delays.push(backoff.markAttempt("antigravity:new-1"));
    assert.equal(backoff.shouldWait("antigravity:new-1"), true);
    now += delays[i]!;
    assert.equal(backoff.shouldWait("antigravity:new-1"), false);
  }
  assert.deepEqual(delays.slice(0, NAMED_SESSION_BACKOFF_STEPS_MS.length), [...NAMED_SESSION_BACKOFF_STEPS_MS]);
  assert.equal(delays[5], 10_000);
  backoff.markAttempt("antigravity:new-1");
  backoff.clear("antigravity:new-1");
  assert.equal(backoff.shouldWait("antigravity:new-1"), false);
});

test("UnboundAgentBindEscalator probes immediately on SSE triggerNow and stops cleanly once bound", () => {
  let probes = 0;
  let now = 1_000;
  const esc = new UnboundAgentBindEscalator(() => {
    probes += 1;
  }, () => now);
  assert.deepEqual([...UNBOUND_AGENT_BIND_BACKOFF_STEPS_MS], [1_000, 2_000, 4_000, 8_000]);
  esc.sync([{ agentKey: "dev/hc:t1", pid: 4001 }]);
  esc.triggerNow();
  assert.equal(probes, 1);
  // Once bound (no unbound candidates), triggerNow must be a no-op and timers cleared.
  esc.sync([]);
  esc.triggerNow();
  assert.equal(probes, 1);
  esc.dispose();
});

test("shouldRunFollowupDarwinFdProbe never drops newly-appeared PIDs when pending.force is false", () => {
  const prev = [{ pid: 1001, harness: "antigravity" }];
  assert.equal(shouldRunFollowupDarwinFdProbe(prev, prev, false), false);
  assert.equal(shouldRunFollowupDarwinFdProbe(prev, prev, true), true);
  assert.equal(
    shouldRunFollowupDarwinFdProbe(prev, [...prev, { pid: 2002, harness: "antigravity" }], false),
    true,
    "newly spawned PID must trigger follow-up lsof scan even when force=false",
  );
});

test("resolveUnifloRequestPriority honors urgent binding bypass while preserving default background routing", () => {
  assert.equal(resolveUnifloRequestPriority("/v1/sessions?limit=300&q=is:root", "interactive"), "background");
  assert.equal(
    resolveUnifloRequestPriority("/v1/sessions?limit=300&q=is:root", "interactive", { bypassBackgroundLane: true }),
    "interactive",
  );
  assert.equal(
    resolveUnifloRequestPriority("/v1/sessions?limit=300&q=is:root", "background", { bypassBackgroundLane: true }),
    "background",
  );
});

test("ProcessStarts drains pendingLive PIDs after inFlight and backs off instead of permanently blacklisting ps failures", async (t) => {
  let now = 50_000;
  let resolveFirst!: (out: string) => void;
  const calls: number[][] = [];
  let failNext = true;
  const starts = new ProcessStarts(
    () => {},
    (pids) => {
      calls.push(pids);
      if (calls.length === 1) {
        return new Promise<string>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (failNext) {
        failNext = false;
        return Promise.reject(new Error("transient ps timeout"));
      }
      return Promise.resolve(pids.map((p) => `${p} 00:05`).join("\n"));
    },
    "darwin",
    () => now,
  );

  starts.observe(new Set([101]));
  // Arrives while pid 101 is still inFlight -> must be queued in pendingLive, not dropped!
  starts.observe(new Set([101, 202]));
  resolveFirst("101 00:10\n");
  await t.waitFor(() => assert.deepEqual(calls, [[101], [202]]));
  assert.equal(starts.get(202), undefined, "transient ps error leaves pid 202 unknown briefly");

  // During 1s backoff window, does not hammer ps.
  now += 500;
  starts.observe(new Set([101, 202]));
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(calls.length, 2);

  // After 1s backoff expires, retries and learns pid 202 (never permanently blacklisted!).
  now += 600;
  starts.observe(new Set([101, 202]));
  await t.waitFor(() => {
    assert.equal(calls.length, 3);
    assert.ok(typeof starts.get(202) === "number");
  });
});

test("isSessionInAgentBirthWindow binds window idle >180s when no younger unmatched sibling intervened", () => {
  const cwd = "/workspace/demo";
  const a1: Agent = { key: "d/hc:t1", deviceId: "d", source: "hc", localId: "t1", harness: "codex", cwd, status: "idle", isShell: false, updatedAt: 0 };
  const a2: Agent = { key: "d/hc:t2", deviceId: "d", source: "hc", localId: "t2", harness: "codex", cwd, status: "idle", isShell: false, updatedAt: 0 };
  const born1 = 1_000_000;
  const sessDelayed: UnifloSession = { key: "codex:delayed", harness: "codex", cwd, status: "work", started_at: born1 + 400_000, updated_at: born1 + 405_000 };
  const sessOlder: UnifloSession = { key: "codex:older", harness: "codex", cwd, status: "work", started_at: born1 - 60_000, updated_at: born1 + 405_000 };

  // Sole unmatched window idle 400s -> binds its post-birth session, never an older pre-existing session.
  assert.equal(isSessionInAgentBirthWindow(a1, sessDelayed, born1, 2_000, [a1], () => born1), true);
  assert.equal(isSessionInAgentBirthWindow(a1, sessOlder, born1, 2_000, [a1], () => born1), false);

  // Younger unmatched sibling born between born1 and sessDelayed.started_at -> refuses to guess onto a1!
  const bornMap = new Map([[a1.key, born1], [a2.key, born1 + 300_000]]);
  assert.equal(
    isSessionInAgentBirthWindow(a1, sessDelayed, born1, 2_000, [a1, a2], (a) => bornMap.get(a.key)),
    false,
  );
});

test("SessionRpcReader coalesces concurrent head reads with identical limits onto one flight", async () => {
  let reads = 0;
  let projects = 0;
  const agent: Agent = { key: "d/hc:t1", deviceId: "d", source: "hc", localId: "t1", harness: "antigravity", cwd: "/workspace/demo", status: "working", isShell: false, updatedAt: 0, programPid: 901, sessionKey: "antigravity:s1" };
  const events = Array.from({ length: 120 }, (_, i) => makeEvent(`e-${i}`, String(i + 1), 1000 + i));
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const reader = new SessionRpcReader({
    target: async () => ({ agent, owner: sessionOwner(agent), key: "antigravity:s1" }),
    current: () => agent,
    revision: () => 1,
    read: async (_key, limit) => {
      reads += 1;
      await readGate;
      return { events: events.slice(-limit), more: true, nextBefore: "1" };
    },
    observe: () => {},
    project: (e) => {
      projects += 1;
      return [e];
    },
    missing: () => {},
  });

  const p1 = reader.events({ agent: agent.key, limit: 80 });
  const p2 = reader.events({ agent: agent.key, limit: 80 });
  await new Promise<void>((r) => setImmediate(r));
  releaseRead();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(reads, 1, "concurrent identical-limit head reads must share one upstream read");
  assert.equal(projects, 80, "projection must run once, not twice");
  assert.equal(r1.events.length, 80);
  assert.equal(r2.events.length, 80);
  assert.equal(r2.more, true);
});

test("AntigravityWorkerIdentity caches partial/negative rosters by (parent, signature, statSig)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pocket-worker-id-"));
  const { writeFileSync } = await import("node:fs");
  const transcriptPath = join(dir, "transcript.jsonl");
  writeFileSync(transcriptPath, JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "hello" }) + "\n");
  t.after(() => rm(dir, { recursive: true, force: true }));
  let httpCalls = 0;
  const id = new AntigravityWorkerIdentity();
  const rows = [{ key: "antigravity:child-1", parent: "antigravity:parent-1", harness: "antigravity", status: "idle" as const, updatedAt: 1, children: 0 }];
  const get = async () => {
    httpCalls += 1;
    return { events: [], next_before: `c-${httpCalls}` };
  };

  await id.enrich("antigravity:parent-1", rows, get, async () => transcriptPath);
  const afterFirst = httpCalls;
  assert.ok(afterFirst > 0);
  await id.enrich("antigravity:parent-1", rows, get, async () => transcriptPath);
  assert.equal(httpCalls, afterFirst, "unchanged local transcript statSig must hit TTL cache with zero repeat HTTP pages");
  writeFileSync(transcriptPath, JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "hello updated" }) + "\n");
  await id.enrich("antigravity:parent-1", rows, get, async () => transcriptPath);
  assert.ok(httpCalls > afterFirst, "changed local transcript statSig must invalidate partial cache and re-read");
});

test("matchesPeerInstance & PeerInbox allow monotonic initial session bind while rejecting /clear or session switches", () => {
  const pm: PeerAgentRef = { agent: "dev/hc:t-pm", programPid: 1001, sessionKey: "antigravity:pm-1" };
  const freshWorker: PeerAgentRef = { agent: "dev/hc:t-new", programPid: 2002, sessionKey: undefined };
  const boundWorker: PeerAgentRef = { agent: "dev/hc:t-new", programPid: 2002, sessionKey: "antigravity:new-1" };
  const clearedWorker: PeerAgentRef = { agent: "dev/hc:t-new", programPid: 2002, sessionKey: "antigravity:new-2", sessionClearedAt: 9999 };
  const otherSessionWorker: PeerAgentRef = { agent: "dev/hc:t-new", programPid: 2002, sessionKey: "antigravity:other-9" };

  assert.equal(matchesPeerInstance(freshWorker, boundWorker), true);
  assert.equal(matchesPeerInstance(boundWorker, otherSessionWorker), false);
  assert.equal(matchesPeerInstance(boundWorker, clearedWorker), false);
  assert.equal(matchesPeerInstance(freshWorker, clearedWorker), false);

  const inbox = new PeerInbox();
  const id = inbox.start(pm, freshWorker);
  inbox.store(id, pm, freshWorker);

  // Worker receives tell before sessionKey exists, starts turn 1 and binds sessionKey, then replies -> must succeed!
  assert.deepEqual(inbox.lookup(id, boundWorker), pm);
  inbox.receiveReply(id, pm, boundWorker, "dev", "done");
  assert.equal(inbox.status(id, pm), "done");

  // Once ratcheted to boundWorker.sessionKey, a different sessionKey on the same ticket MUST be rejected!
  assert.throws(() => inbox.lookup(id, otherSessionWorker), /unknown peer message/);
});

test("computeStreamCatchupDelivery returns boundary+delta within window and requests replace when gap exceeds window", () => {
  const evs = [makeEvent("e10", "10", 10), makeEvent("e11", "11", 11), makeEvent("e12", "12", 12)];
  const delta = computeStreamCatchupDelivery(evs, { afterId: "e10", afterPos: "10", resync: true }, true);
  assert.equal(delta.mode, "delta");
  // Boundary event e10 is re-delivered idempotently so same-id partial->final upgrades never get skipped.
  if (delta.mode === "delta") assert.deepEqual(delta.events.map((e) => e.id), ["e10", "e11", "e12"]);

  const gap = computeStreamCatchupDelivery(evs, { afterId: "e2", afterPos: "2", resync: true }, true);
  assert.equal(gap.mode, "replace");
});

test("HcAdapter.stop cancels reconnect timer and ignores stale child exit without spawning zombie connect", () => {
  const hc = new HcAdapter();
  hc.stop();
  (hc as unknown as { connect(): void }).connect();
  assert.equal((hc as unknown as { child: unknown }).child, null, "connect() must no-op once stopped");
});

test("hrp split cleans up uncommitted live terminals on terminal STALE_LAYOUT without leaking PTYs", async (t) => {
  const isoHome = await mkdtemp(join(tmpdir(), "pocket-split-home-"));
  const savedEnv = { HOME: process.env.HOME, HERDR_POCKET_HOME: process.env.HERDR_POCKET_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = isoHome;
  process.env.HERDR_POCKET_HOME = isoHome;
  process.env.XDG_CONFIG_HOME = isoHome;
  t.after(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(isoHome, { recursive: true, force: true });
  });
  const host = new Host({ config: { server: "https://pocket.example.com", token: "tok", deviceId: "dev", name: "dev" }, autoStartUniflo: false, log: () => {} });
  t.after(() => host.stop());
  host.sources = ["hc"];
  const cwd = await mkdtemp(join(tmpdir(), "pocket-split-clean-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, "README.md"), "demo");

  const spawned: string[] = [];
  const killed: string[] = [];
  host.hc.terminals.set("t1", {
    address: "t1", state: "live", cwd, pid: 500, created_ms: 1000,
    status: { app: "codex", state: "working" }, foreground: { argv: ["codex"], cwd, pid: 501 },
    labels: { "herdr.space": "s1", "herdr.tab": "tab1" },
  });
  host.agents = host.collect();
  t.mock.method(host.hc, "spawnTerminal", async () => {
    const id = `t-new-${spawned.length + 1}`;
    spawned.push(id);
    return id;
  });
  t.mock.method(host.hc, "kill", async (addr: string) => {
    killed.push(addr);
  });
  t.mock.method(host.hc, "label", async () => {});
  t.mock.method(host.hc, "list", async () => {});
  // Initial doc has tab1; CAS conflict returns a doc where tab1 vanished (terminal STALE_LAYOUT).
  const initialDoc = { spaces: [{ id: "s1", name: "S", folder: cwd, tabs: [{ id: "tab1", name: "T1", root: { id: "p1", type: "block", size: { weight: 1 }, content: { terminal: "t1" } } }] }] };
  const vanishedDoc = { spaces: [{ id: "s1", name: "S", folder: cwd, tabs: [{ id: "tab-other", name: "T2", root: { id: "p9", type: "block", size: { weight: 1 }, content: { terminal: "t9" } } }] }] };
  t.mock.method(host.hc, "docGet", async () => ({ value: initialDoc, version: 1 }));
  t.mock.method(host.hc, "docSetCas", async () => ({ ok: false, conflict: true, value: vanishedDoc, version: 2 }));

  const exec = (host as unknown as {
    handleSpatialTabMutation(action: "split" | "rebalance", self: Agent, req: Record<string, unknown>): Promise<unknown>;
  }).handleSpatialTabMutation.bind(host);

  await assert.rejects(
    () => exec("split", host.agents[0]!, { panes: 2, harness: "shell" }),
    (err: unknown) =>
      err instanceof SpatialControlError &&
      err.code === SPATIAL_ERROR_CODES.STALE_LAYOUT &&
      err.changed === false,
  );
  assert.deepEqual(spawned, ["t-new-1"]);
  assert.deepEqual(killed, ["t-new-1"], "uncommitted spawned terminal must be killed before throwing terminal STALE_LAYOUT");
});
