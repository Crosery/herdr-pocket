import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import type { HcTerminal } from "../src/hc.ts";
import { AgentSessionRestorer } from "../src/sessionRestore.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "hp-reboot-fast-"));
}

function makeAgent(overrides: Partial<Agent> & { localId: string; harness: string }): Agent {
  return {
    key: `dev-1/hc:${overrides.localId}`,
    deviceId: "dev-1",
    source: "hc",
    name: overrides.localId,
    isShell: false,
    status: "idle",
    updatedAt: 1_797_300_000_000,
    ...overrides,
  };
}

describe("Reboot auto-recovery: shutdown teardown preservation, bounded parallel waves, Orca sleeping mode & single-flight", () => {
  it("preserves workingCandidates across OS shutdown SIGTERM teardown cascade (9 working + 37 idle) and recovers working before background with quiet popup suppression", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      let now = 1_797_300_000_000;
      const preTerms = new Map<string, HcTerminal>();
      const preAgents: Agent[] = [];
      for (let i = 0; i < 46; i += 1) {
        const addr = `t${i + 1}`;
        const isWorking = i < 9;
        const sid = `11111111-1111-1111-1111-${String(i + 1).padStart(12, "0")}`;
        preTerms.set(addr, {
          address: addr,
          state: "live",
          keep: true,
          pid: 1000 + i,
          created_ms: 100 + i,
          cwd: dir,
          foreground: { argv: ["codex", "resume", sid], cwd: dir, pid: 2000 + i },
        });
        preAgents.push(
          makeAgent({
            localId: addr,
            harness: "codex",
            status: isWorking ? "working" : "idle",
            sessionKey: `codex:${sid}`,
            cwd: dir,
            updatedAt: now,
          }),
        );
      }

      const r1 = new AgentSessionRestorer({
        statePath,
        deviceId: () => "dev-1",
        getTerminals: () => preTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...preTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t_new" }),
        unifloReady: () => true,
        unifloResume: async (key) => ({ supported: true, argv: ["codex", "resume", key.split(":")[1]], cwd: dir }),
        installedLaunchers: async () => ["codex"],
        collectAgents: () => preAgents,
        log: () => {},
        now: () => now,
        bootId: () => "BOOT-A",
        saveDebounceMs: 0,
      });

      r1.observe(preTerms, preAgents);
      await new Promise((r) => setTimeout(r, 20));
      r1.flushSave(true);

      // Simulate macOS shutdown: all 9 working CLIs die / flip to idle 2s BEFORE launchd stops hostd!
      now += 2_000;
      const teardownAgents = preAgents.map((a) => ({ ...a, status: "idle" as const, updatedAt: now }));
      r1.observe(preTerms, teardownAgents);
      r1.stop();

      // Simulate post-reboot boot with new bootId and all 46 kept shells revived at new PIDs.
      now += 25_000;
      const postTerms = new Map<string, HcTerminal>();
      const postAgents: Agent[] = [];
      for (let i = 0; i < 46; i += 1) {
        const addr = `t${i + 1}`;
        postTerms.set(addr, {
          address: addr,
          state: "live",
          keep: true,
          pid: 9000 + i,
          created_ms: 100 + i,
          cwd: dir,
          argv: ["zsh"],
        });
        postAgents.push(makeAgent({ localId: addr, harness: "zsh", isShell: true, status: "idle", cwd: dir, updatedAt: now }));
      }

      const launchOrder: string[] = [];
      const quietRestored = new Set<string>();
      const completionSnapshots: Array<{ resumedInPlace: number; respawned: number }> = [];
      const logs: Array<{ msg: string; data?: Record<string, unknown> }> = [];

      const r2 = new AgentSessionRestorer({
        statePath,
        deviceId: () => "dev-1",
        autoResumeMode: () => "working_first",
        maxResumesPerBoot: 128,
        onQuietSessionRestored: ({ address }) => {
          quietRestored.add(address);
        },
        onRecoveryCompleted: (res) => {
          completionSnapshots.push({ resumedInPlace: res.resumedInPlace, respawned: res.respawned });
        },
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          launchOrder.push(addr);
        },
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t_new" }),
        unifloReady: () => true,
        unifloResume: async (key) => ({ supported: true, argv: ["codex", "resume", key.split(":")[1]], cwd: dir }),
        installedLaunchers: async () => ["codex"],
        collectAgents: () => postAgents,
        log: (_level, msg, data) => logs.push({ msg, data }),
        now: () => now,
        bootId: () => "BOOT-B",
        staggerMs: 0,
      });

      const res = await r2.runRecoveryPass();
      assert.equal(res.resumedInPlace, 46);
      assert.equal(res.respawned, 0);

      const startLog = logs.find((l) => l.msg === "auto-recovery pass started");
      assert.equal(startLog?.data?.workingCandidates, 9, "all 9 working agents must survive shutdown teardown");
      assert.equal(startLog?.data?.backgroundCandidates, 37);

      // Every single one of the first 9 launches MUST be from t1..t9 (working tier strictly before background).
      const expectedWorking = new Set(["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"]);
      for (const addr of launchOrder.slice(0, 9)) {
        assert.ok(expectedWorking.has(addr), `expected working agent in first 9 launches, got ${addr}`);
        assert.ok(!quietRestored.has(addr), `working agent ${addr} must NOT be quiet-suppressed`);
      }
      // All 37 background agents MUST be marked quiet so zero false "需要你处理" popups ever fire.
      for (let i = 9; i < 46; i += 1) {
        assert.ok(quietRestored.has(`t${i + 1}`), `background agent t${i + 1} must be quiet-suppressed`);
      }
      // Phase-1 immediate callback must fire as soon as the 9 working agents finish, before all 46 finish.
      assert.ok(completionSnapshots.length >= 2, "Phase-1 working wave must publish early before Phase-2 finishes");
      assert.equal(completionSnapshots[0]?.resumedInPlace, 9);
      assert.equal(completionSnapshots[completionSnapshots.length - 1]?.resumedInPlace, 46);
      r2.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores working tier from recent lastWorkingAt even without .running sidecar, but never revives an agent that went idle 2 minutes before shutdown", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "legacy-state.json");
      const savedAt = 1_797_300_100_000;
      writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          bootBucket: 100,
          bootId: "BOOT-OLD",
          updatedAt: savedAt,
          entries: {
            t_recent_work: {
              address: "t_recent_work",
              shellPid: 101,
              createdMs: 10,
              keep: true,
              cwd: dir,
              harness: "omp",
              lastStatus: "idle",
              lastWorkingAt: savedAt - 4_000, // 4s before shutdown teardown
              sessionKey: "omp:aaaa1111-1111-1111-1111-111111111111",
              cachedResumeArgv: ["omp", "--resume", "aaaa1111-1111-1111-1111-111111111111"],
              lastSeenAt: savedAt,
            },
            t_old_idle: {
              address: "t_old_idle",
              shellPid: 102,
              createdMs: 11,
              keep: true,
              cwd: dir,
              harness: "omp",
              lastStatus: "idle",
              lastWorkingAt: savedAt - 120_000, // finished 2 minutes before shutdown
              sessionKey: "omp:bbbb2222-2222-2222-2222-222222222222",
              cachedResumeArgv: ["omp", "--resume", "bbbb2222-2222-2222-2222-222222222222"],
              lastSeenAt: savedAt,
            },
          },
        }),
      );
      try {
        unlinkSync(`${statePath}.running`);
      } catch {
        // expected missing
      }

      const terms = new Map<string, HcTerminal>([
        ["t_recent_work", { address: "t_recent_work", state: "live", keep: true, pid: 801, created_ms: 10, cwd: dir, argv: ["zsh"] }],
        ["t_old_idle", { address: "t_old_idle", state: "live", keep: true, pid: 802, created_ms: 11, cwd: dir, argv: ["zsh"] }],
      ]);
      const agents = [
        makeAgent({ localId: "t_recent_work", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_old_idle", harness: "zsh", isShell: true }),
      ];
      const resumed: string[] = [];

      const r = new AgentSessionRestorer({
        statePath,
        deviceId: () => "dev-1",
        autoResumeMode: () => "working_only",
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          resumed.push(addr);
        },
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t_x" }),
        unifloReady: () => true,
        unifloResume: async () => null,
        installedLaunchers: async () => ["omp"],
        collectAgents: () => agents,
        log: () => {},
        now: () => savedAt + 20_000,
        bootId: () => "BOOT-NEW",
        staggerMs: 0,
      });

      const out = await r.runRecoveryPass();
      assert.deepEqual(resumed, ["t_recent_work"]);
      assert.equal(out.resumedInPlace, 1);
      assert.equal(out.skipped, 1);

      // The skipped idle session remains available as a sleeping Orca entry in listRestorable().
      const listed = await r.listRestorable({ includeUnifloRecent: false });
      assert.equal(listed.items.some((x) => x.address === "t_old_idle"), true);
      r.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("launches working wave in bounded parallel batches (4x concurrency) instead of sequential serial stalls", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "parallel-wave.json");
      const savedAt = 1_797_300_200_000;
      const entries: Record<string, Record<string, unknown>> = {};
      const terms = new Map<string, HcTerminal>();
      const agents: Agent[] = [];
      for (let i = 0; i < 8; i += 1) {
        const addr = `tw${i + 1}`;
        const sid = `cccc3333-3333-3333-3333-${String(i + 1).padStart(12, "0")}`;
        entries[addr] = {
          address: addr,
          shellPid: 200 + i,
          createdMs: 50 + i,
          keep: true,
          cwd: dir,
          harness: "codex",
          lastStatus: "working",
          lastWorkingAt: savedAt - i * 10,
          sessionKey: `codex:${sid}`,
          cachedResumeArgv: ["codex", "resume", sid],
          lastSeenAt: savedAt,
        };
        terms.set(addr, { address: addr, state: "live", keep: true, pid: 700 + i, created_ms: 50 + i, cwd: dir, argv: ["zsh"] });
        agents.push(makeAgent({ localId: addr, harness: "zsh", isShell: true }));
      }
      writeFileSync(
        statePath,
        JSON.stringify({ version: 1, bootBucket: 100, bootId: "BOOT-1", updatedAt: savedAt, entries }),
      );

      let active = 0;
      let peakActive = 0;
      const r = new AgentSessionRestorer({
        statePath,
        deviceId: () => "dev-1",
        autoResumeMode: () => "working_only",
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          await new Promise((res) => setTimeout(res, 25));
          active -= 1;
        },
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t_z" }),
        unifloReady: () => true,
        unifloResume: async () => null,
        installedLaunchers: async () => ["codex"],
        collectAgents: () => agents,
        log: () => {},
        now: () => savedAt + 15_000,
        bootId: () => "BOOT-2",
      });

      const t0 = Date.now();
      const out = await r.runRecoveryPass();
      const elapsed = Date.now() - t0;
      assert.equal(out.resumedInPlace, 8);
      assert.ok(peakActive >= 3 && peakActive <= 4, `expected bounded parallel wave concurrency 3..4, got ${peakActive}`);
      assert.ok(elapsed < 600, `8 parallel working launches must finish quickly (got ${elapsed}ms)`);
      r.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Orca single-flight coalescing: 200 concurrent clicks launch ONCE and deliver existingAgent to all 199 followers", async () => {
    const dir = makeTempDir();
    try {
      let spawns = 0;
      const r = new AgentSessionRestorer({
        statePath: join(dir, "singleflight.json"),
        deviceId: () => "dev-1",
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => {
          spawns += 1;
          await new Promise((res) => setTimeout(res, 20));
          return { space: "sp-orca", tab: "tb-orca", terminal: `t_sf_${spawns}` };
        },
        unifloReady: () => true,
        unifloResume: async () => ({ supported: true, argv: ["claude", "--resume", "orca-sf-999999"], cwd: dir }),
        installedLaunchers: async () => ["claude"],
        collectAgents: () => [],
        log: () => {},
        staggerMs: 0,
      });

      const results = await Promise.all(
        Array.from({ length: 200 }, () => r.resumeSession({ id: "uniflo:claude:orca-sf-999999" })),
      );
      assert.equal(spawns, 1, "200 concurrent clicks must spawn exactly 1 terminal");
      const resumedResults = results.filter((x) => x.resumed.length === 1);
      const followerResults = results.filter((x) => x.skipped === 1);
      assert.equal(resumedResults.length, 1);
      assert.equal(followerResults.length, 199);
      for (const follower of followerResults) {
        assert.equal(
          follower.existingAgent,
          "dev-1/hc:t_sf_1",
          "every single-flight follower must receive the leader's launched agent key",
        );
      }
      r.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("listRestorable never hangs when Uniflo or listAllTerminals stalls (bounded aux timeout)", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "timeout-list.json");
      const savedAt = 1_797_300_300_000;
      writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          bootBucket: 100,
          bootId: "BOOT-1",
          updatedAt: savedAt,
          entries: {
            t_local: {
              address: "t_local",
              shellPid: 300,
              createdMs: 90,
              keep: true,
              cwd: dir,
              harness: "omp",
              lastStatus: "idle",
              sessionKey: "omp:dddd4444-4444-4444-4444-444444444444",
              cachedResumeArgv: ["omp", "--resume", "dddd4444-4444-4444-4444-444444444444"],
              lastSeenAt: savedAt,
            },
          },
        }),
      );
      const liveTerms = new Map<string, HcTerminal>([
        ["t_local", { address: "t_local", state: "live", keep: true, pid: 999, created_ms: 90, cwd: dir, argv: ["zsh"] }],
      ]);
      const r = new AgentSessionRestorer({
        statePath,
        deviceId: () => "dev-1",
        restoreListAuxTimeoutMs: 60,
        getTerminals: () => liveTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: () => new Promise(() => {}),
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t_x" }),
        unifloReady: () => true,
        queryUnifloSessions: () => new Promise(() => {}),
        unifloResume: async () => null,
        installedLaunchers: async () => ["omp"],
        collectAgents: () => [makeAgent({ localId: "t_local", harness: "zsh", isShell: true })],
        log: () => {},
        now: () => savedAt + 10_000,
        bootId: () => "BOOT-2",
      });

      const t0 = Date.now();
      const listed = await r.listRestorable({ includeUnifloRecent: true });
      const elapsed = Date.now() - t0;
      assert.ok(elapsed < 400, `listRestorable must return quickly even if Uniflo hangs (got ${elapsed}ms)`);
      assert.equal(listed.trackedLostCount, 1);
      assert.equal(listed.items[0]?.address, "t_local");
      r.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
