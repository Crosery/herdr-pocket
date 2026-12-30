import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  AUTO_SWITCH_COOLDOWN_MS,
  QUOTA_RECOVERY_MAX_CONCURRENCY,
  assertZeroSecretRegisteredAccountView,
  validateCompactActionCard,
  type Agent,
} from "@herdr-pocket/protocol";
import { AccountRegistryManager } from "../src/accountRegistry.ts";
import { computeAntigravityAuthStamp } from "../src/accountVaultAgy.ts";
import type { HcTerminal } from "../src/hc.ts";
import { QuotaAccountRecoveryManager, type LoginSpawnHandle } from "../src/quotaAccountRecovery.ts";
import { readAntigravityOAuthInfo } from "../src/usage.ts";

const HOUR_MS = 3_600_000;
const BASE_NOW = Date.UTC(2026, 11, 30, 23, 30, 0);

function synthGoogleTok(suffix: string): string {
  return ["ya29", suffix].join(".");
}
function synthRefreshTok(suffix: string): string {
  return ["1//0g", suffix].join("_");
}

function makeTempEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const vaultRoot = join(root, "vault");
  const homeDir = join(root, "home");
  mkdirSync(join(homeDir, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
  mkdirSync(join(homeDir, ".gemini", "antigravity"), { recursive: true, mode: 0o700 });
  mkdirSync(join(homeDir, ".codex"), { recursive: true, mode: 0o700 });
  mkdirSync(join(homeDir, ".claude"), { recursive: true, mode: 0o700 });
  return { root, vaultRoot, homeDir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeAgyToken(opts: { email: string; sub: string; tierDisplay?: string; tier?: string; tokSuffix: string }): string {
  return JSON.stringify({
    email: opts.email,
    sub: opts.sub,
    access_token: synthGoogleTok(opts.tokSuffix),
    refresh_token: synthRefreshTok(opts.tokSuffix),
    ...(opts.tierDisplay ? { tier_display_name: opts.tierDisplay } : {}),
    ...(opts.tier ? { tier: opts.tier } : {}),
  });
}

function makeAgyUsagePayload(email: string, fiveHourRemain: number, sevenDayRemain: number): string {
  return JSON.stringify({
    status: "SUCCESS",
    email,
    command: {
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { window: "5h", remaining_fraction: fiveHourRemain / 100, reset_time: new Date(BASE_NOW + 3 * HOUR_MS).toISOString() },
              { window: "7d", remaining_fraction: sevenDayRemain / 100, reset_time: new Date(BASE_NOW + 96 * HOUR_MS).toISOString() },
            ],
          },
          {
            name: "Claude and GPT Models",
            buckets: [{ window: "7d", remaining_fraction: 0.0, reset_time: new Date(BASE_NOW + 96 * HOUR_MS).toISOString() }],
          },
        ],
      },
    },
  });
}

function makeAgent(localId: string, overrides: Partial<Agent> = {}): Agent {
  return {
    key: `host1/hc:${localId}`,
    deviceId: "host1",
    source: "hc",
    localId,
    harness: "agy",
    title: `Agent ${localId}`,
    status: "idle",
    isShell: false,
    sessionKey: `antigravity:conv-${localId}`,
    programPid: 2000 + Number(localId.replace(/\D/g, "") || "1"),
    cwd: "/workspace/demo",
    updatedAt: BASE_NOW,
    ...overrides,
  };
}

function makeTerminal(localId: string, fgPid: number, fgProg = "agy", shellPid = 100): HcTerminal {
  return {
    address: localId,
    pid: shellPid,
    cwd: "/workspace/demo",
    harness: fgProg === "zsh" ? "zsh" : fgProg,
    foreground: { pid: fgPid, argv: [fgProg], cwd: "/workspace/demo" },
    created_ms: BASE_NOW - 30 * 60_000,
  } as HcTerminal;
}

describe("AGY -unified priority, external swap capture, rename & isolated standby probe", () => {
  test("reads -unified over legacy zombie files without cross-contamination, auto-captures external swap, and renames safely", async () => {
    const ws = makeTempEnv("hp-agy-unified-");
    try {
      const legacyOld = join(ws.homeDir, ".gemini", "antigravity", "antigravity-oauth-token");
      const legacyCli = join(ws.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      const unifiedPath = join(ws.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");

      // Reproduce 12/30 real bug: two legacy zombie files coexist with modern `-unified`.
      writeFileSync(legacyOld, makeAgyToken({ email: "zombie.old@example.com", sub: "sub-z1", tier: "NONE", tokSuffix: "z1" }), { mode: 0o600 });
      writeFileSync(legacyCli, makeAgyToken({ email: "zombie.mid@example.com", sub: "sub-z2", tier: "NONE", tokSuffix: "z2" }), { mode: 0o600 });
      const ultraA = makeAgyToken({ email: "ultra.alpha@example.com", sub: "sub-ultra-a", tierDisplay: "Google AI Ultra", tokSuffix: "ultraA_12345" });
      writeFileSync(unifiedPath, ultraA, { mode: 0o600 });

      const summary = readAntigravityOAuthInfo(ws.homeDir);
      assert.equal(summary.hasOAuth, true);
      assert.equal(summary.account, "ul***@example.com");
      assert.equal(summary.plan, "Google AI Ultra");

      const mgr = new AccountRegistryManager({ vaultRoot: ws.vaultRoot, homeDir: ws.homeDir, platform: "linux", now: () => BASE_NOW });
      const capA = await mgr.captureCurrent("google");
      assert.equal(capA.captured.length, 1);
      assert.equal(capA.captured[0]!.maskedEmail, "ul***@example.com");
      assert.equal(capA.captured[0]!.plan, "Google AI Ultra");
      const idA = capA.captured[0]!.id;

      // Simulate external `agy login` overwriting `-unified` with Account B.
      const stampBefore = computeAntigravityAuthStamp(ws.homeDir);
      const ultraB = makeAgyToken({ email: "ultra.beta@example.com", sub: "sub-ultra-b", tierDisplay: "Google AI Pro", tokSuffix: "ultraB_67890" });
      writeFileSync(unifiedPath, ultraB, { mode: 0o600 });
      const stampAfter = computeAntigravityAuthStamp(ws.homeDir);
      assert.notEqual(stampBefore, stampAfter);

      const syncedB = await mgr.syncExternalCredentialChange("google");
      assert.ok(syncedB);
      assert.equal(syncedB.plan, "Google AI Pro");
      const list = await mgr.listAccounts({ provider: "google", sweepStandby: false });
      assert.equal(list.length, 2, "external login must preserve previous slot while registering new slot");

      // Rename Account A (valid label succeeds, secret-like label is rejected).
      const renamed = await mgr.renameAccount("google", idA, "主力高额号");
      assert.equal(renamed.ok, true);
      assert.equal(renamed.account?.label, "主力高额号");
      const badRename = await mgr.renameAccount("google", idA, synthGoogleTok("SecretMustReject123456789"));
      assert.equal(badRename.ok, false);

      // Switch back to A -> `-unified` and legacy zombie files are synchronized to A (no account mismatch!).
      const sw = await mgr.switchAccount("google", idA);
      assert.equal(sw.ok, true);
      assert.equal(readFileSync(unifiedPath, "utf8"), ultraA);
      assert.equal(readFileSync(legacyOld, "utf8"), ultraA);
      for (const acc of sw.accounts ?? []) {
        assert.deepEqual(assertZeroSecretRegisteredAccountView(acc).violations, []);
      }
    } finally {
      ws.cleanup();
    }
  });

  test("probes standby AGY account via isolated 0o700 temp HOME + AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1, deletes temp HOME, never touches live HOME", async () => {
    const ws = makeTempEnv("hp-agy-probe-");
    try {
      const unifiedPath = join(ws.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
      const standbyA = makeAgyToken({ email: "standby.a@example.com", sub: "sub-sb-a", tierDisplay: "Google AI Ultra", tokSuffix: "sbA_99999" });
      const activeB = makeAgyToken({ email: "active.b@example.com", sub: "sub-act-b", tierDisplay: "Google AI Ultra", tokSuffix: "actB_88888" });

      const observedProbes: Array<{ home: string; forceFile: string | undefined; mode: number; tokenContent: string }> = [];
      const mgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        platform: "linux",
        now: () => BASE_NOW,
        sleep: async () => undefined,
        agyCliBins: () => ["/opt/homebrew/bin/agy"],
        agyProbeExec: async (_file, args, opts) => {
          assert.deepEqual(args, ["usage", "--json"]);
          const isolatedHome = opts.env.HOME!;
          assert.notEqual(isolatedHome, ws.homeDir, "standby probe MUST NOT use real HOME");
          const isolatedToken = join(isolatedHome, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
          observedProbes.push({
            home: isolatedHome,
            forceFile: opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
            mode: statSync(isolatedHome).mode & 0o777,
            tokenContent: readFileSync(isolatedToken, "utf8"),
          });
          return { stdout: makeAgyUsagePayload("standby.a@example.com", 85, 60), stderr: "" };
        },
      });

      writeFileSync(unifiedPath, standbyA, { mode: 0o600 });
      const idA = (await mgr.captureCurrent("google")).captured[0]!.id;
      writeFileSync(unifiedPath, activeB, { mode: 0o600 });
      await mgr.captureCurrent("google");

      const accounts = await mgr.listAccounts({ provider: "google", sweepStandby: true });
      assert.equal(observedProbes.length, 1);
      assert.equal(observedProbes[0]!.forceFile, "1");
      if (process.platform !== "win32") assert.equal(observedProbes[0]!.mode, 0o700);
      assert.equal(observedProbes[0]!.tokenContent, standbyA);
      assert.equal(existsSync(observedProbes[0]!.home), false, "isolated temp HOME must be deleted immediately after probe");
      assert.equal(readFileSync(unifiedPath, "utf8"), activeB, "real live HOME token must remain untouched");

      const viewA = accounts.find((a) => a.id === idA)!;
      assert.equal(viewA.status, "ok");
      assert.equal(viewA.primaryRemainPct, 60, "primaryRemainPct must reflect tightest primary Gemini window (7d=60%)");
    } finally {
      ws.cleanup();
    }
  });
});

describe("QuotaAccountRecoveryManager: health protection, non-race popup exit, idempotency, auto-switch cooldown & managed login", () => {
  test("6-agent mix: recovers exactly 3 stuck sessions (2 popup + 1 errored), 100% skips 3 healthy/swarm/new-account sessions, enforces concurrency <= 2 & Esc-before-EOF", async () => {
    const ws = makeTempEnv("hp-recover-mix-");
    try {
      let nowMs = BASE_NOW;
      const unifiedPath = join(ws.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
      const lowA = makeAgyToken({ email: "low.a@example.com", sub: "sub-low-a", tokSuffix: "lowA" });
      const highB = makeAgyToken({ email: "high.b@example.com", sub: "sub-high-b", tokSuffix: "highB" });
      const registry = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        platform: "linux",
        now: () => nowMs,
        sleep: async () => undefined,
        probeStandby: async () => ({
          bars: [{ provider: "google", source: "agy", label: "5h · Gemini", usedPct: 12, resetAt: nowMs + 4 * HOUR_MS, windowMinutes: 300, focusTier: "primary" }],
          statusCode: 200,
          expired: false,
        }),
      });
      writeFileSync(unifiedPath, highB, { mode: 0o600 });
      const idHigh = (await registry.captureCurrent("google", "高额备用")).captured[0]!.id;
      writeFileSync(unifiedPath, lowA, { mode: 0o600 });
      await registry.captureCurrent("google", "耗尽旧号");
      await registry.probeStandbyAccountNow("google", idHigh);

      // 6 mixed agents matching #39 section 6 specification:
      const agents: Agent[] = [
        makeAgent("t1", { status: "working" }), // stuck with inline quota popup
        makeAgent("t2", { status: "idle" }), // stuck with terminal quota popup (detected on screen)
        makeAgent("t3", { status: "blocked", errored: true, statusNote: "Quota exhausted" }), // errored quota
        makeAgent("t4", { status: "working", subagentsWorking: 3 }), // healthy Swarm -> MUST SKIP
        makeAgent("t5", { status: "working" }), // healthy working -> MUST SKIP
        makeAgent("t6", { status: "idle" }), // already restarted on new account -> MUST SKIP
      ];
      const terminals = new Map<string, HcTerminal>(agents.map((a) => [a.localId, makeTerminal(a.localId, a.programPid!)]));
      const startedAt = new Map<string, number>([
        ["t1", BASE_NOW - 20 * 60_000],
        ["t2", BASE_NOW - 20 * 60_000],
        ["t3", BASE_NOW - 20 * 60_000],
        ["t4", BASE_NOW - 5 * 60_000],
        ["t5", BASE_NOW - 5 * 60_000],
        ["t6", BASE_NOW + 10_000], // started AFTER switch!
      ]);
      const screenState = new Map<string, string>([
        ["t1", "Error: You have reached your quota limit.\nSelect an option:\n> 1. Upgrade plan"],
        ["t2", "Error: Rate limit reached, quota exhausted for Gemini\n[Enter] Retry"],
        ["t3", "› "],
        ["t4", "Working on swarm task..."],
        ["t5", "Working cleanly..."],
        ["t6", "› "],
      ]);
      const reapedPids = new Set<number>();
      const inputLog = new Map<string, string[]>();
      const sentCommands = new Map<string, string[]>();
      const continuedLog = new Map<string, string[]>();
      let inFlightResumes = 0;
      let maxInFlightResumes = 0;
      const inlineErrors = new Set<string>(["host1/hc:t1"]);

      const mgr = new QuotaAccountRecoveryManager({
        registry,
        vaultRoot: ws.vaultRoot,
        hostId: () => "host1",
        listAgents: () => agents,
        getTerminal: (id) => terminals.get(id),
        inspectTerminal: async (id) => terminals.get(id),
        refreshTerminals: async () => undefined,
        snapshotTerminal: async (id) => ({ text: screenState.get(id) ?? "", frame: null }),
        sendInput: async (id, data) => {
          const arr = inputLog.get(id) ?? [];
          arr.push(data);
          inputLog.set(id, arr);
          if (data === "\x1b") {
            screenState.set(id, "› ");
          } else if (data === "\x04") {
            const old = terminals.get(id)?.foreground?.pid;
            if (typeof old === "number") reapedPids.add(old);
            terminals.set(id, makeTerminal(id, 100, "zsh", 100));
            screenState.set(id, "demo% ");
          }
        },
        sendShellCommand: async (id, command) => {
          inFlightResumes += 1;
          maxInFlightResumes = Math.max(maxInFlightResumes, inFlightResumes);
          try {
            const arr = sentCommands.get(id) ?? [];
            arr.push(command);
            sentCommands.set(id, arr);
            await Promise.resolve();
            const nextPid = 9000 + Number(id.replace(/\D/g, ""));
            terminals.set(id, makeTerminal(id, nextPid, "agy", 100));
            screenState.set(id, "› ");
          } finally {
            inFlightResumes -= 1;
          }
        },
        sendContinueText: async (id, text) => {
          const arr = continuedLog.get(id) ?? [];
          arr.push(text);
          continuedLog.set(id, arr);
        },
        resolveResumePlan: async (agent) => ({ argv: ["agy", `--conversation=${agent.sessionKey!.split(":")[1]}`], cwd: agent.cwd }),
        hasInlineQuotaError: (key) => inlineErrors.has(key),
        clearInlineQuotaError: (key) => inlineErrors.delete(key),
        getProgramStartedAt: (agent) => startedAt.get(agent.localId),
        refreshProviderQuota: async () => undefined,
        isProcessReaped: (pid) => reapedPids.has(pid),
        now: () => { nowMs += 10; return nowMs; },
        sleep: async () => { nowMs += 120; },
      });

      const res = await mgr.switchAndRecover({ provider: "google" });
      assert.equal(res.ok, true);
      assert.equal(res.switched, true);
      assert.equal(res.activeAccountId, idHigh);
      assert.ok(res.actionCard && validateCompactActionCard(res.actionCard).ok);
      assert.ok(res.recovery);
      assert.deepEqual(res.recovery.resumed.map((r) => r.localId).sort(), ["t1", "t2", "t3"]);
      assert.deepEqual(res.recovery.continued.map((r) => r.localId).sort(), ["t1", "t2", "t3"]);
      assert.deepEqual(res.recovery.skippedHealthy.map((r) => r.localId).sort(), ["t4", "t5", "t6"]);
      assert.equal(res.recovery.failed.length, 0);
      assert.ok(maxInFlightResumes <= QUOTA_RECOVERY_MAX_CONCURRENCY);

      // Healthy sessions received ZERO terminal inputs, commands, or continue nudges!
      for (const safeId of ["t4", "t5", "t6"]) {
        assert.equal(inputLog.get(safeId), undefined, `${safeId} must receive zero inputs`);
        assert.equal(sentCommands.get(safeId), undefined, `${safeId} must never be restarted`);
        assert.equal(continuedLog.get(safeId), undefined, `${safeId} must never receive synthetic continue`);
      }
      // Popup sessions received Esc strictly BEFORE Ctrl+D EOF (zero blind Esc+Ctrl+C burst).
      assert.deepEqual(inputLog.get("t1"), ["\x1b", "\x04"]);
      assert.deepEqual(inputLog.get("t2"), ["\x1b", "\x04"]);
      assert.deepEqual(inputLog.get("t3"), ["\x04"]);
      assert.deepEqual(continuedLog.get("t1"), ["继续"]);

      // Re-calling recoverStuck for the same resumed PID must NOT duplicate "继续" (idempotent claim).
      const idempotentRec = await mgr.recoverStuck({ provider: "google", agentKeys: ["host1/hc:t1"], lastSwitchAt: BASE_NOW - 1_000_000 });
      assert.equal(idempotentRec.continued.length, 0);
      assert.deepEqual(continuedLog.get("t1"), ["继续"]);
    } finally {
      ws.cleanup();
    }
  });

  test("honestly reports Claude cross-account interactive resume refusal without looping", async () => {
    const ws = makeTempEnv("hp-claude-refuse-");
    try {
      let nowMs = BASE_NOW;
      const registry = new AccountRegistryManager({ vaultRoot: ws.vaultRoot, homeDir: ws.homeDir, platform: "linux", now: () => nowMs });
      const agent = makeAgent("t9", { harness: "claude-code", sessionKey: "claude:uuid-9", status: "blocked", errored: true, statusNote: "Quota exhausted" });
      let term = makeTerminal("t9", 3009, "claude", 100);
      let screen = "› ";
      let reaped = false;
      let sendCount = 0;

      const mgr = new QuotaAccountRecoveryManager({
        registry,
        vaultRoot: ws.vaultRoot,
        listAgents: () => [agent],
        getTerminal: () => term,
        inspectTerminal: async () => term,
        refreshTerminals: async () => undefined,
        snapshotTerminal: async () => ({ text: screen, frame: null }),
        sendInput: async (_id, data) => {
          if (data === "\x04") { reaped = true; term = makeTerminal("t9", 100, "zsh", 100); screen = "demo% "; }
        },
        sendShellCommand: async () => {
          sendCount += 1;
          term = makeTerminal("t9", 4009, "claude", 100);
          screen = "Error: Cannot resume session — this conversation belongs to a different account.";
        },
        sendContinueText: async () => { throw new Error("must never send continue on cross-account refusal"); },
        resolveResumePlan: async () => ({ argv: ["claude", "--resume", "uuid-9"], cwd: "/workspace/demo" }),
        hasInlineQuotaError: () => false,
        clearInlineQuotaError: () => undefined,
        getProgramStartedAt: () => BASE_NOW - 60_000,
        refreshProviderQuota: async () => undefined,
        isProcessReaped: () => reaped,
        now: () => { nowMs += 10; return nowMs; },
        sleep: async () => { nowMs += 120; },
      });

      const res = await mgr.recoverStuck({ provider: "claude" });
      assert.equal(sendCount, 1, "must not retry in a loop on cross-account refusal");
      assert.equal(res.resumed.length, 0);
      assert.equal(res.failed.length, 1);
      assert.equal(res.failed[0]!.crossAccountRefused, true);
      assert.equal(res.failed[0]!.handoffSuggested, true);
    } finally {
      ws.cleanup();
    }
  });

  test("auto-switch persists policy, respects pausedAccountIds, enforces 120s anti-ping-pong cooldown & same-cycle exhausted guard, and supports terminal-free managed login", async () => {
    const ws = makeTempEnv("hp-auto-login-");
    try {
      let nowMs = BASE_NOW;
      const unifiedPath = join(ws.homeDir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified");
      const registry = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        platform: "linux",
        now: () => nowMs,
        sleep: async () => undefined,
        probeStandby: async (ctx) => ({
          bars: [{ provider: "google", source: "agy", label: "5h · Gemini", usedPct: ctx.maskedEmail?.startsWith("pa") ? 5 : 20, resetAt: nowMs + 4 * HOUR_MS, windowMinutes: 300, focusTier: "primary" }],
          statusCode: 200,
          expired: false,
        }),
      });

      // Slot 1: paused 95%; Slot 2: normal 80%; Slot 3 (active): exhausted 0% until +2h
      writeFileSync(unifiedPath, makeAgyToken({ email: "paused.top@example.com", sub: "sub-p", tokSuffix: "p1" }), { mode: 0o600 });
      const idPaused = (await registry.captureCurrent("google", "暂停高额")).captured[0]!.id;
      writeFileSync(unifiedPath, makeAgyToken({ email: "ready.good@example.com", sub: "sub-g", tokSuffix: "g2" }), { mode: 0o600 });
      const idGood = (await registry.captureCurrent("google", "可用备用")).captured[0]!.id;
      writeFileSync(unifiedPath, makeAgyToken({ email: "active.empty@example.com", sub: "sub-e", tokSuffix: "e3" }), { mode: 0o600 });
      await registry.captureCurrent("google", "已耗尽");
      registry.syncActiveQuotaBars("google", [{ provider: "google", source: "agy", label: "5h · Gemini", usedPct: 100, resetAt: nowMs + 2 * HOUR_MS, windowMinutes: 300, focusTier: "primary" }]);
      await registry.probeStandbyAccountNow("google", idPaused);
      await registry.probeStandbyAccountNow("google", idGood);

      const notices: string[] = [];
      const stuckAgent = makeAgent("t1", { status: "blocked", errored: true, statusNote: "Quota exhausted" });
      let term = makeTerminal("t1", 2001, "agy", 100);
      let screen = "› ";
      let reaped = false;
      const fakeSpawns: Array<EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; killed: boolean; kill: () => boolean }> = [];

      const buildMgr = () =>
        new QuotaAccountRecoveryManager({
          registry,
          vaultRoot: ws.vaultRoot,
          listAgents: () => [stuckAgent],
          getTerminal: () => term,
          inspectTerminal: async () => term,
          refreshTerminals: async () => undefined,
          snapshotTerminal: async () => ({ text: screen, frame: null }),
          sendInput: async (_id, d) => { if (d === "\x04") { reaped = true; term = makeTerminal("t1", 100, "zsh", 100); screen = "demo% "; } },
          sendShellCommand: async () => { term = makeTerminal("t1", 8001, "agy", 100); screen = "› "; },
          sendContinueText: async () => undefined,
          resolveResumePlan: async () => ({ argv: ["agy", "--conversation=conv-t1"], cwd: "/workspace/demo" }),
          hasInlineQuotaError: () => true,
          clearInlineQuotaError: () => undefined,
          getProgramStartedAt: () => BASE_NOW - 60_000,
          refreshProviderQuota: async () => undefined,
          onAutoSwitchNotice: (r) => notices.push(r.summaryText),
          isProcessReaped: () => reaped,
          resolveLoginCommand: () => ({ bin: "codex", args: ["login", "--device-auth"] }),
          spawnLoginProcess: () => {
            const proc = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              killed: false,
              kill() { this.killed = true; return true; },
            });
            fakeSpawns.push(proc);
            return proc as unknown as LoginSpawnHandle;
          },
          now: () => nowMs,
          sleep: async () => { nowMs += 10; },
        });

      const mgr1 = buildMgr();
      mgr1.setPolicy({ enabled: true, pausedAccountIds: { google: [idPaused] } });

      // Reload from disk to verify persistence!
      const mgr = buildMgr();
      assert.equal(mgr.getPolicy().policy.enabled, true);
      assert.deepEqual(mgr.getPolicy().policy.pausedAccountIds?.google, [idPaused]);

      // First auto-switch skips paused 95% slot and selects 80% slot `idGood`.
      const first = await mgr.maybeAutoSwitchOnExhaustion("google");
      assert.equal(first.triggered, true);
      assert.equal(first.result?.activeAccountId, idGood);
      assert.equal(notices.length, 1);

      // Immediate second auto-switch within 120s is blocked by anti-ping-pong circuit breaker!
      nowMs += 30_000;
      const blockedCooldown = await mgr.maybeAutoSwitchOnExhaustion("google");
      assert.equal(blockedCooldown.triggered, false);
      assert.equal(blockedCooldown.reason, "cooldown_active");

      // Advance past 120s cooldown while old exhausted slot's resetAt (+2h) has NOT elapsed -> must NOT bounce back!
      nowMs += AUTO_SWITCH_COOLDOWN_MS + 5_000;
      const noBounce = await mgr.maybeAutoSwitchOnExhaustion("google");
      assert.equal(noBounce.triggered, false);
      assert.equal(noBounce.reason, "no_available_account");

      // Managed terminal-free login flow (start -> URL + device code -> exit 0 -> auto-capture).
      const startPromise = mgr.startManagedLogin({ provider: "google", label: "新托管号" });
      await Promise.resolve();
      const proc = fakeSpawns[0]!;
      proc.stdout.emit("data", Buffer.from("Open https://auth.example.com/device and enter code ABCD-5678\n"));
      const started = await startPromise;
      assert.equal(started.status, "awaiting_user");
      assert.equal(started.authUrl, "https://auth.example.com/device");
      assert.equal(started.userCode, "ABCD-5678");

      writeFileSync(unifiedPath, makeAgyToken({ email: "managed.new@example.com", sub: "sub-managed", tierDisplay: "Google AI Ultra", tokSuffix: "managedNew" }), { mode: 0o600 });
      proc.emit("exit", 0, null);
      await new Promise((r) => setTimeout(r, 20));
      const polled = mgr.pollManagedLogin({ sessionId: started.sessionId });
      assert.equal(polled.status, "completed");
      assert.equal(polled.capturedAccount?.label, "新托管号");

      // Cancel flow kills spawned process cleanly.
      const start2 = mgr.startManagedLogin({ provider: "google" });
      await Promise.resolve();
      const proc2 = fakeSpawns[1]!;
      proc2.stdout.emit("data", Buffer.from("https://auth.example.com/cancel-demo\n"));
      const s2 = await start2;
      const cancelled = mgr.pollManagedLogin({ sessionId: s2.sessionId, cancel: true });
      assert.equal(cancelled.status, "cancelled");
      assert.equal(proc2.killed, true);
    } finally {
      ws.cleanup();
    }
  });
});
