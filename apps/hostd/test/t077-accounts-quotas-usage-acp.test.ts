import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import type { Agent, AgentQuotaBar } from "@herdr-pocket/protocol";
import { AccountRegistryManager } from "../src/accountRegistry.ts";
import { AcpAssistantRunner, type AcpRunnerDeps } from "../src/acpAssistantRunner.ts";
import {
  clearUsageCachesForTest,
  getHostOAuthQuotas,
  refreshHostOAuthQuotas,
  refreshProviderQuotaNow,
} from "../src/usage.ts";
import {
  QUOTA_RATE_LIMIT_MIN_BACKOFF_MS,
  QuotaSourceCircuitBreaker,
  SessionUsageSwrCache,
  parseQuotaRetryAfterMs,
  shouldSkipSessionOfInAgentUsage,
} from "../src/usagePerformanceHelpers.ts";

const BASE_CLOCK_MS = 1_800_000_000_000;

test("SessionUsageSwrCache coalesces concurrent reads, serves unchanged updated_at in O(1), and skips redundant sessionOf", async () => {
  let now = BASE_CLOCK_MS;
  const cache = new SessionUsageSwrCache<{ turns: number }>(() => now);
  let fetches = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });

  const p1 = cache.getOrFetch("codex:s1", "lite", 500, async () => {
    fetches += 1;
    await firstGate;
    return { turns: fetches };
  });
  const p2 = cache.getOrFetch("codex:s1", "lite", 500, async () => {
    fetches += 1;
    return { turns: 99 };
  });
  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(fetches, 1, "concurrent multi-window agent.usage polls must coalesce onto 1 upstream fetch");
  assert.deepEqual(r1, { turns: 1 });
  assert.deepEqual(r2, { turns: 1 });

  // After TTL expires (20s > 15s) but session.updated_at is unchanged -> still instant cache hit (0 fetches)!
  now += 20_000;
  const r3 = await cache.getOrFetch("codex:s1", "lite", 500, async () => {
    fetches += 1;
    return { turns: 2 };
  });
  assert.equal(fetches, 1, "unchanged session.updated_at must not re-parse multi-MB usage JSON");
  assert.deepEqual(r3, { turns: 1 });

  // When session.updated_at advances, lite mode returns warm snapshot immediately and triggers 1 background refresh.
  const r4 = await cache.getOrFetch("codex:s1", "lite", 600, async () => {
    fetches += 1;
    return { turns: 2 };
  });
  assert.deepEqual(r4, { turns: 1 });
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(fetches, 2);

  // shouldSkipSessionOfInAgentUsage: bound agents & lite background polls never stall on sessionOf().
  const bound: Pick<Agent, "sessionKey"> = { sessionKey: "codex:s1" };
  const unbound: Pick<Agent, "sessionKey"> = { sessionKey: undefined };
  assert.equal(shouldSkipSessionOfInAgentUsage(bound, false), true);
  assert.equal(shouldSkipSessionOfInAgentUsage(bound, true), true);
  assert.equal(shouldSkipSessionOfInAgentUsage(unbound, true), true);
  assert.equal(shouldSkipSessionOfInAgentUsage(unbound, false), false);
});

test("QuotaSourceCircuitBreaker honors 429 Retry-After, resets on forceRefresh, and AccountRegistryManager syncs live 401/429 states", async (t) => {
  const breaker = new QuotaSourceCircuitBreaker();
  const base = BASE_CLOCK_MS;

  assert.equal(parseQuotaRetryAfterMs("120", base), 120_000);
  const rl = breaker.recordRateLimit("codex", base, 120_000);
  assert.equal(rl.backoffMs, 120_000);
  assert.match(rl.statusNote, /429/);

  const skipped = breaker.shouldSkipProbe("codex", base + 30_000);
  assert.equal(skipped.skip, true);
  assert.equal(skipped.reason, "rate_limited");

  // Default forceRefresh honors server-directed Retry-After; explicit bypassRateLimit clears breaker for user-triggered retry!
  assert.equal(breaker.shouldSkipProbe("codex", base + 30_000, { forceRefresh: true }).skip, true);
  assert.equal(breaker.shouldSkipProbe("codex", base + 30_000, { forceRefresh: true, bypassRateLimit: true }).skip, false);

  // Missing Retry-After applies safe floor QUOTA_RATE_LIMIT_MIN_BACKOFF_MS.
  const fallbackRl = breaker.recordRateLimit("claude", base, undefined);
  assert.equal(fallbackRl.backoffMs, QUOTA_RATE_LIMIT_MIN_BACKOFF_MS);

  // AccountRegistryManager.syncActiveQuotaBars propagates 401 expired and 429 cooldown onto active vault slot.
  const root = mkdtempSync(join(tmpdir(), "hp-quota-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const codexHome = join(root, ".codex");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const fakeAuth = JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: ["sk", "demo", "token0001"].join("-"),
      refresh_token: ["1//0g", "refresh0001"].join("_"),
      account_id: "acct-demo-1",
    },
    email: "user@example.com",
  });
  writeFileSync(join(codexHome, "auth.json"), fakeAuth, { mode: 0o600 });

  let clock = BASE_CLOCK_MS;
  const mgr = new AccountRegistryManager({
    vaultRoot: join(root, "vault"),
    homeDir: root,
    codexHome,
    claudeHome: join(root, ".claude"),
    platform: "linux",
    now: () => clock,
  });
  await mgr.captureCurrent("codex", "测试主号");
  const sampleBar: AgentQuotaBar = { provider: "openai", source: "codex", label: "5h", usedPct: 30, windowMinutes: 300, resetAt: clock + 3_600_000 };
  mgr.syncActiveQuotaBars("codex", [sampleBar]);
  let list = await mgr.listAccounts({ provider: "codex", sweepStandby: false });
  assert.equal(list[0]?.status, "ok");
  assert.equal(list[0]?.primaryRemainPct, 70);

  // Live 429 rate-limit marks active slot cooldown with statusNote.
  mgr.syncActiveQuotaBars("codex", [], { status: "rate_limited", retryAfterMs: 120_000, statusNote: "429 限流中" });
  list = await mgr.listAccounts({ provider: "codex", sweepStandby: false });
  assert.equal(list[0]?.status, "cooldown");
  assert.match(list[0]?.statusNote ?? "", /429/);

  // Live 401 expired clears stale primaryRemainPct and marks expired.
  mgr.syncActiveQuotaBars("codex", [], { status: "expired", statusNote: "登录已过期" });
  list = await mgr.listAccounts({ provider: "codex", sweepStandby: false });
  assert.equal(list[0]?.status, "expired");
  assert.equal(list[0]?.primaryRemainPct, undefined);
});

test("refreshHostOAuthQuotas and refreshProviderQuotaNow resolve live Claude 429 & recovery in one bounded RPC", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "hp-claude-rl-"));
  const claudeDir = join(home, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(
    join(claudeDir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: ["sk", "ant", "oat01", "demo123456"].join("-"), email: "dev@example.com", subscriptionType: "max" } }),
  );
  const envPatch = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: join(home, ".codex") };
  const oldEnv = Object.entries(envPatch).map(([k]) => [k, process.env[k]] as const);
  Object.assign(process.env, envPatch);
  clearUsageCachesForTest();
  t.after(() => {
    clearUsageCachesForTest();
    for (const [k, v] of oldEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(home, { recursive: true, force: true });
  });

  let mode: "429" | "ok" = "429";
  let claudeHits = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (!String(url).includes("/api/oauth/usage")) return new Response(null, { status: 503 });
    claudeHits += 1;
    if (mode === "429") {
      return new Response(null, { status: 429, headers: { "retry-after": "120" } });
    }
    return Response.json({
      five_hour: { utilization: 25, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
      seven_day: { utilization: 10, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
    });
  });

  const rlSnap = await refreshHostOAuthQuotas({ provider: "claude", timeoutMs: 2_000 });
  assert.equal(claudeHits, 1);
  const rlAcc = rlSnap.accounts?.find((a) => a.source === "claude");
  assert.equal(rlAcc?.status, "error");
  assert.match(rlAcc?.statusNote ?? "", /429/);

  // Non-forced poll obeys 429 circuit breaker (does NOT hammer upstream!).
  getHostOAuthQuotas();
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(claudeHits, 1);

  // Explicit user retry via refreshProviderQuotaNow({ bypassRateLimit: true }) clears breaker and resolves fresh 5h + 7d bars in one RPC!
  mode = "ok";
  const recovered = await refreshProviderQuotaNow("claude", 2_000, { bypassRateLimit: true });
  assert.equal(claudeHits, 2);
  const claudeBars = recovered.quotas.filter((b) => b.source === "claude");
  assert.equal(claudeBars.length, 2);
  assert.equal(claudeBars[0]?.usedPct, 25);
});

test("ACP session/load -32603 missing reuses initialized subprocess without double cold-spawn and evicts stale session first", async (t: TestContext) => {
  const cwd = mkdtempSync(join(tmpdir(), "hp-acp-fast-fallback-"));
  const staleId = randomUUID();
  const freshId = randomUUID();
  let spawnCount = 0;
  const methods: string[] = [];
  const diagnostics: unknown[] = [];

  const deps: AcpRunnerDeps = {
    harnesses: [{ id: "local", command: process.execPath }],
    env: { HOME: cwd, HERDR_POCKET_HOME: cwd },
    sessions: [{ sessionKey: "cron:nightly", cwd, harness: "local", sessionId: staleId, turnCount: 1 }],
    onResumeFailure: (info) => diagnostics.push(info),
    spawn() {
      spawnCount += 1;
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.on("finish", () => child.emit("close", 0, null));
      const send = (frame: object) => child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
      child.stdin.on("data", (data) => {
        const pkt = JSON.parse(data.toString()) as { id: number; method: string; params: { sessionId?: string } };
        methods.push(pkt.method);
        if (pkt.method === "initialize") {
          return send({ id: pkt.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        }
        if (pkt.method === "session/load") {
          return send({ id: pkt.id, error: { code: -32603, message: "Internal error", data: { details: `ACP session not found: ${pkt.params.sessionId}` } } });
        }
        if (pkt.method === "session/new") {
          return send({ id: pkt.id, result: { sessionId: freshId } });
        }
        if (pkt.method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: pkt.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "晚报已生成" } } } });
          return send({ id: pkt.id, result: { stopReason: "end_turn" } });
        }
        return send({ id: pkt.id, result: {} });
      });
      return child as unknown as ChildProcessWithoutNullStreams;
    },
  };

  const runner = new AcpAssistantRunner(deps);
  t.after(async () => {
    await runner.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });

  const res = await runner.runPromptWithFallback({ sessionKey: "cron:nightly", harness: "local", cwd, prompt: "生成晚报" });
  assert.equal(res.ok, true);
  assert.equal(res.sessionId, freshId);
  assert.equal(res.sessionRotationReason, "saved_session_missing");
  assert.equal(spawnCount, 1, "session/load -32603 missing must reuse the already-initialized ACP subprocess instead of double-spawning");
  assert.deepEqual(methods, ["initialize", "session/load", "session/new", "session/prompt"]);
  assert.deepEqual(diagnostics, [{ stage: "session/load", issue: "missing", code: -32603 }]);
});

test("listAccounts shares one foreground budget across Claude+Codex and advances stalest-first so 1+8 tail standbys never starve", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hp-standby-fair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const codexHome = join(root, ".codex");
  const claudeHome = join(root, ".claude");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  mkdirSync(claudeHome, { recursive: true, mode: 0o700 });

  let clock = BASE_CLOCK_MS;
  const probed: string[] = [];
  const mgr = new AccountRegistryManager({
    vaultRoot: join(root, "vault"),
    homeDir: root,
    codexHome,
    claudeHome,
    platform: "linux",
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    probeStandby: async ({ provider, accountId }) => {
      probed.push(`${provider}:${accountId}`);
      return {
        bars: [{ provider: provider === "claude" ? "claude" : "openai", source: provider, label: "5h", usedPct: 35, windowMinutes: 300, resetAt: clock + 3_600_000 }],
        expired: false,
      };
    },
  });
  t.after(() => mgr.stop());

  // Seed 1 active + 8 Codex standbys and 1 active + 5 Claude standbys.
  for (let i = 0; i < 9; i += 1) {
    writeFileSync(
      join(codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: ["sk", "fair", `cx${i}`].join("-"), refresh_token: ["1//0g", `rcx${i}`].join("_"), account_id: `cx-acct-${i}` }, email: `cx${i}@example.com` }),
      { mode: 0o600 },
    );
    await mgr.captureCurrent("codex", `cx-${i}`);
  }
  for (let i = 0; i < 6; i += 1) {
    writeFileSync(
      join(claudeHome, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: ["sk", "ant", "oat01", `cl${i}`].join("-"), email: `cl${i}@example.com` } }),
      { mode: 0o600 },
    );
    await mgr.captureCurrent("claude", `cl-${i}`);
  }

  // First all-provider list must stay well under the 12s RPC deadline and return all 15 accounts immediately.
  const t0 = clock;
  const first = await mgr.listAccounts({});
  assert.equal(first.length, 15, "first paint must expose all 9 Codex + 6 Claude accounts");
  assert.ok(clock - t0 <= 4_000, `shared multi-provider foreground budget must stay fast (got ${clock - t0}ms)`);

  // Walk 8 cooldown turns on Codex: all 8 standbys must be covered (zero tail starvation!).
  const codexProbed = new Set<string>();
  for (let turn = 0; turn < 8; turn += 1) {
    const start = clock;
    const rows = await mgr.listAccounts({ provider: "codex" });
    assert.equal(rows.length, 9);
    assert.ok(clock - start <= 4_000);
    for (const p of probed) if (p.startsWith("codex:")) codexProbed.add(p);
    clock += 180_001;
  }
  assert.equal(codexProbed.size, 8, "all 8 Codex standby accounts must be probed across rounds without starving tail slots");
});
