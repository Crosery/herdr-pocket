import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import type { HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import {
  AgentSessionRestorer,
  HOST_DEFAULT_MAX_RESUMES_PER_BOOT,
  formatInPlaceResumeCommand,
  hasPendingShellInput,
  hasPriorShellPrompts,
  sortEntriesForRecovery,
  type PersistedAgentEntry,
} from "../src/sessionRestore.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "hp-priority-quiet-restore-"));
}

function makeAgent(partial: Partial<Agent> & { localId: string }): Agent {
  return {
    key: `dev-prio/hc:${partial.localId}`,
    deviceId: "dev-prio",
    source: "hc",
    harness: "antigravity",
    status: "idle",
    isShell: false,
    updatedAt: 1_797_300_000_000,
    ...partial,
  };
}

describe("Fast working-first priority recovery, fnm cd avoidance & quiet background restore", () => {
  it("persists working <-> idle active set to lightweight .running sidecar without rewriting main JSON", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "agent-restore.json");
      let clock = 1_797_300_000_000;
      const terms = new Map<string, HcTerminal>([
        ["t_w", { address: "t_w", state: "live", keep: true, pid: 100, created_ms: 1000, cwd: dir }],
      ]);
      const restorer = new AgentSessionRestorer({
        statePath,
        getTerminals: () => terms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...terms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_new" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity"],
        collectAgents: () => [],
        log: () => {},
        now: () => clock,
        bootBucket: () => 50_000,
        saveDebounceMs: 5,
      });

      const idleAgent = makeAgent({
        localId: "t_w",
        harness: "antigravity",
        status: "idle",
        sessionKey: "antigravity:11111111-1111-1111-1111-111111111111",
        cwd: dir,
      });
      restorer.observe(terms, [idleAgent]);
      restorer.flushSave(true);

      const rawMainAfterIdle = readFileSync(statePath, "utf8");
      const savedIdle = JSON.parse(rawMainAfterIdle) as { entries: Record<string, PersistedAgentEntry> };
      assert.equal(savedIdle.entries.t_w?.lastStatus, "idle");

      // Transition idle -> working persists active working set into `.running` sidecar WITHOUT rewriting main structural JSON!
      clock += 5_000;
      const workingAgent = { ...idleAgent, status: "working" as const };
      restorer.observe(terms, [workingAgent]);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(readFileSync(statePath, "utf8"), rawMainAfterIdle, "main state JSON stays untouched on status churn");

      // Simulate sudden power loss (no stop() called!) -> fresh restorer MUST load `lastStatus === "working"` from sidecar!
      const afterPowerLoss = new AgentSessionRestorer({
        statePath,
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_new" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity"],
        collectAgents: () => [],
        log: () => {},
        now: () => clock + 30_000,
        bootBucket: () => 50_020,
      });
      assert.equal(afterPowerLoss.getEntriesSnapshot().t_w?.lastStatus, "working");
      assert.equal(afterPowerLoss.getEntriesSnapshot().t_w?.lastWorkingAt, clock);
      afterPowerLoss.stop();

      // Transition working -> done clears the active working sidecar cleanly!
      clock += 40_000;
      restorer.observe(terms, [{ ...idleAgent, status: "done" }]);
      await new Promise((r) => setTimeout(r, 25));
      const afterDoneLoss = new AgentSessionRestorer({
        statePath,
        getTerminals: () => new Map(),
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [],
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_new" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity"],
        collectAgents: () => [],
        log: () => {},
        now: () => clock + 30_000,
        bootBucket: () => 50_020,
      });
      assert.equal(afterDoneLoss.getEntriesSnapshot().t_w?.lastStatus, "idle");
      afterDoneLoss.stop();
      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("formatInPlaceResumeCommand skips redundant cd when terminal is already in cwd and uses cd -q for zsh", () => {
    const argv = ["/Users/dev/.local/bin/agy", "--conversation=a919d7e1-d34e-4f7f-8d59-ba8719d4a9d5"];
    // Same cwd -> no `cd` at all, preventing fnm `--use-on-cd` interactive `[y/N]:` hang!
    assert.equal(
      formatInPlaceResumeCommand(argv, "/Users/dev/work_file/guanshi", "/Users/dev/work_file/guanshi/", false, "zsh"),
      "/Users/dev/.local/bin/agy --conversation=a919d7e1-d34e-4f7f-8d59-ba8719d4a9d5",
    );
    // Different cwd in zsh -> `cd -q` skips chpwd version-manager prompts
    assert.equal(
      formatInPlaceResumeCommand(argv, "/Users/dev/work_file/guanshi", "/Users/dev", false, "zsh"),
      "cd -q /Users/dev/work_file/guanshi && /Users/dev/.local/bin/agy --conversation=a919d7e1-d34e-4f7f-8d59-ba8719d4a9d5",
    );
    // Different cwd in bash -> standard POSIX `cd`
    assert.equal(
      formatInPlaceResumeCommand(argv, "/Users/dev/work_file/guanshi", "/Users/dev", false, "bash"),
      "cd /Users/dev/work_file/guanshi && /Users/dev/.local/bin/agy --conversation=a919d7e1-d34e-4f7f-8d59-ba8719d4a9d5",
    );
  });

  it("recovers ALL previously working sessions FIRST ahead of 50 idle sessions, never starves under 32-cap, skips redundant Uniflo HTTP calls, and tags only non-working as quiet", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "storm-priority.json");
      const now = 1_797_320_000_000;
      const entries: Record<string, PersistedAgentEntry> = {};
      const postTerms = new Map<string, HcTerminal>();
      const postAgents: Agent[] = [];

      // 45 older-inserted idle sessions with NEWER lastSeenAt timestamps than working sessions!
      for (let i = 0; i < 45; i += 1) {
        const addr = `t_idle_${String(i).padStart(2, "0")}`;
        const sid = `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        entries[addr] = {
          address: addr,
          createdMs: 10_000 + i,
          shellPid: 200 + i,
          keep: true,
          cwd: dir,
          harness: "codex",
          lastStatus: "idle",
          sessionKey: `codex:${sid}`,
          sessionId: sid,
          cachedResumeArgv: ["codex", "resume", sid],
          lastSeenAt: now - 1_000,
        };
        postTerms.set(addr, { address: addr, state: "live", keep: true, pid: 5000 + i, created_ms: 10_000 + i, cwd: dir });
        postAgents.push(makeAgent({ localId: addr, harness: "zsh", isShell: true }));
      }

      // 8 working sessions inserted LAST with older lastSeenAt — MUST STILL RECOVER IN SLOTS #1..#8!
      const workingAddrs: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        const addr = `t_work_${i}`;
        workingAddrs.push(addr);
        const sid = `30000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        entries[addr] = {
          address: addr,
          createdMs: 20_000 + i,
          shellPid: 400 + i,
          keep: true,
          cwd: dir,
          harness: i % 2 === 0 ? "antigravity" : "omp",
          lastStatus: "working",
          lastWorkingAt: now - (8 - i) * 1_000,
          sessionKey: `${i % 2 === 0 ? "antigravity" : "omp"}:${sid}`,
          sessionId: sid,
          cachedResumeArgv: i % 2 === 0 ? ["agy", `--conversation=${sid}`] : ["omp", "--resume", sid],
          lastSeenAt: now - 60_000,
        };
        postTerms.set(addr, {
          address: addr,
          state: "live",
          keep: true,
          pid: 6000 + i,
          created_ms: 20_000 + i,
          cwd: dir,
          argv: ["-zsh"],
        });
        postAgents.push(makeAgent({ localId: addr, harness: "zsh", isShell: true }));
      }

      // Verify pure sort helper puts all 8 working entries strictly first, most recently working first
      const sorted = sortEntriesForRecovery(Object.values(entries));
      assert.deepEqual(
        sorted.slice(0, 8).map((e) => e.address),
        [...workingAddrs].reverse(),
      );

      writeFileSync(
        statePath,
        JSON.stringify({ version: 1, bootBucket: 90_000, updatedAt: now, entries }, null, 2),
        "utf8",
      );

      const sentOrder: Array<{ addr: string; cmd: string }> = [];
      const quietRestored: string[] = [];
      const logs: Array<{ msg: string; data?: Record<string, unknown> }> = [];
      let unifloResumeCalls = 0;

      const restorer = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr, cmd) => {
          sentOrder.push({ addr, cmd });
        },
        snapshotTerminalTail: async () => "dev@host ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        onQuietSessionRestored: ({ address }) => {
          quietRestored.push(address);
        },
        unifloResume: async () => {
          unifloResumeCalls += 1;
          return null;
        },
        installedLaunchers: async () => ["antigravity", "omp", "codex"],
        collectAgents: () => postAgents,
        loadRatio: () => 8.0, // extreme post-boot CPU load spike
        log: (_lvl, msg, data) => logs.push({ msg, data }),
        now: () => now + 30_000,
        bootBucket: () => 90_020,
        staggerMs: 0,
      });

      // Verify fast tier-aware pacing even under 8x post-boot CPU load!
      assert.equal(restorer.computeTierRecoveryDelayMs("working", 350), 150, "working tier stays <= 150ms even at 8x CPU load");
      assert.equal(restorer.computeTierRecoveryDelayMs("background", 350), 600, "background tier stays bounded at 600ms (never 10s!)");
      assert.ok(restorer.computeTierRecoveryDelayMs("background", 1_000) <= 600, "background tier never exceeds MAX_BACKGROUND_STAGGER_MS");

      const res = await restorer.runRecoveryPass();
      assert.equal(res.resumedInPlace, 32);
      // Slots #1..#8 MUST be the 8 working sessions!
      assert.deepEqual(
        sentOrder.slice(0, 8).map((x) => x.addr),
        [...workingAddrs].reverse(),
      );
      // Cached resume argv MUST bypass per-agent Uniflo HTTP calls (0 HTTP round-trips!)
      assert.equal(unifloResumeCalls, 0, "valid cachedResumeArgv must skip per-agent Uniflo HTTP round-trip");
      // Same cwd terminals MUST NOT emit redundant `cd` commands
      assert.ok(sentOrder.every((x) => !x.cmd.startsWith("cd ")), "same-cwd terminals must not emit redundant cd");
      // ONLY the 24 background idle sessions should be tagged quiet (NEVER the 8 working ones!)
      assert.equal(quietRestored.length, 24);
      assert.ok(quietRestored.every((a) => a.startsWith("t_idle_")));
      assert.ok(workingAddrs.every((a) => !quietRestored.includes(a)));
      // Structured latency telemetry must be emitted
      const finishLog = logs.find((l) => l.msg === "auto-recovery pass finished");
      assert.ok(finishLog?.data);
      assert.equal(finishLog!.data!.resumedWorking, 8);
      assert.equal(finishLog!.data!.resumedBackground, 24);
      assert.equal(typeof finishLog!.data!.workingPhaseMs, "number");
      assert.equal(typeof finishLog!.data!.totalMs, "number");
      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("autoResumeMode='working_only' recovers ONLY previously running sessions and leaves idle sessions untouched", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "working-only.json");
      const now = 1_797_320_000_000;
      writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          bootBucket: 91_000,
          updatedAt: now,
          entries: {
            t_idle: {
              address: "t_idle",
              createdMs: 1000,
              shellPid: 10,
              keep: true,
              cwd: dir,
              harness: "codex",
              lastStatus: "idle",
              sessionKey: "codex:aaaaaaaa-1111-2222-3333-444444444444",
              sessionId: "aaaaaaaa-1111-2222-3333-444444444444",
              lastSeenAt: now,
            },
            t_work: {
              address: "t_work",
              createdMs: 1001,
              shellPid: 11,
              keep: true,
              cwd: dir,
              harness: "omp",
              lastStatus: "working",
              lastWorkingAt: now,
              sessionKey: "omp:bbbbbbbb-1111-2222-3333-444444444444",
              sessionId: "bbbbbbbb-1111-2222-3333-444444444444",
              lastSeenAt: now - 5_000,
            },
          },
        }),
        "utf8",
      );

      const sent: string[] = [];
      const postTerms = new Map<string, HcTerminal>([
        ["t_idle", { address: "t_idle", state: "live", keep: true, pid: 510, created_ms: 1000, cwd: dir }],
        ["t_work", { address: "t_work", state: "live", keep: true, pid: 511, created_ms: 1001, cwd: dir }],
      ]);
      const restorer = new AgentSessionRestorer({
        statePath,
        autoResumeMode: () => "working_only",
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          sent.push(addr);
        },
        snapshotTerminalTail: async () => "dev@host ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_new" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["codex", "omp"],
        collectAgents: () => [
          makeAgent({ localId: "t_idle", harness: "zsh", isShell: true }),
          makeAgent({ localId: "t_work", harness: "zsh", isShell: true }),
        ],
        log: () => {},
        now: () => now + 60_000,
        bootBucket: () => 91_020,
        staggerMs: 0,
      });

      const res = await restorer.runRecoveryPass();
      assert.equal(res.resumedInPlace, 1);
      assert.deepEqual(sent, ["t_work"]);
      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Host quiet-restore guard suppresses blocked/done popups on background-restored idle terminals and clears deterministically on user interaction (zero magic time windows)", async () => {
    const dir = makeTempDir();
    try {
      const host = new Host({
        config: { server: "http://127.0.0.1:9", token: "tok", deviceId: "dev-quiet", name: "mac" },
        restoreStatePath: join(dir, "restore.json"),
        autoStartUniflo: false,
        log: () => {},
      });
      host.sources.push("hc");

      const labeled: Array<{ addr: string; labels: Record<string, string> }> = [];
      host.hc.label = async (addr, labels) => {
        labeled.push({ addr, labels });
      };
      host.hc.keys = async () => {};

      // Simulate quiet background restore of `t_bg` while `t_active` was running before reboot.
      const restorerInternal = host.sessionRestorer as unknown as {
        deps: { onQuietSessionRestored?: (info: { address: string; harness: string; inPlace: boolean }) => void };
      };
      restorerInternal.deps.onQuietSessionRestored?.({ address: "t_bg", harness: "antigravity", inPlace: true });

      host.hc.terminals.set("t_bg", {
        address: "t_bg",
        state: "live",
        keep: true,
        pid: 1000,
        created_ms: 1000,
        cwd: dir,
        turn: 12,
        labels: { "herdr.seen": "11" },
        foreground: { name: "agy", argv: ["agy", "--conversation=11111111-1111-1111-1111-111111111111"], cwd: dir, pid: 1001 },
        status: { app: "antigravity", state: "blocked", kind: "permission", msg: "Approve plan" },
      });
      host.hc.terminals.set("t_active", {
        address: "t_active",
        state: "live",
        keep: true,
        pid: 2000,
        created_ms: 2000,
        cwd: dir,
        turn: 5,
        labels: { "herdr.seen": "4" },
        foreground: { name: "claude", argv: ["claude", "--resume", "22222222-2222-2222-2222-222222222222"], cwd: dir, pid: 2001 },
        status: { app: "claude-code", state: "blocked", kind: "permission", msg: "Run git push?" },
      });

      const snap1 = host.collect();
      const bg1 = snap1.find((a) => a.localId === "t_bg");
      const active1 = snap1.find((a) => a.localId === "t_active");

      assert.equal(bg1?.status, "idle", "quietly restored background session must NOT report blocked/需要你处理");
      assert.equal(bg1?.statusKind, undefined);
      assert.equal(bg1?.interaction, undefined);
      assert.equal(bg1?.restoredQuiet, true);

      // Previously active (non-quiet) session MUST still report blocked normally!
      assert.equal(active1?.status, "blocked");
      assert.equal(active1?.restoredQuiet, undefined);

      // When `t_bg` reports `done` from startup turn bump (`turn=12 > seen=11`), hostd silently syncs `herdr.seen=12` and keeps it `idle`!
      host.hc.terminals.get("t_bg")!.status = { app: "antigravity", state: "done" };
      const snap2 = host.collect();
      const bg2 = snap2.find((a) => a.localId === "t_bg");
      assert.equal(bg2?.status, "idle");
      assert.equal(bg2?.restoredQuiet, true);
      assert.equal(host.hc.terminals.get("t_bg")!.labels?.["herdr.seen"], "12");
      assert.ok(labeled.some((l) => l.addr === "t_bg" && l.labels["herdr.seen"] === "12"));

      // Deterministic causal clear: user explicitly sends keys via RPC -> guard clears immediately!
      host.agents = snap2;
      const hostInternal = host as unknown as { handlers: Record<string, (p: unknown) => Promise<unknown>> };
      await hostInternal.handlers["terminal.keys"]!({
        agent: bg2!.key,
        keys: ["enter"],
      });
      host.hc.terminals.get("t_bg")!.status = { app: "antigravity", state: "blocked", kind: "question", msg: "Confirm deploy?" };
      const snap3 = host.collect();
      const bg3 = snap3.find((a) => a.localId === "t_bg");
      assert.equal(bg3?.status, "blocked", "after real user interaction, genuine blocked prompts alert normally");
      assert.equal(bg3?.restoredQuiet, undefined);

      host.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("back-to-back reboots within 2 minutes (<5m bootBucket drift) still detect reboot via kernel bootId and recover >10m old entries", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "rapid-reboot.json");
      const now = 1_797_324_500_000;
      // Entry last seen 25 minutes ago, previously on boot UUID A (bootBucket 29955406).
      writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          bootBucket: 29_955_406,
          bootId: "BOOT-UUID-AAA",
          updatedAt: now - 120_000,
          entries: {
            t4jn: {
              address: "t4jn",
              createdMs: 1000,
              shellPid: 1366,
              keep: true,
              cwd: dir,
              harness: "antigravity",
              lastStatus: "idle",
              sessionKey: "antigravity:a919d7e1-d34e-4f7f-8d59-ba8719d4a9d5",
              sessionId: "a919d7e1-d34e-4f7f-8d59-ba8719d4a9d5",
              lastSeenAt: now - 25 * 60_000,
              observedBareShellPid: 1366,
            },
          },
        }),
        "utf8",
      );

      const sent: Array<{ addr: string; cmd: string }> = [];
      const postTerms = new Map<string, HcTerminal>([
        ["t4jn", { address: "t4jn", state: "live", keep: true, pid: 1346, created_ms: 1000, cwd: dir, argv: ["-zsh"] }],
      ]);
      // Rebooted only 2 minutes later (bootBucket 29955408, diff=2 < 5!), but kernel bootId changed to BOOT-UUID-BBB!
      const restorer = new AgentSessionRestorer({
        statePath,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr, cmd) => {
          sent.push({ addr, cmd });
        },
        snapshotTerminalTail: async () => "dev@mac ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["antigravity"],
        collectAgents: () => [makeAgent({ localId: "t4jn", harness: "zsh", isShell: true })],
        log: () => {},
        now: () => now,
        bootBucket: () => 29_955_408,
        bootId: () => "BOOT-UUID-BBB",
        staggerMs: 0,
      });

      const res = await restorer.runRecoveryPass();
      assert.equal(res.resumedInPlace, 1, "kernel bootId change MUST recognize rapid back-to-back reboot (<5m)");
      assert.equal(sent.length, 1);
      assert.equal(sent[0]?.addr, "t4jn");
      assert.ok(!sent[0]!.cmd.startsWith("cd "), "same-cwd resume must not emit redundant cd");
      restorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B1 + B2 + B3: Host default 128 budget recovers 45+ sessions without 32-cap truncation, skips redundant hc ls refreshes, logs skipReasons, and never poisons bare shells after a long recovery pass", async () => {
    const dir = makeTempDir();
    try {
      const statePath = join(dir, "large-reboot.json");
      let clock = 1_797_330_000_000;
      const entries: Record<string, PersistedAgentEntry> = {};
      const postTerms = new Map<string, HcTerminal>();
      const postAgents: Agent[] = [];

      for (let i = 0; i < 45; i += 1) {
        const addr = `t_b${String(i).padStart(2, "0")}`;
        const sid = `40000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        entries[addr] = {
          address: addr,
          createdMs: 50_000 + i,
          shellPid: 300 + i,
          keep: true,
          cwd: dir,
          harness: i % 3 === 0 ? "omp" : i % 3 === 1 ? "codex" : "antigravity",
          lastStatus: i < 3 ? "working" : "idle",
          ...(i < 3 ? { lastWorkingAt: clock - i * 1_000 } : {}),
          sessionKey: `${i % 3 === 0 ? "omp" : i % 3 === 1 ? "codex" : "antigravity"}:${sid}`,
          sessionId: sid,
          cachedResumeArgv:
            i % 3 === 0 ? ["omp", "--resume", sid] : i % 3 === 1 ? ["codex", "resume", sid] : ["agy", `--conversation=${sid}`],
          lastSeenAt: clock - 5_000,
        };
        postTerms.set(addr, { address: addr, state: "live", keep: true, pid: 7000 + i, created_ms: 50_000 + i, cwd: dir, argv: ["-zsh"] });
        postAgents.push(makeAgent({ localId: addr, harness: "zsh", isShell: true }));
      }
      writeFileSync(
        statePath,
        JSON.stringify({ version: 1, bootBucket: 80_000, bootId: "BOOT-1", updatedAt: clock, entries }, null, 2),
        "utf8",
      );

      let refreshCalls = 0;
      const sent: string[] = [];
      const restorer45 = new AgentSessionRestorer({
        statePath,
        maxResumesPerBoot: HOST_DEFAULT_MAX_RESUMES_PER_BOOT,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {
          refreshCalls += 1;
        },
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async (addr) => {
          sent.push(addr);
        },
        snapshotTerminalTail: async () => "󰀵 crosery  ~/work_file/Taproom   17:32 \n ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["omp", "codex", "antigravity"],
        collectAgents: () => postAgents,
        loadRatio: () => 21.7, // real macOS M4 Pro boot spike (load 304 / 14 cores)
        log: () => {},
        now: () => clock,
        bootBucket: () => 80_001,
        bootId: () => "BOOT-2",
        staggerMs: 0,
      });

      // Under extreme boot spike (loadRatio 21.7), tier delays stay strictly bounded (<=150ms working, <=600ms bg)
      assert.ok(restorer45.computeTierRecoveryDelayMs("working", 300) <= 150);
      assert.ok(restorer45.computeTierRecoveryDelayMs("background", 300) <= 600);

      const res45 = await restorer45.runRecoveryPass();
      assert.equal(res45.resumedInPlace, 45, "Host 128 budget MUST recover all 45/45 sessions (zero dropped at 32)");
      assert.deepEqual(sent.slice(0, 3), ["t_b00", "t_b01", "t_b02"], "working sessions still recover strictly first");
      assert.equal(refreshCalls, 1, "fast recovery pass must NOT call redundant refreshLiveTerminals 45 times");
      restorer45.stop();

      // B2 regression: simulate a capped pass that takes 90s (> abandonedShellRetireMs = 60s)
      const statePath2 = join(dir, "capped-obsbare.json");
      writeFileSync(
        statePath2,
        JSON.stringify({ version: 1, bootBucket: 80_000, bootId: "BOOT-1", updatedAt: clock, entries }, null, 2),
        "utf8",
      );
      const logs: Array<{ msg: string; data?: Record<string, unknown> }> = [];
      const capped = new AgentSessionRestorer({
        statePath: statePath2,
        maxResumesPerBoot: 5,
        abandonedShellRetireMs: 60_000,
        getTerminals: () => postTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => [...postTerms.values()],
        setKeep: async () => {},
        sendToTerminal: async () => {
          // Simulate slow pass taking 20s per agent (5 * 20s = 100s > 60s retireMs)
          clock += 20_000;
        },
        snapshotTerminalTail: async () => "dev@mac ~ % ",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["omp", "codex", "antigravity"],
        collectAgents: () => postAgents,
        log: (_level, msg, data) => logs.push({ msg, data }),
        now: () => clock,
        bootBucket: () => 80_001,
        bootId: () => "BOOT-2",
        staggerMs: 0,
      });

      // Boot observe records bareNewShellSince at clock=T0
      capped.observe(postTerms, postAgents);
      const resCap = await capped.runRecoveryPass();
      assert.equal(resCap.resumedInPlace, 5);
      const finishLog = logs.find((l) => l.msg === "auto-recovery pass finished");
      assert.equal((finishLog?.data?.skipReasons as Record<string, number> | undefined)?.capReached, 40);

      // Right after the 100s pass ends (clock = T0 + 101s), observe() MUST NOT poison unrecovered shells with obsBare!
      clock += 1_000;
      capped.observe(postTerms, postAgents);
      assert.equal(
        capped.getEntriesSnapshot().t_b10?.observedBareShellPid,
        undefined,
        "time spent waiting in recovery queue must NEVER poison remaining bare shells with observedBareShellPid",
      );

      // Only after a FULL 60s of post-recovery abandonment (T0 + 162s) should it retire
      clock += 61_000;
      capped.observe(postTerms, postAgents);
      assert.equal(capped.getEntriesSnapshot().t_b10?.observedBareShellPid, 7010);
      capped.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("B4 + B5 + B6 + B7: detects Nerd Font prompts, marks herdr-core self-restored idle agents quiet, prunes dead unidentified keep:false entries, cleans orphan .tmp files, and mirrors restore logs in Host", async () => {
    const dir = makeTempDir();
    try {
      // B5: Nerd Font Oh-My-Posh / Powerlevel10k prompt glyph `` (U+F432)
      const bareNerd = "Using Node v26.13.0\n\n󰀵 crosery  ~/work_file/Taproom   17:32 \n ";
      assert.equal(hasPendingShellInput(bareNerd), false, "bare Nerd Font prompt must allow in-place resume");
      assert.equal(hasPriorShellPrompts(bareNerd), false, "single Nerd Font prompt is not prior history");
      assert.equal(hasPendingShellInput(`${bareNerd}git status`), true, "typed input after  must block auto-resume");
      assert.equal(
        hasPriorShellPrompts(" ls\nREADME.md\n󰀵 crosery  ~/work_file/Taproom \n "),
        true,
        "two  prompts indicate prior shell commands",
      );

      // B6: Orphan stale `.tmp.*` file cleanup + keep fresh `.tmp.*` intact
      const statePath = join(dir, "agent-restore.json");
      const staleTmp = `${statePath}.bak.tmp.24158.1797324319559`;
      const freshTmp = `${statePath}.tmp.99999.fresh`;
      const now = Date.now();
      writeFileSync(staleTmp, "{}", "utf8");
      utimesSync(staleTmp, new Date(now - 10 * 60_000), new Date(now - 10 * 60_000));
      writeFileSync(freshTmp, "{}", "utf8");

      writeFileSync(
        statePath,
        JSON.stringify(
          {
            version: 1,
            bootBucket: 90_000,
            bootId: "BOOT-A",
            updatedAt: now - 30_000,
            entries: {
              t_core_idle: {
                address: "t_core_idle",
                createdMs: 1000,
                shellPid: 111,
                keep: true,
                cwd: dir,
                harness: "claude-code",
                lastStatus: "idle",
                sessionKey: "claude:50000000-0000-4000-8000-000000000001",
                lastSeenAt: now - 30_000,
              },
              t_core_work: {
                address: "t_core_work",
                createdMs: 1001,
                shellPid: 112,
                keep: true,
                cwd: dir,
                harness: "omp",
                lastStatus: "working",
                lastWorkingAt: now - 30_000,
                sessionKey: "omp:50000000-0000-4000-8000-000000000002",
                lastSeenAt: now - 30_000,
              },
              t_dead_ephemeral: {
                address: "t_dead_ephemeral",
                createdMs: 1002,
                shellPid: 9999,
                keep: false,
                cwd: dir,
                harness: "codex",
                lastStatus: "idle",
                lastSeenAt: now - 12 * 60 * 60 * 1000,
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );

      const quietNotified: string[] = [];
      let listAllCalls = 0;
      const liveTerms = new Map<string, HcTerminal>([
        [
          "t_core_idle",
          {
            address: "t_core_idle",
            state: "live",
            keep: true,
            pid: 901,
            created_ms: 1000,
            cwd: dir,
            foreground: { argv: ["claude", "--resume", "50000000-0000-4000-8000-000000000001"], pid: 951 },
          },
        ],
        [
          "t_core_work",
          {
            address: "t_core_work",
            state: "live",
            keep: true,
            pid: 902,
            created_ms: 1001,
            cwd: dir,
            foreground: { argv: ["omp", "--resume", "50000000-0000-4000-8000-000000000002"], pid: 952 },
          },
        ],
      ]);
      const liveAgents: Agent[] = [
        makeAgent({ localId: "t_core_idle", harness: "claude-code", status: "done", sessionKey: "claude:50000000-0000-4000-8000-000000000001" }),
        makeAgent({ localId: "t_core_work", harness: "omp", status: "idle", sessionKey: "omp:50000000-0000-4000-8000-000000000002" }),
      ];

      const restorer = new AgentSessionRestorer({
        statePath,
        onQuietSessionRestored: ({ address }) => quietNotified.push(address),
        getTerminals: () => liveTerms,
        refreshLiveTerminals: async () => {},
        listAllTerminals: async () => {
          listAllCalls += 1;
          return [...liveTerms.values()];
        },
        setKeep: async () => {},
        sendToTerminal: async () => {},
        snapshotTerminalTail: async () => "",
        respawnTerminal: async () => ({ space: "", tab: "", terminal: "t_x" }),
        unifloResume: async () => null,
        installedLaunchers: async () => ["claude", "omp", "codex"],
        collectAgents: () => liveAgents,
        log: () => {},
        now: () => now,
        bootBucket: () => 90_000,
        bootId: () => "BOOT-A",
        staggerMs: 0,
      });

      assert.equal(existsSync(staleTmp), false, "stale orphan .tmp file from power loss must be cleaned up on startup");
      assert.equal(existsSync(freshTmp), true, "fresh .tmp file (<5m) must not be touched");

      // B4: herdr-core self-restored previously-idle agent triggers quiet suppression, while previously-working does NOT
      restorer.observe(liveTerms, liveAgents);
      assert.deepEqual(quietNotified, ["t_core_idle"]);

      // B6: restore.list skips spawning `hc ls --all` for unidentified dead keep:false entries and prunes them
      await restorer.listRestorable({ includeUnifloRecent: false });
      assert.equal(listAllCalls, 0, "dead unidentified keep:false entry must NOT force expensive listAllTerminals RPC");
      assert.equal(restorer.getEntriesSnapshot().t_dead_ephemeral, undefined, "dead unidentified keep:false entry pruned");
      restorer.stop();

      // B7: Host.note() mirrors kind === "restore" directly to hostd local log sink
      const mirrored: string[] = [];
      const host = new Host({
        config: { server: "http://127.0.0.1:1", token: "tok", deviceId: "dev-log", name: "Log Host" },
        restoreStatePath: join(dir, "host-log-restore.json"),
        log: (line) => mirrored.push(line),
      });
      host.note("info", "restore", "auto-recovery pass finished", { resumedWorking: 3, totalMs: 1200 });
      assert.ok(
        mirrored.some((l) => l.includes("[restore.info] auto-recovery pass finished") && l.includes('"resumedWorking":3')),
        "restore telemetry MUST mirror to local hostd.log",
      );
      host.sessionRestorer.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
