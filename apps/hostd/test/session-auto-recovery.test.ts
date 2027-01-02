import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import type { HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import {
  AgentSessionRestorer,
  canonicalHarnessName,
  canonicalSessionIdentity,
  isTrackableHarnessName,
  type PersistedAgentEntry,
} from "../src/sessionRestore.ts";
import { UnifloDaemonSupervisor, parseLoopbackUnifloBind } from "../src/unifloSupervisor.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "hp-auto-recovery-"));
}

function makeAgent(partial: Partial<Agent> & { localId: string }): Agent {
  return {
    key: `dev-auto/hc:${partial.localId}`,
    deviceId: "dev-auto",
    source: "hc",
    harness: "antigravity",
    status: "idle",
    isShell: false,
    updatedAt: Date.now(),
    ...partial,
  };
}

describe("Session auto-recovery architecture & zero-manual-nag invariants", () => {
  it("normalizes harness aliases & canonical session identities across agy/antigravity and claude/claude-code", () => {
    assert.equal(canonicalHarnessName("agy"), "antigravity");
    assert.equal(canonicalHarnessName("antigravity"), "antigravity");
    assert.equal(canonicalHarnessName("claude-code"), "claude");
    assert.equal(canonicalHarnessName("claude"), "claude");
    assert.equal(canonicalHarnessName("cursor-agent"), "cursor");
    assert.equal(isTrackableHarnessName("agy"), true);
    assert.equal(isTrackableHarnessName("claude-code"), true);
    assert.equal(isTrackableHarnessName("vim"), false);

    assert.equal(
      canonicalSessionIdentity("agy", "agy:11111111-2222-3333-4444-555555555555"),
      "antigravity:11111111-2222-3333-4444-555555555555",
    );
    assert.equal(
      canonicalSessionIdentity("antigravity", "antigravity:11111111-2222-3333-4444-555555555555"),
      "antigravity:11111111-2222-3333-4444-555555555555",
    );
    assert.equal(
      canonicalSessionIdentity("claude-code", undefined, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"),
      "claude:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    );
  });

  it("auto-recovers crash-killed keep:false terminals on non-reboot hc crash AND vanished terminals across OS reboot", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      let clock = 1_797_000_000_000;
      const preTerms = new Map<string, HcTerminal>([
        [
          "t_hc_crash",
          {
            address: "t_hc_crash",
            state: "live",
            keep: false,
            pid: 101,
            created_ms: 1001,
            cwd: dir,
            labels: { "herdr.space": "sp1", "herdr.tab": "tb1", where: "Workspace / 1" },
          },
        ],
        [
          "t_vanished",
          {
            address: "t_vanished",
            state: "live",
            keep: true,
            pid: 102,
            created_ms: 1002,
            cwd: dir,
            labels: { "herdr.space": "sp2", "herdr.tab": "tb2", where: "Project / 2" },
            foreground: { argv: ["agy", "--conversation=22222222-3333-4444-5555-666666666666"], cwd: dir, pid: 202 },
          },
        ],
        [
          "t_user_exit",
          {
            address: "t_user_exit",
            state: "live",
            keep: false,
            pid: 103,
            created_ms: 1003,
            cwd: dir,
          },
        ],
        [
          "t_user_killed",
          {
            address: "t_user_killed",
            state: "live",
            keep: true,
            pid: 104,
            created_ms: 1004,
            cwd: dir,
          },
        ],
      ]);
      const preAgents: Agent[] = [
        makeAgent({
          localId: "t_hc_crash",
          harness: "claude-code",
          sessionKey: "claude:11111111-1111-1111-1111-111111111111",
          cwd: dir,
          where: "Workspace / 1",
        }),
        // Note: no sessionKey from Uniflo yet — must synthesize from foreground argv!
        makeAgent({
          localId: "t_vanished",
          harness: "agy",
          cwd: dir,
          where: "Project / 2",
        }),
        makeAgent({
          localId: "t_user_exit",
          harness: "claude-code",
          sessionKey: "claude:33333333-3333-3333-3333-333333333333",
          cwd: dir,
        }),
        makeAgent({
          localId: "t_user_killed",
          harness: "antigravity",
          sessionKey: "antigravity:44444444-4444-4444-4444-444444444444",
          cwd: dir,
        }),
      ];

      const before = new AgentSessionRestorer({
        statePath,
        getTerminals: () => preTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...preTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_unused" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude", "antigravity"],
        collectAgents: () => preAgents,
        log: () => {},
        now: () => clock,
        bootBucket: () => 40_000,
      });
      before.observe(preTerms, preAgents);
      // Verify synthesized canonical sessionKey when Uniflo was unavailable during observe()
      assert.equal(
        before.getEntriesSnapshot().t_vanished?.sessionKey,
        "antigravity:22222222-3333-4444-5555-666666666666",
      );
      // Explicit user close must never resurrect
      before.forgetTerminal("t_user_killed");
      before.stop();

      // Case 1: NON-REBOOT live `hc` crash kills `t_hc_crash` (stopped_by_restart, exit_code: null)
      // while `t_user_exit` exited cleanly (`exit_code: 0`).
      const spawnedNonReboot: Array<{ argv: string[]; folder?: string; space?: string; spaceName?: string; tabName?: string }> = [];
      let completedNotifications = 0;
      const afterCrash = new AgentSessionRestorer({
        statePath,
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [
          {
            address: "t_hc_crash",
            state: "finished",
            keep: false,
            exit_code: null,
            reason: "stopped_by_restart",
            created_ms: 1001,
            finished_ms: clock + 5_000,
          },
          {
            address: "t_user_exit",
            state: "finished",
            keep: false,
            exit_code: 0,
            reason: "exited",
            created_ms: 1003,
            finished_ms: clock + 4_000,
          },
        ],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async (o) => {
          spawnedNonReboot.push(o);
          return { space: o.space ?? "sp1", tab: "tb1", terminal: "t_hc_reborn" };
        },
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude", "antigravity"],
        collectAgents: () => [],
        onRecoveryCompleted: () => {
          completedNotifications += 1;
        },
        log: () => {},
        now: () => clock + 10_000,
        bootBucket: () => 40_000, // SAME boot (no OS reboot!)
        staggerMs: 0,
      });

      const rCrash = await afterCrash.runRecoveryPass();
      assert.equal(rCrash.respawned, 1, "crash-killed stopped_by_restart terminal MUST auto-respawn even without OS reboot");
      assert.equal(completedNotifications, 1);
      assert.equal(spawnedNonReboot.length, 1);
      assert.equal(spawnedNonReboot[0]?.space, "sp1");
      assert.equal(spawnedNonReboot[0]?.spaceName, "Workspace");
      assert.equal(spawnedNonReboot[0]?.tabName, "1");
      assert.deepEqual(spawnedNonReboot[0]?.argv.slice(-2), ["--resume", "11111111-1111-1111-1111-111111111111"]);
      // Clean exit must be pruned and never respawned
      assert.equal(afterCrash.getEntriesSnapshot().t_user_exit, undefined);
      assert.equal(afterCrash.getEntriesSnapshot().t_user_killed, undefined);
      afterCrash.stop();

      // Case 2: OS reboot where `hc ls --all` dropped the finished record for `t_vanished` (deadT === undefined).
      const spawnedReboot: Array<{ argv: string[]; folder?: string; space?: string; spaceName?: string; tabName?: string }> = [];
      const afterReboot = new AgentSessionRestorer({
        statePath,
        getTerminals: () =>
          new Map([
            [
              "t_hc_reborn",
              { address: "t_hc_reborn", state: "live", keep: true, pid: 500, created_ms: 5000, cwd: dir },
            ],
          ]),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [
          { address: "t_hc_reborn", state: "live", keep: true, pid: 500, created_ms: 5000, cwd: dir },
        ],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async (o) => {
          spawnedReboot.push(o);
          return { space: o.space ?? "sp2", tab: "tb2", terminal: "t_vanished_reborn" };
        },
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude", "antigravity"],
        collectAgents: () => [
          makeAgent({
            localId: "t_hc_reborn",
            harness: "claude-code",
            sessionKey: "claude:11111111-1111-1111-1111-111111111111",
            cwd: dir,
          }),
        ],
        log: () => {},
        now: () => clock + 120_000,
        bootBucket: () => 40_020, // OS REBOOT!
        staggerMs: 0,
      });

      const rReboot = await afterReboot.runRecoveryPass();
      assert.equal(rReboot.respawned, 1, "tracked session vanished from hc across OS reboot MUST auto-respawn");
      assert.equal(spawnedReboot.length, 1);
      assert.equal(spawnedReboot[0]?.space, "sp2");
      assert.equal(spawnedReboot[0]?.spaceName, "Project");
      assert.equal(spawnedReboot[0]?.tabName, "2");
      assert.equal(spawnedReboot[0]?.folder, dir);
      assert.equal(spawnedReboot[0]?.argv.at(-1), "--conversation=22222222-3333-4444-5555-666666666666");
      afterReboot.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prevents duplicates across harness aliases (agy vs antigravity), argv session IDs, and occupied (spaceId, tabId) slots", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      const now = 1_797_100_000_000;
      const preTerms = new Map<string, HcTerminal>([
        [
          "t_alias",
          {
            address: "t_alias",
            state: "live",
            keep: true,
            pid: 100,
            created_ms: 1000,
            cwd: dir,
            labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
          },
        ],
        [
          "t_argv_dup",
          {
            address: "t_argv_dup",
            state: "live",
            keep: true,
            pid: 101,
            created_ms: 1001,
            cwd: dir,
            labels: { "herdr.space": "sp1", "herdr.tab": "tb2" },
          },
        ],
        [
          "t_tab_dup",
          {
            address: "t_tab_dup",
            state: "live",
            keep: false,
            pid: 102,
            created_ms: 1002,
            cwd: dir,
            labels: { "herdr.space": "sp9", "herdr.tab": "tb9" },
          },
        ],
      ]);
      const preAgents: Agent[] = [
        makeAgent({ localId: "t_alias", harness: "agy", sessionKey: "agy:aaaaaaaa-1111-2222-3333-444444444444", cwd: dir }),
        makeAgent({ localId: "t_argv_dup", harness: "antigravity", sessionKey: "antigravity:bbbbbbbb-1111-2222-3333-444444444444", cwd: dir }),
        makeAgent({ localId: "t_tab_dup", harness: "claude-code", sessionKey: "claude:cccccccc-1111-2222-3333-444444444444", cwd: dir }),
      ];

      const before = new AgentSessionRestorer({
        statePath,
        getTerminals: () => preTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...preTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity", "claude"],
        collectAgents: () => preAgents,
        log: () => {},
        now: () => now,
        bootBucket: () => 50_000,
      });
      before.observe(preTerms, preAgents);
      before.stop();

      const sent: string[] = [];
      const respawned: string[] = [];
      // After reboot:
      // - t_alias is bare shell, BUT another terminal `t_live_1` already runs `antigravity:aaaaaaaa-...` (canonical alias match!)
      // - t_argv_dup is bare shell, BUT `t_live_2` already runs `agy --conversation=bbbbbbbb-...` in foreground.argv (no sessionKey yet!)
      // - t_tab_dup vanished, BUT `(sp9, tb9)` is ALREADY occupied by live non-shell terminal `t_live_3`!
      const postTerms = new Map<string, HcTerminal>([
        ["t_alias", { address: "t_alias", state: "live", keep: true, pid: 900, created_ms: 1000, cwd: dir }],
        ["t_argv_dup", { address: "t_argv_dup", state: "live", keep: true, pid: 901, created_ms: 1001, cwd: dir }],
        ["t_live_1", { address: "t_live_1", state: "live", keep: true, pid: 902, created_ms: 2000, cwd: dir }],
        [
          "t_live_2",
          {
            address: "t_live_2",
            state: "live",
            keep: true,
            pid: 903,
            created_ms: 2001,
            cwd: dir,
            foreground: { argv: ["agy", "--conversation=bbbbbbbb-1111-2222-3333-444444444444"], cwd: dir, pid: 904 },
          },
        ],
        [
          "t_live_3",
          {
            address: "t_live_3",
            state: "live",
            keep: true,
            pid: 905,
            created_ms: 2002,
            cwd: dir,
            labels: { "herdr.space": "sp9", "herdr.tab": "tb9" },
          },
        ],
      ]);
      const postAgents: Agent[] = [
        makeAgent({ localId: "t_alias", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_argv_dup", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_live_1", harness: "antigravity", sessionKey: "antigravity:aaaaaaaa-1111-2222-3333-444444444444", cwd: dir }),
        makeAgent({ localId: "t_live_2", harness: "antigravity", cwd: dir }),
        makeAgent({ localId: "t_live_3", harness: "claude-code", cwd: dir }),
      ];

      const after = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          sent.push(addr);
        },
        snapshotTerminalTail: async () => "dev@host ~ % ",
        respawnTerminal: async () => {
          respawned.push("spawn");
          return { space: "sp9", tab: "tb9", terminal: "t_dup" };
        },
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity", "claude"],
        collectAgents: () => postAgents,
        log: () => {},
        now: () => now + 60_000,
        bootBucket: () => 50_020,
        staggerMs: 0,
      });

      const res = await after.runRecoveryPass();
      assert.equal(res.resumedInPlace, 0);
      assert.equal(res.respawned, 0);
      assert.deepEqual(sent, []);
      assert.deepEqual(respawned, []);

      // Manual resume with harness alias must ALSO dedup and return existingAgent!
      const manual = await after.resumeSession({ sessionKey: "agy:aaaaaaaa-1111-2222-3333-444444444444" });
      assert.equal(manual.resumed.length, 0);
      assert.equal(manual.skipped, 1);
      assert.equal(manual.existingAgent, "dev-auto/hc:t_live_1");
      after.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers cleanly from truncated / 0-byte / corrupt agent-restore.json via .bak backup and cleans up failed tmp writes", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      const bakPath = `${statePath}.bak`;
      const now = 1_797_200_000_000;
      const terms = new Map<string, HcTerminal>([
        ["t_safe", { address: "t_safe", state: "live", keep: true, pid: 77, created_ms: 777, cwd: dir, labels: { where: "Safe / 1" } }],
      ]);
      const agents = [
        makeAgent({
          localId: "t_safe",
          harness: "antigravity",
          title: "Critical Session",
          sessionKey: "antigravity:99999999-aaaa-bbbb-cccc-dddddddddddd",
          cwd: dir,
          where: "Safe / 1",
        }),
      ];

      const writer = new AgentSessionRestorer({
        statePath,
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity"],
        collectAgents: () => agents,
        log: () => {},
        now: () => now,
        bootBucket: () => 60_000,
      });
      writer.observe(terms, agents);
      writer.stop();

      assert.equal(existsSync(statePath), true);
      assert.equal(existsSync(bakPath), true);

      // Simulate ENOSPC / power-loss truncation of primary file!
      writeFileSync(statePath, '{"version":1,"bootBucket":60000,"entries":{"t_safe":{"address":"t_safe"', "utf8");
      const logs: string[] = [];
      const recovered1 = new AgentSessionRestorer({
        statePath,
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity"],
        collectAgents: () => [],
        log: (_lvl, msg) => logs.push(msg),
        now: () => now + 10_000,
        bootBucket: () => 60_010,
      });
      assert.equal(
        recovered1.getEntriesSnapshot().t_safe?.sessionKey,
        "antigravity:99999999-aaaa-bbbb-cccc-dddddddddddd",
        "must recover intact session from .bak when primary JSON is truncated",
      );
      assert.ok(logs.some((m) => m.includes(".bak")));
      recovered1.stop();

      // Simulate 0-byte primary file!
      writeFileSync(statePath, "", "utf8");
      const recovered2 = new AgentSessionRestorer({
        statePath,
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity"],
        collectAgents: () => [],
        log: () => {},
        now: () => now + 20_000,
        bootBucket: () => 60_020,
      });
      assert.equal(
        recovered2.getEntriesSnapshot().t_safe?.sessionKey,
        "antigravity:99999999-aaaa-bbbb-cccc-dddddddddddd",
        "must recover intact session from .bak when primary file is 0 bytes",
      );
      recovered2.stop();

      // Verify zero dangling `.tmp.*` files remain even after read-only directory write failure
      const roDir = join(dir, "readonly");
      const roState = join(roDir, "agent-restore.json");
      const roWriter = new AgentSessionRestorer({
        statePath: roState,
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity"],
        collectAgents: () => agents,
        log: () => {},
        now: () => now,
        bootBucket: () => 60_000,
      });
      roWriter.observe(terms, agents);
      roWriter.flushSave(true);
      const validBeforeFailure = readFileSync(roState, "utf8");
      chmodSync(roDir, 0o500);
      try {
        roWriter.flushSave(true); // must not crash, must preserve valid file & leave no .tmp files
        assert.equal(readFileSync(roState, "utf8"), validBeforeFailure);
        const leftoverTmp = readdirSync(roDir).filter((f) => f.includes(".tmp."));
        assert.deepEqual(leftoverTmp, []);
      } finally {
        chmodSync(roDir, 0o700);
      }
      roWriter.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles a 50-session reboot storm with strict serial concurrency (max=1), load-aware pacing, zero duplicates, and autoResuming telemetry", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "storm-restore.json");
      const now = 1_797_300_000_000;
      const entries: Record<string, PersistedAgentEntry> = {};
      const postTerms = new Map<string, HcTerminal>();
      const postAgents: Agent[] = [];

      for (let i = 0; i < 50; i += 1) {
        const addr = `t_s${String(i).padStart(2, "0")}`;
        const sid = `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        entries[addr] = {
          address: addr,
          createdMs: 10_000 + i,
          shellPid: 200 + i,
          keep: true,
          cwd: dir,
          where: `Space${i % 5} / ${i}`,
          spaceId: `sp${i % 5}`,
          tabId: `tb${i}`,
          harness: i % 2 === 0 ? "antigravity" : "claude-code",
          sessionKey: `${i % 2 === 0 ? "antigravity" : "claude"}:${sid}`,
          sessionId: sid,
          lastSeenAt: now - i * 1000,
        };
        postTerms.set(addr, { address: addr, state: "live", keep: true, pid: 5000 + i, created_ms: 10_000 + i, cwd: dir });
        postAgents.push(makeAgent({ localId: addr, harness: "zsh", isShell: true }));
      }
      writeFileSync(
        statePath,
        JSON.stringify({ version: 1, bootBucket: 70_000, updatedAt: now, entries }, null, 2),
        "utf8",
      );

      let activeLaunches = 0;
      let maxConcurrent = 0;
      let observedAutoResumingDuringPass = false;
      const sentAddrs: string[] = [];

      const restorer = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          activeLaunches += 1;
          if (activeLaunches > maxConcurrent) maxConcurrent = activeLaunches;
          if (!observedAutoResumingDuringPass && restorer.isAutoRecoveryActive()) {
            observedAutoResumingDuringPass = true;
          }
          await new Promise((r) => setTimeout(r, 1));
          sentAddrs.push(addr);
          activeLaunches -= 1;
        },
        snapshotTerminalTail: async () => "dev@host ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity", "claude"],
        collectAgents: () => postAgents,
        loadRatio: () => 3.5, // high CPU load
        log: () => {},
        now: () => now + 60_000,
        bootBucket: () => 70_020,
        staggerMs: 0,
      });

      // Verify adaptive load-aware pacing calculation directly (without slowing the test down)
      assert.equal(restorer.computeRecoveryDelayMs(0, 1), 0);
      assert.equal(restorer.computeRecoveryDelayMs(2_500, 1), 8_750, "high loadRatio 3.5 scales 2500ms -> 8750ms");
      assert.equal(restorer.computeRecoveryDelayMs(2_500, 6), 10_000, "batch boundary adds breather capped at 10_000ms");

      // Fire 5 concurrent passes simultaneously — single-flight guard must keep concurrency strictly 1 & zero duplicates!
      const [p1, p2, p3, p4, p5] = await Promise.all([
        restorer.runRecoveryPass(),
        restorer.runRecoveryPass(),
        restorer.runRecoveryPass(),
        restorer.runRecoveryPass(),
        restorer.runRecoveryPass(),
      ]);
      const totalResumed = p1.resumedInPlace + p2.resumedInPlace + p3.resumedInPlace + p4.resumedInPlace + p5.resumedInPlace;
      assert.equal(totalResumed, 32, "capped cleanly at MAX_RESUMES_PER_BOOT (32)");
      assert.equal(maxConcurrent, 1, "concurrency MUST stay strictly <= 1 (no stampede)");
      assert.equal(observedAutoResumingDuringPass, true);
      assert.equal(new Set(sentAddrs).size, sentAddrs.length, "ZERO duplicate terminal launches");

      const listedAfter = await restorer.listRestorable({ includeUnifloRecent: false });
      assert.equal(listedAfter.autoResuming, false);
      assert.equal(listedAfter.autoResumedCount, 32);
      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ensures Uniflo is started before post-reboot recovery and retries deferred entries when Uniflo comes up late", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "uniflo-wait.json");
      const now = 1_797_400_000_000;
      writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          bootBucket: 80_000,
          updatedAt: now,
          entries: {
            t_wait: {
              address: "t_wait",
              createdMs: 1000,
              shellPid: 100,
              keep: true,
              cwd: dir,
              harness: "aider", // non-built-in fallback harness that relies on Uniflo resume argv
              sessionKey: "aider:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
              lastSeenAt: now,
            },
          },
        }),
        "utf8",
      );

      let unifloUp = false;
      const callOrder: string[] = [];
      let resolveDeferredSend!: () => void;
      const deferredSendDone = new Promise<void>((resolve) => {
        resolveDeferredSend = resolve;
      });
      // Bounded safety ceiling so regression fails promptly without racing Windows timer/NTFS jitter.
      const UNIFLO_RETRY_TIMEOUT_MS = 5_000;
      const postTerms = new Map<string, HcTerminal>([
        ["t_wait", { address: "t_wait", state: "live", keep: true, pid: 900, created_ms: 1000, cwd: dir }],
      ]);
      const postAgents = [makeAgent({ localId: "t_wait", harness: "zsh", isShell: true })];

      const restorer = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          callOrder.push(`send:${addr}`);
          if (addr === "t_wait") resolveDeferredSend();
        },
        snapshotTerminalTail: async () => "dev@host ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloReady: () => unifloUp,
        ensureUnifloReady: async () => {
          callOrder.push("ensureUniflo");
          // Simulate Uniflo failing to start on pass 1, then coming up later via onUnifloReady()
          return unifloUp;
        },
        unifloResume: async () =>
          unifloUp ? { supported: true, argv: ["claude", "--resume", "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"], cwd: dir } : null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => postAgents,
        log: () => {},
        now: () => now + 60_000,
        bootBucket: () => 80_020,
        settleMs: 15,
        staggerMs: 0,
      });

      // Pass 1: Uniflo still down -> ensureUnifloReady called BEFORE resolution; entry deferred, lastResumeKey NOT burned!
      const r1 = await restorer.runRecoveryPass();
      assert.equal(r1.resumedInPlace, 0);
      assert.deepEqual(callOrder, ["ensureUniflo"]);
      assert.equal(restorer.getEntriesSnapshot().t_wait?.lastResumeKey, undefined);

      // Now Uniflo comes up -> onUnifloReady() schedules automatic retry and recovers the deferred session!
      unifloUp = true;
      restorer.onUnifloReady();
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          deferredSendDone,
          new Promise<void>((_resolve, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error("Timed out waiting for deferred session to auto-recover after onUnifloReady()")),
              UNIFLO_RETRY_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      }
      assert.ok(callOrder.includes("send:t_wait"), "deferred session MUST auto-recover once Uniflo comes up");
      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("UnifloDaemonSupervisor: boot auto-start, crash self-heal, single-flight & backoff", () => {
  it("validates loopback URLs and rejects remote hosts", () => {
    assert.deepEqual(parseLoopbackUnifloBind("http://127.0.0.1:7311"), { isLoopback: true });
    assert.deepEqual(parseLoopbackUnifloBind("http://localhost:7311"), { isLoopback: true });
    assert.deepEqual(parseLoopbackUnifloBind("http://127.0.0.1:7399"), { isLoopback: true, bind: "127.0.0.1:7399" });
    assert.deepEqual(parseLoopbackUnifloBind("http://[::1]:7312"), { isLoopback: true, bind: "[::1]:7312" });
    assert.equal(parseLoopbackUnifloBind("https://uniflo.example.com"), null);
    assert.equal(parseLoopbackUnifloBind("http://10.0.0.5:7311"), null);
  });

  it("auto-starts uniflo daemon once under 20 concurrent calls, passes token via env only, and backs off on failure", async () => {
    let healthy = false;
    let clock = 100_000;
    const spawns: Array<{ bin: string; args: string[]; tokenEnv?: string }> = [];
    let startedCallbacks = 0;

    const sup = new UnifloDaemonSupervisor({
      baseUrl: "http://127.0.0.1:7399",
      token: "test-secret-token",
      findBinary: async () => "/usr/local/bin/uniflo",
      isHealthy: async () => healthy,
      spawnDaemon: async (bin, args, env) => {
        spawns.push({ bin, args, tokenEnv: env.UNIFLO_TOKEN });
        // Simulate daemon becoming healthy on next health poll
        healthy = true;
      },
      onStarted: () => {
        startedCallbacks += 1;
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      readyTimeoutMs: 1_000,
      readyPollMs: 50,
    });

    // 20 concurrent calls must single-flight into EXACTLY 1 spawn!
    const results = await Promise.all(Array.from({ length: 20 }, () => sup.ensureRunning("boot")));
    assert.ok(results.every((r) => r === true));
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0]?.args, ["daemon", "--bind", "127.0.0.1:7399"]);
    assert.equal(spawns[0]?.tokenEnv, "test-secret-token");
    assert.ok(!spawns[0]!.args.includes("test-secret-token"), "token must NEVER appear in CLI argv");
    assert.equal(startedCallbacks, 1);

    // Simulate daemon crash + failed restart -> backoff prevents spawn storm!
    healthy = false;
    let failCount = 0;
    const failingSup = new UnifloDaemonSupervisor({
      baseUrl: "http://127.0.0.1:7311",
      findBinary: async () => "/usr/local/bin/uniflo",
      isHealthy: async () => healthy,
      spawnDaemon: async () => {
        failCount += 1;
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      minBackoffMs: 10_000,
      maxBackoffMs: 60_000,
      readyTimeoutMs: 100,
      readyPollMs: 25,
    });

    assert.equal(await failingSup.ensureRunning("crash"), false);
    assert.equal(failCount, 1);
    // Immediate retry within 10s backoff window must be suppressed (0 extra spawns)
    assert.equal(await failingSup.ensureRunning("crash"), false);
    assert.equal(failCount, 1);
    // Advance clock past backoff -> tries again
    clock += 11_000;
    assert.equal(await failingSup.ensureRunning("crash"), false);
    assert.equal(failCount, 2);
    // Once healthy externally, backoff resets cleanly
    healthy = true;
    assert.equal(await failingSup.ensureRunning("probe"), true);
    healthy = false;
    assert.equal(await failingSup.ensureRunning("crash"), false);
    assert.equal(failCount, 3, "backoff reset after healthy confirmation");
    sup.stop();
    failingSup.stop();
  });

  it("Host.findSources() auto-starts Uniflo on boot when enabled and picks up uniflo immediately", async () => {
    let unifloHealthy = false;
    let spawnCalls = 0;
    const h = new Host({
      config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev-boot", name: "test-host" },
      autoStartUniflo: true,
      log: () => {},
    });
    h.hc.available = async () => false;
    h.herdr.available = async () => false;
    h.uniflo.available = async () => unifloHealthy;
    h.uniflo.start = () => {};
    h.unifloSupervisor = new UnifloDaemonSupervisor({
      baseUrl: "http://127.0.0.1:7311",
      findBinary: async () => "/usr/local/bin/uniflo",
      isHealthy: async () => unifloHealthy,
      spawnDaemon: async () => {
        spawnCalls += 1;
        unifloHealthy = true;
      },
      sleep: async () => {},
    });

    await h.findSources();
    assert.equal(spawnCalls, 1);
    assert.ok(h.sources.includes("uniflo"), "Host must activate uniflo source on first probe after auto-start");
    h.stop();
  });
});
