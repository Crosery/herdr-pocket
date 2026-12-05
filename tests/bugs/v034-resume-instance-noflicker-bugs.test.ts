import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { Agent, RestorableSession, SessionInfo } from "@herdr-pocket/protocol";
import { AgentSessionRestorer, buildUnifloSearchQuery } from "../../apps/hostd/src/sessionRestore.ts";

const PROTOCOL_URL = pathToFileURL(resolve(import.meta.dirname, "..", "..", "packages/protocol/src/index.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTOCOL_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { cwdMatchesTarget, mergeHostRestorableItems, selectRecoveryRows } = await import(
  "../../apps/desktop/src/lib/recoveryFilter.ts"
);
type RecoveryRowEntry = { hostId: string; hostName: string; item: RestorableSession };

function makeTempStatePath(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "hp-v034-resume-"));
  return { dir, path: join(dir, "agent-restore.json") };
}

describe("B-340-RESUME-01: Uniflo is:root + cwd: query, 90-day /resume history & exact CWD boundary", () => {
  it("buildUnifloSearchQuery always scopes to is:root, h:<harness>, and safe cwd:<path>", () => {
    assert.equal(buildUnifloSearchQuery(undefined, undefined, undefined), "is:root");
    assert.equal(
      buildUnifloSearchQuery(undefined, "codex", "/Users/dev/work/herdr-pocket"),
      "is:root h:codex cwd:/Users/dev/work/herdr-pocket",
    );
    assert.equal(
      buildUnifloSearchQuery("auth parent:evil:123", "claude", "/Users/dev/my app/repo"),
      "is:root h:claude cwd:repo auth",
    );
  });

  it("listRestorable returns 151h and 30d stopped sessions on /resume while filtering sibling-prefix CWDs", async () => {
    const tmp = makeTempStatePath();
    const now = 1_800_000_000_000;
    const queriesSeen: string[] = [];
    const sessions: SessionInfo[] = [
      {
        key: "codex:01a23f65-6b60-7cd2-a173-2c13c1504ecf",
        harness: "codex",
        title: "Sibling repo should be excluded",
        cwd: "/Users/dev/work/herdr-pocket-astra",
        updatedAt: now - 34 * 3600_000,
      },
      {
        key: "codex:01a23f00-1111-7cd2-a173-2c13c1504000",
        harness: "codex",
        title: "6-day-old target repo codex session",
        cwd: "/Users/dev/work/herdr-pocket",
        updatedAt: now - 151 * 3600_000,
      },
      {
        key: "codex:01a23eff-2222-7cd2-a173-2c13c1504999",
        harness: "codex",
        title: "30-day-old target repo codex session",
        cwd: "/Users/dev/work/herdr-pocket/apps/desktop",
        updatedAt: now - 30 * 24 * 3600_000,
      },
      {
        key: "codex:subagent-should-never-appear",
        harness: "codex",
        parent: "codex:01a23f00-1111-7cd2-a173-2c13c1504000",
        title: "Subagent",
        cwd: "/Users/dev/work/herdr-pocket",
        updatedAt: now - 1000,
      },
    ];

    const restorer = new AgentSessionRestorer({
      statePath: tmp.path,
      deviceId: () => "dev-1",
      now: () => now,
      getTerminals: () => new Map(),
      refreshLiveTerminals: async () => {},
      listAllTerminals: async () => [],
      setKeep: async () => {},
      sendToTerminal: async () => {},
      snapshotTerminalTail: async () => "",
      respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t_new" }),
      unifloReady: () => true,
      queryUnifloSessions: async (q) => {
        if (q) queriesSeen.push(q);
        return sessions;
      },
      unifloResume: async () => null,
      installedLaunchers: async () => ["codex", "claude", "antigravity"],
      collectAgents: () => [],
      log: () => {},
    });

    try {
      const listed = await restorer.listRestorable({
        includeUnifloRecent: true,
        includeLive: true,
        cwd: "/Users/dev/work/herdr-pocket",
        harness: "codex",
        limit: 40,
      });

      assert.equal(queriesSeen[0], "is:root h:codex cwd:/Users/dev/work/herdr-pocket");
      const keys = listed.items.map((x) => x.sessionKey);
      assert.deepEqual(keys, [
        "codex:01a23f00-1111-7cd2-a173-2c13c1504000",
        "codex:01a23eff-2222-7cd2-a173-2c13c1504999",
      ]);
    } finally {
      restorer.stop();
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});

describe("B-340-RESUME-02: Safe in-place current-instance resume (bare shell, idle replace, busy/error guards)", () => {
  it("resumes in-place inside a bare shell targetAddress without spawning a duplicate terminal", async () => {
    const tmp = makeTempStatePath();
    const sent: Array<{ addr: string; cmd: string }> = [];
    let respawnCalls = 0;
    const closed: string[] = [];

    const liveTerms = new Map<string, any>([
      ["t_cur", { address: "t_cur", pid: 1001, state: "live", argv: ["-zsh"], cwd: "/Users/dev/work/repo" }],
    ]);
    const liveAgents: Agent[] = [
      {
        key: "dev-1/hc:t_cur",
        deviceId: "dev-1",
        source: "hc",
        localId: "t_cur",
        harness: "zsh",
        status: "idle",
        isShell: true,
        where: "backend / main",
        cwd: "/Users/dev/work/repo",
        updatedAt: Date.now(),
      },
    ];

    const restorer = new AgentSessionRestorer({
      statePath: tmp.path,
      deviceId: () => "dev-1",
      getTerminals: () => liveTerms,
      refreshLiveTerminals: async () => {},
      listAllTerminals: async () => [],
      setKeep: async () => {},
      sendToTerminal: async (addr, cmd) => {
        sent.push({ addr, cmd });
      },
      closeTerminal: async (addr) => {
        closed.push(addr);
      },
      snapshotTerminalTail: async () => "user@mac repo % ",
      respawnTerminal: async () => {
        respawnCalls += 1;
        return { space: "sp1", tab: "tb1", terminal: "t_dup" };
      },
      unifloReady: () => true,
      listRecentUnifloSessions: async () => [],
      queryUnifloSessions: async () => [
        {
          key: "codex:01a23f00-1111-7cd2-a173-2c13c1504000",
          harness: "codex",
          title: "Old codex session",
          cwd: "/Users/dev/work/repo",
          updatedAt: Date.now() - 10 * 24 * 3600_000,
        },
      ],
      unifloResume: async () => ({ supported: false }),
      installedLaunchers: async () => ["codex"],
      collectAgents: () => liveAgents,
      log: () => {},
    });

    try {
      const res = await restorer.resumeSession({
        id: "uniflo:codex:01a23f00-1111-7cd2-a173-2c13c1504000",
        sessionKey: "codex:01a23f00-1111-7cd2-a173-2c13c1504000",
        targetAddress: "t_cur",
        replaceTarget: true,
      });

      assert.equal(res.errors.length, 0);
      assert.equal(respawnCalls, 0, "must NOT spawn a new terminal when targetAddress is a clean bare shell");
      assert.equal(closed.length, 0);
      assert.equal(sent.length, 1);
      assert.equal(sent[0]!.addr, "t_cur");
      assert.match(sent[0]!.cmd, /codex.*resume.*01a23f00-1111-7cd2-a173-2c13c1504000/);
      assert.equal(res.resumed[0]?.inPlace, true);
      assert.equal(res.resumed[0]?.agent, "dev-1/hc:t_cur");
    } finally {
      restorer.stop();
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });

  it("replaces an idle running harness instance in the exact same space after spawn, never closes busy or failed spawns", async () => {
    const tmp = makeTempStatePath();
    const respawnOpts: Array<{ space?: string; spaceName?: string; folder?: string }> = [];
    const closed: string[] = [];
    let shouldFailSpawn = false;
    let targetStatus: Agent["status"] = "idle";

    const liveTerms = new Map<string, any>([
      [
        "t_idle",
        {
          address: "t_idle",
          pid: 2001,
          state: "live",
          status: { app: "codex", state: "idle" },
          cwd: "/Users/dev/work/repo",
        },
      ],
    ]);

    const restorer = new AgentSessionRestorer({
      statePath: tmp.path,
      deviceId: () => "dev-1",
      getTerminals: () => liveTerms,
      refreshLiveTerminals: async () => {},
      listAllTerminals: async () => [],
      setKeep: async () => {},
      sendToTerminal: async () => {},
      closeTerminal: async (addr) => {
        closed.push(addr);
      },
      snapshotTerminalTail: async () => "",
      respawnTerminal: async (opts) => {
        respawnOpts.push({ space: opts.space, spaceName: opts.spaceName, folder: opts.folder });
        if (shouldFailSpawn) throw new Error("spawn_failed_simulated");
        return { space: opts.space || "backend", tab: "tb_new", terminal: `t_new_${respawnOpts.length}` };
      },
      unifloReady: () => true,
      listRecentUnifloSessions: async () => [],
      queryUnifloSessions: async () => [
        {
          key: "codex:01a23f00-aaaa-7cd2-a173-2c13c1504111",
          harness: "codex",
          title: "Deep old session",
          cwd: "/Users/dev/work/repo",
          updatedAt: Date.now() - 20 * 24 * 3600_000,
        },
      ],
      unifloResume: async () => ({ supported: false }),
      installedLaunchers: async () => ["codex"],
      collectAgents: () => [
        {
          key: "dev-1/hc:t_idle",
          deviceId: "dev-1",
          source: "hc",
          localId: "t_idle",
          harness: "codex",
          status: targetStatus,
          isShell: false,
          where: "backend / codex",
          cwd: "/Users/dev/work/repo",
          updatedAt: Date.now(),
        },
      ],
      log: () => {},
    });

    try {
      // 1. Spawn fails -> old instance MUST stay untouched (0 closes)
      shouldFailSpawn = true;
      const failRes = await restorer.resumeSession({
        id: "uniflo:codex:01a23f00-aaaa-7cd2-a173-2c13c1504111",
        targetAddress: "t_idle",
        replaceTarget: true,
        space: "backend",
      });
      assert.equal(failRes.resumed.length, 0);
      assert.equal(failRes.errors.length, 1);
      assert.equal(closed.length, 0, "failed spawn must NEVER close targetAddress");

      // 2. Busy working instance -> spawns alongside, NEVER closes targetAddress
      shouldFailSpawn = false;
      targetStatus = "working";
      const busyRes = await restorer.resumeSession({
        id: "uniflo:codex:01a23f00-bbbb-7cd2-a173-2c13c1504222",
        targetAddress: "t_idle",
        replaceTarget: true,
        space: "backend",
      });
      assert.equal(busyRes.resumed.length, 1);
      assert.equal(busyRes.replacedAddress, undefined);
      assert.equal(closed.length, 0, "busy working instance must NEVER be closed");

      // 3. Idle instance -> spawns in same space AND replaces targetAddress cleanly
      targetStatus = "idle";
      const okRes = await restorer.resumeSession({
        id: "uniflo:codex:01a23f00-cccc-7cd2-a173-2c13c1504333",
        targetAddress: "t_idle",
        replaceTarget: true,
        space: "backend",
      });
      assert.equal(okRes.resumed.length, 1);
      assert.equal(okRes.replacedAddress, "t_idle");
      assert.equal(okRes.resumed[0]?.inPlace, true);
      assert.deepEqual(closed, ["t_idle"]);
      assert.equal(respawnOpts[respawnOpts.length - 1]?.space, "backend");
      assert.equal(respawnOpts[respawnOpts.length - 1]?.folder, "/Users/dev/work/repo");
    } finally {
      restorer.stop();
      rmSync(tmp.dir, { recursive: true, force: true });
    }
  });
});

describe("B-340-RESUME-03: Client tilde CWD equivalence, older-hostd live merge, self-exclusion & zero-dead-end fallback", () => {
  it("equates tilde home paths and /private/tmp symlinks while rejecting sibling prefixes", () => {
    assert.equal(cwdMatchesTarget("/Users/alice/work_file/herdr-pocket", "~/work_file/herdr-pocket"), true);
    assert.equal(cwdMatchesTarget("/Users/alice/work_file/herdr-pocket/apps/desktop", "~/work_file/herdr-pocket"), true);
    assert.equal(cwdMatchesTarget("~/work_file/herdr-pocket", "/Users/alice/work_file/herdr-pocket"), true);
    assert.equal(cwdMatchesTarget("/private/tmp/demo/sub", "/tmp/demo"), true);
    assert.equal(cwdMatchesTarget("/Users/alice/work_file/herdr-pocket-astra", "~/work_file/herdr-pocket"), false);
  });

  it("merges liveStore agents when remote hostd omits live rows and auto-broadens empty strict /resume", () => {
    const serverItems: RestorableSession[] = [
      {
        id: "uniflo:claude:old-1",
        source: "uniflo_recent",
        reason: "recent_stopped",
        harness: "claude",
        title: "Same repo Claude session",
        sessionKey: "claude:old-1",
        cwd: "/Users/alice/work_file/herdr-pocket",
        lastSeenAt: 2000,
        canResume: true,
      },
    ];
    const liveAgents: Agent[] = [
      {
        key: "h1/hc:t_self",
        deviceId: "h1",
        source: "hc",
        localId: "t_self",
        harness: "codex",
        title: "Current active Codex",
        status: "idle",
        cwd: "~/work_file/herdr-pocket",
        sessionKey: "codex:self-1",
        updatedAt: 5000,
      },
      {
        key: "h1/hc:t_peer",
        deviceId: "h1",
        source: "hc",
        localId: "t_peer",
        harness: "antigravity",
        title: "Peer live agent",
        status: "working",
        cwd: "/Users/alice/work_file/herdr-pocket",
        sessionKey: "antigravity:peer-1",
        updatedAt: 4000,
      },
    ];

    const merged = mergeHostRestorableItems("h1", serverItems, liveAgents);
    assert.equal(merged.length, 3, "older hostd live agents must be merged on client");

    const entries: RecoveryRowEntry[] = merged.map((item) => ({ hostId: "h1", hostName: "Mac", item }));

    // Strict codex + ~/work_file/herdr-pocket has only self -> self excluded -> auto-fallback shows same-dir other harnesses!
    const sel = selectRecoveryRows({
      allRows: entries,
      query: "",
      cwdScope: "cwd",
      activeSeedCwd: "~/work_file/herdr-pocket",
      harnessFilter: "codex",
      currentAgentKey: "h1/hc:t_self",
      currentSessionKey: "codex:self-1",
      isSlashResume: true,
      allowAutoFallback: true,
    });

    assert.equal(sel.currentRow?.item.liveAgentKey, "h1/hc:t_self");
    assert.equal(sel.rows.some((r) => r.item.liveAgentKey === "h1/hc:t_self"), false, "self session must be excluded");
    assert.equal(sel.rows.length, 2, "must auto-fallback to same-dir non-self sessions instead of dead empty box");
    assert.match(sel.fallbackNotice ?? "", /本目录暂无其他 codex/);
  });
});
