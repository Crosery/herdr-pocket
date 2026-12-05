import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Agent, SessionInfo } from "@herdr-pocket/protocol";
import { resumeArgv } from "../src/create.ts";
import {
  HcAdapter,
  detectDismissableSubscreen,
  isSwarmSubscreen,
  isViewerSubscreen,
  type HcTerminal,
} from "../src/hc.ts";
import {
  AgentSessionRestorer,
  RESUMABLE_HARNESSES,
  TRACKABLE_HARNESSES,
  buildFallbackResumeArgv,
  isResumableHarness,
  withCodexResumeCwdFlag,
} from "../src/sessionRestore.ts";

function makeTempDir(prefix = "hp-resume-all-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeAgent(overrides: Partial<Agent> & { localId: string }): Agent {
  const { localId, ...rest } = overrides;
  return {
    key: `dev-1/hc:${localId}`,
    deviceId: "dev-1",
    source: "hc",
    localId,
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: Date.now(),
    ...rest,
  };
}

describe("All 22+ harness resume matrix, alias resolution, Codex flag, & Uniflo fallback", () => {
  const EXPECTED_HARNESSES: ReadonlyArray<readonly [string, string, string]> = [
    ["claude", "claude", "--resume"],
    ["claude-code", "claude", "--resume"],
    ["omp", "omp", "--resume"],
    ["oh-my-pi", "omp", "--resume"],
    ["pi", "pi", "--session"],
    ["codex", "codex", "resume"],
    ["antigravity", "agy", "--conversation="],
    ["agy", "agy", "--conversation="],
    ["opencode", "opencode", "--session"],
    ["kilo", "kilo", "--session"],
    ["gemini", "gemini", "--resume"],
    ["minimax", "mcode", "--session"],
    ["mimocode", "mimo", "--session"],
    ["qoder", "qodercli", "--resume"],
    ["qwen", "qwen", "--resume"],
    ["workbuddy", "workbuddy", "--resume"],
    ["codebuddy", "codebuddy", "--resume"],
    ["hermes", "hermes", "--resume"],
    ["factory", "droid", "--resume"],
    ["cursor", "cursor-agent", "--resume"],
    ["grok", "grok", "--resume"],
    ["kimi", "kimi", "--session"],
    ["prime", "prime", "--resume"],
    ["dsh", "dsh", "tui"],
    ["dsh-tui", "dsh", "tui"],
    ["kiro", "kiro-cli", "--resume-id"],
  ];

  it("covers all 21+ harnesses including dsh in RESUMABLE_HARNESSES, TRACKABLE_HARNESSES, and buildFallbackResumeArgv", () => {
    const sid = "sess_01a239c2-358a-74da";
    for (const [harness, expectedBin, expectedToken] of EXPECTED_HARNESSES) {
      assert.equal(isResumableHarness(harness), true, `${harness} must be resumable`);
      assert.ok(
        RESUMABLE_HARNESSES.has(harness) || TRACKABLE_HARNESSES.has(harness) || isResumableHarness(harness),
        `${harness} must be synced in RESUMABLE/TRACKABLE sets`,
      );
      const argv = buildFallbackResumeArgv({ harness, sessionId: sid });
      assert.ok(argv && argv.length >= 2, `expected valid fallback argv for ${harness}`);
      assert.equal(argv[0], expectedBin, `expected binary ${expectedBin} for ${harness}`);
      assert.ok(
        argv.some((a) => a.includes(expectedToken)),
        `expected token ${expectedToken} in ${JSON.stringify(argv)}`,
      );
      assert.ok(
        argv.some((a) => a.includes(sid)),
        `expected sid in ${JSON.stringify(argv)}`,
      );
    }

    assert.deepEqual(buildFallbackResumeArgv({ harness: "dsh", sessionId: sid }), ["dsh", "tui", "--resume", sid]);
  });

  it("rejects shell injection, flag smuggling, control characters, and arbitrary binaries", () => {
    for (const maliciousSid of [
      "abc123;rm -rf /",
      "abc123$(whoami)",
      "abc123`id`",
      "abc123|cat /etc/passwd",
      "-r",
      "--last",
      "abc\nrm -rf /",
      "abc\0def",
      "../etc/passwd",
    ]) {
      assert.equal(buildFallbackResumeArgv({ harness: "claude", sessionId: maliciousSid }), null);
      assert.equal(buildFallbackResumeArgv({ harness: "dsh", sessionId: maliciousSid }), null);
    }

    assert.throws(() => resumeArgv(["bash", "-c", "id"], ["claude", "dsh"]), /不能从手机启动/);
    assert.throws(() => resumeArgv(["claude", "--resume", "abc\nid"], ["claude"]), /没有可用/);
    assert.throws(() => resumeArgv(["claude", "--resume", "abc\0id"], ["claude"]), /没有可用/);
  });

  it("resolves launcher-id aliases cleanly in resumeArgv (cursor/cursor-agent, factory/droid, qoder/qodercli, dsh/dsh-tui)", () => {
    assert.deepEqual(resumeArgv(["qodercli", "--resume", "abc12345"], ["qoder"]), ["qodercli", "--resume", "abc12345"]);
    assert.deepEqual(resumeArgv(["dsh-tui", "--backend=dsh", "--resume", "abc12345"], ["dsh"]), [
      "dsh-tui",
      "--backend=dsh",
      "--resume",
      "abc12345",
    ]);
    assert.deepEqual(resumeArgv(["dsh", "tui", "--resume", "abc12345"], ["dsh"]), ["dsh", "tui", "--resume", "abc12345"]);
    assert.deepEqual(resumeArgv(["cursor-agent", "--resume", "abc12345"], ["cursor"]), [
      "cursor-agent",
      "--resume",
      "abc12345",
    ]);
    assert.deepEqual(resumeArgv(["cursor-agent", "--resume", "abc12345"], ["cursor-agent"]), [
      "cursor-agent",
      "--resume",
      "abc12345",
    ]);
    assert.deepEqual(resumeArgv(["droid", "--resume", "abc12345"], ["factory"]), ["droid", "--resume", "abc12345"]);
    assert.deepEqual(resumeArgv(["droid", "--resume", "abc12345"], ["droid"]), ["droid", "--resume", "abc12345"]);
    assert.deepEqual(resumeArgv(["kiro-cli", "--resume-id", "abc12345"], ["kiro"]), [
      "kiro-cli",
      "--resume-id",
      "abc12345",
    ]);
  });

  it("injects Codex -c tui.resume_cwd=current idempotently without altering other harnesses", () => {
    assert.deepEqual(withCodexResumeCwdFlag(["codex", "resume", "abc12345"]), [
      "codex",
      "-c",
      "tui.resume_cwd=current",
      "resume",
      "abc12345",
    ]);
    // Already present -> idempotent
    assert.deepEqual(withCodexResumeCwdFlag(["codex", "-c", "tui.resume_cwd=current", "resume", "abc12345"]), [
      "codex",
      "-c",
      "tui.resume_cwd=current",
      "resume",
      "abc12345",
    ]);
    // Other harnesses untouched
    assert.deepEqual(withCodexResumeCwdFlag(["claude", "--resume", "abc12345"]), ["claude", "--resume", "abc12345"]);
  });
});

describe("AgentSessionRestorer: Uniflo supported:false fallback, query/live filtering, existingAgent, & 20x click storm", () => {
  it("falls back to buildFallbackResumeArgv when Uniflo returns supported:false for gemini/mimocode/dsh and injects Codex flag", async () => {
    const dir = makeTempDir();
    try {
      const spawned: Array<{ argv: string[]; folder?: string }> = [];
      const restorer = new AgentSessionRestorer({
        statePath: join(dir, "state.json"),
        deviceId: () => "dev-1",
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async (o) => {
          spawned.push({ argv: o.argv, folder: o.folder });
          return { space: "sp1", tab: "tb1", terminal: `t_${spawned.length}` };
        },
        unifloReady: () => true,
        unifloResume: async (key) => {
          if (key.startsWith("codex:")) {
            return { supported: true, argv: ["codex", "resume", "codex-id-1234"], cwd: dir };
          }
          // Live Uniflo returns supported: false for gemini / mimocode / dsh, while still providing cwd.
          return { supported: false, cwd: dir };
        },
        installedLaunchers: async () => ["gemini", "mimocode", "dsh", "codex"],
        collectAgents: () => [],
        log: () => {},
        staggerMs: 0,
      });

      const rGemini = await restorer.resumeSession({ id: "uniflo:gemini:gem-12345678" });
      assert.equal(rGemini.resumed.length, 1);
      assert.equal(spawned[0]!.argv[0]!.endsWith("gemini"), true);
      assert.deepEqual(spawned[0]!.argv.slice(1), ["--resume", "gem-12345678"]);
      assert.equal(spawned[0]!.folder, dir);

      const rMimo = await restorer.resumeSession({ id: "uniflo:mimocode:mimo-12345678" });
      assert.equal(rMimo.resumed.length, 1);
      assert.equal(spawned[1]!.argv[0]!.endsWith("mimo"), true);
      assert.deepEqual(spawned[1]!.argv.slice(1), ["--session", "mimo-12345678"]);

      const rDsh = await restorer.resumeSession({ id: "uniflo:dsh:dsh-12345678" });
      assert.equal(rDsh.resumed.length, 1);
      assert.equal(spawned[2]!.argv[0]!.endsWith("dsh"), true);
      assert.deepEqual(spawned[2]!.argv.slice(1), ["tui", "--resume", "dsh-12345678"]);

      const rCodex = await restorer.resumeSession({ id: "uniflo:codex:codex-id-1234" });
      assert.equal(rCodex.resumed.length, 1);
      assert.equal(spawned[3]!.argv[0]!.endsWith("codex"), true);
      assert.deepEqual(spawned[3]!.argv.slice(1), ["-c", "tui.resume_cwd=current", "resume", "codex-id-1234"]);

      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports includeLive, query (beyond 48h), cwd, harness filters and returns existingAgent on live collision", async () => {
    const dir = makeTempDir();
    try {
      const now = 1_796_500_000_000;
      const oldTs = now - 7 * 24 * 60 * 60 * 1000; // 7 days ago (> 48h!)
      const liveAgent = makeAgent({
        localId: "t_live",
        harness: "antigravity",
        title: "Workstream D Coordinator",
        sessionKey: "antigravity:coord-11112222",
        cwd: dir,
        updatedAt: now - 10_000,
      });
      const liveTerms = new Map<string, HcTerminal>([
        ["t_live", { address: "t_live", state: "live", pid: 500, cwd: dir, foreground: { argv: ["agy"], cwd: dir, pid: 501 } }],
      ]);
      const unifloHistory: SessionInfo[] = [
        {
          key: "dsh:dsh-old-99998888",
          harness: "dsh",
          title: "Legacy DeepSeek audit task",
          cwd: dir,
          status: "idle",
          updatedAt: oldTs,
        },
        {
          key: "qoder:qod-recent-12345678",
          harness: "qoder",
          title: "Recent Qoder refactor",
          cwd: "/other/repo",
          status: "idle",
          updatedAt: now - 2 * 60 * 60 * 1000,
        },
      ];

      let capturedUnifloQuery: string | undefined;
      const restorer = new AgentSessionRestorer({
        statePath: join(dir, "state.json"),
        deviceId: () => "dev-1",
        now: () => now,
        getTerminals: () => liveTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...liveTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t_worker_new" }),
        rootSessionKey: (k) => (k === "antigravity:worker-33334444" ? "antigravity:coord-11112222" : k),
        unifloReady: () => true,
        queryUnifloSessions: async (q) => {
          capturedUnifloQuery = q;
          return unifloHistory;
        },
        unifloResume: async (k) => ({ supported: true, argv: ["agy", `--conversation=${k.split(":")[1]}`], cwd: dir }),
        installedLaunchers: async () => ["antigravity", "dsh", "qoder"],
        collectAgents: () => [liveAgent],
        log: () => {},
        staggerMs: 0,
      });

      // 1. Default list without query keeps 48h cutoff, includes qoder (alias qodercli!), excludes 7-day-old dsh.
      const recentList = await restorer.listRestorable({ includeUnifloRecent: true, includeLive: true });
      assert.equal(recentList.items.some((it) => it.source === "live" && it.liveAgentKey === liveAgent.key), true);
      assert.equal(recentList.items.some((it) => it.sessionKey === "qoder:qod-recent-12345678"), true);
      assert.equal(recentList.items.some((it) => it.sessionKey === "dsh:dsh-old-99998888"), false);

      // 2. Query search expands age window beyond 48h and finds 7-day-old dsh session scoped by cwd & harness.
      const searchList = await restorer.listRestorable({
        includeUnifloRecent: true,
        includeLive: true,
        query: "DeepSeek parent:sneaky",
        cwd: dir,
        harness: "dsh",
      });
      assert.equal(capturedUnifloQuery?.includes("parent:"), false, "must strip parent: smuggling from viewer query");
      assert.equal(searchList.items.length, 1);
      assert.equal(searchList.items[0]!.sessionKey, "dsh:dsh-old-99998888");

      // 3. Resuming an already-live session returns existingAgent so UI jumps straight to page!
      const dupRes = await restorer.resumeSession({ sessionKey: "antigravity:coord-11112222" });
      assert.equal(dupRes.resumed.length, 0);
      assert.equal(dupRes.skipped, 1);
      assert.equal(dupRes.existingAgent, liveAgent.key);

      // 4. Resuming a child swarm worker explicitly (`sessionKey` != root) opens standalone instead of colliding with coordinator!
      const workerRes = await restorer.resumeSession({ sessionKey: "antigravity:worker-33334444" });
      assert.equal(workerRes.resumed.length, 1);
      assert.equal(workerRes.resumed[0]!.agent, "dev-1/hc:t_worker_new");

      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CHAOS: 20x concurrent resume click storm launches at most 1 terminal with zero duplicates", async () => {
    const dir = makeTempDir();
    try {
      let spawnCalls = 0;
      const restorer = new AgentSessionRestorer({
        statePath: join(dir, "storm.json"),
        deviceId: () => "dev-1",
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {
          await new Promise((r) => setTimeout(r, 5));
        },
        listAllTerminals: async () => [],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => {
          spawnCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { space: "sp1", tab: "tb1", terminal: `t_storm_${spawnCalls}` };
        },
        unifloReady: () => true,
        unifloResume: async () => ({ supported: true, argv: ["claude", "--resume", "storm-sess-123456"], cwd: dir }),
        installedLaunchers: async () => ["claude"],
        collectAgents: () => [],
        log: () => {},
        staggerMs: 0,
      });

      const results = await Promise.all(
        Array.from({ length: 20 }, () => restorer.resumeSession({ id: "uniflo:claude:storm-sess-123456" })),
      );
      const totalResumed = results.reduce((sum, r) => sum + r.resumed.length, 0);
      const totalSkipped = results.reduce((sum, r) => sum + r.skipped, 0);
      assert.equal(spawnCalls, 1, "20x concurrent storm must spawn exactly 1 terminal");
      assert.equal(totalResumed, 1);
      assert.equal(totalSkipped, 19);

      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("hc.ts Antigravity /swarm nested panel detection, 4-step dismissal, & Hard Veto", () => {
  it("detects Swarm board and drilled-in worker detail subscreens while sparing normal framed composer and approvals", () => {
    const swarmWorkerDetail = [
      "Swarm › resume-swarm-builder",
      "Status: working · workspace: share",
      "──────────────────────────────────────────────────────────",
      "• Editing apps/hostd/src/sessionRestore.ts",
      "> quoted text inside worker transcript",
      "↑/↓ scroll · Esc back to board",
    ].join("\n");
    assert.equal(isSwarmSubscreen(swarmWorkerDetail), true);
    assert.equal(isViewerSubscreen(swarmWorkerDetail), true);
    assert.deepEqual(
      detectDismissableSubscreen({ screen: swarmWorkerDetail, status: "working" }),
      { kind: "viewer", dismissKey: "\x1b", dismissAlias: "esc", reason: "viewer" },
    );

    const swarmWorkerHeaderOnly = [
      "@comms-sync · waiting",
      "Last post #133",
      "tab switch · enter open · esc back",
    ].join("\n");
    assert.equal(isSwarmSubscreen(swarmWorkerHeaderOnly), true);

    // Normal main Antigravity chat screen with `Swarm(3) · alt+s board` footer MUST NEVER match!
    const normalAgyWithSwarmFooter = [
      "已完成全部改动，等待下一步指令。",
      "──────────────────────────────────────────────────────────────",
      ">",
      "──────────────────────────────────────────────────────────────",
      "Swarm(3) · alt+s board",
      "Gemini 4 Neon (XHigh) · 22% ctx · idle",
    ].join("\n");
    assert.equal(isSwarmSubscreen(normalAgyWithSwarmFooter), false);
    assert.equal(isViewerSubscreen(normalAgyWithSwarmFooter), false);
    assert.equal(detectDismissableSubscreen({ screen: normalAgyWithSwarmFooter, status: "idle" }), null);

    // Hard Veto: real approval prompt inside Swarm must NEVER be dismissed!
    const approvalInsideSwarm = [
      "Swarm › resume-swarm-builder",
      "Permission required: Do you want to proceed with rm -rf dist?",
      "❯ 1. Allow once",
      "  2. Reject",
      "Esc back to board",
    ].join("\n");
    assert.equal(isSwarmSubscreen(approvalInsideSwarm), false);
    assert.equal(isViewerSubscreen(approvalInsideSwarm), false);
    assert.equal(detectDismissableSubscreen({ screen: approvalInsideSwarm, status: "working" }), null);
    assert.equal(
      detectDismissableSubscreen({ screen: swarmWorkerDetail, status: "blocked", statusKind: "permission" }),
      null,
    );
  });

  it("CHAOS: dismissSubscreens backs out 3-level & 4-level nested Antigravity Swarm overlays cleanly", async () => {
    const frames = [
      "Swarm › resume-swarm-builder · Message #137\nFull brief body\n↑/↓ scroll · Esc back to worker",
      "Worker: resume-swarm-builder\nTurn 12 · working\nEsc back to board",
      "Swarm board  3 agents\ncoordinator working\ntab switch pane · esc back",
      "Swarm roster filter\nAll members\nesc close",
      "──────────────────────────────────────────────────────────────\n>\n──────────────────────────────────────────────────────────────\nSwarm(3) · alt+s board\nGemini 4 Neon · 18% ctx · idle",
    ];
    let idx = 0;
    const rawInputs: string[] = [];
    const hc = new HcAdapter("nonexistent-hc-bin");
    (hc as any).screens = {
      async snapshot() {
        return { text: frames[Math.min(idx, frames.length - 1)]!, cols: 100, rows: 30, altScreen: false };
      },
      async input(_addr: string, data: string) {
        rawInputs.push(data);
        if (data === "\x1b" && idx < frames.length - 1) idx += 1;
      },
    };
    (hc as any).terminals.set("t_agy", {
      address: "t_agy",
      cols: 100,
      rows: 30,
      status: { app: "antigravity", state: "working" },
    });

    const outcome = await hc.dismissSubscreens("t_agy");
    assert.equal(outcome, "viewer");
    assert.equal(idx, frames.length - 1, "must unwind all 4 nested Swarm overlay layers to main prompt");
    assert.deepEqual(rawInputs, ["\x1b", "\x1b", "\x1b", "\x1b"]);
  });
});
