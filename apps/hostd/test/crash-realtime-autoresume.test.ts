import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { restoreSettings, saveConfig, syncRestoreSettings, type HostConfig } from "../src/config.ts";
import type { HcTerminal } from "../src/hc.ts";
import {
  classifyCrashAgentActivity,
  resolveSystemBootId,
  shouldBlockEmptySnapshotOverwrite,
} from "../src/crashResumeLedger.ts";
import { AgentSessionRestorer } from "../src/sessionRestore.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "hp-crash-autoresume-"));
}

function makeAgent(overrides: Partial<Agent> & { localId: string; harness: string }): Agent {
  return {
    key: `dev-1/hc:${overrides.localId}`,
    deviceId: "dev-1",
    source: "hc",
    status: "idle",
    isShell: false,
    updatedAt: 1_796_000_000_000,
    ...overrides,
  };
}

function makeBaseDeps(
  statePath: string,
  opts: {
    now: () => number;
    bootId: () => string;
    bootBucket: () => number;
    terms: () => Map<string, HcTerminal>;
    agents: () => Agent[];
    allTerms?: () => HcTerminal[];
    sent?: Array<{ address: string; cmd: string }>;
    respawned?: Array<{ argv: string[]; folder?: string; space?: string }>;
    continued?: Array<{ address: string; text: string; harness: string }>;
    installed?: string[];
    autoResumeMode?: () => "working_first" | "working_only";
    autoResumeAfterCrash?: () => boolean;
    failRespawn?: (argv: string[]) => boolean;
    screenTail?: (address: string, lines?: number) => string;
  },
) {
  let spawnSeq = 1;
  return {
    statePath,
    deviceId: () => "dev-1",
    getTerminals: () => opts.terms(),
    refreshLiveTerminals: async () => {},
    listAllTerminals: async () => (opts.allTerms ? opts.allTerms() : [...opts.terms().values()]),
    setKeep: async () => {},
    sendToTerminal: async (address: string, cmd: string) => {
      opts.sent?.push({ address, cmd });
      // Simulate the harness launching inside the terminal so continuation readiness probe sees it.
      const t = opts.terms().get(address);
      if (t) {
        const harness = cmd.includes("agy ") ? "agy" : cmd.includes("codex ") ? "codex" : cmd.includes("pi ") ? "pi" : cmd.includes("opencode ") ? "opencode" : "claude";
        const matchId = /--(?:conversation|resume|session)[= ]([A-Za-z0-9._-]+)|resume\s+([A-Za-z0-9._-]+)/.exec(cmd);
        const sid = matchId?.[1] ?? matchId?.[2];
        const fgArgv =
          harness === "agy" && sid ? ["agy", `--conversation=${sid}`]
            : harness === "codex" && sid ? ["codex", "-c", "tui.resume_cwd=current", "resume", sid]
              : harness === "pi" && sid ? ["pi", "--session", sid]
                : harness === "opencode" && sid ? ["opencode", "--session", sid]
                  : sid ? ["claude", "--resume", sid] : [harness];
        t.foreground = { argv: fgArgv, cwd: t.cwd ?? "", pid: (t.pid ?? 500) + 1 };
      }
    },
    sendContinuePrompt: async (address: string, text: string, harness: string) => {
      opts.continued?.push({ address, text, harness });
      const t = opts.terms().get(address);
      if (t) t.turn = (t.turn ?? 0) + 1;
    },
    snapshotTerminalTail: async (address: string, lines?: number) => {
      if (opts.screenTail) return opts.screenTail(address, lines);
      if (lines === 0) return "❯";
      return "dev@box ~ % ";
    },
    respawnTerminal: async (o: { argv: string[]; folder?: string; space?: string }) => {
      if (opts.failRespawn?.(o.argv)) throw new Error("spawn refused");
      opts.respawned?.push({ argv: o.argv, folder: o.folder, space: o.space });
      const id = `t_respawn_${spawnSeq++}`;
      const newTerm: HcTerminal = {
        address: id,
        state: "live",
        keep: true,
        pid: 800 + spawnSeq,
        created_ms: opts.now(),
        cwd: o.folder ?? "",
        foreground: { argv: o.argv, cwd: o.folder ?? "", pid: 900 + spawnSeq },
      };
      opts.terms().set(id, newTerm);
      return { space: o.space ?? "sp1", tab: "tab1", terminal: id, receipt: newTerm };
    },
    unifloResume: async () => null,
    installedLaunchers: async () => opts.installed ?? ["claude", "agy", "codex", "pi", "opencode"],
    collectAgents: () => opts.agents(),
    log: () => {},
    now: opts.now,
    bootId: opts.bootId,
    bootBucket: opts.bootBucket,
    autoResumeMode: opts.autoResumeMode,
    autoResumeAfterCrash: opts.autoResumeAfterCrash,
    saveDebounceMs: 15,
    staggerMs: 0,
    continueReadyTimeoutMs: 600,
    continueConfirmTimeoutMs: 200,
    sleep: async () => {},
  };
}

describe("Crash-resilient real-time snapshot ledger & cross-boot idempotent auto-resume", () => {
  it("persists agent creation, sessionKey, swarm/waiting/needs_user states, label, and lastTaskSummary in real time with .bak twin backup", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      let now = 1_796_100_000_000;
      const terms = new Map<string, HcTerminal>([
        [
          "t_swarm",
          {
            address: "t_swarm",
            state: "live",
            keep: true,
            pid: 101,
            created_ms: 1000,
            cwd: dir,
            labels: { "herdr.space": "sp_main", "herdr.tab": "tb_1", where: "Main / Coordinator", name: "Swarm Lead" },
            foreground: { argv: ["agy", "--conversation=conv-swarm-0001"], cwd: dir, pid: 102 },
          },
        ],
        [
          "t_wait",
          {
            address: "t_wait",
            state: "live",
            keep: true,
            pid: 201,
            created_ms: 2000,
            cwd: dir,
            labels: { "herdr.space": "sp_main", "herdr.tab": "tb_2", where: "Main / Worker" },
            foreground: { argv: ["codex", "resume", "codex-wait-0002"], cwd: dir, pid: 202 },
          },
        ],
      ]);
      const agents: Agent[] = [
        makeAgent({
          localId: "t_swarm",
          harness: "antigravity",
          status: "idle",
          name: "Swarm Lead",
          title: "Release Orchestrator",
          preview: "Coordinate release checks across workers",
          sessionKey: "antigravity:conv-swarm-0001",
          cwd: dir,
          swarmWorkersWorking: 3,
        }),
        makeAgent({
          localId: "t_wait",
          harness: "codex",
          status: "idle",
          title: "Queued Patch",
          queued: 1,
          queuedText: "Run typecheck after lint",
          sessionKey: "codex:codex-wait-0002",
          cwd: dir,
        }),
      ];

      const classifiedSwarm = classifyCrashAgentActivity(agents[0]!, terms.get("t_swarm"));
      assert.equal(classifiedSwarm.activityState, "swarm");
      assert.equal(classifiedSwarm.activeSwarm, true);
      assert.equal(classifiedSwarm.autoResumeEligible, true);
      assert.equal(classifiedSwarm.label, "Swarm Lead");
      assert.match(classifiedSwarm.lastTaskSummary ?? "", /Coordinate release checks/);

      const restorer = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now,
          bootId: () => "boot-alpha-1111",
          bootBucket: () => 50_000,
          terms: () => terms,
          agents: () => agents,
        }),
      );

      restorer.observe(terms, agents);
      // Also verify an idle brand-new agent persists via debounced async single-flight fsync without blocking
      terms.set("t_new_idle", {
        address: "t_new_idle",
        state: "live",
        keep: true,
        pid: 301,
        created_ms: 3000,
        cwd: dir,
        foreground: { argv: ["pi", "--session", "pi-idle-0003"], cwd: dir, pid: 302 },
      });
      agents.push(
        makeAgent({
          localId: "t_new_idle",
          harness: "pi",
          status: "idle",
          title: "Fresh Agent",
          sessionKey: "pi:pi-idle-0003",
          cwd: dir,
        }),
      );
      restorer.observe(terms, agents);
      await restorer.flushSaveAsync();
      await restorer.waitForPendingSaves();

      const mainDisk = JSON.parse(readFileSync(statePath, "utf8")) as {
        bootId: string;
        entries: Record<string, Record<string, unknown>>;
      };
      const bakDisk = JSON.parse(readFileSync(`${statePath}.bak`, "utf8")) as {
        bootId: string;
        entries: Record<string, Record<string, unknown>>;
      };
      const runningDisk = JSON.parse(readFileSync(`${statePath}.running`, "utf8")) as {
        bootId: string;
        working: Record<string, number>;
        activity?: Record<string, { activityState: string; activeSwarm?: boolean }>;
      };

      assert.equal(mainDisk.bootId, "boot-alpha-1111");
      assert.equal(bakDisk.bootId, "boot-alpha-1111");
      assert.equal(mainDisk.entries.t_new_idle?.sessionKey, "pi:pi-idle-0003");
      assert.equal(bakDisk.entries.t_new_idle?.sessionKey, "pi:pi-idle-0003");
      assert.equal(mainDisk.entries.t_swarm?.activityState, "swarm");
      assert.equal(mainDisk.entries.t_swarm?.activeSwarm, true);
      assert.equal(mainDisk.entries.t_swarm?.autoResumeEligible, true);
      assert.equal(mainDisk.entries.t_swarm?.label, "Swarm Lead");
      assert.equal(mainDisk.entries.t_swarm?.conversationId, "conv-swarm-0001");
      assert.equal(mainDisk.entries.t_swarm?.sourceBootId, "boot-alpha-1111");
      assert.equal(mainDisk.entries.t_wait?.activityState, "waiting");
      assert.equal(mainDisk.entries.t_wait?.autoResumeEligible, true);
      assert.match(String(mainDisk.entries.t_wait?.lastTaskSummary ?? ""), /Run typecheck after lint/);
      assert.equal(runningDisk.bootId, "boot-alpha-1111");
      assert.ok((runningDisk.working.t_swarm ?? 0) > 0);
      assert.ok((runningDisk.working.t_wait ?? 0) > 0);
      assert.equal(runningDisk.activity?.t_swarm?.activityState, "swarm");
      // Twin sidecar backup also exists
      assert.ok(readFileSync(`${statePath}.running.bak`, "utf8").includes("t_swarm"));

      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers seamlessly from 0-byte or half-written primary snapshot and corrupt .running via .bak backups", () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      const now = 1_796_200_000_000;
      const terms = new Map<string, HcTerminal>([
        [
          "t_work",
          {
            address: "t_work",
            state: "live",
            keep: true,
            pid: 300,
            created_ms: 3000,
            cwd: dir,
            foreground: { argv: ["claude", "--resume", "claude-crash-3000"], cwd: dir, pid: 301 },
          },
        ],
      ]);
      const agents: Agent[] = [
        makeAgent({
          localId: "t_work",
          harness: "claude-code",
          status: "working",
          title: "Refactor auth",
          sessionKey: "claude:claude-crash-3000",
          cwd: dir,
        }),
      ];

      const before = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now,
          bootId: () => "boot-pre-corrupt",
          bootBucket: () => 51_000,
          terms: () => terms,
          agents: () => agents,
        }),
      );
      before.observe(terms, agents);
      before.stop();

      // Case 1: sudden power cut truncates primary file to 0 bytes and corrupts .running
      writeFileSync(statePath, "", "utf8");
      writeFileSync(`${statePath}.running`, "{\"broken", "utf8");

      const afterZero = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now + 60_000,
          bootId: () => "boot-post-corrupt",
          bootBucket: () => 51_010,
          terms: () => new Map(),
          agents: () => [],
        }),
      );
      const snap1 = afterZero.getEntriesSnapshot();
      assert.equal(snap1.t_work?.sessionKey, "claude:claude-crash-3000");
      assert.equal(snap1.t_work?.lastStatus, "working");
      afterZero.stop();

      // Case 2: half-written truncated JSON in primary
      writeFileSync(statePath, '{"version":1,"bootId":"boot-pre-corrupt","entries":{"t_work":', "utf8");
      const afterHalf = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now + 70_000,
          bootId: () => "boot-post-corrupt",
          bootBucket: () => 51_010,
          terms: () => new Map(),
          agents: () => [],
        }),
      );
      assert.equal(afterHalf.getEntriesSnapshot().t_work?.sessionKey, "claude:claude-crash-3000");
      afterHalf.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ZERO-EMPTY-OVERWRITE IRONCLAD GUARD: empty hc startup across bootId change freezes pendingCrashRecovery and never wipes disk", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      let now = 1_796_300_000_000;
      const preTerms = new Map<string, HcTerminal>([
        [
          "t_live",
          {
            address: "t_live",
            state: "live",
            keep: true,
            pid: 400,
            created_ms: 4000,
            cwd: dir,
            foreground: { argv: ["agy", "--conversation=conv-freeze-4000"], cwd: dir, pid: 401 },
          },
        ],
      ]);
      const preAgents: Agent[] = [
        makeAgent({
          localId: "t_live",
          harness: "antigravity",
          status: "working",
          title: "Long Build",
          sessionKey: "antigravity:conv-freeze-4000",
          cwd: dir,
        }),
      ];

      // Pre-reboot boot-1 records active agent
      const boot1 = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now,
          bootId: () => "boot-1",
          bootBucket: () => 60_000,
          terms: () => preTerms,
          agents: () => preAgents,
        }),
      );
      boot1.observe(preTerms, preAgents);
      boot1.stop();

      // Unit guard assertion
      assert.equal(
        shouldBlockEmptySnapshotOverwrite({
          entriesCount: 0,
          allowExplicitEmpty: false,
          hasPendingCrashRecovery: true,
          diskHasNonEmptyEntries: true,
        }),
        true,
      );

      // Post-reboot boot-2 startup #1: hc has 0 terminals yet!
      now += 120_000;
      const emptyTerms = new Map<string, HcTerminal>();
      const boot2Early = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now,
          bootId: () => "boot-2",
          bootBucket: () => 60_010,
          terms: () => emptyTerms,
          agents: () => [],
          allTerms: () => [],
        }),
      );
      boot2Early.observe(emptyTerms, []);
      await boot2Early.runRecoveryPass(); // hits empty-hc retry, MUST freeze pendingCrashRecovery!
      boot2Early.flushSave(true);
      boot2Early.stop();

      const frozenOnDisk = JSON.parse(readFileSync(statePath, "utf8")) as {
        entries: Record<string, unknown>;
        pendingCrashRecovery?: { sourceBootId: string; entries: Record<string, unknown> };
      };
      assert.ok(frozenOnDisk.entries.t_live, "disk snapshot MUST NOT be wiped on empty hc startup");
      assert.equal(frozenOnDisk.pendingCrashRecovery?.sourceBootId, "boot-1");
      assert.ok(frozenOnDisk.pendingCrashRecovery?.entries.t_live);

      // Post-reboot boot-2 startup #2: hostd restarted again, NOW hc has initialized with revived bare shell!
      const revivedTerms = new Map<string, HcTerminal>([
        [
          "t_live",
          {
            address: "t_live",
            state: "live",
            keep: true,
            pid: 999,
            created_ms: 4000,
            cwd: dir,
            foreground: { argv: ["-zsh"], cwd: dir, pid: 999 },
          },
        ],
      ]);
      const sent: Array<{ address: string; cmd: string }> = [];
      const continued: Array<{ address: string; text: string; harness: string }> = [];
      const boot2Ready = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now + 5_000,
          bootId: () => "boot-2",
          bootBucket: () => 60_010,
          terms: () => revivedTerms,
          agents: () => [
            makeAgent({
              localId: "t_live",
              harness: "antigravity",
              isShell: false,
              sessionKey: "antigravity:conv-freeze-4000",
              cwd: dir,
            }),
          ],
          sent,
          continued,
        }),
      );
      const res = await boot2Ready.runRecoveryPass();
      assert.equal(res.resumedInPlace, 1);
      assert.equal(sent.length, 1);
      assert.match(sent[0]!.cmd, /--conversation=conv-freeze-4000/);
      assert.equal(continued.length, 1);
      boot2Ready.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wakes working + activeSwarm sessions across harnesses in working_only mode ONCE per bootId and never loops on same-bootId restart", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      let now = 1_796_400_000_000;
      const preTerms = new Map<string, HcTerminal>([
        ["t_agy", { address: "t_agy", state: "live", keep: true, pid: 10, created_ms: 100, cwd: dir, foreground: { argv: ["agy", "--conversation=agy-swarm-1111"], cwd: dir, pid: 11 } }],
        ["t_claude", { address: "t_claude", state: "live", keep: true, pid: 20, created_ms: 200, cwd: dir, foreground: { argv: ["claude", "--resume", "claude-work-2222"], cwd: dir, pid: 21 } }],
        ["t_pi", { address: "t_pi", state: "live", keep: true, pid: 30, created_ms: 300, cwd: dir, foreground: { argv: ["pi", "--session", "pi-work-3333"], cwd: dir, pid: 31 } }],
        ["t_open", { address: "t_open", state: "live", keep: true, pid: 40, created_ms: 400, cwd: dir, foreground: { argv: ["opencode", "--session", "open-work-4444"], cwd: dir, pid: 41 } }],
        ["t_idle", { address: "t_idle", state: "live", keep: true, pid: 50, created_ms: 500, cwd: dir, foreground: { argv: ["codex", "resume", "codex-idle-5555"], cwd: dir, pid: 51 } }],
      ]);
      const preAgents: Agent[] = [
        makeAgent({ localId: "t_agy", harness: "antigravity", status: "idle", swarmWorkersWorking: 4, name: "Coordinator", title: "Release Swarm", sessionKey: "antigravity:agy-swarm-1111", cwd: dir }),
        makeAgent({ localId: "t_claude", harness: "claude-code", status: "working", title: "Fix Relay", sessionKey: "claude:claude-work-2222", cwd: dir }),
        makeAgent({ localId: "t_pi", harness: "pi", status: "working", title: "Build CLI", sessionKey: "pi:pi-work-3333", cwd: dir }),
        makeAgent({ localId: "t_open", harness: "opencode", status: "working", title: "Test Mobile", sessionKey: "opencode:open-work-4444", cwd: dir }),
        makeAgent({ localId: "t_idle", harness: "codex", status: "idle", title: "Old Scratch", sessionKey: "codex:codex-idle-5555", cwd: dir }),
      ];

      const before = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now,
          bootId: () => "boot-prev-A",
          bootBucket: () => 70_000,
          terms: () => preTerms,
          agents: () => preAgents,
        }),
      );
      before.observe(preTerms, preAgents);
      before.stop();

      // Reboot to boot-next-B: all 5 terminals come back as bare shells with new PIDs
      now += 90_000;
      const postTerms = new Map<string, HcTerminal>([
        ["t_agy", { address: "t_agy", state: "live", keep: true, pid: 110, created_ms: 100, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 110 } }],
        ["t_claude", { address: "t_claude", state: "live", keep: true, pid: 120, created_ms: 200, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 120 } }],
        ["t_pi", { address: "t_pi", state: "live", keep: true, pid: 130, created_ms: 300, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 130 } }],
        ["t_open", { address: "t_open", state: "live", keep: true, pid: 140, created_ms: 400, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 140 } }],
        ["t_idle", { address: "t_idle", state: "live", keep: true, pid: 150, created_ms: 500, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 150 } }],
      ]);
      const sent: Array<{ address: string; cmd: string }> = [];
      const continued: Array<{ address: string; text: string; harness: string }> = [];
      const postAgents = (): Agent[] =>
        [...postTerms.values()].map((t) => {
          const isShell = t.foreground?.argv?.[0] === "-zsh";
          const h = t.address === "t_agy" ? "antigravity" : t.address === "t_claude" ? "claude-code" : t.address === "t_pi" ? "pi" : t.address === "t_open" ? "opencode" : "codex";
          const sk = t.address === "t_agy" ? "antigravity:agy-swarm-1111" : t.address === "t_claude" ? "claude:claude-work-2222" : t.address === "t_pi" ? "pi:pi-work-3333" : t.address === "t_open" ? "opencode:open-work-4444" : "codex:codex-idle-5555";
          return makeAgent({ localId: t.address, harness: isShell ? "zsh" : h, isShell, sessionKey: isShell ? undefined : sk, cwd: dir });
        });

      const bootB1 = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now,
          bootId: () => "boot-next-B",
          bootBucket: () => 70_010,
          terms: () => postTerms,
          agents: postAgents,
          sent,
          continued,
          autoResumeMode: () => "working_only",
        }),
      );

      const pass1 = await bootB1.runRecoveryPass();
      assert.equal(pass1.resumedInPlace, 4, "working_only must wake working + activeSwarm and leave pure idle asleep");
      assert.deepEqual(sent.map((x) => x.address).sort(), ["t_agy", "t_claude", "t_open", "t_pi"]);
      assert.equal(continued.length, 4, "each woken active agent receives exactly 1 continuation prompt");

      const listed = await bootB1.listRestorable({ includeUnifloRecent: false });
      assert.ok(listed.crashRecovery, "restore.list must expose structured crashRecovery summary");
      assert.equal(listed.crashRecovery.autoResumedCount, 4);
      assert.equal(listed.crashRecovery.entries.find((e) => e.address === "t_agy")?.preCrashState, "swarm");
      assert.equal(listed.crashRecovery.entries.find((e) => e.address === "t_agy")?.continued, true);
      bootB1.stop();

      // Same-bootId hostd restart (even if shells reset to bare again with DIFFERENT PIDs!):
      // wakeLedger MUST prevent duplicate resume & duplicate continuation within boot-next-B!
      const sameBootRestartTerms = new Map<string, HcTerminal>([
        ["t_agy", { address: "t_agy", state: "live", keep: true, pid: 910, created_ms: 100, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 910 } }],
        ["t_claude", { address: "t_claude", state: "live", keep: true, pid: 920, created_ms: 200, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 920 } }],
      ]);
      const sent2: Array<{ address: string; cmd: string }> = [];
      const continued2: Array<{ address: string; text: string; harness: string }> = [];
      const bootB2 = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now + 20_000,
          bootId: () => "boot-next-B",
          bootBucket: () => 70_010,
          terms: () => sameBootRestartTerms,
          agents: () => [
            makeAgent({ localId: "t_agy", harness: "zsh", isShell: true, cwd: dir }),
            makeAgent({ localId: "t_claude", harness: "zsh", isShell: true, cwd: dir }),
          ],
          sent: sent2,
          continued: continued2,
          autoResumeMode: () => "working_only",
        }),
      );
      const pass2 = await bootB2.runRecoveryPass();
      assert.equal(pass2.resumedInPlace, 0, "same-bootId restart must NEVER duplicate-wake already woken agents");
      assert.equal(sent2.length, 0);
      assert.equal(continued2.length, 0);
      bootB2.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports cross-platform resolveSystemBootId (macOS/Linux/Windows) and honors autoResumeAfterCrash=false while exposing crashRecovery", async () => {
    assert.equal(resolveSystemBootId({ platform: "darwin", readDarwinBootId: () => "MAC-BOOT-UUID" }), "MAC-BOOT-UUID");
    assert.equal(resolveSystemBootId({ platform: "linux", readLinuxBootId: () => "linux-boot-uuid" }), "linux-boot-uuid");
    assert.equal(resolveSystemBootId({ platform: "win32", readWindowsBootId: () => "winboot:2026-12-31T00:00:00Z" }), "winboot:2026-12-31T00:00:00Z");
    assert.match(
      resolveSystemBootId({ platform: "win32", now: () => 1_796_500_000_000, uptimeSec: () => 3600 }) ?? "",
      /^winboot:\d+$/,
    );

    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      let now = 1_796_500_000_000;
      const preTerms = new Map<string, HcTerminal>([
        ["t_opt", { address: "t_opt", state: "live", keep: true, pid: 10, created_ms: 100, cwd: dir, foreground: { argv: ["codex", "resume", "codex-opt-9999"], cwd: dir, pid: 11 } }],
      ]);
      const preAgents = [
        makeAgent({ localId: "t_opt", harness: "codex", status: "working", title: "Paused Task", sessionKey: "codex:codex-opt-9999", cwd: dir }),
      ];
      const before = new AgentSessionRestorer(
        makeBaseDeps(statePath, { now: () => now, bootId: () => "boot-x1", bootBucket: () => 80_000, terms: () => preTerms, agents: () => preAgents }),
      );
      before.observe(preTerms, preAgents);
      before.stop();

      const sent: Array<{ address: string; cmd: string }> = [];
      const postTerms = new Map<string, HcTerminal>([
        ["t_opt", { address: "t_opt", state: "live", keep: true, pid: 99, created_ms: 100, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 99 } }],
      ]);
      const after = new AgentSessionRestorer(
        makeBaseDeps(statePath, {
          now: () => now + 60_000,
          bootId: () => "boot-x2",
          bootBucket: () => 80_010,
          terms: () => postTerms,
          agents: () => [makeAgent({ localId: "t_opt", harness: "zsh", isShell: true, cwd: dir })],
          sent,
          autoResumeAfterCrash: () => false,
        }),
      );
      const pass = await after.runRecoveryPass();
      assert.equal(pass.resumedInPlace, 0);
      assert.equal(sent.length, 0);
      const listed = await after.listRestorable({ includeUnifloRecent: false });
      assert.equal(listed.autoResumeAfterCrash, false);
      assert.equal(listed.crashRecovery?.pendingRecovery, true);
      assert.equal(listed.crashRecovery?.pendingCount, 1);
      assert.equal(listed.items[0]?.activityState, "working");
      after.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("QA #447: manual resumeSession closes the loop on wakeLedger & pendingCrashRecovery (in-place, Mode B respawn, already-live) and dismiss/forget purge ghost ledger items", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      let now = 1_796_600_000_000;
      const preTerms = new Map<string, HcTerminal>([
        ["t_inplace", { address: "t_inplace", state: "live", keep: true, pid: 10, created_ms: 101, cwd: dir, labels: { "herdr.space": "sp_a", where: "Alpha / Tab1" }, foreground: { argv: ["claude", "--resume", "claude-man-1111"], cwd: dir, pid: 11 } }],
        ["t_respawn", { address: "t_respawn", state: "live", keep: false, pid: 20, created_ms: 202, cwd: dir, labels: { "herdr.space": "sp_a", where: "Alpha / Tab2" }, foreground: { argv: ["codex", "resume", "codex-man-2222"], cwd: dir, pid: 21 } }],
        ["t_live_hit", { address: "t_live_hit", state: "live", keep: true, pid: 30, created_ms: 303, cwd: dir, labels: { "herdr.space": "sp_a", where: "Alpha / Tab3" }, foreground: { argv: ["pi", "--session", "pi-man-3333"], cwd: dir, pid: 31 } }],
        ["t_dismiss", { address: "t_dismiss", state: "live", keep: true, pid: 40, created_ms: 404, cwd: dir, labels: { "herdr.space": "sp_b", where: "Beta / Tab1" }, foreground: { argv: ["opencode", "--session", "open-dis-4444"], cwd: dir, pid: 41 } }],
        ["t_forget", { address: "t_forget", state: "live", keep: true, pid: 50, created_ms: 505, cwd: dir, labels: { "herdr.space": "sp_c", where: "Gamma / Tab1" }, foreground: { argv: ["agy", "--conversation=agy-fgt-5555"], cwd: dir, pid: 51 } }],
      ]);
      const preAgents = [
        makeAgent({ localId: "t_inplace", harness: "claude-code", status: "working", sessionKey: "claude:claude-man-1111", cwd: dir }),
        makeAgent({ localId: "t_respawn", harness: "codex", status: "working", sessionKey: "codex:codex-man-2222", cwd: dir }),
        makeAgent({ localId: "t_live_hit", harness: "pi", status: "working", sessionKey: "pi:pi-man-3333", cwd: dir }),
        makeAgent({ localId: "t_dismiss", harness: "opencode", status: "working", sessionKey: "opencode:open-dis-4444", cwd: dir }),
        makeAgent({ localId: "t_forget", harness: "antigravity", status: "working", sessionKey: "antigravity:agy-fgt-5555", cwd: dir }),
      ];
      const before = new AgentSessionRestorer(
        makeBaseDeps(statePath, { now: () => now, bootId: () => "boot-m1", bootBucket: () => 90_000, terms: () => preTerms, agents: () => preAgents }),
      );
      before.observe(preTerms, preAgents);
      before.stop();

      // Post-reboot: auto-resume initially fails because installed launchers is empty -> records failed/pending entries
      now += 60_000;
      const postTerms = new Map<string, HcTerminal>([
        ["t_inplace", { address: "t_inplace", state: "live", keep: true, pid: 110, created_ms: 101, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 110 } }],
        ["t_live_hit", { address: "t_live_hit", state: "live", keep: true, pid: 130, created_ms: 303, cwd: dir, foreground: { argv: ["pi", "--session", "pi-man-3333"], cwd: dir, pid: 131 } }],
        ["t_dismiss", { address: "t_dismiss", state: "live", keep: true, pid: 140, created_ms: 404, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 140 } }],
        ["t_forget", { address: "t_forget", state: "live", keep: true, pid: 150, created_ms: 505, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 150 } }],
      ]);
      let installed = ["gemini"]; // force no_resume_argv failure on first pass
      const postAgents = (): Agent[] => [
        makeAgent({ localId: "t_inplace", harness: "zsh", isShell: true, cwd: dir }),
        makeAgent({ localId: "t_live_hit", harness: "pi", status: "working", isShell: false, sessionKey: "pi:pi-man-3333", cwd: dir }),
        makeAgent({ localId: "t_dismiss", harness: "zsh", isShell: true, cwd: dir }),
        makeAgent({ localId: "t_forget", harness: "zsh", isShell: true, cwd: dir }),
      ];
      const sent: Array<{ address: string; cmd: string }> = [];
      const respawned: Array<{ argv: string[]; folder?: string; space?: string }> = [];
      const after = new AgentSessionRestorer({
        ...makeBaseDeps(statePath, {
          now: () => now,
          bootId: () => "boot-m2",
          bootBucket: () => 90_010,
          terms: () => postTerms,
          agents: postAgents,
          allTerms: () => [...postTerms.values()],
          sent,
          respawned,
        }),
        installedLaunchers: async () => installed,
      });

      await after.runRecoveryPass();
      const failedBefore = after.getCrashRecoverySummary();
      assert.ok((failedBefore?.failedCount ?? 0) >= 3, "failed wake entries should appear before manual retry");

      // Now launchers are available and user manually clicks 一键补唤 for in-place, Mode B respawn, and already-live
      installed = ["claude", "codex", "pi", "opencode", "agy"];
      const rInPlace = await after.resumeSession({ id: "term:t_inplace" });
      assert.equal(rInPlace.resumed.length, 1);
      const rRespawn = await after.resumeSession({ id: "term:t_respawn" });
      assert.equal(rRespawn.resumed.length, 1);
      const rAlreadyLive = await after.resumeSession({ id: "term:t_live_hit" });
      assert.equal(rAlreadyLive.skipped, 1);
      assert.ok(rAlreadyLive.existingAgent);
      await after.waitForPendingSaves();

      // Dismiss t_dismiss and forgetSpace sp_c (t_forget) -> zero ghost failed entries!
      assert.equal(after.dismissSession({ id: "term:t_dismiss" }), 1);
      after.forgetSpace("sp_c");
      await after.waitForPendingSaves();

      const summaryAfter = after.getCrashRecoverySummary();
      assert.ok(summaryAfter);
      assert.equal(summaryAfter.failedCount, 0, "all manually resumed or dismissed/forgotten failures must clear");
      assert.equal(summaryAfter.pendingCount, 0);
      assert.equal(summaryAfter.pendingRecovery, false);
      const byAddr = new Map(summaryAfter.entries.map((e) => [e.address, e]));
      assert.equal(byAddr.get("t_inplace")?.outcome, "auto_resumed");
      assert.equal(byAddr.get("t_inplace")?.reason, "manual_resumed");
      assert.equal(byAddr.get("t_respawn")?.outcome, "auto_resumed");
      assert.equal(byAddr.get("t_respawn")?.resumedAddress, rRespawn.resumed[0]?.terminal);
      assert.equal(byAddr.get("t_live_hit")?.outcome, "auto_resumed");
      assert.equal(byAddr.get("t_live_hit")?.reason, "already_live");
      assert.equal(byAddr.has("t_dismiss"), false, "dismissed entry must not linger in wakeLedger");
      assert.equal(byAddr.has("t_forget"), false, "forgotten space entry must not linger in wakeLedger");
      after.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("QA #447: syncRestoreSettings re-enabling autoResume unlocks a previously saved autoResumeAfterCrash=false", () => {
    const dir = makeTempDir();
    try {
      const cfgPath = join(dir, "hostd.json");
      const cfg: HostConfig = {
        server: "https://pocket.example.com",
        token: "tok-test-0001",
        deviceId: "dev-cfg-1",
        name: "Test Host",
        autoResume: false,
        autoResumeAfterCrash: false,
      };
      saveConfig(cfg, cfgPath);
      assert.equal(restoreSettings(cfg).autoResume, false);
      assert.equal(restoreSettings(cfg).autoContinueOnRestart, false);

      syncRestoreSettings(cfg, cfgPath, { autoResume: true });
      assert.equal(cfg.autoResume, true);
      assert.equal(cfg.autoResumeAfterCrash, true);
      assert.equal(restoreSettings(cfg).autoResume, true);
      assert.equal(restoreSettings(cfg).autoContinueOnRestart, true);

      const disk = JSON.parse(readFileSync(cfgPath, "utf8")) as HostConfig;
      assert.equal(disk.autoResume, true);
      assert.equal(disk.autoResumeAfterCrash, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
