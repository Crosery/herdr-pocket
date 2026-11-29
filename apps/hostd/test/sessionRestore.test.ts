import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import {
  AgentSessionRestorer,
  buildFallbackResumeArgv,
  extractSafeFlags,
  extractSessionIdFromArgv,
  formatResumeShellCommand,
  hasPendingShellInput,
  hasPriorShellPrompts,
  isActualBareShell,
  mergeSafeFlags,
  type PersistedAgentEntry,
} from "../src/sessionRestore.ts";
import type { HcTerminal } from "../src/hc.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "hp-session-restore-"));
}

function makeAgent(partial: Partial<Agent> & { localId: string }): Agent {
  return {
    key: `dev1/hc:${partial.localId}`,
    deviceId: "dev1",
    source: "hc",
    harness: "claude-code",
    status: "idle",
    isShell: false,
    updatedAt: Date.now(),
    ...partial,
  };
}

describe("sessionRestore helpers", () => {
  it("extracts allowlisted Claude flags and rejects unknown/malformed ones", () => {
    assert.deepEqual(
      extractSafeFlags("claude-code", [
        "claude",
        "--permission-mode",
        "bypassPermissions",
        "--model",
        "claude-opus-5-5[1m]",
        "--dangerously-skip-permissions",
        "--prompt",
        "rm -rf /",
        "--model",
        "bad;whoami",
      ]),
      [
        "--permission-mode",
        "bypassPermissions",
        "--model",
        "claude-opus-5-5[1m]",
        "--dangerously-skip-permissions",
      ],
    );
    assert.deepEqual(extractSafeFlags("omp", ["omp", "--permission-mode", "bypassPermissions"]), []);
  });

  it("extracts session IDs from multi-harness foreground argv", () => {
    assert.equal(
      extractSessionIdFromArgv(["claude", "--resume", "359a01c7-2e14-4587-a6a6-0475db4e49cb"]),
      "359a01c7-2e14-4587-a6a6-0475db4e49cb",
    );
    assert.equal(
      extractSessionIdFromArgv(["agy", "--conversation=086fb063-3c3c-4e63-b85a-58148517c9fa"]),
      "086fb063-3c3c-4e63-b85a-58148517c9fa",
    );
    assert.equal(extractSessionIdFromArgv(["codex", "resume", "abc12345-dead"]), "abc12345-dead");
    assert.equal(extractSessionIdFromArgv(["codex", "resume", "--last"]), undefined);
    assert.equal(extractSessionIdFromArgv(["claude", "--resume", "-r"]), undefined);
    assert.equal(extractSessionIdFromArgv(["claude", "--resume", "bad;rm -rf /"]), undefined);
  });

  it("builds fallback resume commands for all major harnesses and rejects invalid IDs", () => {
    assert.deepEqual(
      buildFallbackResumeArgv({
        harness: "antigravity",
        sessionKey: "antigravity:086fb063-3c3c-4e63-b85a-58148517c9fa",
      }),
      ["agy", "--conversation=086fb063-3c3c-4e63-b85a-58148517c9fa"],
    );

    assert.deepEqual(
      buildFallbackResumeArgv({
        harness: "claude-code",
        sessionKey: "claude:359a01c7-2e14-4587-a6a6-0475db4e49cb",
        safeFlags: ["--permission-mode", "bypassPermissions"],
      }),
      ["claude", "--permission-mode", "bypassPermissions", "--resume", "359a01c7-2e14-4587-a6a6-0475db4e49cb"],
    );

    assert.equal(
      buildFallbackResumeArgv({
        harness: "claude-code",
        sessionKey: "claude:bad$(whoami)",
      }),
      null,
    );
  });

  it("merges preserved safe flags into Uniflo resume argv without duplicating flags", () => {
    assert.deepEqual(
      mergeSafeFlags(
        ["claude", "--resume", "sess-1234"],
        ["--permission-mode", "bypassPermissions", "--model", "claude-opus-5-5[1m]"],
      ),
      [
        "claude",
        "--permission-mode",
        "bypassPermissions",
        "--model",
        "claude-opus-5-5[1m]",
        "--resume",
        "sess-1234",
      ],
    );
    assert.deepEqual(
      mergeSafeFlags(
        ["claude", "--model", "sonnet", "--resume", "sess-1234"],
        ["--model", "opus", "--permission-mode", "bypassPermissions"],
      ),
      ["claude", "--permission-mode", "bypassPermissions", "--model", "sonnet", "--resume", "sess-1234"],
    );
  });

  it("shell-quotes arguments safely and detects pending shell prompt input", () => {
    const cmd = formatResumeShellCommand(
      ["claude", "--model", "claude-opus-5-5[1m]", "--resume", "abc-1234"],
      "/tmp/my project's dir",
      false,
    );
    assert.equal(cmd, "cd '/tmp/my project'\\''s dir' && claude --model 'claude-opus-5-5[1m]' --resume abc-1234");
    assert.equal(hasPendingShellInput("dev@workstation ~ % "), false);
    assert.equal(hasPendingShellInput("dev@workstation ~ ❯"), false);
    assert.equal(hasPendingShellInput("dev@workstation ~ % git status"), true);
    // Oh-My-Zsh default robbyrussell prompt, git dirty marker, and RPROMPT spacing
    assert.equal(hasPendingShellInput("➜  herdr-pocket git:(main) ✗ "), false);
    assert.equal(hasPendingShellInput("➜  herdr-pocket git:(main) ✗        14:32:01"), false);
    assert.equal(hasPendingShellInput("➜  herdr-pocket git:(main) ✗ git diff"), true);
    assert.equal(hasPendingShellInput("PS C:\\Users\\dev\\repo> "), false);
    assert.equal(hasPendingShellInput("PS C:\\Users\\dev\\repo> npm test"), true);
    assert.equal(hasPriorShellPrompts("Last login: Sun Nov 29\ndev@workstation ~ % "), false);
    assert.equal(hasPriorShellPrompts("Battery: 85% [Discharging]\n# Notes\n> input box\ndev@workstation ~ % "), false);
    assert.equal(hasPriorShellPrompts("dev@workstation ~ % ls\nREADME.md\ndev@workstation ~ % "), true);
  });
});

describe("AgentSessionRestorer lifecycle and crash recovery", () => {
  it("self-heals keep:false workspace terminals once while skipping child subagents", async () => {
    const dir = makeTempDir();
    try {
      const keepCalls: Array<[string, boolean]> = [];
      const terms = new Map<string, HcTerminal>([
        ["t1gg", { address: "t1gg", state: "live", keep: false, pid: 100, created_ms: 1000, labels: { "herdr.space": "sp1", where: "dev" } }],
        ["t1child", { address: "t1child", state: "live", keep: false, parent: "t1gg", pid: 101, created_ms: 1001 }],
        ["t1kept", { address: "t1kept", state: "live", keep: true, pid: 102, created_ms: 1002, labels: { "herdr.space": "sp1" } }],
      ]);
      const agents: Agent[] = [
        makeAgent({ localId: "t1gg", harness: "antigravity", sessionKey: "antigravity:086fb063-3c3c-4e63-b85a-58148517c9fa", cwd: dir }),
        makeAgent({ localId: "t1kept", harness: "sh", isShell: true }),
      ];

      const restorer = new AgentSessionRestorer({
        statePath: join(dir, "restore.json"),
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async (addr, on) => {
          keepCalls.push([addr, on]);
        },
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "user@host ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude", "omp", "antigravity"],
        collectAgents: () => agents,
        log: () => {},
        saveDebounceMs: 10,
      });

      restorer.observe(terms, agents);
      restorer.observe(terms, agents);
      await new Promise((r) => setTimeout(r, 25));

      assert.deepEqual(keepCalls, [["t1gg", true]]);
      const saved = JSON.parse(readFileSync(join(dir, "restore.json"), "utf8")) as {
        entries: Record<string, PersistedAgentEntry>;
      };
      assert.equal(saved.entries.t1gg?.harness, "antigravity");
      assert.equal(saved.entries.t1gg?.sessionKey, "antigravity:086fb063-3c3c-4e63-b85a-58148517c9fa");
      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resumes revived keep:true shells when outer shellPid changed, skips manual exits, pending input, and duplicates", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "restore.json");
      const clock = 1_795_000_000_000;
      const boot = 29_910_000;

      const preTerms = new Map<string, HcTerminal>([
        [
          "t_claude",
          {
            address: "t_claude",
            state: "live",
            keep: true,
            pid: 500,
            created_ms: 1000,
            cwd: dir,
            labels: { "herdr.space": "sp1", where: "proj / 1" },
            foreground: { argv: ["claude", "--permission-mode", "bypassPermissions"], cwd: dir, pid: 501 },
          },
        ],
        [
          "t_agy",
          {
            address: "t_agy",
            state: "live",
            keep: true,
            pid: 600,
            created_ms: 2000,
            cwd: dir,
            labels: { "herdr.space": "sp2", where: "proj / 2" },
          },
        ],
        [
          "t_typing",
          {
            address: "t_typing",
            state: "live",
            keep: true,
            pid: 700,
            created_ms: 3000,
            cwd: dir,
          },
        ],
        [
          "t_manual",
          {
            address: "t_manual",
            state: "live",
            keep: true,
            pid: 800,
            created_ms: 4000,
            cwd: dir,
          },
        ],
      ]);
      const preAgents: Agent[] = [
        makeAgent({ localId: "t_claude", harness: "claude-code", sessionKey: "claude:11111111-1111-1111-1111-111111111111", cwd: dir }),
        makeAgent({ localId: "t_agy", harness: "antigravity", sessionKey: "antigravity:22222222-2222-2222-2222-222222222222", cwd: dir }),
        makeAgent({ localId: "t_typing", harness: "omp", sessionKey: "omp:33333333-3333-3333-3333-333333333333", cwd: dir }),
        makeAgent({ localId: "t_manual", harness: "omp", sessionKey: "omp:44444444-4444-4444-4444-444444444444", cwd: dir }),
      ];

      const before = new AgentSessionRestorer({
        statePath,
        getTerminals: () => preTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...preTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude", "omp", "antigravity"],
        collectAgents: () => preAgents,
        log: () => {},
        now: () => clock,
        bootBucket: () => boot,
      });
      before.observe(preTerms, preAgents);
      before.stop();

      const sent: Array<{ addr: string; cmd: string }> = [];
      const postTerms = new Map<string, HcTerminal>([
        ["t_claude", { address: "t_claude", state: "live", keep: true, pid: 1500, created_ms: 1000, cwd: dir }],
        ["t_agy", { address: "t_agy", state: "live", keep: true, pid: 1600, created_ms: 2000, cwd: dir }],
        ["t_typing", { address: "t_typing", state: "live", keep: true, pid: 1700, created_ms: 3000, cwd: dir }],
        ["t_manual", { address: "t_manual", state: "live", keep: true, pid: 800, created_ms: 4000, cwd: dir }],
      ]);
      const postAgents: Agent[] = [
        makeAgent({ localId: "t_claude", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_agy", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_typing", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_manual", harness: "zsh", isShell: true }),
      ];

      const after = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr, cmd) => {
          sent.push({ addr, cmd });
        },
        snapshotTerminalTail: async (addr) => (addr === "t_typing" ? "user@mac ~ % ls -la" : "user@mac ~ % "),
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async (key) => {
          if (key.startsWith("claude:")) {
            return { supported: true, argv: ["claude", "--resume", "11111111-1111-1111-1111-111111111111"], cwd: dir };
          }
          if (key.startsWith("antigravity:")) {
            return { supported: true, argv: ["agy", "--conversation=22222222-2222-2222-2222-222222222222"], cwd: dir };
          }
          return null;
        },
        installedLaunchers: async () => ["claude", "omp", "antigravity"],
        collectAgents: () => postAgents,
        log: () => {},
        now: () => clock,
        bootBucket: () => boot,
        staggerMs: 0,
      });

      const res1 = await after.runRecoveryPass();
      assert.equal(res1.resumedInPlace, 2);
      assert.deepEqual(sent.map((x) => x.addr).sort(), ["t_agy", "t_claude"]);
      assert.match(sent.find((x) => x.addr === "t_claude")?.cmd ?? "", /--permission-mode bypassPermissions/);
      assert.match(sent.find((x) => x.addr === "t_claude")?.cmd ?? "", /--resume 11111111-1111-1111-1111-111111111111/);
      assert.match(sent.find((x) => x.addr === "t_agy")?.cmd ?? "", /agy --conversation=22222222-2222-2222-2222-222222222222/);

      const res2 = await after.runRecoveryPass();
      assert.equal(res2.resumedInPlace, 0);
      assert.equal(sent.length, 2);
      after.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Mode B respawns legacy keep:false crash-killed terminals across OS reboot while skipping exit_code!=null and user-killed ones", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "restore.json");
      const now = 1_795_000_000_000;
      const preTerms = new Map<string, HcTerminal>([
        ["t_crashed", { address: "t_crashed", state: "live", keep: false, pid: 100, created_ms: 1000, cwd: dir, labels: { "herdr.space": "spA", where: "App / 1" } }],
        ["t_exited", { address: "t_exited", state: "live", keep: false, pid: 101, created_ms: 2000, cwd: dir }],
        ["t_closed", { address: "t_closed", state: "live", keep: false, pid: 102, created_ms: 3000, cwd: dir }],
      ]);
      const preAgents: Agent[] = [
        makeAgent({ localId: "t_crashed", harness: "claude-code", sessionKey: "claude:aaaa1111-1111-1111-1111-111111111111", cwd: dir, where: "App / 1" }),
        makeAgent({ localId: "t_exited", harness: "claude-code", sessionKey: "claude:bbbb2222-2222-2222-2222-222222222222", cwd: dir }),
        makeAgent({ localId: "t_closed", harness: "claude-code", sessionKey: "claude:cccc3333-3333-3333-3333-333333333333", cwd: dir }),
      ];

      const before = new AgentSessionRestorer({
        statePath,
        getTerminals: () => preTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...preTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => preAgents,
        log: () => {},
        now: () => now,
        bootBucket: () => 10_000,
      });
      before.observe(preTerms, preAgents);
      before.forgetTerminal("t_closed");
      before.stop();

      const respawnedCalls: Array<{ argv: string[]; folder?: string; space?: string; spaceName?: string; tabName?: string }> = [];
      const afterLive = new Map<string, HcTerminal>();
      const afterAll: HcTerminal[] = [
        { address: "t_crashed", state: "finished", keep: false, exit_code: null, created_ms: 1000, cwd: dir },
        { address: "t_exited", state: "finished", keep: false, exit_code: 0, created_ms: 2000, cwd: dir },
        { address: "t_closed", state: "finished", keep: false, exit_code: null, created_ms: 3000, cwd: dir },
      ];

      const after = new AgentSessionRestorer({
        statePath,
        getTerminals: () => afterLive,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => afterAll,
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async (o) => {
          respawnedCalls.push(o);
          return { space: o.space ?? "spA", tab: "tbnew", terminal: "t_revived" };
        },
        unifloResume: async (key) => ({ supported: true, argv: ["claude", "--resume", key.split(":")[1]!], cwd: dir }),
        installedLaunchers: async () => ["claude"],
        collectAgents: () => [],
        log: () => {},
        now: () => now + 60_000,
        bootBucket: () => 10_015,
        staggerMs: 0,
      });

      const res = await after.runRecoveryPass();
      assert.equal(res.respawned, 1);
      assert.equal(respawnedCalls.length, 1);
      assert.equal(respawnedCalls[0]?.space, "spA");
      assert.equal(respawnedCalls[0]?.spaceName, "App");
      assert.equal(respawnedCalls[0]?.tabName, "1");
      assert.deepEqual(respawnedCalls[0]?.argv.slice(-2), ["--resume", "aaaa1111-1111-1111-1111-111111111111"]);
      const snap = after.getEntriesSnapshot();
      assert.equal(snap.t_crashed, undefined);
      assert.equal(snap.t_revived?.keep, true);
      after.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records root Uniflo conversation (not subagent), prefetches resumeArgv, and exposes listRestorable/resumeSession/dismissSession", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "restore.json");
      const now = 1_795_500_000_000;
      const preTerms = new Map<string, HcTerminal>([
        ["t_agy", { address: "t_agy", state: "live", keep: true, pid: 200, created_ms: 5000, cwd: dir, labels: { "herdr.space": "spMain", where: "Main / 1" } }],
        ["t_rm", { address: "t_rm", state: "live", keep: false, rm: true, pid: 201, created_ms: 5001, cwd: dir }],
      ]);
      const preAgents: Agent[] = [
        makeAgent({
          localId: "t_agy",
          harness: "antigravity",
          title: "重构主会话",
          model: "gemini-4-neon",
          sessionKey: "antigravity:sub-child-1111",
          cwd: dir,
          where: "Main / 1",
        }),
      ];
      const keepCalls: string[] = [];
      const before = new AgentSessionRestorer({
        statePath,
        deviceId: () => "dev-mac",
        getTerminals: () => preTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...preTerms.values()],
        setKeep: async (addr) => {
          keepCalls.push(addr);
        },
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "user@mac ~ % ",
        respawnTerminal: async () => ({ space: "spMain", tab: "tb1", terminal: "t_new" }),
        rootSessionKey: (k) => (k === "antigravity:sub-child-1111" ? "antigravity:root-main-9999" : k),
        unifloReady: () => true,
        unifloResume: async (key) => ({
          supported: true,
          argv: key.startsWith("antigravity:") ? ["agy", `--conversation=${key.split(":")[1]}`] : ["omp", "--resume", key.split(":")[1]!],
          cwd: dir,
        }),
        installedLaunchers: async () => ["antigravity", "omp", "claude"],
        collectAgents: () => preAgents,
        log: () => {},
        now: () => now,
        bootBucket: () => 20_000,
        saveDebounceMs: 10,
      });

      before.observe(preTerms, preAgents);
      await new Promise((r) => setTimeout(r, 30));
      // Must NOT mark self-removing (`rm: true`) terminal with `keep`.
      assert.deepEqual(keepCalls, []);
      const savedEntry = before.getEntriesSnapshot().t_agy;
      assert.equal(savedEntry?.sessionKey, "antigravity:root-main-9999");
      assert.equal(savedEntry?.title, "重构主会话");
      assert.deepEqual(savedEntry?.cachedResumeArgv, ["agy", "--conversation=root-main-9999"]);
      before.stop();

      // Simulate reboot: t_agy revived as bare shell (pid 900 != 200), plus Uniflo has a stopped OMP session from earlier.
      const postTerms = new Map<string, HcTerminal>([
        ["t_agy", { address: "t_agy", state: "live", keep: true, pid: 900, created_ms: 5000, cwd: dir }],
      ]);
      const postAgents: Agent[] = [makeAgent({ localId: "t_agy", harness: "zsh", isShell: true })];
      const sent: Array<[string, string]> = [];
      const respawned: Array<{ argv: string[]; folder?: string }> = [];

      const after = new AgentSessionRestorer({
        statePath,
        deviceId: () => "dev-mac",
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr, cmd) => {
          sent.push([addr, cmd]);
        },
        snapshotTerminalTail: async () => "user@mac ~ % ",
        respawnTerminal: async (o) => {
          respawned.push({ argv: o.argv, folder: o.folder });
          return { space: "spOmp", tab: "tbOmp", terminal: "t_omp_new" };
        },
        rootSessionKey: (k) => k,
        unifloReady: () => true,
        listRecentUnifloSessions: async () => [
          {
            key: "omp:01a20cae-b11e-77f0-84eb-b62f138d27bb",
            harness: "omp",
            title: "V7 失落会话",
            cwd: dir,
            status: "idle",
            updatedAt: now - 3600_000,
          },
          {
            key: "claude:subagent-should-hide",
            harness: "claude",
            title: "Subagent",
            cwd: dir,
            parent: "claude:some-root",
            status: "idle",
            updatedAt: now - 1000,
          },
        ],
        unifloResume: async (key) => ({
          supported: true,
          argv: key.startsWith("omp:") ? ["omp", "--resume", key.split(":")[1]!] : ["agy", `--conversation=${key.split(":")[1]}`],
          cwd: dir,
        }),
        installedLaunchers: async () => ["antigravity", "omp", "claude"],
        collectAgents: () => postAgents,
        log: () => {},
        now: () => now + 60_000,
        bootBucket: () => 20_010,
        staggerMs: 0,
      });

      const listed = await after.listRestorable({ includeUnifloRecent: true });
      assert.equal(listed.trackedLostCount, 1);
      assert.equal(listed.items.length, 2);
      assert.equal(listed.items[0]?.id, "term:t_agy");
      assert.equal(listed.items[0]?.reason, "shell_reset");
      assert.equal(listed.items[1]?.id, "uniflo:omp:01a20cae-b11e-77f0-84eb-b62f138d27bb");
      assert.equal(listed.items[1]?.source, "uniflo_recent");

      // Resume tracked agy in-place
      const r1 = await after.resumeSession({ id: "term:t_agy" });
      assert.equal(r1.resumed.length, 1);
      assert.equal(r1.resumed[0]?.inPlace, true);
      assert.equal(r1.resumed[0]?.agent, "dev-mac/hc:t_agy");
      assert.match(sent[0]?.[1] ?? "", /agy --conversation=root-main-9999/);

      // Resume Uniflo recent OMP session (spawns new kept terminal)
      const r2 = await after.resumeSession({ id: "uniflo:omp:01a20cae-b11e-77f0-84eb-b62f138d27bb" });
      assert.equal(r2.resumed.length, 1);
      assert.equal(r2.resumed[0]?.inPlace, false);
      assert.equal(r2.resumed[0]?.terminal, "t_omp_new");
      assert.deepEqual(respawned[0]?.argv.slice(-2), ["--resume", "01a20cae-b11e-77f0-84eb-b62f138d27bb"]);

      // Dismiss tracked entry
      assert.equal(after.dismissSession({ id: "term:t_agy" }), 1);
      assert.equal(after.getEntriesSnapshot().t_agy, undefined);
      after.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BLOCKER #1: refuses Mode A auto-resume on abandoned shells (>10m non-reboot, prior prompts, or observedBareShellPid) while still resuming overnight OS reboots", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "restore.json");
      const t0 = 1_796_000_000_000;
      const preTerms = new Map<string, HcTerminal>([
        ["t_abandoned", { address: "t_abandoned", state: "live", keep: true, pid: 100, created_ms: 1000, cwd: dir }],
        ["t_used", { address: "t_used", state: "live", keep: true, pid: 101, created_ms: 2000, cwd: dir }],
      ]);
      const preAgents: Agent[] = [
        makeAgent({ localId: "t_abandoned", harness: "claude-code", sessionKey: "claude:1111aaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", cwd: dir }),
        makeAgent({ localId: "t_used", harness: "claude-code", sessionKey: "claude:2222bbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", cwd: dir }),
      ];

      const before = new AgentSessionRestorer({
        statePath,
        getTerminals: () => preTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...preTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => preAgents,
        log: () => {},
        now: () => t0,
        bootBucket: () => 50_000,
      });
      before.observe(preTerms, preAgents);
      before.stop();

      // Case A: Non-reboot hostd restart 8 hours later -> t_abandoned exceeds 10-min non-reboot cap, must NOT auto-resume.
      const sentNonReboot: string[] = [];
      const postTerms = new Map<string, HcTerminal>([
        ["t_abandoned", { address: "t_abandoned", state: "live", keep: true, pid: 200, created_ms: 1000, cwd: dir }],
        ["t_used", { address: "t_used", state: "live", keep: true, pid: 201, created_ms: 2000, cwd: dir }],
      ]);
      const postAgents: Agent[] = [
        makeAgent({ localId: "t_abandoned", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_used", harness: "zsh", isShell: true }),
      ];
      const after8h = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          sentNonReboot.push(addr);
        },
        snapshotTerminalTail: async (addr) =>
          addr === "t_used" ? "dev@box ~ % ls\nREADME.md\ndev@box ~ % " : "dev@box ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => postAgents,
        log: () => {},
        now: () => t0 + 8 * 60 * 60_000,
        bootBucket: () => 50_000,
        staggerMs: 0,
      });
      const rNonReboot = await after8h.runRecoveryPass();
      assert.equal(rNonReboot.resumedInPlace, 0);
      assert.deepEqual(sentNonReboot, []);
      // observedBareShellPid must now be persisted for pid 200 / 201
      assert.equal(after8h.getEntriesSnapshot().t_abandoned?.observedBareShellPid, 200);
      after8h.stop();

      // Case B: Overnight OS crash + FileVault unlock 7.5 hours later on a fresh boot -> MUST auto-resume clean shell,
      // while still refusing t_used which already shows >= 2 shell prompts!
      const statePath2 = join(dir, "restore-reboot.json");
      const before2 = new AgentSessionRestorer({
        statePath: statePath2,
        getTerminals: () => preTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...preTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => preAgents,
        log: () => {},
        now: () => t0,
        bootBucket: () => 50_000,
      });
      before2.observe(preTerms, preAgents);
      before2.stop();

      const sentReboot: string[] = [];
      const afterReboot = new AgentSessionRestorer({
        statePath: statePath2,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          sentReboot.push(addr);
        },
        snapshotTerminalTail: async (addr) =>
          addr === "t_used" ? "dev@box ~ % ls\nREADME.md\ndev@box ~ % " : "dev@box ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => postAgents,
        log: () => {},
        now: () => t0 + 7.5 * 60 * 60_000,
        bootBucket: () => 50_450,
        staggerMs: 0,
      });
      const rReboot = await afterReboot.runRecoveryPass();
      assert.equal(rReboot.resumedInPlace, 1);
      assert.deepEqual(sentReboot, ["t_abandoned"]);
      afterReboot.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BLOCKER #2: manual /exit cleans up via one-shot timer with zero extra events AND never resurrects after immediate shutdown + reboot", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "restore-exit.json");
      let clock = 1_796_100_000_000;
      const terms = new Map<string, HcTerminal>([
        ["t_only", { address: "t_only", state: "live", keep: true, pid: 300, created_ms: 1000, cwd: dir }],
      ]);
      let agents: Agent[] = [
        makeAgent({ localId: "t_only", harness: "claude-code", sessionKey: "claude:3333cccc-cccc-cccc-cccc-cccccccccccc", cwd: dir }),
      ];

      // Part 1: Immediate shutdown 2s after `/exit` (before grace expires) -> reboot must NOT resurrect.
      const beforeShutdown = new AgentSessionRestorer({
        statePath,
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => agents,
        log: () => {},
        now: () => clock,
        bootBucket: () => 60_000,
        sameShellExitGraceMs: 15_000,
      });
      beforeShutdown.observe(terms, agents);
      // User runs `/exit` -> same pid 300 returns to bare shell
      agents = [makeAgent({ localId: "t_only", harness: "zsh", isShell: true })];
      clock += 1000;
      beforeShutdown.observe(terms, agents);
      // User shuts down 2s later (grace not yet elapsed)
      clock += 2000;
      beforeShutdown.stop();

      const sentAfterReboot: string[] = [];
      const rebootTerms = new Map<string, HcTerminal>([
        ["t_only", { address: "t_only", state: "live", keep: true, pid: 999, created_ms: 1000, cwd: dir }],
      ]);
      const afterReboot = new AgentSessionRestorer({
        statePath,
        getTerminals: () => rebootTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...rebootTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          sentAfterReboot.push(addr);
        },
        snapshotTerminalTail: async () => "dev@box ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => [makeAgent({ localId: "t_only", harness: "zsh", isShell: true })],
        log: () => {},
        now: () => clock + 60_000,
        bootBucket: () => 60_010,
        staggerMs: 0,
      });
      const rr = await afterReboot.runRecoveryPass();
      assert.equal(rr.resumedInPlace, 0);
      assert.deepEqual(sentAfterReboot, []);
      const listed = await afterReboot.listRestorable({ includeUnifloRecent: false });
      assert.equal(listed.trackedLostCount, 0);
      afterReboot.stop();

      // Part 2: One-shot timer deletes entry automatically with ZERO subsequent observe() calls.
      const statePath2 = join(dir, "restore-timer.json");
      let liveAgents2: Agent[] = [
        makeAgent({ localId: "t_only", harness: "claude-code", sessionKey: "claude:4444dddd-dddd-dddd-dddd-dddddddddddd", cwd: dir }),
      ];
      const timerRestorer = new AgentSessionRestorer({
        statePath: statePath2,
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => liveAgents2,
        log: () => {},
        sameShellExitGraceMs: 40,
        saveDebounceMs: 10,
      });
      timerRestorer.observe(terms, liveAgents2);
      assert.ok(timerRestorer.getEntriesSnapshot().t_only);
      liveAgents2 = [makeAgent({ localId: "t_only", harness: "zsh", isShell: true })];
      timerRestorer.observe(terms, liveAgents2);
      // Do NOT call observe() again; wait for one-shot grace timer to fire.
      await new Promise((r) => setTimeout(r, 90));
      assert.equal(timerRestorer.getEntriesSnapshot().t_only, undefined);
      timerRestorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("BLOCKER #3: single-item resumeSession never spawns duplicate when terminal is already running or recently launched", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "restore-dedup.json");
      const terms = new Map<string, HcTerminal>([
        ["t5", { address: "t5", state: "live", keep: true, pid: 100, created_ms: 1000, cwd: dir }],
      ]);
      let agents: Agent[] = [
        makeAgent({ localId: "t5", harness: "claude-code", sessionKey: "claude:5555eeee-eeee-eeee-eeee-eeeeeeeeeeee", cwd: dir }),
      ];
      const sent: string[] = [];
      const spawned: string[] = [];

      const r = new AgentSessionRestorer({
        statePath,
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          sent.push(addr);
        },
        snapshotTerminalTail: async () => "dev@box ~ % ",
        respawnTerminal: async () => {
          spawned.push("spawned");
          return { space: "sp1", tab: "tb1", terminal: "t_dup" };
        },
        unifloResume: async () => ({ supported: true, argv: ["claude", "--resume", "5555eeee-eeee-eeee-eeee-eeeeeeeeeeee"], cwd: dir }),
        installedLaunchers: async () => ["claude"],
        collectAgents: () => agents,
        log: () => {},
        staggerMs: 0,
      });
      r.observe(terms, agents);

      // Case A: Agent is already running inside t5 (even before Uniflo binds sessionKey!) -> MUST skip, NOT respawn!
      agents = [makeAgent({ localId: "t5", harness: "claude-code", isShell: false, cwd: dir })];
      const dup1 = await r.resumeSession({ id: "term:t5" });
      assert.equal(dup1.resumed.length, 0);
      assert.equal(dup1.skipped, 1);
      assert.equal(spawned.length, 0);

      // Case B: t5 is a bare shell, user double-clicks "恢复" twice before Uniflo indexes PID -> launches ONCE only!
      agents = [makeAgent({ localId: "t5", harness: "zsh", isShell: true })];
      const [c1, c2] = await Promise.all([
        r.resumeSession({ id: "term:t5" }),
        r.resumeSession({ id: "term:t5" }),
      ]);
      assert.equal(c1.resumed.length + c2.resumed.length, 1);
      assert.equal(c1.skipped + c2.skipped, 1);
      assert.equal(sent.length, 1);
      assert.equal(spawned.length, 0);
      r.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("PERF & MINOR checks: zero disk writes on volatile status churn, ignores vim/ssh, handles docs.json restoredApp bare shells, and respects installedLaunchers", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "restore-perf.json");
      let now = 1_796_200_000_000;
      const terms = new Map<string, HcTerminal>([
        ["t_claude", { address: "t_claude", state: "live", keep: true, pid: 100, created_ms: 1000, cwd: dir, foreground: { argv: ["claude"], cwd: dir, pid: 101 } }],
        ["t_vim", { address: "t_vim", state: "live", keep: true, pid: 102, created_ms: 1002, cwd: dir, foreground: { argv: ["vim", "a.ts"], cwd: dir, pid: 103 } }],
      ]);
      const baseAgents: Agent[] = [
        makeAgent({ localId: "t_claude", harness: "claude-code", status: "working", title: "Step 1", sessionKey: "claude:6666ffff-ffff-ffff-ffff-ffffffffffff", cwd: dir }),
        makeAgent({ localId: "t_vim", harness: "vim", status: "idle", isShell: false, cwd: dir }),
      ];

      const r = new AgentSessionRestorer({
        statePath,
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "dev@box ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => baseAgents,
        log: () => {},
        now: () => now,
        bootBucket: () => 70_000,
        saveDebounceMs: 15,
      });

      // First observe records t_claude and skips non-agent t_vim
      r.observe(terms, baseAgents);
      await new Promise((res) => setTimeout(res, 35));
      assert.ok(r.getEntriesSnapshot().t_claude);
      assert.equal(r.getEntriesSnapshot().t_vim, undefined);
      const firstDiskRaw = readFileSync(statePath, "utf8");

      // Volatile status/title churn must NOT rewrite disk file
      for (let i = 0; i < 5; i += 1) {
        now += 5_000;
        r.observe(terms, [
          makeAgent({
            localId: "t_claude",
            harness: "claude-code",
            status: i % 2 === 0 ? "idle" : "working",
            title: `Tick ${i}`,
            sessionKey: "claude:6666ffff-ffff-ffff-ffff-ffffffffffff",
            cwd: dir,
          }),
        ]);
      }
      await new Promise((res) => setTimeout(res, 35));
      assert.equal(readFileSync(statePath, "utf8"), firstDiskRaw);

      // docs.json restoredApp check: terminal foreground is `-zsh` and t.status is undefined,
      // even though HcAdapter.toAgent marked agent.isShell = false -> isActualBareShell MUST return true!
      const revivedTerm: HcTerminal = {
        address: "t_claude",
        state: "live",
        keep: true,
        pid: 900,
        created_ms: 1000,
        foreground: { argv: ["-zsh"], cwd: dir, pid: 900 },
      };
      const fakeNonShellAgent = makeAgent({ localId: "t_claude", harness: "claude-code", isShell: false });
      assert.equal(isActualBareShell(revivedTerm, fakeNonShellAgent), true);

      // installedLaunchers check: uninstalled gemini must report canResume: false
      const termsUninstalled = new Map<string, HcTerminal>([
        ["t_gem", { address: "t_gem", state: "live", keep: true, pid: 10, created_ms: 1, cwd: dir }],
      ]);
      const agentsUninstalled = [
        makeAgent({ localId: "t_gem", harness: "gemini", sessionKey: "gemini:7777aaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", cwd: dir }),
      ];
      r.observe(termsUninstalled, agentsUninstalled);
      const postGem = new Map<string, HcTerminal>([
        ["t_gem", { address: "t_gem", state: "live", keep: true, pid: 20, created_ms: 1, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 20 } }],
      ]);
      const rCheck = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postGem,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postGem.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => [makeAgent({ localId: "t_gem", harness: "zsh", isShell: true })],
        log: () => {},
        now: () => now + 5_000,
        bootBucket: () => 70_000,
      });
      r.stop();
      // Re-create after r.stop() persisted t_gem
      const rCheck2 = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postGem,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postGem.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => [makeAgent({ localId: "t_gem", harness: "zsh", isShell: true })],
        log: () => {},
        now: () => now + 5_000,
        bootBucket: () => 70_000,
      });
      const listed = await rCheck2.listRestorable({ includeUnifloRecent: false });
      const gemItem = listed.items.find((x) => x.address === "t_gem");
      assert.ok(gemItem);
      assert.equal(gemItem.canResume, false);
      rCheck.stop();
      rCheck2.stop();

      // MINOR #1 & #2: cleanly exited (exit_code=0) or stale finished_ms terminals are excluded from crash_lost & Mode B
      const statePath3 = join(dir, "restore-cleanexit.json");
      const baseTerms3 = new Map<string, HcTerminal>([
        ["t_clean", { address: "t_clean", state: "live", keep: false, pid: 10, created_ms: 10, cwd: dir }],
        ["t_stale_fin", { address: "t_stale_fin", state: "live", keep: false, pid: 11, created_ms: 11, cwd: dir }],
      ]);
      const baseAgents3 = [
        makeAgent({ localId: "t_clean", harness: "claude-code", sessionKey: "claude:8888aaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", cwd: dir }),
        makeAgent({ localId: "t_stale_fin", harness: "claude-code", sessionKey: "claude:9999bbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", cwd: dir }),
      ];
      const before3 = new AgentSessionRestorer({
        statePath: statePath3,
        getTerminals: () => baseTerms3,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...baseTerms3.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => baseAgents3,
        log: () => {},
        now: () => now,
        bootBucket: () => 80_000,
      });
      before3.observe(baseTerms3, baseAgents3);
      before3.stop();

      const after3 = new AgentSessionRestorer({
        statePath: statePath3,
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [
          { address: "t_clean", state: "finished", keep: false, exit_code: 0, reason: "exited", created_ms: 10, finished_ms: now + 1_000 },
          { address: "t_stale_fin", state: "finished", keep: false, exit_code: null, reason: "stopped_by_restart", created_ms: 11, finished_ms: now - 600_000 },
        ],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => {
          throw new Error("should not respawn cleanly exited or stale finished terminals");
        },
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => [],
        log: () => {},
        now: () => now + 60_000,
        bootBucket: () => 80_010,
        staggerMs: 0,
      });
      const listed3 = await after3.listRestorable({ includeUnifloRecent: false });
      assert.equal(listed3.trackedLostCount, 0);
      const rec3 = await after3.runRecoveryPass();
      assert.equal(rec3.respawned, 0);
      after3.stop();

      // Round 2 MINOR #1, #2, #9:
      // - cursor-agent is tracked;
      // - idle > 60m live hc restart while hostd stays running DOES auto-resume;
      // - running a normal command (e.g. `git`) in a revived shell immediately retires observedBareShellPid even after `clear`.
      const statePath4 = join(dir, "restore-r2.json");
      let t4 = 1_797_000_000_000;
      let terms4 = new Map<string, HcTerminal>([
        ["t_idle", { address: "t_idle", state: "live", keep: true, pid: 100, created_ms: 100, cwd: dir }],
        ["t_used2", { address: "t_used2", state: "live", keep: true, pid: 101, created_ms: 101, cwd: dir }],
        ["t_cur", { address: "t_cur", state: "live", keep: true, pid: 102, created_ms: 102, cwd: dir }],
      ]);
      let agents4: Agent[] = [
        makeAgent({ localId: "t_idle", harness: "claude-code", sessionKey: "claude:aaaa9999-1111-1111-1111-111111111111", cwd: dir }),
        makeAgent({ localId: "t_used2", harness: "claude-code", sessionKey: "claude:bbbb9999-2222-2222-2222-222222222222", cwd: dir }),
        makeAgent({ localId: "t_cur", harness: "cursor-agent", cwd: dir }),
      ];
      const sent4: string[] = [];
      const r4 = new AgentSessionRestorer({
        statePath: statePath4,
        getTerminals: () => terms4,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms4.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          sent4.push(addr);
        },
        snapshotTerminalTail: async () => "dev@box ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => agents4,
        log: () => {},
        now: () => t4,
        bootBucket: () => 90_000,
        settleMs: 10_000,
        staggerMs: 0,
      });
      r4.observe(terms4, agents4);
      assert.ok(r4.getEntriesSnapshot().t_cur);

      // 60 minutes pass with zero hc events, then hc restarts live while hostd stays running:
      t4 += 60 * 60_000;
      terms4 = new Map<string, HcTerminal>([
        ["t_idle", { address: "t_idle", state: "live", keep: true, pid: 200, created_ms: 100, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 200 } }],
        ["t_used2", { address: "t_used2", state: "live", keep: true, pid: 201, created_ms: 101, cwd: dir, foreground: { argv: ["git", "status"], cwd: dir, pid: 202 } }],
      ]);
      agents4 = [
        makeAgent({ localId: "t_idle", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_used2", harness: "git", isShell: false }),
      ];
      r4.observe(terms4, agents4);
      assert.equal(r4.getEntriesSnapshot().t_used2?.observedBareShellPid, 201);

      // User runs `clear` in t_used2 so it returns to a 1-prompt bare shell -> must STILL stay retired!
      terms4.set("t_used2", { address: "t_used2", state: "live", keep: true, pid: 201, created_ms: 101, cwd: dir, foreground: { argv: ["-zsh"], cwd: dir, pid: 201 } });
      agents4 = [
        makeAgent({ localId: "t_idle", harness: "zsh", isShell: true }),
        makeAgent({ localId: "t_used2", harness: "zsh", isShell: true }),
      ];
      r4.observe(terms4, agents4);
      const rec4 = await r4.runRecoveryPass();
      assert.equal(rec4.resumedInPlace, 1);
      assert.deepEqual(sent4, ["t_idle"]);
      r4.stop();

      // Linux bootId reboot detection: distinct bootId triggers reboot even when bootBucket stays equal
      const statePath5 = join(dir, "restore-bootid.json");
      const terms5 = new Map<string, HcTerminal>([
        ["t_bid", { address: "t_bid", state: "live", keep: false, pid: 10, created_ms: 10, cwd: dir }],
      ]);
      const agents5 = [
        makeAgent({ localId: "t_bid", harness: "claude-code", sessionKey: "claude:cccc9999-3333-3333-3333-333333333333", cwd: dir }),
      ];
      const before5 = new AgentSessionRestorer({
        statePath: statePath5,
        getTerminals: () => terms5,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms5.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "tnew" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude"],
        collectAgents: () => agents5,
        log: () => {},
        now: () => t4,
        bootBucket: () => 95_000,
        bootId: () => "boot-uuid-aaa",
      });
      before5.observe(terms5, agents5);
      before5.stop();

      let bidRespawned = 0;
      const after5 = new AgentSessionRestorer({
        statePath: statePath5,
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [
          { address: "t_bid", state: "finished", keep: false, exit_code: null, reason: "stopped_by_restart", created_ms: 10 },
        ],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => {
          bidRespawned += 1;
          return { space: "sp1", tab: "tb1", terminal: "t_bid_new" };
        },
        unifloResume: async () => ({ supported: true, argv: ["claude", "--resume", "cccc9999-3333-3333-3333-333333333333"], cwd: dir }),
        installedLaunchers: async () => ["claude"],
        collectAgents: () => [],
        log: () => {},
        now: () => t4 + 30_000,
        bootBucket: () => 95_000,
        bootId: () => "boot-uuid-bbb",
        staggerMs: 0,
      });
      const rec5 = await after5.runRecoveryPass();
      assert.equal(rec5.respawned, 1);
      assert.equal(bidRespawned, 1);
      after5.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
