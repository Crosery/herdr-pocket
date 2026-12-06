import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, RpcError } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { SessionHints, extractSessionIdFromFdPath } from "../src/sessionhint.ts";
import { UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

const OMP_ID_1 = "01a1e3a9-15f7-7076-9766-0757619b96a9";
const OMP_ID_2 = "01a246e5-45bd-7c12-8a41-62397b18247b";
const CODEX_ID_1 = "01a23f54-27b7-7113-87e4-51e8991fd6bb";
const CODEX_ID_2 = "01a246e4-6d31-7fa3-bd83-815d940164ec";
const CLAUDE_ID_1 = "104a7719-d352-4e10-94a1-59ea3f66f747";
const CLAUDE_ID_2 = "4b66e43e-1f7f-4f3b-92c3-a2cc489d7a05";

function makeAgent(key: string, overrides: Partial<Agent> = {}): Agent {
  return {
    key,
    deviceId: "d",
    source: "hc",
    localId: key.split(":")[1] ?? "t1",
    harness: "omp",
    cwd: "/work/repo",
    status: "idle",
    isShell: false,
    updatedAt: 0,
    ...overrides,
  };
}

function makeSession(key: string, overrides: Partial<UnifloSession> = {}): UnifloSession {
  const harness = key.split(":")[0] ?? "omp";
  return {
    key,
    harness,
    cwd: "/work/repo",
    title: key,
    updated_at: Date.now(),
    status: "idle",
    ...overrides,
  };
}

describe("Issue #20 Bug 1 — extractSessionIdFromFdPath pure parser", () => {
  test("extracts valid session IDs for omp lock/jsonl, codex rollout/underscore jsonl, and claude projects jsonl", () => {
    // omp session-owners lock
    assert.equal(
      extractSessionIdFromFdPath("omp", `/home/alice/.omp/run/session-owners/${OMP_ID_1}.lock`),
      OMP_ID_1,
    );
    assert.equal(
      extractSessionIdFromFdPath("omp", `~/.omp/run/session-owners/${OMP_ID_1}.lock`),
      OMP_ID_1,
    );
    assert.equal(
      extractSessionIdFromFdPath("omp", "/home/alice/.omp/run/session-owners/sess_custom_01.lock"),
      "sess_custom_01",
    );

    // omp agent sessions jsonl (including spaces & CJK in workspace slug)
    assert.equal(
      extractSessionIdFromFdPath(
        "omp",
        `/home/alice/.omp/agent/sessions/-work_file-资料-my proj/2026-12-06T08-12-34-567Z_${OMP_ID_1}.jsonl`,
      ),
      OMP_ID_1,
    );
    assert.equal(
      extractSessionIdFromFdPath(
        "omp",
        "/home/alice/.omp/agent/sessions/-work/2026-12-06T08-12-34-567Z_custom_sess_99.jsonl",
      ),
      "custom_sess_99",
    );
    assert.equal(
      extractSessionIdFromFdPath("omp", "/home/alice/.omp/agent/sessions/-work/session_abc12345.jsonl"),
      "abc12345",
    );

    // codex real hyphenated rollout format AND underscore format
    assert.equal(
      extractSessionIdFromFdPath(
        "codex",
        `/home/alice/.codex/sessions/2026/12/06/rollout-2026-12-06T23-49-20-${CODEX_ID_1}.jsonl`,
      ),
      CODEX_ID_1,
    );
    assert.equal(
      extractSessionIdFromFdPath(
        "codex",
        `/home/alice/.codex/sessions/2026/12/06/rollout-2026-12-06T23-49-20_${CODEX_ID_2}.jsonl`,
      ),
      CODEX_ID_2,
    );
    assert.equal(
      extractSessionIdFromFdPath("codex", "/home/alice/.codex/sessions/2026/12/06/prefix_codex12345.jsonl"),
      "codex12345",
    );
    assert.equal(
      extractSessionIdFromFdPath("codex", `/home/alice/.codex/sessions/2026/12/06/${CODEX_ID_1}.jsonl`),
      CODEX_ID_1,
    );

    // claude & claude-code alias
    assert.equal(
      extractSessionIdFromFdPath("claude", `/home/alice/.claude/projects/-home-alice-repo/${CLAUDE_ID_1}.jsonl`),
      CLAUDE_ID_1,
    );
    assert.equal(
      extractSessionIdFromFdPath("claude-code", `/home/alice/.claude/projects/-home-alice-repo/${CLAUDE_ID_2}.jsonl`),
      CLAUDE_ID_2,
    );

    // Boundary length: exactly 8 valid chars passes, 7 chars fails
    assert.equal(extractSessionIdFromFdPath("omp", "/home/u/.omp/run/session-owners/abcd1234.lock"), "abcd1234");
    assert.equal(extractSessionIdFromFdPath("omp", "/home/u/.omp/run/session-owners/abcd123.lock"), undefined);
  });

  test("rejects cross-harness paths, subagent transcripts, deleted fds, traversal, and malformed symlink targets", () => {
    // Cross-harness isolation
    assert.equal(
      extractSessionIdFromFdPath("omp", `/home/u/.codex/sessions/2026/12/06/rollout-2026-12-06T00-00-00-${CODEX_ID_1}.jsonl`),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath("omp", `/home/u/.claude/projects/-w/${CLAUDE_ID_1}.jsonl`),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath("codex", `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock`),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath("claude", `/home/u/.omp/agent/sessions/-w/2026-12-06T00-00-00-000Z_${OMP_ID_1}.jsonl`),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath("gemini", `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock`),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath(undefined, `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock`),
      undefined,
    );

    // Subagent transcripts must never masquerade as root sessions
    assert.equal(
      extractSessionIdFromFdPath(
        "claude",
        `/home/u/.claude/projects/-w/${CLAUDE_ID_1}/subagents/agent-a1234567890.jsonl`,
      ),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath(
        "omp",
        `/home/u/.omp/agent/sessions/-w/2026-11-19T17-17-08-035Z_${OMP_ID_1}/Vocabulary.jsonl`,
      ),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath(
        "omp",
        `/home/u/.omp/agent/sessions/-w/2026-11-19T17-17-08-035Z_${OMP_ID_1}/sub_${OMP_ID_2}.jsonl`,
      ),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath(
        "codex",
        `/home/u/.codex/sessions/2026/12/06/subagents/rollout-2026-12-06T01-02-03-${CODEX_ID_1}.jsonl`,
      ),
      undefined,
    );

    // Adversarial & kernel pseudo-fd paths
    const adversarial = [
      "",
      "socket:[123456]",
      "pipe:[987654]",
      "anon_inode:[eventpoll]",
      "/dev/pts/3",
      `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock (deleted)`,
      `/home/u/.omp/agent/sessions/-w/2026-12-06T00-00-00-000Z_${OMP_ID_1}.jsonl (deleted)`,
      `/home/u/.omp/run/session-owners/../session-owners/${OMP_ID_1}.lock`,
      `/home/u/.omp/run/session-owners/./${OMP_ID_1}.lock`,
      `.omp/run/session-owners/${OMP_ID_1}.lock`,
      `/home/u/.omp/run/session-owners/nested/${OMP_ID_1}.lock`,
      `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock.tmp`,
      `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock\0`,
      `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock\n`,
      `/home/u/.omp/run/session-owners/-leadingdash123.lock`,
      `/home/u/.omp/run/session-owners/bad;whoami123.lock`,
      `/home/u/.omp/agent/sessions/-w/_${OMP_ID_1}.jsonl`,
      `/home/u/.omp/agent/sessions/-w/no_underscore_short.jsonl`,
      `/home/u/.omp/agent/sessions/-w/plainname.jsonl`,
    ];
    for (const target of adversarial) {
      assert.equal(extractSessionIdFromFdPath("omp", target), undefined, `omp must reject ${JSON.stringify(target)}`);
    }
    assert.equal(
      extractSessionIdFromFdPath("codex", `/home/u/.codex/sessions/2026/12/06/rollout-2026-12-06T01-02-03-${CODEX_ID_1}.jsonl (deleted)`),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath("claude", `/home/u/.claude/projects/-w/${CLAUDE_ID_1}.jsonl (deleted)`),
      undefined,
    );
    assert.equal(
      extractSessionIdFromFdPath("claude", `/home/u/.claude/projects/-w/${CLAUDE_ID_1}.json`),
      undefined,
    );
  });
});

describe("Issue #20 Bug 1 — SessionHints /proc/<pid>/fd live discovery, priority & caching", () => {
  test("discovers live omp/codex/claude sessions from real temp /proc/<pid>/fd symlinks and stays inert off Linux", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-i20-proc-"));
    try {
      const home = join(tmp, "home");
      const procRoot = join(tmp, "proc");
      mkdirSync(join(procRoot, "4101", "fd"), { recursive: true });
      mkdirSync(join(procRoot, "4102", "fd"), { recursive: true });
      mkdirSync(join(procRoot, "4103", "fd"), { recursive: true });

      symlinkSync("/dev/pts/1", join(procRoot, "4101", "fd", "0"));
      symlinkSync(`/home/dev/.omp/run/session-owners/${OMP_ID_1}.lock`, join(procRoot, "4101", "fd", "14"));
      symlinkSync(
        `/home/dev/.codex/sessions/2026/12/06/rollout-2026-12-06T09-00-00-${CODEX_ID_1}.jsonl`,
        join(procRoot, "4102", "fd", "9"),
      );
      symlinkSync(`/home/dev/.claude/projects/-home-dev-app/${CLAUDE_ID_1}.jsonl`, join(procRoot, "4103", "fd", "12"));

      // Off-Linux (e.g. macOS): never touches /proc
      let nonLinuxReads = 0;
      const macHints = new SessionHints(home, {
        platform: "darwin",
        procRoot,
        readdirSync: () => {
          nonLinuxReads += 1;
          return [];
        },
      });
      assert.equal(macHints.key("omp", ["omp"], 4101), undefined);
      assert.equal(nonLinuxReads, 0, "darwin must not scan /proc/<pid>/fd");

      // Linux: real fs readdirSync + readlinkSync against temp procRoot
      let clock = 10_000;
      const linuxHints = new SessionHints(home, {
        platform: "linux",
        procRoot,
        now: () => clock,
        fdCacheTtlMs: 1_500,
      });

      // Interactive launch without --resume binds immediately
      assert.equal(linuxHints.key("omp", ["omp"], 4101), `omp:${OMP_ID_1}`);
      assert.equal(linuxHints.key("codex", ["codex"], 4102), `codex:${CODEX_ID_1}`);
      assert.equal(linuxHints.key("claude", ["claude"], 4103), `claude:${CLAUDE_ID_1}`);

      // Live fd session overrides stale startup `--resume <old>` argv pin!
      assert.equal(
        linuxHints.key("omp", ["omp", "--resume", OMP_ID_2], 4101),
        `omp:${OMP_ID_1}`,
        "live fd-held omp session must override stale startup --resume argv pin",
      );
      assert.equal(
        linuxHints.key("codex", ["codex", "resume", CODEX_ID_2], 4102),
        `codex:${CODEX_ID_1}`,
        "live fd-held codex session must override stale startup resume argv pin",
      );

      // Interactive /new rotation: lock swaps from OMP_ID_1 -> OMP_ID_2; picks up after TTL expires
      unlinkSync(join(procRoot, "4101", "fd", "14"));
      symlinkSync(`/home/dev/.omp/run/session-owners/${OMP_ID_2}.lock`, join(procRoot, "4101", "fd", "15"));
      assert.equal(linuxHints.key("omp", ["omp"], 4101), `omp:${OMP_ID_1}`, "cached within TTL");
      clock += 1_500;
      assert.equal(linuxHints.key("omp", ["omp"], 4101), `omp:${OMP_ID_2}`, "re-scans once TTL expires");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("prioritizes claude registry over fd, omp .lock over .jsonl, newer mtime/timestamp across multiple fds, and respects markSessionReset", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-i20-prio-"));
    try {
      const home = join(tmp, "home");
      mkdirSync(join(home, ".claude", "sessions"), { recursive: true });
      writeFileSync(
        join(home, ".claude", "sessions", "5001.json"),
        JSON.stringify({ pid: 5001, sessionId: CLAUDE_ID_2 }),
      );

      let clock = 50_000;
      let readdirCalls = 0;
      const fdMap = new Map<number, Record<string, string>>([
        [
          5001,
          {
            "10": `/home/u/.claude/projects/-w/${CLAUDE_ID_1}.jsonl`,
          },
        ],
        [
          5002,
          {
            // Both lock and a different jsonl (even with newer timestamp & higher fd): lock MUST win
            "8": `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock`,
            "22": `/home/u/.omp/agent/sessions/-w/2026-12-06T23-59-59-000Z_${OMP_ID_2}.jsonl`,
          },
        ],
        [
          5003,
          {
            // Two omp jsonls without lock: newer filename timestamp wins when stat is unavailable
            "9": `/home/u/.omp/agent/sessions/-w/2026-12-06T08-00-00-000Z_${OMP_ID_1}.jsonl`,
            "7": `/home/u/.omp/agent/sessions/-w/2026-12-06T12-30-00-000Z_${OMP_ID_2}.jsonl`,
          },
        ],
        [
          5004,
          {
            // Two jsonls where statSync mtime overrides older filename timestamp
            "5": `/home/u/.omp/agent/sessions/-w/2026-12-06T08-00-00-000Z_${OMP_ID_1}.jsonl`,
            "6": `/home/u/.omp/agent/sessions/-w/2026-12-06T12-30-00-000Z_${OMP_ID_2}.jsonl`,
          },
        ],
      ]);
      const statMtimes = new Map<string, number>([
        [`/home/u/.omp/agent/sessions/-w/2026-12-06T08-00-00-000Z_${OMP_ID_1}.jsonl`, 99_000],
        [`/home/u/.omp/agent/sessions/-w/2026-12-06T12-30-00-000Z_${OMP_ID_2}.jsonl`, 10_000],
      ]);

      const hints = new SessionHints(home, {
        platform: "linux",
        procRoot: "/fakeproc",
        now: () => clock,
        fdCacheTtlMs: 1_500,
        readdirSync: (dir) => {
          readdirCalls += 1;
          const m = /\/(\d+)\/fd$/.exec(dir.replace(/\\/g, "/"));
          const pid = m ? Number(m[1]) : -1;
          const rec = fdMap.get(pid);
          if (!rec) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return Object.keys(rec);
        },
        readlinkSync: (p) => {
          const norm = p.replace(/\\/g, "/");
          const m = /\/(\d+)\/fd\/(.+)$/.exec(norm);
          const pid = m ? Number(m[1]) : -1;
          const fd = m?.[2] ?? "";
          const target = fdMap.get(pid)?.[fd];
          if (!target) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return target;
        },
        statSync: (p) => {
          // Only return stat for pid 5004 test via explicit toggle below
          const mt = statMtimes.get(p);
          if (mt === undefined || !useStatMtime) throw new Error("ENOENT");
          return { mtimeMs: mt };
        },
      });

      let useStatMtime = false;

      // 1. Claude registry file beats fd jsonl
      assert.equal(hints.key("claude", ["claude"], 5001), `claude:${CLAUDE_ID_2}`);
      assert.equal(readdirCalls, 0, "claude registry hit avoids /proc scan");

      // 2. omp .lock beats .jsonl
      assert.equal(hints.key("omp", ["omp"], 5002), `omp:${OMP_ID_1}`);
      const callsAfterFirst = readdirCalls;
      assert.equal(hints.key("omp", ["omp"], 5002), `omp:${OMP_ID_1}`);
      assert.equal(readdirCalls, callsAfterFirst, "positive hit stays cached within TTL");

      // 3. Two omp jsonls without stat -> later filename timestamp wins regardless of lower fd number
      assert.equal(hints.key("omp", ["omp"], 5003), `omp:${OMP_ID_2}`);

      // 4. Two omp jsonls with stat -> higher mtimeMs wins
      useStatMtime = true;
      assert.equal(hints.key("omp", ["omp"], 5004), `omp:${OMP_ID_1}`);
      useStatMtime = false;

      // 5. Misses are NEVER cached forever: pid 5005 initially missing, then opens lock -> binds immediately!
      assert.equal(hints.key("omp", ["omp"], 5005), undefined);
      fdMap.set(5005, { "11": `/home/u/.omp/run/session-owners/${OMP_ID_2}.lock` });
      assert.equal(hints.key("omp", ["omp"], 5005), `omp:${OMP_ID_2}`);

      // 5b. Explicit short fdMissTtlMs throttles briefly, never caches forever, and invalidatePid busts immediately
      let missClock = 1_000;
      let missReaddirs = 0;
      let missReady = false;
      const missHints = new SessionHints(home, {
        platform: "linux",
        procRoot: "/fakeproc",
        now: () => missClock,
        fdMissTtlMs: 250,
        readdirSync: () => {
          missReaddirs += 1;
          return missReady ? ["10"] : [];
        },
        readlinkSync: () => `/home/u/.omp/run/session-owners/${OMP_ID_1}.lock`,
      });
      assert.equal(missHints.key("omp", ["omp"], 6600), undefined);
      assert.equal(missHints.key("omp", ["omp"], 6600), undefined);
      assert.equal(missReaddirs, 1, "miss stays throttled within short miss TTL");
      missReady = true;
      missClock += 250;
      assert.equal(missHints.key("omp", ["omp"], 6600), `omp:${OMP_ID_1}`, "recovers once short miss TTL expires");
      missReady = false;
      missHints.invalidatePid(6600);
      assert.equal(missHints.key("omp", ["omp"], 6600), undefined);
      missReady = true;
      missHints.invalidatePid(6600);
      assert.equal(missHints.key("omp", ["omp"], 6600), `omp:${OMP_ID_1}`, "invalidatePid immediately busts miss cache");

      // 6. markSessionReset suppresses stale --resume argv pin AND invalidates fd cache
      const oldArgv = ["omp", "--resume", OMP_ID_1];
      fdMap.delete(5005);
      hints.markSessionReset("d/hc:t5", 5005, oldArgv);
      assert.equal(
        hints.key("omp", oldArgv, 5005, { agentKey: "d/hc:t5" }),
        undefined,
        "after markSessionReset with no open fd, stale --resume argv must remain suppressed",
      );
      // Once process opens new lock fd after /new, live fd binds immediately despite argv suppression
      fdMap.set(5005, { "12": `/home/u/.omp/run/session-owners/${OMP_ID_2}.lock` });
      assert.equal(hints.key("omp", oldArgv, 5005, { agentKey: "d/hc:t5" }), `omp:${OMP_ID_2}`);

      // 7. prune() evicts dead PIDs from fdCache
      hints.prune(new Set([5002]));
      const beforePrunedRequery = readdirCalls;
      hints.key("omp", ["omp"], 5003);
      assert.equal(readdirCalls, beforePrunedRequery + 1, "pruned pid must re-scan on next query");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("survives TOCTOU fd races, non-numeric entries, EACCES errors, and high-fd-count processes", () => {
    let readlinks = 0;
    const entries: string[] = [".", "..", "bad-fd"];
    for (let i = 0; i < 3000; i += 1) entries.push(String(i));

    const hints = new SessionHints("/tmp/none", {
      platform: "linux",
      procRoot: "/fakeproc",
      readdirSync: (p) => {
        const norm = p.replace(/\\/g, "/");
        if (norm.includes("/9001/")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return entries;
      },
      readlinkSync: (p) => {
        readlinks += 1;
        const norm = p.replace(/\\/g, "/");
        if (norm.endsWith("/5")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        if (norm.endsWith("/20")) return `/home/dev/.omp/run/session-owners/${OMP_ID_1}.lock`;
        return "socket:[12345]";
      },
    });

    assert.equal(hints.key("omp", ["omp"], 9001), undefined, "EACCES degrades cleanly");
    assert.equal(hints.key("omp", ["omp"], 9002), `omp:${OMP_ID_1}`, "TOCTOU ENOENT on fd 5 does not abort scan");
    assert.ok(readlinks <= 2048, `fd scan must cap work on 3000-fd process (did ${readlinks} readlinks)`);
  });
});

describe("Issue #20 Bug 1 — UnifloAdapter.enrich() stale hint override & Pass 1b interactive resume", () => {
  test("newer live PID-owned session (same harness, not cleared) overrides stale hint, while preserving cross-harness, clear, and hint-miss guards", () => {
    const now = Date.now();
    const u = new UnifloAdapter("http://127.0.0.1:1");
    const oldHintSess = makeSession(`omp:${OMP_ID_1}`, {
      harness: "omp",
      pid: 7001,
      started_at: now - 3_600_000,
      updated_at: now - 1_800_000,
      status: "idle",
      title: "Old resumed session",
    });
    const newerPidSess = makeSession(`omp:${OMP_ID_2}`, {
      harness: "omp",
      pid: 7001,
      started_at: now - 10_000,
      updated_at: now - 1_000,
      status: "work",
      title: "Fresh /new session",
    });

    const ompAgent = makeAgent("d/hc:t1", { harness: "omp", programPid: 7001 });
    const pids = new Map([[ompAgent.key, 7001]]);
    const hints = new Map([[ompAgent.key, oldHintSess.key]]);
    const created = new Map([[ompAgent.key, now - 60_000]]);

    // 1. Core bug: stale `--resume` hint points to oldHintSess, live PID owns newerPidSess -> newerPidSess wins!
    u.sessions = [newerPidSess, oldHintSess];
    const [out1] = u.enrich([ompAgent], pids, hints, created);
    assert.equal(out1!.sessionKey, newerPidSess.key);
    assert.equal(out1!.title, "Fresh /new session");

    // 2. Also wins when newerPidSess is idle (still newer updated_at than oldHintSess)
    u.sessions = [{ ...newerPidSess, status: "idle" }, oldHintSess];
    const [outIdle] = u.enrich([ompAgent], pids, hints, created);
    assert.equal(outIdle!.sessionKey, newerPidSess.key);

    // 3. Cross-harness PID reuse: newer session with DIFFERENT harness must NEVER override omp hint
    const wrongHarness = makeSession(`claude:${CLAUDE_ID_1}`, {
      harness: "claude",
      pid: 7001,
      started_at: now - 5_000,
      updated_at: now,
      status: "work",
    });
    u.sessions = [wrongHarness, oldHintSess];
    const [outCross] = u.enrich([ompAgent], pids, hints, created);
    assert.equal(outCross!.sessionKey, oldHintSess.key);

    // 4. Newer hint MUST still beat an older PID session even if the older one has status "work"
    const newerHintSess = makeSession(`claude:${CLAUDE_ID_2}`, {
      harness: "claude",
      pid: 7002,
      started_at: now - 5_000,
      updated_at: now,
      status: "idle",
    });
    const olderWorkingPid = makeSession(`claude:${CLAUDE_ID_1}`, {
      harness: "claude",
      pid: 7002,
      started_at: now - 60_000,
      updated_at: now - 30_000,
      status: "work",
    });
    const claudeAgent = makeAgent("d/hc:t2", { harness: "claude-code", programPid: 7002 });
    u.sessions = [olderWorkingPid, newerHintSess];
    const [outNewerHint] = u.enrich(
      [claudeAgent],
      new Map([[claudeAgent.key, 7002]]),
      new Map([[claudeAgent.key, newerHintSess.key]]),
      new Map([[claudeAgent.key, now - 60_000]]),
    );
    assert.equal(outNewerHint!.sessionKey, newerHintSess.key);

    // 5. Explicit hint NOT YET indexed in Uniflo must STILL stay undefined (never fall back to older PID session!)
    u.sessions = [oldHintSess];
    const [outMissing] = u.enrich(
      [ompAgent],
      pids,
      new Map([[ompAgent.key, "omp:unindexed-rotated-99999999"]]),
      created,
    );
    assert.equal(outMissing!.sessionKey, undefined, "unindexed rotated hint must never fall back to old PID session");

    // 6. `/clear` suppression: when BOTH hint and PID session are blocked by clear, stay undefined
    u.sessions = [newerPidSess, oldHintSess];
    const clearedAll = new Map([[ompAgent.key, { at: now + 5_000, prevSessionKey: newerPidSess.key }]]);
    const [outCleared] = u.enrich([ompAgent], pids, hints, created, new Map(), undefined, clearedAll);
    assert.equal(outCleared!.sessionKey, undefined, "blocked-by-clear PID session must not override hint");

    // 7. `/clear` followed by genuinely NEW post-clear PID session: post-clear PID session wins even if stale hint remained
    const clearedOldOnly = new Map([[ompAgent.key, { at: now - 20_000, prevSessionKey: oldHintSess.key }]]);
    const [outPostClear] = u.enrich([ompAgent], pids, hints, created, new Map(), undefined, clearedOldOnly);
    assert.equal(outPostClear!.sessionKey, newerPidSess.key);
  });

  test("Pass 1b binds interactively resumed older session by exact PID for CLI harnesses even before a new turn, while keeping clear & sibling guards", () => {
    const now = Date.now();
    const born = now - 10_000;
    const u = new UnifloAdapter("http://127.0.0.1:1");

    const yesterday = makeSession(`omp:${OMP_ID_1}`, {
      harness: "omp",
      pid: 8100,
      cwd: "/work/repo",
      started_at: born - 24 * 3600_000,
      updated_at: born - 23 * 3600_000, // untouched since yesterday!
      status: "idle",
      title: "Yesterday omp work",
    });
    u.sessions = [yesterday];

    const a = makeAgent("d/hc:t-omp", { harness: "omp", cwd: "/work/repo", programPid: 8100 });
    const pids = new Map([[a.key, 8100]]);
    const created = new Map([[a.key, born]]);

    // 1. Fresh terminal interactively ran `/resume` on yesterday's session without typing a new turn yet
    const [resumedBeforeWrite] = u.enrich([a], pids, new Map(), created);
    assert.equal(
      resumedBeforeWrite!.sessionKey,
      yesterday.key,
      "Pass 1b must bind exact PID-owned interactively resumed omp session even before next write",
    );

    // 2. `/clear` suppression STILL blocks pre-clear session even when s.pid === pid
    const cleared = new Map([[a.key, { at: born + 1_000, prevSessionKey: yesterday.key }]]);
    const [blockedByClear] = u.enrich([a], pids, new Map(), created, new Map(), undefined, cleared);
    assert.equal(blockedByClear!.sessionKey, undefined);

    // 3. Unmatched older sibling guard STILL prevents stealing an older sibling's session
    const olderSibling = makeAgent("d/hc:t-old", { harness: "omp", cwd: "/work/repo" });
    const [guarded] = u.enrich(
      [a, olderSibling],
      new Map([[a.key, 8100]]),
      new Map(),
      new Map([
        [a.key, born],
        [olderSibling.key, yesterday.started_at! - 5_000],
      ]),
    );
    assert.equal(guarded!.sessionKey, undefined, "must not steal session when unmatched older sibling exists");

    // 4. Shared PID peer guard: if two live agents report the same PID, do not guess
    const peerSamePid = makeAgent("d/hc:t-peer", { harness: "omp", cwd: "/work/other", programPid: 8100 });
    const [sharedPidOut] = u.enrich(
      [a, peerSamePid],
      new Map([
        [a.key, 8100],
        [peerSamePid.key, 8100],
      ]),
      new Map(),
      new Map([
        [a.key, born],
        [peerSamePid.key, born],
      ]),
    );
    assert.equal(sharedPidOut!.sessionKey, undefined, "must not bind when another live agent shares the exact PID");

    // 5. Antigravity scrambled-PID guard remains strict (requires updated_at > born)
    const agyOld = makeSession("antigravity:agy-old-11111111", {
      harness: "antigravity",
      pid: 8200,
      cwd: "/work/repo",
      started_at: born - 5 * 3600_000,
      updated_at: born - 1_000,
      status: "idle",
    });
    u.sessions = [agyOld];
    const agyAgent = makeAgent("d/hc:t-agy", { harness: "antigravity", cwd: "/work/repo", programPid: 8200 });
    const [agyOut] = u.enrich([agyAgent], new Map([[agyAgent.key, 8200]]), new Map(), new Map([[agyAgent.key, born]]));
    assert.equal(agyOut!.sessionKey, undefined, "antigravity must still require updated_at > born in Pass 1b");
  });
});

describe("Issue #20 Bug 1 — Host.sessionOf() single coalesced refresh retry (Terminal -> ChatUI)", () => {
  async function startMockUnifloServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    return {
      url: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  test("coalesces concurrent sessionOf() retries onto one uniflo.refresh(), binds live fd-held omp session, and returns events instead of empty history", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hp-i20-host-"));
    const now = Date.now();
    const targetSessionKey = `omp:${OMP_ID_1}`;
    const subSessionKey = `omp:${OMP_ID_1}:sub-1`;
    let rootListCalls = 0;
    let unifloSessionsToServe: UnifloSession[] = [
      makeSession(targetSessionKey, {
        harness: "omp",
        cwd: "/work/repo",
        title: "Live fd-held omp session",
        started_at: now - 5_000,
        updated_at: now,
        status: "work",
      }),
    ];

    const mockServer = await startMockUnifloServer((req, res) => {
      const url = req.url ?? "";
      if (url.startsWith("/v1/sessions?limit=300&q=is:root")) {
        rootListCalls += 1;
        setTimeout(() => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(unifloSessionsToServe));
        }, 35);
        return;
      }
      if (url.startsWith("/v1/sessions?limit=300&q=is:sub")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify([]));
        return;
      }
      if (url.startsWith(`/v1/sessions/${encodeURIComponent(targetSessionKey)}/events`)) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            events: [
              { id: "e1", kind: "user_message", text: "你好", at: now - 2_000 },
              { id: "e2", kind: "assistant_text", text: "已收到", at: now - 1_000 },
            ],
            more: false,
            next_before: null,
          }),
        );
        return;
      }
      if (url === `/v1/sessions/${encodeURIComponent(subSessionKey)}`) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify(
            makeSession(subSessionKey, {
              harness: "omp",
              parent: targetSessionKey,
              cwd: "/work/repo",
              updated_at: now,
            }),
          ),
        );
        return;
      }
      if (url === `/v1/sessions/${encodeURIComponent("omp:unrelated-99999999")}`) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify(
            makeSession("omp:unrelated-99999999", {
              harness: "omp",
              cwd: "/work/other",
              updated_at: now,
            }),
          ),
        );
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    const h = new Host({
      config: { server: "http://127.0.0.1:9", token: "t", deviceId: "d", name: "test" },
      log: () => {},
    });

    try {
      const procRoot = join(tmp, "proc");
      mkdirSync(join(procRoot, "6100", "fd"), { recursive: true });
      symlinkSync(`/home/dev/.omp/run/session-owners/${OMP_ID_1}.lock`, join(procRoot, "6100", "fd", "12"));

      h.uniflo = new UnifloAdapter(mockServer.url);
      h.sources = ["hc", "uniflo"];
      h.sessionHints = new SessionHints(join(tmp, "home"), {
        platform: "linux",
        procRoot,
      });

      // Live omp terminal launched WITHOUT --resume; two terminals share the same cwd so cwd-guessing cannot match!
      h.hc.terminals.set("t1", {
        address: "t1",
        state: "live",
        cwd: "/work/repo",
        created_ms: now - 30_000,
        status: { app: "omp", state: "working" },
        foreground: { argv: ["omp"], cwd: "/work/repo", pid: 6100 },
      });
      h.hc.terminals.set("t2", {
        address: "t2",
        state: "live",
        cwd: "/work/repo",
        created_ms: now - 30_000,
        status: { app: "omp", state: "idle" },
        foreground: { argv: ["omp"], cwd: "/work/repo", pid: 6101 },
      });
      // Bare shell terminal
      h.hc.terminals.set("t-shell", {
        address: "t-shell",
        state: "live",
        cwd: "/work/repo",
        argv: ["/bin/zsh"],
        foreground: { argv: ["zsh"], cwd: "/work/repo", pid: 6102 },
      });

      // Initial snapshot before Uniflo refreshed: t1 has NO sessionKey yet!
      h.agents = h.collect();
      assert.equal(h.agents.find((a) => a.localId === "t1")?.sessionKey, undefined);

      const x = h as unknown as {
        sessionOf: (agent: unknown, sub: unknown) => Promise<string | null>;
        handleRpc: (
          f: { type: "rpc"; id: string; from: string; method: string; params: Record<string, unknown> },
          reply: (r: Record<string, unknown>) => void,
        ) => Promise<void>;
      };
      const callSessionEvents = async (agentKey: string): Promise<{ sessionKey: string | null; events: Array<{ id: string }> }> => {
        let replyFrame: Record<string, unknown> | undefined;
        await x.handleRpc(
          { type: "rpc", id: `req-${Date.now()}-${Math.random()}`, from: "desktop", method: "session.events", params: { agent: agentKey, limit: 20 } },
          (r) => {
            replyFrame = r;
          },
        );
        assert.equal(replyFrame?.type, "rpc_result", `unexpected rpc reply: ${JSON.stringify(replyFrame)}`);
        return replyFrame?.result as { sessionKey: string | null; events: Array<{ id: string }> };
      };

      // 1. Three concurrent calls (simulating Terminal -> ChatUI opening events + subagent + stream) coalesce onto ONE refresh!
      const [parsedEv, key1, subKey] = await Promise.all([
        callSessionEvents("d/hc:t1"),
        x.sessionOf("d/hc:t1", undefined),
        x.sessionOf("d/hc:t1", subSessionKey),
      ]);
      assert.equal(rootListCalls, 1, "concurrent sessionOf() calls must coalesce onto ONE uniflo.refresh()");
      assert.equal(key1, targetSessionKey);
      assert.equal(subKey, subSessionKey);
      assert.equal(parsedEv.sessionKey, targetSessionKey);
      assert.equal(parsedEv.events.length, 2, "ChatUI must receive transcript events instead of empty history");

      // 2. Fast path: once sessionKey is bound, subsequent sessionOf() triggers ZERO refreshes
      assert.equal(await x.sessionOf("d/hc:t1", undefined), targetSessionKey);
      assert.equal(rootListCalls, 1, "already-bound agent must not trigger redundant uniflo.refresh()");

      // 3. Unauthorized subagent is STILL rejected with forbidden after refresh
      await assert.rejects(
        () => x.sessionOf("d/hc:t1", "omp:unrelated-99999999"),
        (err: unknown) => (err as { code?: RpcError["code"] })?.code === "forbidden",
      );

      // 4. Bare shell NEVER triggers uniflo.refresh() and returns null
      assert.equal(await x.sessionOf("d/hc:t-shell", undefined), null);
      assert.equal(rootListCalls, 1, "bare shell must not trigger uniflo.refresh()");

      // 5. Unmatched non-shell agent retries ONCE and returns null (no loop)
      assert.equal(await x.sessionOf("d/hc:t2", undefined), null);
      assert.equal(rootListCalls, 2, "unmatched agent triggers exactly one refresh retry before returning null");

      // 6. `/clear` suppression is still respected across sessionOf() refresh retry
      const sessionCleared = (h as unknown as {
        sessionClearedByAgent: Map<string, { at: number; prevSessionKey?: string; command?: string }>;
      }).sessionClearedByAgent;
      sessionCleared.set("d/hc:t1", { at: now + 10_000, prevSessionKey: targetSessionKey, command: "/clear" });
      h.agents = h.collect();
      assert.equal(h.agents.find((a) => a.localId === "t1")?.sessionKey, undefined);
      assert.equal(await x.sessionOf("d/hc:t1", undefined), null, "cleared session must remain suppressed after refresh");
      sessionCleared.delete("d/hc:t1");

      // 7. Transient refresh rejection degrades cleanly to null instead of throwing
      unifloSessionsToServe = [];
      h.uniflo.sessions = [];
      h.agents = h.collect();
      const origRefresh = h.uniflo.refresh.bind(h.uniflo);
      h.uniflo.refresh = async () => {
        throw new Error("simulated network failure");
      };
      assert.equal(await x.sessionOf("d/hc:t2", undefined), null);

      // 8. If agent disappears while refresh is in flight, sessionOf() cleanly throws not_found
      h.uniflo.refresh = async () => {
        h.hc.terminals.delete("t2");
      };
      await assert.rejects(
        () => x.sessionOf("d/hc:t2", undefined),
        (err: unknown) => (err as { code?: RpcError["code"] })?.code === "not_found",
      );
      h.uniflo.refresh = origRefresh;
    } finally {
      h.stop();
      await mockServer.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
