import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { SingleFlightAtomicFileWriter, writeAtomicFileSyncNoFsync } from "../src/asyncAtomicFile.ts";
import { acquireDaemonLock } from "../src/daemonLock.ts";
import { DarwinLsofCooldownGate, shouldPreserveBoundFdOnEmptyLsofResult } from "../src/darwinLsofGuard.ts";
import { createHostTestSandbox } from "../src/hostTestSandbox.ts";
import { Host } from "../src/host.ts";
import { SessionHints } from "../src/sessionhint.ts";
import { AgentSessionRestorer, RESTORE_STATE_PATH } from "../src/sessionRestore.ts";

describe("b32 offline architecture Phase 0 hostd guards", () => {
  test("SingleFlightAtomicFileWriter coalesces burst async writes without fsyncSync or stale overwrites", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-async-writer-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const target = join(dir, "agent-restore.json");
    const backup = `${target}.bak`;
    const writer = new SingleFlightAtomicFileWriter(target);

    let settledCount = 0;
    const jobs: Array<Promise<{ committed: boolean; superseded?: boolean }>> = [];
    for (let i = 1; i <= 15; i += 1) {
      jobs.push(
        writer.enqueue({
          content: JSON.stringify({ seq: i }),
          backupPath: backup,
          onSettled: () => {
            settledCount += 1;
          },
        }),
      );
    }
    const outcomes = await Promise.all(jobs);
    await writer.waitIdle();

    // Every single coalesced waiter MUST settle cleanly (zero HUNG_FOREVER promises).
    assert.equal(settledCount, 15);
    assert.equal(outcomes.length, 15);
    assert.equal(outcomes.every((o) => o.committed), true);
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { seq: 15 });
    assert.deepEqual(JSON.parse(readFileSync(backup, "utf8")), { seq: 15 });
    const leftovers = readdirSync(dir).filter((f) => f.includes(".tmp."));
    assert.equal(leftovers.length, 0, "no temporary files may remain");

    // bumpGeneration settles superseded async waiters immediately and prevents overwriting a newer sync flush.
    const slowJob1 = writer.enqueue({ content: JSON.stringify({ seq: 98 }) });
    const slowJob2 = writer.enqueue({ content: JSON.stringify({ seq: 99 }) });
    writer.bumpGeneration();
    writeAtomicFileSyncNoFsync(target, JSON.stringify({ seq: 100 }));
    const [o1, o2] = await Promise.all([slowJob1, slowJob2]);
    assert.equal(o1.superseded, true);
    assert.equal(o2.superseded, true);
    await writer.waitIdle();
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { seq: 100 });

    // AgentSessionRestorer: flushSave(false) during in-flight flushSaveAsync() must never short-circuit and lose disk state,
    // and all overlapping flushSaveAsync() calls must settle cleanly.
    const rDir = mkdtempSync(join(tmpdir(), "hp-b32-restorer-async-"));
    t.after(() => rmSync(rDir, { recursive: true, force: true }));
    const rPath = join(rDir, "agent-restore.json");
    const restorer = new AgentSessionRestorer({
      statePath: rPath,
      deviceId: () => "dev-1",
      getTerminals: () => new Map(),
      refreshLiveTerminals: async () => {},
      listAllTerminals: async () => [],
      setKeep: async () => {},
      sendToTerminal: async () => {},
      closeTerminal: async () => {},
      snapshotTerminalTail: async () => "",
      unifloResume: async () => null,
      respawnTerminal: async () => ({ space: "", tab: "", terminal: "t1" }),
      installedLaunchers: async () => [],
      collectAgents: () => [],
      log: () => {},
    });
    const p1 = restorer.flushSaveAsync(true);
    const p2 = restorer.flushSaveAsync(true);
    // Sync flushSave(false) while async write is in flight MUST NOT short-circuit before file exists on disk!
    assert.equal(restorer.flushSave(false), true);
    assert.equal(existsSync(rPath), true, "sync flushSave(false) during in-flight async save must write to disk");
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1, true);
    assert.equal(r2, true);
    restorer.stop();

    // Hot-path sessionRestore.ts must not invoke blocking fsyncSync.
    const restoreSrc = readFileSync(new URL("../src/sessionRestore.ts", import.meta.url), "utf8");
    assert.equal(/\bfsyncSync\s*\(/.test(restoreSrc), false, "sessionRestore.ts must not call blocking fsyncSync");
  });

  test("acquireDaemonLock uses atomic O_CREAT|O_EXCL + OS PID liveness and serializes concurrent stale-lock reclaim (zero TOCTOU)", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b32-daemon-lock-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const lockPath = join(dir, "hostd.lock");

    // First process acquires lock cleanly.
    const first = acquireDaemonLock(lockPath, { pid: 41001, isPidAlive: (p) => p === 41001 });
    assert.equal(first.acquired, true);
    if (!first.acquired) throw new Error("expected first acquire");

    // Second process sees live PID (even without any socket RPC!) and refuses to double-start.
    const contender = acquireDaemonLock(lockPath, { pid: 41002, isPidAlive: (p) => p === 41001 });
    assert.equal(contender.acquired, false);
    if (contender.acquired) throw new Error("expected contention");
    assert.equal(contender.holderPid, 41001);

    // Concurrent TOCTOU race simulation: stale lock {pid: 41001 dead} exists; contender C inspects it,
    // then BEFORE C reclaims, contender B wins and installs live lock {pid: 41009}. C MUST NOT unlink B's live lock!
    const livePids = new Set<number>();
    let contenderBHandle = null as { release: () => void } | null;
    const contenderC = acquireDaemonLock(lockPath, {
      pid: 41010,
      isPidAlive: (p) => livePids.has(p),
      onBeforeReclaim: () => {
        if (!contenderBHandle) {
          livePids.add(41009);
          const b = acquireDaemonLock(lockPath, { pid: 41009, isPidAlive: (p) => livePids.has(p) });
          assert.equal(b.acquired, true);
          if (b.acquired) contenderBHandle = b.handle;
        }
      },
    });
    assert.equal(contenderC.acquired, false, "contender C must NOT steal or unlink B's freshly acquired live lock");
    if (contenderC.acquired) throw new Error("expected C to back off");
    assert.equal(contenderC.holderPid, 41009);
    assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 41009, "B's live lock must remain intact on disk");

    // Once B dies, next contender cleanly reclaims stale lock.
    livePids.delete(41009);
    const reclaimed = acquireDaemonLock(lockPath, { pid: 41011, isPidAlive: () => false });
    assert.equal(reclaimed.acquired, true);
    if (!reclaimed.acquired) throw new Error("expected stale reclaim");
    assert.equal(reclaimed.reclaimedStalePid, 41009);

    // Old owner calling release() must not delete the new owner's lock.
    first.handle.release();
    contenderBHandle?.release();
    assert.equal(existsSync(lockPath), true);

    // Current owner release() removes lock cleanly.
    reclaimed.handle.release();
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(`${lockPath}.reclaim`), false, "reclaim mutex file must be cleaned up");
  });

  test("Darwin lsof guard preserves warm bindings on transient empty lsof output and enforces cooldown", async () => {
    assert.equal(shouldPreserveBoundFdOnEmptyLsofResult({ harness: "claude", id: "sess-1" }, 0, "claude"), true);
    assert.equal(shouldPreserveBoundFdOnEmptyLsofResult({ harness: "claude", id: "sess-1" }, 3, "claude"), false);
    assert.equal(shouldPreserveBoundFdOnEmptyLsofResult(undefined, 0, "claude"), false);

    let clock = 10_000;
    const gate = new DarwinLsofCooldownGate(1_500, () => clock);
    assert.equal(gate.shouldDefer(false), false);
    gate.markCompleted();
    clock += 500;
    assert.equal(gate.shouldDefer(false), true, "non-forced burst within cooldown must defer");
    assert.equal(gate.shouldDefer(true), false, "forced probe must bypass cooldown");
    clock += 1_200;
    assert.equal(gate.shouldDefer(false), false, "probe allowed once cooldown elapses");

    // End-to-end SessionHints: valid initial binding survives a subsequent truncated/empty lsof sweep.
    const sid = "11111111-2222-3333-4444-555555555555";
    const responses = [
      `p5123\nn/workspace/.claude/projects/demo/${sid}.jsonl\n`,
      "", // simulated high-load lsof omission for PID 5123
    ];
    let calls = 0;
    const hints = new SessionHints(undefined, {
      platform: "darwin",
      now: () => clock,
      darwinFdHitTtlMs: 50,
      darwinFdMissTtlMs: 50,
      runLsof: async () => responses[calls++] ?? "",
    });
    const firstChanged = await hints.refreshDarwinFds([{ pid: 5123, harness: "claude" }], { force: true });
    assert.equal(firstChanged, true);
    assert.equal(hints.fdSession("claude", 5123), sid);

    clock += 200;
    const secondChanged = await hints.refreshDarwinFds([{ pid: 5123, harness: "claude" }], { force: true });
    assert.equal(secondChanged, false, "empty lsof output must not flap/wipe an already bound PID");
    assert.equal(hints.fdSession("claude", 5123), sid);
  });

  test("Host constructor enforces NODE_TEST_CONTEXT sandbox preventing live uniflo/config pollution", async (t) => {
    const sb = createHostTestSandbox({ env: { NODE_TEST_CONTEXT: "child-v8" } });
    t.after(() => sb.cleanup());
    assert.equal(sb.active, true);
    assert.equal(sb.sandboxDefaultUniflo, true);
    assert.equal(sb.sandboxDefaultHc, true);
    assert.ok(sb.restoreStatePath && sb.restoreStatePath !== RESTORE_STATE_PATH);
    assert.ok(sb.restoreStatePath.startsWith(tmpdir()));

    // Verify real Host instantiated under node --test never touches RESTORE_STATE_PATH and cleans up on stop().
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "tok", deviceId: "dev-sb", name: "sb", direct: false },
      log: () => {},
    });
    t.after(() => host.stop());
    let probedRealUniflo = false;
    const origGet = (host.uniflo as unknown as { get: (p: string) => Promise<unknown> }).get;
    (host.uniflo as unknown as { get: (p: string) => Promise<unknown> }).get = async (p: string) => {
      probedRealUniflo = true;
      return origGet.call(host.uniflo, p);
    };
    await host.findSources();
    assert.equal(probedRealUniflo, false, "sandboxed Host must not probe default 127.0.0.1:7311 uniflo");
    assert.equal(host.sources.includes("uniflo"), false);

    // Explicit opt-out or mocked available() continues working normally.
    const sbExplicit = createHostTestSandbox({
      restoreStatePath: join(tmpdir(), "explicit-restore.json"),
      unifloUrl: "http://127.0.0.1:19999",
      env: { NODE_TEST_CONTEXT: "child-v8" },
    });
    assert.equal(sbExplicit.sandboxDefaultUniflo, false);
    assert.equal(sbExplicit.restoreStatePath, join(tmpdir(), "explicit-restore.json"));
  });
});
