import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import type { PasteOptions } from "../src/hcscreen.ts";
import {
  SHELL_FOREGROUND_CHANGED_MSG,
  TRANSIENT_RECOVERY_RETRY_DELAYS_MS,
  TransientRecoveryRetry,
  isPreSendShellChangedError,
  isTransientModeAShellRace,
  rollbackPreSendModeAFailure,
} from "../src/sessionRecoveryRetry.ts";
import { AgentSessionRestorer } from "../src/sessionRestore.ts";

/** Domain age windows matching `apps/hostd/src/sessionRestore.ts`. */
const REBOOT_AGE_WINDOW_MS = 24 * 60 * 60 * 1000;
const NON_REBOOT_AGE_WINDOW_MS = 10 * 60 * 1000;
const RECOVERY_REFRESH_ADVANCE_MS = 5_000;
const LONG_SETTLE_WINDOW_MS = 60_000;

function makeShellTerm(address: string, pid: number, createdMs: number, cwd: string): HcTerminal {
  return {
    address,
    pid,
    created_ms: createdMs,
    keep: true,
    state: "live",
    cwd,
    argv: ["/bin/bash"],
    foreground: { pid, name: "bash", argv: ["/bin/bash"], cwd },
  };
}

function makeTempState(
  entries: Record<string, unknown>,
  bootId = "boot-old",
  updatedAt = Date.now() - NON_REBOOT_AGE_WINDOW_MS * 2,
) {
  const dir = mkdtempSync(join(tmpdir(), "hp-reboot-stress-"));
  const statePath = join(dir, "agent-restore.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      bootBucket: 100,
      bootId,
      updatedAt,
      entries,
    }),
  );
  return { dir, statePath };
}

function makeAgentSnapshot(addr: string, cwd: string, now: number): Agent {
  return {
    key: `dev-1/hc:${addr}`,
    deviceId: "dev-1",
    source: "hc",
    localId: addr,
    name: addr,
    harness: "bash",
    isShell: true,
    status: "idle",
    cwd,
    updatedAt: now,
  };
}

test("Regression: working tier survives transient skip in working_only mode even after pre-pass status demotion", async () => {
  const now = 1_800_000_000_000;
  const lastSeenAt = now - NON_REBOOT_AGE_WINDOW_MS * 3;
  const cwd = tmpdir();
  const { dir, statePath } = makeTempState(
    {
      t1: {
        address: "t1",
        createdMs: 1_000,
        shellPid: 101,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "aaaaaaaa-1111-2222-3333-444444444444",
        cachedResumeArgv: ["agy", "--conversation=aaaaaaaa-1111-2222-3333-444444444444"],
        lastStatus: "working",
        lastSeenAt,
      },
    },
    "boot-old",
    lastSeenAt,
  );

  const terms = new Map<string, HcTerminal>([["t1", makeShellTerm("t1", 201, 1_000, cwd)]]);
  const sent: string[] = [];
  const quietRestored: string[] = [];
  let sendAttempts = 0;

  const restorer = new AgentSessionRestorer({
    statePath,
    now: () => now,
    bootBucket: () => 101,
    bootId: () => "boot-new",
    autoResumeMode: () => "working_only",
    staggerMs: 0,
    settleMs: LONG_SETTLE_WINDOW_MS,
    getTerminals: () => terms,
    collectAgents: () => [makeAgentSnapshot("t1", cwd, now)],
    listAllTerminals: async () => [...terms.values()],
    refreshLiveTerminals: async () => {},
    installedLaunchers: async () => ["agy"],
    unifloResume: async () => null,
    setKeep: async () => {},
    snapshotTerminalTail: async () => "$ ",
    onQuietSessionRestored: ({ address }) => quietRestored.push(address),
    sendToTerminal: async (_addr, cmd) => {
      sendAttempts += 1;
      if (sendAttempts === 1) {
        throw Object.assign(new Error(SHELL_FOREGROUND_CHANGED_MSG), { beforeSend: true });
      }
      sent.push(cmd);
    },
    respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
    log: () => {},
  });

  try {
    // Demote persisted lastStatus before pass 1 (simulating early teardown/observe demotion while
    // `bootWorkingAddrs` holds the immutable pre-reboot working set).
    const snap = restorer.getEntriesSnapshot();
    snap.t1!.lastStatus = "idle";

    const p1 = await restorer.runRecoveryPass();
    assert.equal(p1.resumedInPlace, 0);
    assert.equal(restorer.isAutoRecoveryActive(), true, "working entry must schedule retry after pre-send race");

    // Pass 2 in working_only mode MUST still recognize t1 as working tier and resume it without quiet suppression.
    const p2 = await restorer.runRecoveryPass();
    assert.equal(p2.resumedInPlace, 1, "transiently raced working entry must not be lost in working_only mode");
    assert.equal(sent.length, 1);
    assert.deepEqual(quietRestored, [], "retried working entry must stay working tier, not background/quiet");
    assert.equal(restorer.isAutoRecoveryActive(), false);
  } finally {
    restorer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Regression: forgotten/closed terminal entry during prepareOne is not treated as a transient shellRace", async () => {
  const now = 1_800_000_000_000;
  const lastSeenAt = now - 60_000;
  const cwd = tmpdir();
  const { dir, statePath } = makeTempState(
    {
      t2: {
        address: "t2",
        createdMs: 2_000,
        shellPid: 102,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "bbbbbbbb-1111-2222-3333-444444444444",
        cachedResumeArgv: ["agy", "--conversation=bbbbbbbb-1111-2222-3333-444444444444"],
        lastStatus: "idle",
        lastSeenAt,
      },
    },
    "boot-old",
    lastSeenAt,
  );

  const terms = new Map<string, HcTerminal>([["t2", makeShellTerm("t2", 202, 2_000, cwd)]]);
  let restorerRef!: AgentSessionRestorer;
  restorerRef = new AgentSessionRestorer({
    statePath,
    now: () => now,
    bootBucket: () => 101,
    bootId: () => "boot-new",
    staggerMs: 0,
    settleMs: LONG_SETTLE_WINDOW_MS,
    getTerminals: () => terms,
    collectAgents: () => [],
    listAllTerminals: async () => [...terms.values()],
    refreshLiveTerminals: async () => {},
    installedLaunchers: async () => ["agy"],
    unifloResume: async () => null,
    setKeep: async () => {},
    snapshotTerminalTail: async () => {
      // User explicitly closes/forgets terminal while prepareOne is probing the terminal tail.
      restorerRef.forgetTerminal("t2");
      terms.delete("t2");
      return "$ ";
    },
    sendToTerminal: async () => {
      assert.fail("dismissed entry must never launch");
    },
    respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
    log: () => {},
  });

  try {
    const pass = await restorerRef.runRecoveryPass();
    assert.equal(pass.resumedInPlace, 0);
    assert.equal(pass.skipped, 1);
    assert.equal(restorerRef.isAutoRecoveryActive(), false, "dismissed entry must not trigger zombie transient retry");
    assert.equal(
      isTransientModeAShellRace({
        recoveryEnabled: true,
        entryStillTracked: false,
        exitedToShellAt: undefined,
        tier: "background",
        autoResumeMode: "working_first",
        launchKind: "modeA",
        initial: makeShellTerm("t2", 202, 2_000, cwd),
        current: undefined,
      }),
      false,
    );
  } finally {
    restorerRef.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Regression: HcAdapter.sendShell distinguishes pre-send vs post-chunk foreground change and never falls back to hc keys on pre-send race", async () => {
  const cwd = tmpdir();
  const hc = new HcAdapter("nonexistent-hc-bin-must-not-run");
  const initialTerm = makeShellTerm("t19", 222, 1_000, cwd);
  hc.terminals.set("t19", initialTerm);

  // Case 1: checkTarget fails BEFORE first chunk write -> beforeSend === true, MUST NOT call hc.list() again or fall back to hc keys.
  let listCalls = 0;
  hc.list = async () => {
    listCalls += 1;
    // Even if a subsequent list() would look like a shell again, sendShell must abort immediately on pre-send checkTarget race.
    hc.terminals.set("t19", initialTerm);
  };
  (hc as unknown as { screens: { paste: (a: string, t: string, c?: number, r?: number, e?: boolean, opts?: PasteOptions) => Promise<void> } }).screens = {
    paste: async (_addr, _text, _c, _r, _e, opts) => {
      hc.terminals.set("t19", {
        ...initialTerm,
        foreground: { pid: 999, name: "agy", argv: ["agy"], cwd },
      });
      opts?.checkTarget?.();
    },
  };
  await assert.rejects(
    () => hc.sendShell("t19", "agy --conversation=abc", true),
    (err: unknown) => isPreSendShellChangedError(err),
  );
  assert.equal(listCalls, 1, "pre-send checkTarget foreground error must not re-enter hc keys fallback path");

  // Case 2: chunk 0 passed checkTarget (started=true), then beforeEnter foreground changed -> beforeSend === false.
  hc.terminals.set("t19", initialTerm);
  (hc as unknown as { screens: { paste: (a: string, t: string, c?: number, r?: number, e?: boolean, opts?: PasteOptions) => Promise<void> } }).screens = {
    paste: async (_addr, _text, _c, _r, _e, opts) => {
      // First chunk succeeds -> sets started = true
      opts?.checkTarget?.();
      // Before Enter, foreground changes to launched agent
      hc.terminals.set("t19", {
        ...initialTerm,
        foreground: { pid: 999, name: "agy", argv: ["agy"], cwd },
      });
      await opts?.beforeEnter?.();
      // Subsequent checkTarget before Enter must tag beforeSend: false
      hc.terminals.set("t19", {
        ...initialTerm,
        foreground: { pid: 999, name: "agy", argv: ["agy"], cwd },
      });
      opts?.checkTarget?.();
    },
  };
  await assert.rejects(
    () => hc.sendShell("t19", "agy --conversation=abc", true),
    (err: unknown) => {
      const e = err as { message?: unknown; beforeSend?: unknown };
      return e.message === SHELL_FOREGROUND_CHANGED_MSG && e.beforeSend === false && !isPreSendShellChangedError(err);
    },
  );
});

test("Regression: pre-send rollback persists to disk immediately at wave end so mid-pass crash never leaves lastResumeKey poisoned", async () => {
  const now = 1_800_000_000_000;
  const lastSeenAt = now - 60_000;
  const cwd = tmpdir();
  const { dir, statePath } = makeTempState(
    {
      t_work: {
        address: "t_work",
        createdMs: 1_000,
        shellPid: 101,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "cccccccc-1111-2222-3333-444444444444",
        cachedResumeArgv: ["agy", "--conversation=cccccccc-1111-2222-3333-444444444444"],
        lastStatus: "working",
        lastSeenAt,
      },
      t_bg: {
        address: "t_bg",
        createdMs: 2_000,
        shellPid: 102,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "dddddddd-1111-2222-3333-444444444444",
        cachedResumeArgv: ["agy", "--conversation=dddddddd-1111-2222-3333-444444444444"],
        lastStatus: "idle",
        lastSeenAt,
      },
    },
    "boot-old",
    lastSeenAt,
  );

  const terms = new Map<string, HcTerminal>([
    ["t_work", makeShellTerm("t_work", 301, 1_000, cwd)],
    ["t_bg", makeShellTerm("t_bg", 302, 2_000, cwd)],
  ]);

  let diskLastResumeKeyDuringPhase2: string | undefined = "UNCHECKED";
  const restorer = new AgentSessionRestorer({
    statePath,
    now: () => now,
    bootBucket: () => 101,
    bootId: () => "boot-new",
    staggerMs: 0,
    settleMs: LONG_SETTLE_WINDOW_MS,
    getTerminals: () => terms,
    collectAgents: () => [],
    listAllTerminals: async () => [...terms.values()],
    refreshLiveTerminals: async () => {},
    installedLaunchers: async () => ["agy"],
    unifloResume: async () => null,
    setKeep: async () => {},
    snapshotTerminalTail: async (addr) => {
      if (addr === "t_bg") {
        // Inspect the on-disk state file right as Phase 2 starts (BEFORE runRecoveryPass finally runs!).
        const persisted = JSON.parse(readFileSync(statePath, "utf8")) as {
          entries: Record<string, { lastResumeKey?: string }>;
        };
        diskLastResumeKeyDuringPhase2 = persisted.entries.t_work?.lastResumeKey;
      }
      return "$ ";
    },
    sendToTerminal: async (addr) => {
      if (addr === "t_work") {
        throw Object.assign(new Error(SHELL_FOREGROUND_CHANGED_MSG), { beforeSend: true });
      }
    },
    respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
    log: () => {},
  });

  try {
    await restorer.runRecoveryPass();
    assert.equal(
      diskLastResumeKeyDuringPhase2,
      undefined,
      "Phase-1 pre-send rollback must flush to disk before Phase-2 runs so a mid-pass crash never leaves lastResumeKey poisoned",
    );
  } finally {
    restorer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Regression: mixed deferredForUniflo and cached transient skip still retries cached entry while keeping reboot state for deferred entry", async () => {
  const now = 1_800_000_000_000;
  const lastSeenAt = now - NON_REBOOT_AGE_WINDOW_MS * 4;
  const cwd = tmpdir();
  const { dir, statePath } = makeTempState(
    {
      t_uniflo: {
        address: "t_uniflo",
        createdMs: 1_000,
        shellPid: 101,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        // Short opaque key without fallback sessionId so recovery must wait for Uniflo canonical resume argv.
        sessionKey: "uniflo:x",
        lastStatus: "idle",
        lastSeenAt,
      },
      t_cached: {
        address: "t_cached",
        createdMs: 2_000,
        shellPid: 102,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "eeeeeeee-1111-2222-3333-444444444444",
        cachedResumeArgv: ["agy", "--conversation=eeeeeeee-1111-2222-3333-444444444444"],
        lastStatus: "idle",
        lastSeenAt,
      },
    },
    "boot-old",
    lastSeenAt,
  );

  const terms = new Map<string, HcTerminal>([
    ["t_uniflo", makeShellTerm("t_uniflo", 401, 1_000, cwd)],
    ["t_cached", makeShellTerm("t_cached", 402, 2_000, cwd)],
  ]);
  let unifloUp = false;
  let cachedSendCalls = 0;
  const launched: string[] = [];

  const restorer = new AgentSessionRestorer({
    statePath,
    now: () => now,
    bootBucket: () => 101,
    bootId: () => "boot-new",
    staggerMs: 0,
    settleMs: LONG_SETTLE_WINDOW_MS,
    unifloReady: () => unifloUp,
    getTerminals: () => terms,
    collectAgents: () => [],
    listAllTerminals: async () => [...terms.values()],
    refreshLiveTerminals: async () => {},
    installedLaunchers: async () => ["agy"],
    unifloResume: async (key) =>
      unifloUp && key === "uniflo:x"
        ? { supported: true, argv: ["agy", "--conversation=ffffffff-1111-2222-3333-444444444444"], cwd }
        : null,
    setKeep: async () => {},
    snapshotTerminalTail: async () => "$ ",
    sendToTerminal: async (addr) => {
      if (addr === "t_cached") {
        cachedSendCalls += 1;
        if (cachedSendCalls === 1) {
          throw Object.assign(new Error(SHELL_FOREGROUND_CHANGED_MSG), { beforeSend: true });
        }
      }
      launched.push(addr);
    },
    respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
    log: () => {},
  });

  try {
    // Pass 1: Uniflo down -> t_uniflo deferred, t_cached hits pre-send race -> MUST still schedule retry!
    const p1 = await restorer.runRecoveryPass();
    assert.equal(p1.resumedInPlace, 0);
    assert.equal(restorer.isAutoRecoveryActive(), true, "cached transient skip must still retry even when another entry deferred for Uniflo");

    // Pass 2: Uniflo still down -> t_cached recovers cleanly!
    const p2 = await restorer.runRecoveryPass();
    assert.equal(p2.resumedInPlace, 1);
    assert.deepEqual(launched, ["t_cached"]);

    // Pass 3: Uniflo comes up -> t_uniflo STILL has reboot window (previousBootId was not prematurely advanced) and recovers!
    unifloUp = true;
    const p3 = await restorer.runRecoveryPass();
    assert.equal(p3.resumedInPlace, 1);
    assert.deepEqual(launched, ["t_cached", "t_uniflo"]);
  } finally {
    restorer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stress: 32-session concurrent out-of-order reboot storm with PID churn, pre/post-send races, concurrent observe() & manual resume -> 0 double-sends & bounded termination", async () => {
  const now = 1_800_000_000_000;
  const lastSeenAt = now - NON_REBOOT_AGE_WINDOW_MS * 6; // 1h old -> requires preserved 24h reboot window across retries
  const cwd = tmpdir();
  const entries: Record<string, unknown> = {};
  const terms = new Map<string, HcTerminal>();

  // 32 sessions partitioned into 6 adversarial behavior cohorts:
  //  0..5  (6 working):   clean immediate resume on pass 1
  //  6..11 (6 working):   1-pass `changed` PID churn -> must recover on pass 2 (still working tier)
  // 12..17 (6 background): 2-pass `replaced` + `changed` multi-hop PID churn -> must recover on pass 3
  // 18..23 (6 background): 1-pass pre-send `beforeSend: true` -> rollback + recover on pass 2
  // 24..27 (4 background): post-send `beforeSend: false` -> MUST NOT rollback or double-send (sendCount === 1)
  // 28..31 (4 background): endless PID churn -> MUST terminate strictly after bounded retry cap
  const TOTAL = 32;
  for (let i = 0; i < TOTAL; i += 1) {
    const addr = `t${i}`;
    const sid = `10000000-0000-0000-0000-${String(i).padStart(12, "0")}`;
    const isWorking = i < 12;
    const usesUnifloForReplaced = i >= 12 && i < 18;
    entries[addr] = {
      address: addr,
      createdMs: 10_000 + i,
      shellPid: 1_000 + i,
      shellBootKey: "boot-old",
      keep: true,
      cwd,
      harness: "antigravity",
      sessionId: sid,
      ...(usesUnifloForReplaced ? { sessionKey: `uniflo:storm-${i}` } : { cachedResumeArgv: ["agy", `--conversation=${sid}`] }),
      lastStatus: isWorking ? "working" : "idle",
      lastSeenAt,
    };
    terms.set(addr, makeShellTerm(addr, 5_000 + i, 10_000 + i, cwd));
  }

  const { dir, statePath } = makeTempState(entries, "boot-old", lastSeenAt);
  const sendAttempts = new Map<string, number>();
  const successfulLaunches = new Map<string, number>();
  const tailCalls = new Map<string, number>();
  const unifloCalls = new Map<string, number>();
  let liveRefreshCalls = 0;
  const origDateNow = Date.now;
  let fakeWallOffset = 0;

  let restorerRef!: AgentSessionRestorer;
  restorerRef = new AgentSessionRestorer({
    statePath,
    now: () => now,
    bootBucket: () => 101,
    bootId: () => "boot-new",
    maxResumesPerBoot: 64,
    staggerMs: 0,
    settleMs: LONG_SETTLE_WINDOW_MS,
    getTerminals: () => terms,
    collectAgents: () => [...terms.keys()].map((a) => makeAgentSnapshot(a, cwd, now)),
    listAllTerminals: async () => [...terms.values()],
    refreshLiveTerminals: async () => {
      liveRefreshCalls += 1;
      // On pass 1 mid-refresh, churn PIDs for cohort 12..17 (triggers `replaced` skip).
      for (let i = 12; i < 18; i += 1) {
        const addr = `t${i}`;
        if ((unifloCalls.get(addr) ?? 0) === 1) {
          const cur = terms.get(addr)!;
          terms.set(addr, makeShellTerm(addr, cur.pid! + 1, cur.created_ms!, cwd));
        }
      }
    },
    installedLaunchers: async () => ["agy"],
    unifloResume: async (key) => {
      const idx = Number(key.replace("uniflo:storm-", ""));
      const addr = `t${idx}`;
      const c = (unifloCalls.get(addr) ?? 0) + 1;
      unifloCalls.set(addr, c);
      if (c === 1) {
        // Force RECOVERY_LIVE_REFRESH_INTERVAL_MS elapsed so prepareOne triggers refreshLiveTerminals() -> `replaced`!
        fakeWallOffset += RECOVERY_REFRESH_ADVANCE_MS;
        Date.now = () => origDateNow() + fakeWallOffset;
      }
      const sid = `10000000-0000-0000-0000-${String(idx).padStart(12, "0")}`;
      return { supported: true, argv: ["agy", `--conversation=${sid}`], cwd };
    },
    setKeep: async () => {},
    snapshotTerminalTail: async (addr) => {
      const idx = Number(addr.slice(1));
      const c = (tailCalls.get(addr) ?? 0) + 1;
      tailCalls.set(addr, c);
      // Fire interleaved observe() + scheduleRecovery() while pass is in flight (verifies timer replacement & lock safety).
      if (idx === 0 && c === 1) {
        restorerRef.observe(terms, [...terms.keys()].map((a) => makeAgentSnapshot(a, cwd, now)));
        restorerRef.scheduleRecovery(LONG_SETTLE_WINDOW_MS);
      }
      // Cohort 6..11: 1-pass `changed` race on pass 1
      if (idx >= 6 && idx < 12 && c === 1) {
        const cur = terms.get(addr)!;
        terms.set(addr, makeShellTerm(addr, cur.pid! + 1, cur.created_ms!, cwd));
      }
      // Cohort 12..17: 2nd-pass `changed` race (after pass-1 `replaced`) -> recovers on pass 3!
      if (idx >= 12 && idx < 18 && c === 1) {
        const cur = terms.get(addr)!;
        terms.set(addr, makeShellTerm(addr, cur.pid! + 1, cur.created_ms!, cwd));
      }
      // Cohort 28..31: endless PID churn on every single attempt -> must stop after bounded retry cap!
      if (idx >= 28) {
        const cur = terms.get(addr)!;
        terms.set(addr, makeShellTerm(addr, cur.pid! + 1, cur.created_ms!, cwd));
      }
      return "$ ";
    },
    sendToTerminal: async (addr) => {
      const idx = Number(addr.slice(1));
      const n = (sendAttempts.get(addr) ?? 0) + 1;
      sendAttempts.set(addr, n);
      if (idx >= 18 && idx < 24 && n === 1) {
        throw Object.assign(new Error(SHELL_FOREGROUND_CHANGED_MSG), { beforeSend: true });
      }
      if (idx >= 24 && idx < 28 && n === 1) {
        throw Object.assign(new Error(SHELL_FOREGROUND_CHANGED_MSG), { beforeSend: false });
      }
      successfulLaunches.set(addr, (successfulLaunches.get(addr) ?? 0) + 1);
    },
    respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
    log: () => {},
  });

  try {
    // Pass 1 + concurrent manual resume click on t0 (must serialize / never double-send!).
    const [p1, manualRes] = await Promise.all([
      restorerRef.runRecoveryPass(),
      restorerRef.resumeSession({ id: "t0" }),
    ]);
    Date.now = origDateNow;
    assert.ok(p1.resumedInPlace >= 5 && p1.resumedInPlace <= 6);
    assert.ok(manualRes !== null);
    assert.equal(restorerRef.isAutoRecoveryActive(), true, "pass 1 transient skips must schedule retry #1");

    // Pass 2 (retry #1): cohorts 6..11 & 18..23 recover; 12..17 hit pass-2 `changed`; 28..31 still churning.
    const p2 = await restorerRef.runRecoveryPass();
    assert.equal(p2.resumedInPlace, 12, "cohorts 6..11 (6) + 18..23 (6) must all recover on retry #1");
    assert.equal(restorerRef.isAutoRecoveryActive(), true, "pass 2 transient skips must schedule retry #2");

    // Pass 3 (retry #2): cohort 12..17 recovers; 28..31 hit bounded cap and MUST stop retrying!
    const p3 = await restorerRef.runRecoveryPass();
    assert.equal(p3.resumedInPlace, 6, "cohort 12..17 (6) must recover on retry #2 via preserved 24h reboot hint");
    assert.equal(
      restorerRef.isAutoRecoveryActive(),
      false,
      `endless PID churn must terminate cleanly after ${TRANSIENT_RECOVERY_RETRY_DELAYS_MS.length} bounded retries`,
    );

    // Verify exact launch counts across ALL 32 sessions (zero double-sends, 100% transient recovery!).
    for (let i = 0; i < 24; i += 1) {
      const addr = `t${i}`;
      assert.equal(successfulLaunches.get(addr) ?? 0, 1, `session ${addr} must launch exactly once`);
    }
    for (let i = 24; i < 28; i += 1) {
      const addr = `t${i}`;
      assert.equal(sendAttempts.get(addr) ?? 0, 1, `post-send error ${addr} must NEVER be retried`);
      assert.equal(successfulLaunches.get(addr) ?? 0, 0);
    }
    for (let i = 28; i < 32; i += 1) {
      const addr = `t${i}`;
      assert.equal(successfulLaunches.get(addr) ?? 0, 0, `endlessly churning ${addr} must never launch into mismatched PID`);
    }
    assert.ok(liveRefreshCalls >= 3);
  } finally {
    Date.now = origDateNow;
    restorerRef.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Extreme boundaries: exact 10m+1ms / 24h / 24h+1ms reboot windows, hint reset after success, and stop() cancellation", async () => {
  const now = 1_800_000_000_000;
  const cwd = tmpdir();
  const { dir, statePath } = makeTempState(
    {
      t_just_over_10m: {
        address: "t_just_over_10m",
        createdMs: 1_000,
        shellPid: 101,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "11111111-aaaa-bbbb-cccc-000000000001",
        cachedResumeArgv: ["agy", "--conversation=11111111-aaaa-bbbb-cccc-000000000001"],
        lastStatus: "idle",
        lastSeenAt: now - NON_REBOOT_AGE_WINDOW_MS - 1,
      },
      t_exact_24h: {
        address: "t_exact_24h",
        createdMs: 2_000,
        shellPid: 102,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "11111111-aaaa-bbbb-cccc-000000000002",
        cachedResumeArgv: ["agy", "--conversation=11111111-aaaa-bbbb-cccc-000000000002"],
        lastStatus: "idle",
        lastSeenAt: now - REBOOT_AGE_WINDOW_MS,
      },
      t_over_24h: {
        address: "t_over_24h",
        createdMs: 3_000,
        shellPid: 103,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "11111111-aaaa-bbbb-cccc-000000000003",
        cachedResumeArgv: ["agy", "--conversation=11111111-aaaa-bbbb-cccc-000000000003"],
        lastStatus: "idle",
        lastSeenAt: now - REBOOT_AGE_WINDOW_MS - 1,
      },
    },
    "boot-old",
    now - REBOOT_AGE_WINDOW_MS,
  );

  const terms = new Map<string, HcTerminal>([
    ["t_just_over_10m", makeShellTerm("t_just_over_10m", 201, 1_000, cwd)],
    ["t_exact_24h", makeShellTerm("t_exact_24h", 202, 2_000, cwd)],
    ["t_over_24h", makeShellTerm("t_over_24h", 203, 3_000, cwd)],
  ]);
  const failedOnce = new Set<string>();
  const launched: string[] = [];

  const restorer = new AgentSessionRestorer({
    statePath,
    now: () => now,
    bootBucket: () => 101,
    bootId: () => "boot-new",
    staggerMs: 0,
    settleMs: LONG_SETTLE_WINDOW_MS,
    getTerminals: () => terms,
    collectAgents: () => [],
    listAllTerminals: async () => [...terms.values()],
    refreshLiveTerminals: async () => {},
    installedLaunchers: async () => ["agy"],
    unifloResume: async () => null,
    setKeep: async () => {},
    snapshotTerminalTail: async () => "$ ",
    sendToTerminal: async (addr) => {
      if (!failedOnce.has(addr)) {
        failedOnce.add(addr);
        throw Object.assign(new Error(SHELL_FOREGROUND_CHANGED_MSG), { beforeSend: true });
      }
      launched.push(addr);
    },
    respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
    log: () => {},
  });

  try {
    const p1 = await restorer.runRecoveryPass();
    assert.equal(p1.resumedInPlace, 0);
    assert.equal(restorer.isAutoRecoveryActive(), true);

    // Retry pass: t_just_over_10m and t_exact_24h MUST recover; t_over_24h (24h+1ms) MUST NOT recover!
    const p2 = await restorer.runRecoveryPass();
    assert.equal(p2.resumedInPlace, 2);
    assert.deepEqual([...launched].sort(), ["t_exact_24h", "t_just_over_10m"]);
    assert.equal(restorer.isAutoRecoveryActive(), false);

    // Verify stop() cleanly cancels pending retry timers and resets state.
    const retryUnit = new TransientRecoveryRetry([10, 20]);
    assert.equal(retryUnit.recordPass({ transientSkips: -5, rebooted: true }), null);
    assert.equal(retryUnit.isRebootHintActive(), false);
    assert.equal(retryUnit.recordPass({ transientSkips: 1, rebooted: true }), 10);
    retryUnit.reset();
    assert.equal(retryUnit.getAttempts(), 0);
    assert.equal(retryUnit.isRebootHintActive(), false);

    // Verify rollbackPreSendModeAFailure rejects null/primitive errors safely.
    const dummy: { lastResumeKey?: string } = { lastResumeKey: "k1" };
    assert.equal(rollbackPreSendModeAFailure(dummy, "k1", undefined, null), false);
    assert.equal(rollbackPreSendModeAFailure(dummy, "k1", undefined, SHELL_FOREGROUND_CHANGED_MSG), false);
    assert.equal(dummy.lastResumeKey, "k1");
  } finally {
    restorer.stop();
    assert.equal(restorer.isAutoRecoveryActive(), false);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Regression: scheduleRecovery(shortDelay, true) replaces an already-armed long settle timer so transient retries are never starved", async () => {
  const now = 1_800_000_000_000;
  const lastSeenAt = now - 60_000;
  const cwd = tmpdir();
  const { dir, statePath } = makeTempState(
    {
      t_timer: {
        address: "t_timer",
        createdMs: 1_000,
        shellPid: 101,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "22222222-aaaa-bbbb-cccc-000000000001",
        cachedResumeArgv: ["agy", "--conversation=22222222-aaaa-bbbb-cccc-000000000001"],
        lastStatus: "idle",
        lastSeenAt,
      },
    },
    "boot-old",
    lastSeenAt,
  );

  const terms = new Map<string, HcTerminal>([["t_timer", makeShellTerm("t_timer", 201, 1_000, cwd)]]);
  let resolved!: () => void;
  const resumed = new Promise<void>((r) => {
    resolved = r;
  });
  const restorer = new AgentSessionRestorer({
    statePath,
    now: () => now,
    bootBucket: () => 101,
    bootId: () => "boot-new",
    staggerMs: 0,
    settleMs: LONG_SETTLE_WINDOW_MS,
    getTerminals: () => terms,
    collectAgents: () => [],
    listAllTerminals: async () => [...terms.values()],
    refreshLiveTerminals: async () => {},
    installedLaunchers: async () => ["agy"],
    unifloResume: async () => null,
    setKeep: async () => {},
    snapshotTerminalTail: async () => "$ ",
    sendToTerminal: async () => {
      resolved();
    },
    respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
    log: () => {},
  });

  try {
    // Arm a 60s settle timer (default non-replace), then replace with a 20ms retry timer.
    restorer.scheduleRecovery(LONG_SETTLE_WINDOW_MS);
    assert.equal(restorer.isAutoRecoveryActive(), true);
    const SHORT_REPLACE_DELAY_MS = 20;
    const MAX_FIRE_WAIT_MS = 2_000;
    restorer.scheduleRecovery(SHORT_REPLACE_DELAY_MS, true);
    const outcome = await Promise.race([
      resumed.then(() => "fired" as const),
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), MAX_FIRE_WAIT_MS)),
    ]);
    assert.equal(outcome, "fired", "replace=true must replace the 60s timer instead of starving the retry");
  } finally {
    restorer.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
