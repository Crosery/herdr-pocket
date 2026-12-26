import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { SessionHints } from "../src/sessionhint.ts";
import { ThreadNameIndex } from "../src/sessionHintFiles.ts";

const pid = process.pid;
const agentKey = "fixture/hc:demo";
const oldId = randomUUID();
const nextId = randomUUID();
const pin = ["omp", "--resume", oldId];
const lock = (id: string) => "/workspace/demo/.omp/run/session-owners/" + id + ".lock";
const descriptor = (id: string) => ({ fdNum: 0, target: lock(id) });

function latch() {
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  return { ready, release };
}

async function temp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "session-files-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("snapshot reads are cache-only, batch due targets, retain argv fallback and coalesce bursts by PID", async t => {
  const home = await temp(t);
  let clock = Date.now();
  const ttl = 1; // A single injected clock tick; no elapsed-time assumptions.
  const gate = latch();
  const begun = latch();
  const probes: string[] = [];
  let notifications = 0;
  let syncReads = 0;
  const hints = new SessionHints(home, {
    platform: "linux", now: () => clock, fdCacheTtlMs: ttl, fdMissTtlMs: ttl,
    readdirSync: () => { syncReads++; return []; },
    readlinkSync: () => { syncReads++; return ""; },
    onLocalHintsChanged: () => { notifications++; },
    localDescriptors: async dir => {
      probes.push(dir);
      begun.release();
      await gate.ready;
      return [descriptor(nextId)];
    },
  });
  assert.equal(hints.key("omp", pin, pid, { agentKey }), "omp:" + oldId);
  assert.equal(hints.fdSession("omp", pid), undefined);
  assert.equal(probes.length, 0);
  const other = pid + 1;
  hints.key("omp", undefined, other);
  await begun.ready;
  const flight = hints.refreshLocalHint("omp", pid, { agentKey });
  assert.equal(flight, hints.refreshLocalHint("omp", pid, { agentKey }));
  const peers = hints.refreshLocalHint("omp", other);
  assert.equal(syncReads, 0);
  gate.release();
  await Promise.all([flight, peers]);
  await setImmediate();
  assert.equal(notifications, 1);
  assert.equal(hints.key("omp", pin, pid, { agentKey }), "omp:" + nextId);
  assert.equal(probes.length, 2);
  clock += ttl;
  assert.equal(await hints.refreshLocalHint("omp", pid, { agentKey }), false);
  await setImmediate();
  assert.equal(probes.length, 3);
  assert.equal(notifications, 1, "unchanged evidence must not schedule a second publish");
  assert.equal(syncReads, 0);
});

for (const event of ["reset", "prune", "replace"] as const) {
  test("late descriptor data is dropped on " + event + " before exposing the replacement process", async t => {
    const home = await temp(t);
    const started = latch();
    const gate = latch();
    let scans = 0;
    let notifications = 0;
    const hints = new SessionHints(home, {
      platform: "linux", onLocalHintsChanged: () => { notifications++; },
      localDescriptors: async () => {
        if (scans++ > 0) return [descriptor(nextId)];
        started.release();
        await gate.ready;
        return [descriptor(oldId)];
      },
    });
    const owner = { agentKey, processStartedAt: Date.now() };
    const prior = hints.refreshLocalHint("omp", pid, owner);
    await started.ready;
    if (event === "reset") {
      hints.markSessionReset(agentKey, pid, pin, "omp");
      assert.equal(hints.key("omp", pin, pid, owner), undefined);
    } else if (event === "prune") hints.prune(new Set());
    const replacement = event === "replace" ? { agentKey, processStartedAt: owner.processStartedAt + 1 } : owner;
    const next = hints.refreshLocalHint("omp", pid, replacement);
    gate.release();
    assert.equal(await prior, false);
    assert.equal(await next, true);
    await setImmediate();
    assert.equal(hints.key("omp", pin, pid, replacement), "omp:" + nextId);
    assert.equal(notifications, 1);
  });
}

test("real registry wins over descriptor, equal-size replacement is observed, and mismatched PID falls through to FD", async t => {
  const home = await temp(t);
  const dir = join(home, ".claude", "sessions");
  const procRoot = join(home, "proc");
  const fdDir = join(procRoot, String(pid), "fd");
  await mkdir(dir, { recursive: true });
  await mkdir(fdDir, { recursive: true });
  const file = join(dir, pid + ".json");
  await symlink(join(home, ".claude", "projects", "demo", oldId + ".jsonl"), join(fdDir, "0"));
  const hints = new SessionHints(home, { procRoot, platform: "linux", onLocalHintsChanged: () => {}, fdCacheTtlMs: 0 });
  const json = (sessionId: string, processId = pid) => JSON.stringify({ pid: processId, sessionId }) + "}";
  await writeFile(file, json(oldId));
  assert.equal(hints.claudeSession(pid), undefined);
  await hints.refreshLocalHint("claude", pid);
  assert.equal(hints.claudeSession(pid), oldId);
  const stamp = await stat(file);
  await writeFile(file + ".new", json(nextId));
  await utimes(file + ".new", stamp.atime, stamp.mtime);
  await rename(file + ".new", file);
  await hints.refreshLocalHint("claude", pid);
  assert.equal(hints.claudeSession(pid), nextId);
  await writeFile(file, json(nextId, pid + 1));
  await hints.refreshLocalHint("claude", pid);
  assert.equal(hints.claudeSession(pid), undefined);
  assert.equal(hints.fdSession("claude", pid), oldId);
});

test("both successful and failed lsof probes respect invalidation without leaving a hit or a new miss backoff", async t => {
  const home = await temp(t);
  for (const fail of [false, true]) {
    const gate = latch();
    let calls = 0;
    const hints = new SessionHints(home, {
      platform: "darwin",
      runLsof: async () => {
        if (calls++ > 0) return "p" + pid + "\nn" + lock(nextId);
        await gate.ready;
        if (fail) throw new Error("interrupted");
        return "p" + pid + "\nn" + lock(oldId);
      },
    });
    const targets = [{ pid, harness: "omp" }];
    const stale = hints.refreshDarwinFds(targets);
    hints.invalidatePid(pid);
    gate.release();
    assert.equal(await stale, false);
    assert.equal(hints.fdSession("omp", pid), undefined);
    assert.equal(await hints.refreshDarwinFds(targets), true);
    assert.equal(hints.fdSession("omp", pid), nextId);
  }
});

test("the name index shares one parse across names, respects last-record wins and rejects a partial rewrite", async t => {
  const home = await temp(t);
  const path = join(home, "session_index.jsonl");
  const row = (id: string, thread_name: string) => JSON.stringify({ id, thread_name });
  const pattern = /.+/;
  const parsed = t.mock.method(pattern, "test");
  const index = new ThreadNameIndex(path, pattern);
  const lines = [row(oldId, "former"), row(oldId, "current"), row(nextId, "another")];
  await writeFile(path, lines.join("\n"));
  assert.deepEqual(await Promise.all(["current", "another", "former"].map(name => index.ids(name))), [[oldId], [nextId], []]);
  assert.equal(parsed.mock.callCount(), lines.length);
  assert.deepEqual(await index.ids("current"), [oldId]);
  assert.equal(parsed.mock.callCount(), lines.length, "unchanged stat identity should avoid reparsing");
  await writeFile(path, lines.join("\n") + "\n{");
  assert.equal(await index.ids("current"), undefined);
  await writeFile(path, row(nextId, "current"));
  assert.deepEqual(await index.ids("current"), [nextId]);
});
