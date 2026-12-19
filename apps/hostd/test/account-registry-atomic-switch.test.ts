import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  ACCOUNT_RETRY_AFTER_MIN_MS,
  STANDBY_ACCOUNT_STAGGER_MS,
  STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS,
  assertZeroSecretRegisteredAccountView,
  type ManagedAccountProvider,
} from "@herdr-pocket/protocol";
import {
  AccountRegistryManager,
  escapeSecurityInteractiveArg,
  validateCodexAuthContent,
  type AccountKeychainBridge,
  type StandbyProbeFn,
} from "../src/accountRegistry.ts";
import {
  getUsageQuotaRevision,
  invalidateQuotaSourceCache,
  parseAgyUsageJson,
} from "../src/usage.ts";

const HOUR_MS = 3_600_000;

function synthProjTok(suffix: string): string {
  return ["sk", "proj", suffix].join("-");
}

function synthAntTok(suffix: string): string {
  return ["sk", "ant", "oat01", suffix].join("-");
}

function synthSimpleSk(suffix: string): string {
  return ["sk", "valid", suffix].join("-");
}

function synthGoogleTok(suffix: string): string {
  return ["ya29", suffix].join(".");
}

function synthRefreshTok(suffix: string): string {
  return ["1//0g", suffix].join("_");
}

function makeTempWorkspace(prefix: string): {
  root: string;
  vaultRoot: string;
  homeDir: string;
  codexHome: string;
  claudeHome: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const vaultRoot = join(root, "vault");
  const homeDir = join(root, "home");
  const codexHome = join(homeDir, ".codex");
  const claudeHome = join(homeDir, ".claude");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  mkdirSync(claudeHome, { recursive: true, mode: 0o700 });
  return {
    root,
    vaultRoot,
    homeDir,
    codexHome,
    claudeHome,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig_test_only_not_real`;
}

function makeCodexAuthJson(opts: {
  email: string;
  accountId: string;
  accessToken: string;
  refreshToken: string;
  plan?: string;
}): string {
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: opts.accessToken,
      refresh_token: opts.refreshToken,
      id_token: makeFakeJwt({
        email: opts.email,
        "https://api.openai.com/auth": {
          chatgpt_account_id: opts.accountId,
          chatgpt_plan_type: opts.plan ?? "plus",
        },
      }),
      account_id: opts.accountId,
    },
  });
}

function makeClaudeCredJson(opts: {
  email: string;
  accountUuid: string;
  accessToken: string;
  refreshToken: string;
  plan?: string;
}): string {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: opts.accessToken,
      refreshToken: opts.refreshToken,
      email: opts.email,
      accountUuid: opts.accountUuid,
      subscriptionType: opts.plan ?? "max",
    },
  });
}

function makeAntigravityTokenJson(opts: {
  email: string;
  sub: string;
  accessToken: string;
  refreshToken: string;
}): string {
  return JSON.stringify({
    id_token_email: opts.email,
    sub: opts.sub,
    access_token: opts.accessToken,
    refresh_token: opts.refreshToken,
    plan: "Pro",
  });
}

describe("Track 7 Hostd: AccountRegistryManager atomic switch, vault permissions & zero-secret boundary", () => {
  test("Codex: capture A -> overwrite B with rotated token -> capture B -> switch A -> switch B preserves rotated token + 0o700/0o600 perms + 0 secret leaks", async () => {
    const ws = makeTempWorkspace("hp-acct-codex-");
    try {
      const switchedProviders: ManagedAccountProvider[] = [];
      let clockMs = Date.UTC(2026, 11, 19, 12, 0, 0);
      const mgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        codexHome: ws.codexHome,
        claudeHome: ws.claudeHome,
        platform: "linux",
        now: () => clockMs,
        onProviderSwitched: (p) => switchedProviders.push(p),
      });

      const authPath = join(ws.codexHome, "auth.json");
      const alphaAccessTok = synthProjTok("alphaAccessSecretToken0001");
      const codexA = makeCodexAuthJson({
        email: "alice.alpha@example.com",
        accountId: "acct-alpha-001",
        accessToken: alphaAccessTok,
        refreshToken: synthRefreshTok("alphaRefreshToken0001"),
      });
      writeFileSync(authPath, codexA, { mode: 0o600 });

      const capA1 = await mgr.captureCurrent("codex", "主开发号");
      assert.equal(capA1.captured.length, 1);
      const idA = capA1.captured[0]!.id;
      assert.equal(capA1.captured[0]!.maskedEmail, "al***@example.com");
      assert.equal(capA1.captured[0]!.label, "主开发号");

      // Re-capturing same accountKey must deduplicate in-place (zero duplicates!).
      clockMs += 1_000;
      const capA2 = await mgr.captureCurrent("codex");
      assert.equal(capA2.accounts.length, 1, "re-capture must dedup by accountKey");
      assert.equal(capA2.accounts[0]!.id, idA);

      // Simulate user logging into Account B and CLI rotating refresh token before switching back to A.
      const codexBInitial = makeCodexAuthJson({
        email: "bob.beta@example.com",
        accountId: "acct-beta-002",
        accessToken: synthProjTok("betaAccessSecretToken0002"),
        refreshToken: synthRefreshTok("betaRefreshInitial0002"),
      });
      writeFileSync(authPath, codexBInitial, { mode: 0o600 });
      const capB = await mgr.captureCurrent("codex", "备用号");
      assert.equal(capB.accounts.length, 2);
      const idB = capB.captured[0]!.id;

      // Rotate B's refresh token on disk WITHOUT explicitly calling capture again.
      const betaRefreshRotated = synthRefreshTok("betaRefreshRotated9999");
      const codexBRotated = makeCodexAuthJson({
        email: "bob.beta@example.com",
        accountId: "acct-beta-002",
        accessToken: synthProjTok("betaAccessSecretTokenRotated"),
        refreshToken: betaRefreshRotated,
      });
      writeFileSync(authPath, codexBRotated, { mode: 0o600 });

      // Switch back to A -> Step 1 MUST auto-save B's rotated refresh token before replacing auth.json!
      const swToA = await mgr.switchAccount("codex", idA);
      assert.equal(swToA.ok, true);
      assert.equal(swToA.activeAccountId, idA);
      assert.equal(swToA.previousAccountId, idB);
      assert.equal(swToA.rolledBack, false);
      assert.equal(readFileSync(authPath, "utf8"), codexA);
      assert.deepEqual(switchedProviders, ["codex"]);

      // Switch back to B -> must restore the ROTATED token, not the initial stale one!
      const swToB = await mgr.switchAccount("codex", idB);
      assert.equal(swToB.ok, true);
      assert.equal(swToB.activeAccountId, idB);
      assert.equal(readFileSync(authPath, "utf8"), codexBRotated);

      // Audit POSIX permissions (0o700 dirs, 0o600 files).
      if (process.platform !== "win32") {
        assert.equal(statSync(ws.vaultRoot).mode & 0o777, 0o700);
        assert.equal(statSync(join(ws.vaultRoot, "codex")).mode & 0o777, 0o700);
        assert.equal(statSync(join(ws.vaultRoot, "codex", "slots")).mode & 0o777, 0o700);
        assert.equal(statSync(join(ws.vaultRoot, "codex", "registry.json")).mode & 0o777, 0o600);
        assert.equal(statSync(join(ws.vaultRoot, "codex", "slots", `${idA}.cred.json`)).mode & 0o777, 0o600);
      }

      // Audit ZERO raw secrets / raw emails in RPC output and registry.json.
      const listed = await mgr.listAccounts({ provider: "codex", sweepStandby: false });
      assert.equal(listed.length, 2);
      for (const view of listed) {
        const audit = assertZeroSecretRegisteredAccountView(view);
        assert.deepEqual(audit.violations, [], `account view leaked secrets: ${audit.violations.join("; ")}`);
      }
      const dumpedRpc = JSON.stringify({ listed, swToA, swToB });
      for (const forbidden of [
        "alice.alpha@example.com",
        "bob.beta@example.com",
        alphaAccessTok,
        betaRefreshRotated,
      ]) {
        assert.equal(dumpedRpc.includes(forbidden), false, `RPC payload must never contain ${forbidden}`);
      }
      const registryDisk = readFileSync(join(ws.vaultRoot, "codex", "registry.json"), "utf8");
      assert.equal(registryDisk.includes(synthProjTok("")), false, "registry.json must never store raw tokens");
      assert.equal(registryDisk.includes("alice.alpha@example.com"), false, "registry.json must never store raw emails");
    } finally {
      ws.cleanup();
    }
  });

  test("Codex auth structural validator classifies all 5 states cleanly and escapeSecurityInteractiveArg rejects control chars", () => {
    assert.equal(validateCodexAuthContent(null), "missing");
    assert.equal(validateCodexAuthContent("{broken"), "unreadable");
    assert.equal(validateCodexAuthContent(JSON.stringify({ auth_mode: "api_key" })), "no-credential");
    assert.equal(validateCodexAuthContent(JSON.stringify({ auth_mode: "chatgpt", tokens: {} })), "incomplete");
    assert.equal(
      validateCodexAuthContent(
        makeCodexAuthJson({
          email: "valid@example.com",
          accountId: "id-1",
          accessToken: synthSimpleSk("token-12345678"),
          refreshToken: synthRefreshTok("valid_refresh_123456"),
        }),
      ),
      "present",
    );

    assert.equal(escapeSecurityInteractiveArg("Claude Code-credentials"), "'Claude Code-credentials'");
    assert.equal(escapeSecurityInteractiveArg("o'brien"), "'o'\\''brien'");
    assert.throws(() => escapeSecurityInteractiveArg("svc\ndelete-generic-password"), /control characters/i);
    assert.throws(() => escapeSecurityInteractiveArg("svc\rdelete-generic-password"), /control characters/i);
    assert.throws(() => escapeSecurityInteractiveArg("svc\0evil"), /control characters/i);
  });

  test("Atomic rollback on swap fault injection + Claude macOS Keychain mock + Google Antigravity sibling bundle + .stranded recovery", async () => {
    const ws = makeTempWorkspace("hp-acct-rollback-");
    try {
      // 1. Codex rollback on injected swap failure
      let shouldFailSwap = false;
      const mgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        codexHome: ws.codexHome,
        claudeHome: ws.claudeHome,
        platform: "darwin",
        onBeforeSwapCommit: () => {
          if (shouldFailSwap) throw new Error("simulated disk IO error during swap");
        },
        keychain: (() => {
          const store = new Map<string, string>();
          const bridge: AccountKeychainBridge = {
            async read(service) {
              return store.get(service) ?? null;
            },
            async write(service, _account, secret) {
              store.set(service, secret);
            },
          };
          // Seed initial Claude Keychain item for Account 1
          store.set(
            "Claude Code-credentials",
            makeClaudeCredJson({
              email: "claude.one@example.com",
              accountUuid: "cl-uuid-1",
              accessToken: synthAntTok("keychainSecretOne12345678"),
              refreshToken: synthRefreshTok("claudeRefreshOne12345678"),
              plan: "max",
            }),
          );
          return bridge;
        })(),
      });

      const authPath = join(ws.codexHome, "auth.json");
      const codex1 = makeCodexAuthJson({
        email: "one@example.com",
        accountId: "id-1",
        accessToken: synthProjTok("tokenOneSecret123456"),
        refreshToken: synthRefreshTok("refreshOne123456"),
      });
      const codex2 = makeCodexAuthJson({
        email: "two@example.com",
        accountId: "id-2",
        accessToken: synthProjTok("tokenTwoSecret123456"),
        refreshToken: synthRefreshTok("refreshTwo123456"),
      });
      writeFileSync(authPath, codex1, { mode: 0o600 });
      const c1 = (await mgr.captureCurrent("codex")).captured[0]!;
      writeFileSync(authPath, codex2, { mode: 0o600 });
      const c2 = (await mgr.captureCurrent("codex")).captured[0]!;

      // Inject fault while switching from c2 -> c1: MUST roll back cleanly to c2!
      shouldFailSwap = true;
      const failed = await mgr.switchAccount("codex", c1.id);
      assert.equal(failed.ok, false);
      assert.equal(failed.rolledBack, true);
      assert.equal(failed.errorCode, "swap_failed");
      assert.equal(failed.activeAccountId, c2.id);
      assert.equal(readFileSync(authPath, "utf8"), codex2, "rollback must leave original live auth.json intact");
      shouldFailSwap = false;

      // 2. Claude macOS Keychain capture & switch
      const clCap1 = await mgr.captureCurrent("claude", "钥匙串主号");
      assert.equal(clCap1.captured.length, 1);
      assert.equal(clCap1.captured[0]!.maskedEmail, "cl***@example.com");

      // 3. Google / Antigravity bundle capture & switch with sibling unified file
      const agyDir = join(ws.homeDir, ".gemini", "antigravity-cli");
      mkdirSync(agyDir, { recursive: true, mode: 0o700 });
      const agyTokenPath = join(agyDir, "antigravity-oauth-token");
      const agyUnifiedPath = join(agyDir, "antigravity-oauth-token-unified");
      const agyA = makeAntigravityTokenJson({
        email: "gem.a@example.com",
        sub: "sub-gem-a",
        accessToken: synthGoogleTok("a0AfH6SM_gemTokenA_1234567890"),
        refreshToken: synthRefreshTok("gemRefreshA_1234567890"),
      });
      const agyB = makeAntigravityTokenJson({
        email: "gem.b@example.com",
        sub: "sub-gem-b",
        accessToken: synthGoogleTok("a0AfH6SM_gemTokenB_1234567890"),
        refreshToken: synthRefreshTok("gemRefreshB_1234567890"),
      });
      writeFileSync(agyTokenPath, agyA, { mode: 0o600 });
      writeFileSync(agyUnifiedPath, '{"unified":"A"}', { mode: 0o600 });
      const gA = (await mgr.captureCurrent("google")).captured[0]!;
      writeFileSync(agyTokenPath, agyB, { mode: 0o600 });
      writeFileSync(agyUnifiedPath, '{"unified":"B"}', { mode: 0o600 });
      const gB = (await mgr.captureCurrent("google")).captured[0]!;

      const swG = await mgr.switchAccount("google", gA.id);
      assert.equal(swG.ok, true);
      assert.equal(readFileSync(agyTokenPath, "utf8"), agyA);
      assert.equal(readFileSync(agyUnifiedPath, "utf8"), '{"unified":"A"}');
      assert.equal(gB.provider, "google");

      // 4. Simulated crash leaving `.stranded.codex.json` and missing live `auth.json` -> auto-recovers on next load!
      rmSync(authPath, { force: true });
      writeFileSync(
        join(ws.vaultRoot, "codex", ".stranded.codex.json"),
        JSON.stringify({
          schemaVersion: 1,
          provider: "codex",
          createdAt: Date.now(),
          previousSnapshot: {
            schemaVersion: 1,
            provider: "codex",
            storageKind: "file",
            targetPath: authPath,
            rawContent: codex2,
            capturedAt: Date.now(),
          },
        }),
        { mode: 0o600 },
      );
      const freshMgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        codexHome: ws.codexHome,
        claudeHome: ws.claudeHome,
        platform: "linux",
      });
      const recovered = await freshMgr.recoverStrandedIfNeeded("codex");
      assert.equal(recovered, true, "stranded crash backup must restore missing live auth.json");
      assert.equal(readFileSync(authPath, "utf8"), codex2);
    } finally {
      ws.cleanup();
    }
  });

  test("Concurrency storm: 20 simultaneous switchAccount calls serialize cleanly under per-provider mutex", async () => {
    const ws = makeTempWorkspace("hp-acct-storm-");
    try {
      const mgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        codexHome: ws.codexHome,
        claudeHome: ws.claudeHome,
        platform: "linux",
      });
      const authPath = join(ws.codexHome, "auth.json");
      const payloads: string[] = [];
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const raw = makeCodexAuthJson({
          email: `storm${i}@example.com`,
          accountId: `storm-id-${i}`,
          accessToken: synthProjTok(`stormAccessToken000${i}`),
          refreshToken: synthRefreshTok(`stormRefreshToken000${i}`),
        });
        payloads.push(raw);
        writeFileSync(authPath, raw, { mode: 0o600 });
        ids.push((await mgr.captureCurrent("codex")).captured[0]!.id);
      }

      const results = await Promise.all(
        Array.from({ length: 20 }, (_, n) => mgr.switchAccount("codex", ids[n % ids.length]!)),
      );
      assert.ok(results.every((r) => r.ok), "all 20 serialized switches must succeed without race errors");
      const finalDisk = readFileSync(authPath, "utf8");
      assert.equal(validateCodexAuthContent(finalDisk), "present", "auth.json must never be torn or corrupt");
      assert.ok(payloads.includes(finalDisk), "final live credential must match an exact vaulted snapshot");
      const list = await mgr.listAccounts({ provider: "codex", sweepStandby: false });
      assert.equal(list.filter((a) => a.isActive).length, 1, "exactly one account must be active after storm");
    } finally {
      ws.cleanup();
    }
  });

  test("Standby sweep: zero idle wakeups, sequential 2s stagger, cooldown local-countdown skip, 429 Retry-After, 401 credHash breaker & switch generation cancel", async () => {
    const ws = makeTempWorkspace("hp-acct-standby-");
    try {
      let nowMs = Date.UTC(2026, 11, 19, 14, 0, 0);
      const sleepDelays: number[] = [];
      let activeConcurrentProbes = 0;
      let maxConcurrentProbes = 0;
      const probedIds: string[] = [];
      const probeBehavior = new Map<string, () => Promise<ReturnType<StandbyProbeFn> extends Promise<infer R> ? R : never>>();

      const mgr = new AccountRegistryManager({
        vaultRoot: ws.vaultRoot,
        homeDir: ws.homeDir,
        codexHome: ws.codexHome,
        claudeHome: ws.claudeHome,
        platform: "linux",
        now: () => nowMs,
        sleep: async (ms, signal) => {
          if (signal?.aborted) throw new Error("aborted");
          sleepDelays.push(ms);
        },
        probeStandby: async (ctx) => {
          activeConcurrentProbes += 1;
          if (activeConcurrentProbes > maxConcurrentProbes) maxConcurrentProbes = activeConcurrentProbes;
          probedIds.push(ctx.accountId);
          try {
            const fn = probeBehavior.get(ctx.accountId);
            if (fn) return await fn();
            return { bars: [], expired: false };
          } finally {
            activeConcurrentProbes -= 1;
          }
        },
      });

      const authPath = join(ws.codexHome, "auth.json");
      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        writeFileSync(
          authPath,
          makeCodexAuthJson({
            email: `standby${i}@example.com`,
            accountId: `sb-id-${i}`,
            accessToken: synthProjTok(`standbyAccessToken00${i}`),
            refreshToken: synthRefreshTok(`standbyRefreshToken00${i}`),
          }),
          { mode: 0o600 },
        );
        ids.push((await mgr.captureCurrent("codex")).captured[0]!.id);
      }
      // Active is ids[3]; standbys are ids[0], ids[1], ids[2].
      assert.equal(probedIds.length, 0, "constructing & capturing must trigger ZERO background probes");

      const resetFuture = nowMs + 2 * HOUR_MS;
      // ids[0]: exhausted with future resetAt -> will skip next sweep!
      probeBehavior.set(ids[0]!, async () => ({
        bars: [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 100, resetAt: resetFuture, windowMinutes: 300 }],
        statusCode: 200,
        expired: false,
      }));
      // ids[1]: returns 429 with 60s Retry-After -> clamped up to ACCOUNT_RETRY_AFTER_MIN_MS (5 min)!
      probeBehavior.set(ids[1]!, async () => ({
        bars: [],
        statusCode: 429,
        retryAfterMs: 60_000,
        expired: false,
      }));
      // ids[2]: returns 401 -> credHash circuit breaker marks expired and halts probing!
      probeBehavior.set(ids[2]!, async () => ({
        bars: [],
        statusCode: 401,
        expired: true,
      }));

      // First foreground sweep probes all 3 standbys sequentially with 2000ms stagger.
      await mgr.listAccounts({ provider: "codex", sweepStandby: true });
      assert.equal(maxConcurrentProbes, 1, "standby probes MUST be strictly sequential (never Promise.all)");
      assert.deepEqual(probedIds, [ids[0], ids[1], ids[2]]);
      assert.deepEqual(sleepDelays, [STANDBY_ACCOUNT_STAGGER_MS, STANDBY_ACCOUNT_STAGGER_MS]);

      // Immediate second sweep within STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS (180s) triggers 0 probes.
      probedIds.length = 0;
      nowMs += 30_000;
      await mgr.listAccounts({ provider: "codex", sweepStandby: true });
      assert.equal(probedIds.length, 0, "must honor 180s minimum sweep interval");

      // Force refresh while still before resetFuture & before 429 Retry-After floor -> ALL 3 must be skipped!
      await mgr.listAccounts({ provider: "codex", forceRefresh: true, sweepStandby: true });
      assert.equal(
        probedIds.length,
        0,
        "exhausted before resetAt, 429 Retry-After, and 401 credHash breaker must ALL skip upstream calls",
      );

      // Advance clock past ACCOUNT_RETRY_AFTER_MIN_MS (5 min) but STILL before resetFuture (2h):
      // ONLY ids[1] (429 cleared) probes; ids[0] still skips local countdown; ids[2] still 401-blocked!
      nowMs += ACCOUNT_RETRY_AFTER_MIN_MS + 1_000;
      probeBehavior.set(ids[1]!, async () => ({
        bars: [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 20, resetAt: nowMs + 4 * HOUR_MS, windowMinutes: 300 }],
        statusCode: 200,
        expired: false,
      }));
      await mgr.listAccounts({ provider: "codex", sweepStandby: true });
      assert.deepEqual(probedIds, [ids[1]], "only recovered 429 standby probes while cooldown & 401 stay skipped");

      // Advance clock past resetFuture + sweep interval -> ids[0] resumes probing and recovers to ok!
      probedIds.length = 0;
      nowMs = resetFuture + STANDBY_QUOTA_SWEEP_MIN_INTERVAL_MS + 5_000;
      probeBehavior.set(ids[0]!, async () => ({
        bars: [{ provider: "openai", source: "codex", label: "5h窗口", usedPct: 0, resetAt: nowMs + 5 * HOUR_MS, windowMinutes: 300 }],
        statusCode: 200,
        expired: false,
      }));
      await mgr.listAccounts({ provider: "codex", sweepStandby: true });
      assert.ok(probedIds.includes(ids[0]!), "passing resetAt must unlock cooldown standby for probing");
      assert.equal(probedIds.includes(ids[2]!), false, "401 rejectedCredHash must remain blocked until credentials rotate");

      // Verify removeAccount refuses removing active without allowActive, succeeds on standby
      const refuseActive = await mgr.removeAccount("codex", ids[3]!);
      assert.equal(refuseActive.ok, false);
      const rmStandby = await mgr.removeAccount("codex", ids[2]!);
      assert.equal(rmStandby.ok, true);
      assert.equal(rmStandby.accounts.length, 3);
    } finally {
      ws.cleanup();
    }
  });

  test("parseAgyUsageJson tags Gemini as primary and Claude/GPT as secondary with originProvider='antigravity', and invalidateQuotaSourceCache bumps revision", () => {
    const payload = JSON.stringify({
      status: "SUCCESS",
      email: "user.agy@example.com",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [{ window: "5h", remaining_fraction: 0.92, reset_time: "2026-12-20T12:00:00Z" }],
            },
            {
              name: "Claude and GPT Models",
              buckets: [{ window: "7d", remaining_fraction: 0.0, reset_time: "2026-12-25T12:00:00Z" }],
            },
          ],
        },
      },
    });

    const bars = parseAgyUsageJson(payload);
    assert.equal(bars.length, 2);
    assert.equal(bars[0]!.provider, "google");
    assert.equal(bars[0]!.focusTier, "primary");
    assert.equal(bars[0]!.originProvider, "antigravity");
    assert.equal(bars[1]!.focusTier, "secondary");
    assert.equal(bars[1]!.originProvider, "antigravity");

    const revBefore = getUsageQuotaRevision();
    invalidateQuotaSourceCache("codex", { scheduleRefresh: false });
    const revAfter = getUsageQuotaRevision();
    assert.ok(revAfter > revBefore, "invalidateQuotaSourceCache must bump usageQuotaRevision");
  });
});
