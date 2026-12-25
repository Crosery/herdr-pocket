import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HcAdapter, type HcTerminal } from "../src/hc.ts";
import {
  TRANSIENT_RECOVERY_RETRY_DELAYS_MS,
  TransientRecoveryRetry,
  isPreSendShellChangedError,
  rollbackPreSendModeAFailure,
} from "../src/sessionRecoveryRetry.ts";
import { AgentSessionRestorer } from "../src/sessionRestore.ts";

function makeShellTerm(address: string, pid: number, createdMs: number, cwd = "/tmp"): HcTerminal {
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

function makeTempState(entries: Record<string, unknown>, bootId = "boot-old", updatedAt = Date.now() - 2 * 60 * 60 * 1000) {
  const dir = mkdtempSync(join(tmpdir(), "hp-reboot-race-"));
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

test("TransientRecoveryRetry bounds retries, preserves reboot hint, and resets cleanly", () => {
  const retry = new TransientRecoveryRetry([10, 20]);
  assert.equal(retry.getAttempts(), 0);
  assert.equal(retry.isRebootHintActive(), false);

  assert.equal(retry.recordPass({ transientSkips: 1, rebooted: true }), 10);
  assert.equal(retry.getAttempts(), 1);
  assert.equal(retry.isRebootHintActive(), true);

  assert.equal(retry.recordPass({ transientSkips: 2, rebooted: false }), 20);
  assert.equal(retry.getAttempts(), 2);
  assert.equal(retry.isRebootHintActive(), true);

  // Bounded cap reached: stop retrying and clear reboot hint.
  assert.equal(retry.recordPass({ transientSkips: 2, rebooted: false }), null);
  assert.equal(retry.getAttempts(), 0);
  assert.equal(retry.isRebootHintActive(), false);

  assert.equal(retry.recordPass({ transientSkips: 1, rebooted: true }), TRANSIENT_RECOVERY_RETRY_DELAYS_MS.length ? 10 : null);
  assert.equal(retry.recordPass({ transientSkips: 0, rebooted: false }), null);
  assert.equal(retry.getAttempts(), 0);
  assert.equal(retry.isRebootHintActive(), false);
});

test("rollbackPreSendModeAFailure only rolls back strictly pre-send shell foreground changed errors", () => {
  const preErr = Object.assign(new Error("shell foreground changed"), { beforeSend: true });
  const postErr = Object.assign(new Error("shell foreground changed"), { beforeSend: false });
  const untaggedErr = new Error("shell foreground changed");
  const otherErr = Object.assign(new Error("pipe closed"), { beforeSend: true });

  assert.equal(isPreSendShellChangedError(preErr), true);
  assert.equal(isPreSendShellChangedError(postErr), false);
  assert.equal(isPreSendShellChangedError(untaggedErr), false);
  assert.equal(isPreSendShellChangedError(otherErr), false);

  const e1: { lastResumeKey?: string } = { lastResumeKey: "boot2:200" };
  assert.equal(rollbackPreSendModeAFailure(e1, "boot2:200", "boot1:100", preErr), true);
  assert.equal(e1.lastResumeKey, "boot1:100");

  const e2: { lastResumeKey?: string } = { lastResumeKey: "boot2:200" };
  assert.equal(rollbackPreSendModeAFailure(e2, "boot2:200", undefined, preErr), true);
  assert.equal(e2.lastResumeKey, undefined);

  const e3: { lastResumeKey?: string } = { lastResumeKey: "boot2:200" };
  assert.equal(rollbackPreSendModeAFailure(e3, "boot2:200", "boot1:100", postErr), false);
  assert.equal(e3.lastResumeKey, "boot2:200");

  const e4: { lastResumeKey?: string } = { lastResumeKey: "boot2:999" };
  assert.equal(rollbackPreSendModeAFailure(e4, "boot2:200", "boot1:100", preErr), false);
  assert.equal(e4.lastResumeKey, "boot2:999");
});

test("AgentSessionRestorer retries replaced and changed bare shells after reboot while keeping the 24h reboot age window", async () => {
  const now = Date.now();
  // Older than NON_REBOOT_AUTO_RESUME_MAX_AGE_MS (10m), younger than REBOOT_AUTO_RESUME_MAX_AGE_MS (24h).
  const lastSeenAt = now - 2 * 60 * 60 * 1000;
  const cwd = tmpdir();
  const runRace = async (mode: "replaced" | "changed") => {
    const { dir, statePath } = makeTempState({
      t19: {
        address: "t19",
        createdMs: 1_000,
        shellPid: 111,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "4a95217f-c0ac-4b0e-adcc-0fcf52e5d633",
        sessionKey: mode === "replaced" ? "uniflo:sess-1" : undefined,
        cachedResumeArgv: mode === "changed" ? ["agy", "--conversation=4a95217f-c0ac-4b0e-adcc-0fcf52e5d633"] : undefined,
        lastStatus: "idle",
        lastSeenAt,
      },
    }, "boot-old", lastSeenAt);

    const terms = new Map<string, HcTerminal>([["t19", makeShellTerm("t19", 200, 1_000, cwd)]]);
    let refreshCount = 0;
    let tailCount = 0;
    const sent: string[] = [];
    const logs: Array<{ msg: string; data?: Record<string, unknown> }> = [];
    const origDateNow = Date.now;

    const restorer = new AgentSessionRestorer({
      statePath,
      now: () => now,
      bootBucket: () => 101,
      bootId: () => "boot-new",
      staggerMs: 0,
      settleMs: 60_000,
      getTerminals: () => terms,
      collectAgents: () => [],
      listAllTerminals: async () => [...terms.values()],
      refreshLiveTerminals: async () => {
        refreshCount += 1;
        if (mode === "replaced" && refreshCount === 2) {
          terms.set("t19", makeShellTerm("t19", 201, 1_000, cwd));
        }
      },
      installedLaunchers: async () => ["agy"],
      unifloResume: async () => {
        if (mode === "replaced" && refreshCount === 1) {
          Date.now = () => origDateNow() + 5_000;
        }
        return {
          supported: true,
          argv: ["agy", "--conversation=4a95217f-c0ac-4b0e-adcc-0fcf52e5d633"],
          cwd,
        };
      },
      setKeep: async () => {},
      snapshotTerminalTail: async () => {
        tailCount += 1;
        if (mode === "changed" && tailCount === 1) {
          terms.set("t19", makeShellTerm("t19", 201, 1_000, cwd));
        }
        return "$ ";
      },
      sendToTerminal: async (_addr, cmd) => {
        sent.push(cmd);
      },
      respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
      log: (_level, msg, data) => logs.push({ msg, data }),
    });

    try {
      const pass1 = await restorer.runRecoveryPass();
      Date.now = origDateNow;
      assert.equal(pass1.resumedInPlace, 0);
      assert.equal(pass1.skipped, 1);
      assert.equal(sent.length, 0);
      assert.equal(restorer.isAutoRecoveryActive(), true, `${mode} skip must schedule a retry`);

      const finished1 = logs.find((l) => l.msg === "auto-recovery pass finished");
      const skipReasons1 = finished1?.data?.skipReasons as Record<string, number> | undefined;
      assert.equal(skipReasons1?.[mode], 1);

      // Pass 2 runs after `previousBootId` already moved to `boot-new`, so `hasRebooted()` is false,
      // yet the preserved reboot hint keeps the 24h window open and resumes t19!
      const pass2 = await restorer.runRecoveryPass();
      assert.equal(pass2.resumedInPlace, 1);
      assert.equal(sent.length, 1);
      assert.match(sent[0]!, /agy.*--conversation=4a95217f-c0ac-4b0e-adcc-0fcf52e5d633/);
      assert.equal(restorer.isAutoRecoveryActive(), false);
      assert.ok(logs.some((l) => l.msg.includes("scheduled retry after transient skips")));
    } finally {
      Date.now = origDateNow;
      restorer.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  await runRace("replaced");
  await runRace("changed");
});

test("AgentSessionRestorer rolls back lastResumeKey and retries only on pre-send shell foreground changed", async () => {
  const now = Date.now();
  const lastSeenAt = now - 60_000;
  const cwd = tmpdir();

  const runCase = async (beforeSend: boolean) => {
    const { dir, statePath } = makeTempState({
      t19: {
        address: "t19",
        createdMs: 1_000,
        shellPid: 111,
        shellBootKey: "boot-old",
        keep: true,
        cwd,
        harness: "antigravity",
        sessionId: "11111111-2222-3333-4444-555555555555",
        cachedResumeArgv: ["agy", "--conversation=11111111-2222-3333-4444-555555555555"],
        lastStatus: "idle",
        lastSeenAt,
      },
    }, "boot-old", lastSeenAt);
    const terms = new Map<string, HcTerminal>([["t19", makeShellTerm("t19", 222, 1_000, cwd)]]);
    let sendCalls = 0;
    const restorer = new AgentSessionRestorer({
      statePath,
      now: () => now,
      bootBucket: () => 101,
      bootId: () => "boot-new",
      staggerMs: 0,
      settleMs: 60_000,
      getTerminals: () => terms,
      collectAgents: () => [],
      listAllTerminals: async () => [...terms.values()],
      refreshLiveTerminals: async () => {},
      installedLaunchers: async () => ["agy"],
      unifloResume: async () => null,
      setKeep: async () => {},
      snapshotTerminalTail: async () => "$ ",
      sendToTerminal: async () => {
        sendCalls += 1;
        if (sendCalls === 1) {
          throw Object.assign(new Error("shell foreground changed"), { beforeSend });
        }
      },
      respawnTerminal: async () => ({ space: "sp1", tab: "tb1", terminal: "t999" }),
      log: () => {},
    });
    try {
      const p1 = await restorer.runRecoveryPass();
      assert.equal(p1.resumedInPlace, 0);
      assert.equal(restorer.isAutoRecoveryActive(), beforeSend);
      const entryAfterP1 = restorer.getEntriesSnapshot().t19;
      assert.equal(entryAfterP1?.lastResumeKey, beforeSend ? undefined : "boot-new:222");

      const p2 = await restorer.runRecoveryPass();
      assert.equal(p2.resumedInPlace, beforeSend ? 1 : 0);
      assert.equal(sendCalls, beforeSend ? 2 : 1);
    } finally {
      restorer.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  await runCase(true);
  await runCase(false);
});

test("HcAdapter.sendShell tags pre-send foreground mismatch with beforeSend: true", async () => {
  const hc = new HcAdapter("hc");
  hc.terminals.set("t19", makeShellTerm("t19", 222, 1_000));
  hc.list = async () => {
    // Simulate foreground changing before any bytes are written.
    hc.terminals.set("t19", {
      ...makeShellTerm("t19", 222, 1_000),
      foreground: { pid: 333, name: "agy", argv: ["agy"], cwd: "/tmp" },
    });
  };
  await assert.rejects(
    () => hc.sendShell("t19", "agy --conversation=abc", true),
    (err: unknown) => isPreSendShellChangedError(err),
  );
});
