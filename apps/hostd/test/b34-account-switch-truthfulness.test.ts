import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { assertZeroSecretRegisteredAccountView, type Agent } from "@herdr-pocket/protocol";
import { AccountRegistryManager, type AccountKeychainBridge } from "../src/accountRegistry.ts";
import { KeychainAclError } from "../src/accountSwitchAdapter.ts";
import { AGY_LEGACY_TOKEN_FILE, AGY_UNIFIED_SESSION_FILE, AGY_UNIFIED_TOKEN_FILE } from "../src/accountVaultAgy.ts";
import type { HcTerminal } from "../src/hc.ts";
import { QuotaAccountRecoveryManager } from "../src/quotaAccountRecovery.ts";

const BASE_NOW = Date.UTC(2027, 0, 2, 12, 0, 0);

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig_test_only`;
}

function makeTempEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const vaultRoot = join(root, "vault");
  const homeDir = join(root, "home");
  const codexHome = join(homeDir, ".codex");
  const claudeHome = join(homeDir, ".claude");
  mkdirSync(join(homeDir, ".gemini", "antigravity-cli"), { recursive: true, mode: 0o700 });
  mkdirSync(join(homeDir, ".gemini", "antigravity"), { recursive: true, mode: 0o700 });
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  mkdirSync(claudeHome, { recursive: true, mode: 0o700 });
  return { root, vaultRoot, homeDir, codexHome, claudeHome, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function makeAgyUnified(email: string, tokSuffix: string): string {
  return JSON.stringify({
    auth_method: "oauth",
    id_token_email: email,
    tier_display_name: "Google AI Ultra",
    token: { access_token: ["ya29", tokSuffix].join("."), refresh_token: ["1//0g", tokSuffix].join("_") },
    unified: true,
    writer_id: "agy-cli-test",
  });
}

function makeAgyLegacy(email: string, sub: string, tokSuffix: string): string {
  return JSON.stringify({
    auth_method: "oauth",
    id_token: makeFakeJwt({ email, sub }),
    id_token_email: email,
    token: { access_token: ["ya29", tokSuffix].join("."), refresh_token: ["1//0g", tokSuffix].join("_") },
  });
}

function makeCodexAuth(email: string, accountId: string, suffix: string): string {
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: ["sk", "proj", suffix].join("-"),
      refresh_token: ["1//0g", suffix].join("_"),
      id_token: makeFakeJwt({
        email,
        "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "plus" },
      }),
      account_id: accountId,
    },
  });
}

function makeOpaqueClaudeCred(suffix: string): string {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: ["sk", "ant", "oat01", suffix].join("-"),
      refreshToken: ["sk", "ant", "ort01", suffix].join("-"),
      expiresAt: BASE_NOW + 3_600_000,
      subscriptionType: "max",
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
    programPid: 3000 + Number(localId.replace(/\D/g, "") || "1"),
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
    harness: fgProg,
    foreground: { pid: fgPid, argv: [fgProg], cwd: "/workspace/demo" },
    created_ms: BASE_NOW - 30 * 60_000,
  } as HcTerminal;
}

describe("Truthful 3-provider account switching: Antigravity, Codex, Claude & recovery receipts", () => {
  test("Antigravity: legacy <-> -unified switch mirrors all 3 paths, clears stale session files, survives accounts.list, and rolls back on agy login --status mismatch", async () => {
    const ws = makeTempEnv("hp-b34-agy-switch-");
    try {
      const cliUnified = join(ws.homeDir, ".gemini", "antigravity-cli", AGY_UNIFIED_TOKEN_FILE);
      const cliLegacy = join(ws.homeDir, ".gemini", "antigravity-cli", AGY_LEGACY_TOKEN_FILE);
      const legacyOld = join(ws.homeDir, ".gemini", "antigravity", AGY_LEGACY_TOKEN_FILE);
      const cliSession = join(ws.homeDir, ".gemini", "antigravity-cli", AGY_UNIFIED_SESSION_FILE);

      const envChecks: Array<{ forceFile: string | undefined; home: string | undefined }> = [];
      let simulateForceFileMismatch = false;

      const mgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        platform: "darwin",
        now: () => BASE_NOW,
        agyCliBins: () => ["/usr/local/bin/agy"],
        verifyAgyStatusExec: async (_bin, args, opts) => {
          assert.deepEqual(args, ["login", "--status"]);
          envChecks.push({ forceFile: opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, home: opts.env.HOME });
          if (simulateForceFileMismatch && opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1") {
            return { exitCode: 0, stdout: "Signed in as stale.exhausted@example.com (Google OAuth).\n", stderr: "" };
          }
          const targetFile = opts.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1" ? cliLegacy : cliUnified;
          const parsed = JSON.parse(readFileSync(targetFile, "utf8")) as { id_token_email?: string };
          return { exitCode: 0, stdout: `Signed in as ${parsed.id_token_email} (Google OAuth).\n`, stderr: "" };
        },
      });

      // Capture Account A from legacy `~/.gemini/antigravity/antigravity-oauth-token` only (exact legacy-slot scenario!)
      const legacyA = makeAgyLegacy("legacy.alpha@example.com", "sub-legacy-a", "legA001");
      writeFileSync(legacyOld, legacyA, { mode: 0o600 });
      const capA = await mgr.captureCurrent("google", "旧格式号");
      assert.equal(capA.captured.length, 1);
      const idA = capA.captured[0]!.id;

      // Capture Account B from modern `-unified` while a stale session file exists
      const unifiedB = makeAgyUnified("modern.beta@example.com", "uniB002");
      writeFileSync(cliUnified, unifiedB, { mode: 0o600 });
      writeFileSync(cliLegacy, makeAgyUnified("stale.exhausted@example.com", "stale000"), { mode: 0o600 });
      writeFileSync(cliSession, '{"session":"old-b"}', { mode: 0o600 });
      const capB = await mgr.captureCurrent("google", "现代号");
      const idB = capB.captured[0]!.id;

      // Switch to legacy slot A -> MUST mirror to ALL 3 paths + delete stale session + pass dual-env verification!
      const swToA = await mgr.switchAccount("google", idA);
      assert.equal(swToA.ok, true);
      assert.equal(swToA.verifiedLiveIdentity, true);
      assert.equal(swToA.activeAccountId, idA);
      assert.equal(readFileSync(cliUnified, "utf8"), legacyA);
      assert.equal(readFileSync(cliLegacy, "utf8"), legacyA);
      assert.equal(readFileSync(legacyOld, "utf8"), legacyA);
      assert.equal(existsSync(cliSession), false, "stale unified-session file must be removed on switch");
      assert.deepEqual(
        envChecks.map((c) => c.forceFile),
        [undefined, "1"],
        "must verify both default env and AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1",
      );

      // Next `accounts.list` MUST NOT silently revert activeAccountId back to B!
      const listed = await mgr.listAccounts({ provider: "google", forceRefresh: true, sweepStandby: false });
      assert.equal(listed.find((a) => a.isActive)?.id, idA);

      // Inject `FORCE_FILE=1` mismatch when switching to B -> MUST automatically roll back to A and report failure!
      simulateForceFileMismatch = true;
      const swFail = await mgr.switchAccount("google", idB);
      assert.equal(swFail.ok, false);
      assert.equal(swFail.rolledBack, true);
      assert.equal(swFail.verifiedLiveIdentity, false);
      assert.equal(swFail.errorCode, "swap_failed");
      assert.equal(swFail.activeAccountId, idA);
      assert.equal(readFileSync(cliUnified, "utf8"), legacyA, "rollback must restore previous active token");
    } finally {
      ws.cleanup();
    }
  });

  test("Codex: verifies auth.json readback, restarts managed daemon gracefully or surfaces manualActionRequired", async () => {
    const ws = makeTempEnv("hp-b34-codex-switch-");
    try {
      const authPath = join(ws.codexHome, "auth.json");
      const codexA = makeCodexAuth("codex.a@example.com", "ws-a", "codexA111");
      const codexB = makeCodexAuth("codex.b@example.com", "ws-b", "codexB222");
      const signaledPids: number[] = [];
      let failDaemonRestart = false;

      const mgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        codexHome: ws.codexHome,
        platform: "darwin",
        now: () => BASE_NOW,
        detectCodexDaemons: async () => [{ pid: 78010, command: "codex app-server --listen unix:// --managed-daemon" }],
        restartCodexDaemon: async (pids) => {
          if (failDaemonRestart) return { restarted: false, signaledPids: [], error: "EPERM" };
          signaledPids.push(...pids);
          return { restarted: true, signaledPids: [...pids] };
        },
      });

      writeFileSync(authPath, codexA, { mode: 0o600 });
      const idA = (await mgr.captureCurrent("codex")).captured[0]!.id;
      writeFileSync(authPath, codexB, { mode: 0o600 });
      const idB = (await mgr.captureCurrent("codex")).captured[0]!.id;

      // Graceful daemon restart succeeds
      const swOk = await mgr.switchAccount("codex", idA);
      assert.equal(swOk.ok, true);
      assert.equal(swOk.verifiedLiveIdentity, true);
      assert.deepEqual(signaledPids, [78010]);
      assert.equal(swOk.manualActionRequired, undefined);

      // Daemon restart fails -> honest `manualActionRequired` receipt surfaced
      failDaemonRestart = true;
      const swManual = await mgr.switchAccount("codex", idB);
      assert.equal(swManual.ok, true);
      assert.equal(swManual.verifiedLiveIdentity, true);
      assert.equal(swManual.manualActionRequired?.[0]?.reason, "codex_managed_daemon_active");
    } finally {
      ws.cleanup();
    }
  });

  test("Claude: macOS Keychain-first + ~/.claude.json oauthAccount bidirectional sync + stable key across token rotation + explicit keychainAclBlocked", async () => {
    const ws = makeTempEnv("hp-b34-claude-switch-");
    try {
      const claudeJsonPath = join(ws.homeDir, ".claude.json");
      const staleCredPath = join(ws.claudeHome, ".credentials.json");
      const kcStore = new Map<string, string>();
      let blockReadAcl = false;
      let blockWriteAcl = false;

      const keychain: AccountKeychainBridge = {
        async readWithStatus(service) {
          if (blockReadAcl) return { ok: false, aclBlocked: true, error: "errSecInteractionNotAllowed (-25308)" };
          const v = kcStore.get(service);
          return v ? { ok: true, value: v } : { ok: false, notFound: true };
        },
        async read(service) {
          const r = await this.readWithStatus!(service);
          return r.ok ? (r.value ?? null) : null;
        },
        async write(service, _acct, secret) {
          if (blockWriteAcl) throw new KeychainAclError("User interaction is not allowed (-25308)");
          kcStore.set(service, secret);
        },
      };

      const mgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        claudeHome: ws.claudeHome,
        platform: "darwin",
        now: () => BASE_NOW,
        keychain,
      });

      // Seed stale `.credentials.json` on disk (different account) to prove Keychain takes priority on macOS!
      writeFileSync(staleCredPath, makeOpaqueClaudeCred("staleDisk000"), { mode: 0o600 });

      // Account A: opaque token in Keychain + identity in `~/.claude.json -> oauthAccount` + unrelated prefs preserved!
      const oauthA = { accountUuid: "uuid-claude-a", emailAddress: "claude.alpha@example.com", organizationUuid: "org-a", billingType: "max" };
      writeFileSync(claudeJsonPath, JSON.stringify({ numStartups: 42, projects: { "/workspace/demo": {} }, oauthAccount: oauthA }), { mode: 0o600 });
      kcStore.set("Claude Code-credentials", makeOpaqueClaudeCred("opaqueAlphaV1"));

      const capA1 = await mgr.captureCurrent("claude", "Claude主号");
      assert.equal(capA1.captured.length, 1);
      const idA = capA1.captured[0]!.id;
      assert.equal(capA1.captured[0]!.maskedEmail, "cl***@example.com");

      // Rotate opaque access token -> MUST update SAME slot in place (zero token-drift duplication!)
      kcStore.set("Claude Code-credentials", makeOpaqueClaudeCred("opaqueAlphaV2Rotated"));
      const capA2 = await mgr.captureCurrent("claude");
      assert.equal(capA2.accounts.length, 1, "opaque token refresh must keep identical stable accountKey");
      assert.equal(capA2.accounts[0]!.id, idA);

      // Capture Account B
      const oauthB = { accountUuid: "uuid-claude-b", emailAddress: "claude.beta@example.com", organizationUuid: "org-b", billingType: "pro" };
      writeFileSync(claudeJsonPath, JSON.stringify({ numStartups: 42, projects: { "/workspace/demo": {} }, oauthAccount: oauthB }), { mode: 0o600 });
      kcStore.set("Claude Code-credentials", makeOpaqueClaudeCred("opaqueBetaV1"));
      const capB = await mgr.captureCurrent("claude", "Claude备号");
      const idB = capB.captured[0]!.id;
      assert.equal(capB.accounts.length, 2);

      // Switch back to A -> BOTH Keychain AND `~/.claude.json -> oauthAccount` switch atomically, preserving `numStartups`!
      const swToA = await mgr.switchAccount("claude", idA);
      assert.equal(swToA.ok, true);
      assert.equal(swToA.verifiedLiveIdentity, true);
      assert.equal(kcStore.get("Claude Code-credentials"), makeOpaqueClaudeCred("opaqueAlphaV2Rotated"));
      const diskClaudeJson = JSON.parse(readFileSync(claudeJsonPath, "utf8")) as { numStartups: number; oauthAccount: { emailAddress: string; accountUuid: string } };
      assert.equal(diskClaudeJson.numStartups, 42, "unrelated ~/.claude.json fields must be preserved");
      assert.equal(diskClaudeJson.oauthAccount.emailAddress, "claude.alpha@example.com");
      assert.equal(diskClaudeJson.oauthAccount.accountUuid, "uuid-claude-a");

      // Verify Keychain ACL block surfaces explicitly instead of silently succeeding or swallowing
      blockWriteAcl = true;
      const swBlocked = await mgr.switchAccount("claude", idB);
      assert.equal(swBlocked.ok, false);
      assert.equal(swBlocked.keychainAclBlocked, true);
      assert.equal(swBlocked.verifiedLiveIdentity, false);
      blockWriteAcl = false;

      blockReadAcl = true;
      await mgr.captureCurrent("claude");
      assert.equal(mgr.isClaudeKeychainAclBlocked(), true);
      for (const acc of swToA.accounts ?? []) assert.deepEqual(assertZeroSecretRegisteredAccountView(acc).violations, []);
    } finally {
      ws.cleanup();
    }
  });

  test("QuotaAccountRecoveryManager: supports credentials_only, stuck_and_idle, all_provider_agents and honestly reports stillOnOldAccountKeys + missing_session_key", async () => {
    const ws = makeTempEnv("hp-b34-scopes-");
    try {
      let nowMs = BASE_NOW;
      const cliUnified = join(ws.homeDir, ".gemini", "antigravity-cli", AGY_UNIFIED_TOKEN_FILE);
      const registry = new AccountRegistryManager({ vaultRoot: ws.vaultRoot, homeDir: ws.homeDir, platform: "linux", now: () => nowMs });
      writeFileSync(cliUnified, makeAgyUnified("pool.a@example.com", "poolA"), { mode: 0o600 });
      const idA = (await registry.captureCurrent("google")).captured[0]!.id;
      writeFileSync(cliUnified, makeAgyUnified("pool.b@example.com", "poolB"), { mode: 0o600 });
      const idB = (await registry.captureCurrent("google")).captured[0]!.id;

      const agents: Agent[] = [
        makeAgent("t1", { status: "blocked", errored: true, statusNote: "Quota exhausted" }), // stuck
        makeAgent("t2", { status: "idle" }), // idle on old account
        makeAgent("t3", { status: "working" }), // healthy working on old account
        makeAgent("t4", { status: "idle", sessionKey: undefined }), // unbound terminal (no sessionKey!)
        makeAgent("t5", { status: "working", subagentsWorking: 2 }), // active swarm -> always protected
      ];
      const terminals = new Map<string, HcTerminal>(agents.map((a) => [a.localId, makeTerminal(a.localId, a.programPid!)]));
      const startedAt = new Map<string, number>(agents.map((a) => [a.localId, BASE_NOW - 600_000]));
      const screens = new Map<string, string>(agents.map((a) => [a.localId, "› "]));
      const reaped = new Set<number>();

      const recovery = new QuotaAccountRecoveryManager({
        registry,
        vaultRoot: ws.vaultRoot,
        hostId: () => "host1",
        listAgents: () => agents,
        getTerminal: (id) => terminals.get(id),
        inspectTerminal: async (id) => terminals.get(id),
        refreshTerminals: async () => undefined,
        snapshotTerminal: async (id) => ({ text: screens.get(id) ?? "", frame: null }),
        sendInput: async (id, data) => {
          if (data === "\x04") {
            const old = terminals.get(id)?.foreground?.pid;
            if (typeof old === "number") reaped.add(old);
            terminals.set(id, makeTerminal(id, 100, "zsh", 100));
            screens.set(id, "demo% ");
          }
        },
        sendShellCommand: async (id) => {
          const nextPid = 9000 + Number(id.replace(/\D/g, ""));
          terminals.set(id, makeTerminal(id, nextPid, "agy", 100));
          startedAt.set(id, nowMs);
          screens.set(id, "› ");
        },
        sendContinueText: async () => undefined,
        resolveResumePlan: async (agent) => (agent.sessionKey ? { argv: ["agy", `--conversation=${agent.sessionKey}`], cwd: agent.cwd } : null),
        hasInlineQuotaError: (k) => k === "host1/hc:t1",
        clearInlineQuotaError: () => undefined,
        getProgramStartedAt: (a) => startedAt.get(a.localId),
        refreshProviderQuota: async () => undefined,
        isProcessReaped: (pid) => reaped.has(pid),
        now: () => { nowMs += 10; return nowMs; },
        sleep: async () => { nowMs += 120; },
      });

      // 1. credentials_only: restarts 0 sessions, truthfully reports all 5 running sessions still on old account + missing_session_key!
      const credOnly = await recovery.switchAndRecover({ provider: "google", accountId: idA, scope: "credentials_only" });
      assert.equal(credOnly.ok, true);
      assert.equal(credOnly.verifiedLiveIdentity, true);
      assert.equal(credOnly.runningAgentsAffected, 5);
      assert.deepEqual(credOnly.restartedAgentKeys, []);
      assert.equal(credOnly.stillOnOldAccountKeys?.length, 5);
      assert.ok(credOnly.manualActionRequired?.some((m) => m.reason === "missing_session_key" && m.agentKeys?.includes("host1/hc:t4")));

      // 2. stuck_and_idle: restarts t1 (stuck) + t2 (idle), protects t3 (working) & t5 (swarm), surfaces t4 (missing_session_key)!
      const stuckIdle = await recovery.switchAndRecover({ provider: "google", accountId: idB, scope: "stuck_and_idle" });
      assert.equal(stuckIdle.ok, true);
      assert.deepEqual(stuckIdle.restartedAgentKeys?.slice().sort(), ["host1/hc:t1", "host1/hc:t2"]);
      assert.deepEqual(stuckIdle.stillOnOldAccountKeys?.slice().sort(), ["host1/hc:t3", "host1/hc:t4", "host1/hc:t5"]);
      assert.ok(stuckIdle.manualActionRequired?.some((m) => m.reason === "missing_session_key" && m.agentKeys?.includes("host1/hc:t4")));

      // 3. all_provider_agents: also restarts stale non-swarm working agent t3 while STILL protecting active swarm t5!
      const allProv = await recovery.switchAndRecover({ provider: "google", accountId: idA, scope: "all_provider_agents" });
      assert.equal(allProv.ok, true);
      assert.ok(allProv.restartedAgentKeys?.includes("host1/hc:t3"), "all_provider_agents must restart non-swarm working session");
      assert.equal(allProv.restartedAgentKeys?.includes("host1/hc:t5"), false, "active swarm must remain protected");
      assert.ok(allProv.stillOnOldAccountKeys?.includes("host1/hc:t5"));
    } finally {
      ws.cleanup();
    }
  });
});
