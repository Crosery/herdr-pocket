import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { Host } from "../src/host.ts";
import type { HcTerminal } from "../src/hc.ts";
import { buildFallbackResumeArgv, type PersistedAgentEntry } from "../src/sessionRestore.ts";

function setupRecoveryFixture(t: TestContext, clock?: { now: number }) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-crash-cut-clock-"));
  const statePath = join(dir, "restore.json");
  const initialNow = clock ? clock.now : Date.now();
  const entry: PersistedAgentEntry = {
    address: "t0",
    createdMs: 1,
    lastSeenAt: initialNow,
    shellPid: 100,
    keep: true,
    where: "Space / Tab 0",
    title: "Conversation 0",
    cwd: dir,
    model: "model-0",
    lastStatus: "idle",
    sessionId: "session-0",
    harness: "omp",
  };
  entry.cachedResumeArgv = buildFallbackResumeArgv(entry)!;
  const entries: Record<string, PersistedAgentEntry> = { t0: entry };
  const terms = new Map<string, HcTerminal>([
    [
      "t0",
      {
        address: "t0",
        state: "live",
        created_ms: 1,
        pid: 1000,
        cwd: dir,
        keep: true,
        argv: ["zsh"],
        foreground: { pid: 1000, argv: ["zsh"] },
      },
    ],
  ]);
  const launches: string[] = [];

  writeFileSync(
    statePath,
    JSON.stringify({ version: 1, bootBucket: 10, bootId: "old", updatedAt: initialNow, entries }),
  );
  const host = new Host({
    config: {
      server: "http://127.0.0.1:9",
      token: "fixture",
      deviceId: "fixture",
      name: "fixture",
      autoResumeMode: "working_only",
    },
    restoreStatePath: statePath,
    configPath: join(dir, "hostd.json"),
    autoStartUniflo: false,
    log() {},
  });
  t.after(() => {
    host.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const hc = host.hc;
  hc.terminals = terms;
  host.sources.push("hc");
  host.procStarts.observe = () => {};
  host["installed"] = async () => ["omp", "codex", "claude", "antigravity"];
  hc.list = async () => {};
  hc.listAll = async () => [...terms.values()];
  hc.setKeep = async () => {};
  hc.label = async () => {};
  hc.snapshotText = async () => "user@device ~ % ";
  hc.sendShell = async (addr, text) => {
    launches.push(text);
    const old = terms.get(addr)!;
    terms.set(addr, {
      ...old,
      foreground: { pid: old.pid! + 100, argv: buildFallbackResumeArgv(entry)! },
      status: { app: entry.harness, state: "idle" },
    });
  };

  const deps = host.sessionRestorer["deps"];
  if (clock) deps.now = () => clock.now;
  deps.respawnTerminal = async () => assert.fail("wake must stay in place");
  deps.autoResumeMode = () => "working_only";
  deps.autoResumeEnabled = () => true;
  deps.unifloReady = () => true;
  deps.onRecoveryCompleted = () => {};
  deps.autoContinueEnabled = () => false;
  deps.listRecentUnifloSessions = async () => [];
  deps.settleMs = 60_000;
  deps.sleep = async () => {
    await tick();
  };
  deps.unifloResume = async () => null;

  host["publishNow"]();
  const key = host.agents[0]!.sessionKey!;
  return { host, deps, launches, key, initialNow };
}

test("adoptCrashCuts accepts open tail events stamped while async tail probe is in flight", async t => {
  const clock = { now: Date.UTC(2026, 11, 16, 13, 40, 0) };
  const f = setupRecoveryFixture(t, clock);

  f.deps.readSessionTailEvents = async session => {
    // Simulate wall-clock advancing during async Uniflo tail I/O before event is observed.
    clock.now += 5;
    return [{ kind: "tool_call", session, ts: clock.now }];
  };

  const boot = await f.host.sessionRestorer.runRecoveryPass();
  assert.equal(boot.resumedInPlace, 1);
  assert.equal(f.launches.length, 1);
});

test("adoptCrashCuts still rejects future-dated events strictly beyond post-read clock", async t => {
  const clock = { now: Date.UTC(2026, 11, 16, 13, 40, 0) };
  const f = setupRecoveryFixture(t, clock);

  f.deps.readSessionTailEvents = async session => {
    clock.now += 5;
    return [{ kind: "tool_call", session, ts: clock.now + 1 }];
  };

  const boot = await f.host.sessionRestorer.runRecoveryPass();
  assert.equal(boot.resumedInPlace, 0);
  assert.equal(f.launches.length, 0);
});

test("adoptCrashCuts preserves exact 20-minute lower bound at pass start even when async read takes time", async t => {
  const clock = { now: Date.UTC(2026, 11, 16, 13, 40, 0) };
  const passStart = clock.now;
  const f = setupRecoveryFixture(t, clock);

  f.deps.readSessionTailEvents = async session => {
    clock.now += 250;
    return [{ kind: "tool_call", session, ts: passStart - 20 * 60_000 }];
  };

  const boot = await f.host.sessionRestorer.runRecoveryPass();
  assert.equal(boot.resumedInPlace, 1);
  assert.equal(f.launches.length, 1);
});

test("adoptCrashCuts rejects events 1ms older than the 20-minute window at pass start", async t => {
  const clock = { now: Date.UTC(2026, 11, 16, 13, 40, 0) };
  const passStart = clock.now;
  const f = setupRecoveryFixture(t, clock);

  f.deps.readSessionTailEvents = async session => {
    clock.now += 10;
    return [{ kind: "tool_call", session, ts: passStart - 20 * 60_000 - 1 }];
  };

  const boot = await f.host.sessionRestorer.runRecoveryPass();
  assert.equal(boot.resumedInPlace, 0);
  assert.equal(f.launches.length, 0);
});

test("real wall-clock async tail probe returning Date.now() never flakes across millisecond boundaries", async t => {
  for (let i = 0; i < 8; i++) {
    const f = setupRecoveryFixture(t);
    f.deps.readSessionTailEvents = async session => {
      await delay(3);
      return [{ kind: "tool_call", session, ts: Date.now() }];
    };
    const boot = await f.host.sessionRestorer.runRecoveryPass();
    assert.equal(boot.resumedInPlace, 1, `iteration ${i}`);
    assert.equal(f.launches.length, 1, `iteration ${i}`);
  }
});
