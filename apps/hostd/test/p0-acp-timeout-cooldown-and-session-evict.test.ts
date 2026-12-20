import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, test, type TestContext } from "node:test";
import {
  ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  ACP_DEFAULT_LIMITS,
  AcpAssistantRunner,
  type AcpHarnessConfig,
  type AcpSavedSession,
} from "../src/acpAssistantRunner.ts";

/**
 * Real child-process ACP peer over stdio JSON-RPC for deterministic Track 10 regression tests.
 * Behavior switches via `model` or `sessionId`:
 *  - `model === "hang-once"`: first prompt hangs forever (triggers `first_token_timeout`), subsequent spawns reply ok
 *  - `model === "timeout-always"`: sends a thinking update then hangs past total `timeoutMs`
 *  - `model === "rate-limited"`: fails with 429 rate_limit
 *  - `sessionId === "bloated-2.9mb"`: hangs on prompt (`first_token_timeout`) so eviction can be verified
 *  - `sessionId === "bloated-load-hang"`: hangs during `session/load` (`timeout`) so load-stage eviction can be verified
 */
const FAKE_ACP_PEER = String.raw`
const { createInterface } = require('node:readline');
const lines = createInterface({ input: process.stdin });
let sessionId = '';
let model = 'default';
const write = (pkt) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...pkt }) + '\n');
const audit = (obj) => process.stderr.write(JSON.stringify(obj) + '\n');
const update = (u) => write({ method: 'session/update', params: { sessionId, update: u } });

lines.on('line', (line) => {
  const frame = JSON.parse(line);
  audit(frame);
  const { id, method, params: p } = frame;
  if (method === 'initialize') {
    return write({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'track10-peer', version: '1.0.0' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
      },
    });
  }
  if (method === 'session/load') {
    if (p.sessionId === 'bloated-load-hang') {
      // Simulate bloated 2.9 MB session stalling during session/load
      return;
    }
    sessionId = p.sessionId;
    return write({ id, result: { models: { currentModelId: 'default', availableModels: [] } } });
  }
  if (method === 'session/new') {
    sessionId = 'fresh-' + process.pid;
    return write({ id, result: { sessionId, models: { currentModelId: 'default', availableModels: [] } } });
  }
  if (method === 'session/set_model') {
    model = p.modelId;
    return write({ id, result: {} });
  }
  if (method === 'session/cancel') {
    return write({ id, result: {} });
  }
  if (method === 'session/prompt') {
    if (sessionId === 'bloated-2.9mb' || model === 'hang-first-token') {
      return;
    }
    if (model === 'thinking-timeout') {
      update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'still thinking...' } });
      return;
    }
    if (model === 'rate-limited') {
      return write({ id, error: { code: 429, message: 'rate limit exceeded' } });
    }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + sessionId + ':' + model } });
    return write({ id, result: { stopReason: 'end_turn' } });
  }
  return write({ id, result: {} });
});
`;

function createRunnerFixture(
  t: TestContext,
  opts?: {
    now?: () => number;
    sessions?: AcpSavedSession[];
    onSessionsChange?: (sessions: AcpSavedSession[]) => void;
    limits?: Partial<typeof ACP_DEFAULT_LIMITS>;
  },
) {
  const methods: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const children = new Set<ChildProcessWithoutNullStreams>();
  const harnessCfg: AcpHarnessConfig = {
    id: "omp",
    label: "OMP",
    command: process.execPath,
    args: ["-e", FAKE_ACP_PEER, "--"],
  };
  const runner = new AcpAssistantRunner({
    harnesses: [harnessCfg],
    now: opts?.now,
    sessions: opts?.sessions,
    onSessionsChange: opts?.onSessionsChange,
    limits: {
      rpcTimeoutMs: 250,
      firstTokenTimeoutMs: 160,
      timeoutMs: 320,
      cooldownMs: 300_000,
      ...opts?.limits,
    },
    spawn: (cmd, args, spawnOpts) => {
      const child = spawn(cmd, args, spawnOpts);
      children.add(child);
      child.on("exit", () => children.delete(child));
      let errBuf = "";
      child.stderr.on("data", (chunk: Buffer) => {
        errBuf += chunk.toString("utf8");
        for (let idx = errBuf.indexOf("\n"); idx >= 0; idx = errBuf.indexOf("\n")) {
          const line = errBuf.slice(0, idx).trim();
          errBuf = errBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as { method?: string; params?: Record<string, unknown> };
            if (parsed.method) methods.push({ method: parsed.method, params: parsed.params });
          } catch {}
        }
      });
      return child;
    },
  });
  t.after(async () => {
    await runner.close();
    for (const c of children) {
      try {
        c.kill("SIGKILL");
      } catch {}
    }
  });
  return { runner, methods };
}

describe("Track 10 P0-1 & P0-4: ACP first-token deadline, zero timeout self-lockout, explicit switch clearCooldown, and stale session eviction", () => {
  test("P0-1a: ACP_DEFAULT_LIMITS.firstTokenTimeoutMs is raised to >= 45_000 (semantic constant ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS)", () => {
    assert.equal(ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS, 45_000);
    assert.ok(ACP_DEFAULT_LIMITS.firstTokenTimeoutMs >= 45_000);
    assert.equal(ACP_DEFAULT_LIMITS.firstTokenTimeoutMs, ACP_DEFAULT_FIRST_TOKEN_TIMEOUT_MS);
  });

  test("P0-1b: single-candidate first_token_timeout and timeout NEVER lock harness in 5m cooldown while rate_limit still cools down", async (t) => {
    let now = 10_000;
    const { runner } = createRunnerFixture(t, { now: () => now });
    const cwd = resolve(tmpdir());

    // 1. first_token_timeout -> NO cooldown -> Turn 2 immediately executes (never 0ms-skipped!)
    const r1 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "hang-first-token",
      sessionKey: "assistant:main",
      prompt: "你好啊",
      cwd,
      firstTokenTimeoutMs: 140,
      timeoutMs: 400,
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, "first_token_timeout");
    assert.equal(r1.attempted[0]?.cooldownUntil, undefined, "first_token_timeout must NOT poison harness with 5m cooldown");

    now += 100;
    const r2 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "hang-first-token",
      sessionKey: "assistant:main",
      prompt: "再试一次",
      cwd,
      firstTokenTimeoutMs: 140,
      timeoutMs: 400,
    });
    assert.equal(r2.attempted[0]?.status, "failed", "Turn 2 must actually attempt peer instead of skipping on cooldown");
    assert.equal(r2.attempted[0]?.reason, "first_token_timeout");

    // 2. total timeout -> NO cooldown -> immediately retryable
    const r3 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "thinking-timeout",
      sessionKey: "assistant:main",
      prompt: "思考超时",
      cwd,
      firstTokenTimeoutMs: 120,
      timeoutMs: 240,
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.reason, "timeout");
    assert.equal(r3.attempted[0]?.cooldownUntil, undefined, "timeout must NOT poison harness with 5m cooldown");

    // 3. rate_limit STILL enters 5m cooldown and skips on next turn, UNLESS clearCooldown: true is passed
    const r4 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "rate-limited",
      sessionKey: "assistant:main",
      prompt: "限流",
      cwd,
    });
    assert.equal(r4.ok, false);
    assert.equal(r4.reason, "rate_limit");
    assert.equal(r4.attempted[0]?.cooldownUntil, now + 300_000);

    now += 500;
    const r5Skipped = await runner.runPromptWithFallback({
      harness: "omp",
      model: "rate-limited",
      sessionKey: "assistant:main",
      prompt: "冷却中",
      cwd,
    });
    assert.equal(r5Skipped.attempted[0]?.status, "skipped", "rate_limit must preserve cooldown skip contract");

    // Explicit engine/model switch sends clearCooldown: true -> immediately attempts instead of 0ms skip
    const r6Cleared = await runner.runPromptWithFallback({
      harness: "omp",
      model: "rate-limited",
      sessionKey: "assistant:main",
      prompt: "用户显式切回重试",
      cwd,
      clearCooldown: true,
    });
    assert.equal(r6Cleared.attempted[0]?.status, "failed", "clearCooldown=true must bypass stale cooldown immediately");
  });

  test("P0-4: bloated auto-resumed session hitting first_token_timeout is evicted & persisted, so next turn opens clean session/new and succeeds", async (t) => {
    const cwd = resolve(tmpdir());
    const persistedSnapshots: AcpSavedSession[][] = [];
    const { runner, methods } = createRunnerFixture(t, {
      sessions: [{ cwd, harness: "omp", sessionKey: "assistant:main", sessionId: "bloated-2.9mb" }],
      onSessionsChange: (snap) => persistedSnapshots.push(snap.map((s) => ({ ...s }))),
    });

    // Turn 1: auto-loads persisted "bloated-2.9mb" (caller did NOT pass explicit sessionId) -> times out!
    const t1 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:main",
      prompt: "你好啊",
      cwd,
      firstTokenTimeoutMs: 140,
      timeoutMs: 400,
    });
    assert.equal(t1.ok, false);
    assert.equal(t1.reason, "first_token_timeout");
    assert.equal(
      methods.some((m) => m.method === "session/load" && m.params?.sessionId === "bloated-2.9mb"),
      true,
      "Turn 1 must have attempted auto-resuming the persisted session",
    );
    assert.equal(runner.snapshotSessions().length, 0, "stale auto-resumed session must be evicted after timeout");
    assert.equal(
      persistedSnapshots.at(-1)?.length,
      0,
      "eviction must persist updated empty session snapshot via onSessionsChange",
    );

    // Turn 2: immediately starts clean session/new (ZERO session/load of dead bloated-2.9mb) and succeeds!
    const loadCountAfterT1 = methods.filter((m) => m.method === "session/load").length;
    const t2 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:main",
      prompt: "你好啊",
      cwd,
      firstTokenTimeoutMs: 500,
      timeoutMs: 1500,
    });
    assert.equal(t2.ok, true, `Turn 2 should succeed on clean fresh session, got: ${JSON.stringify(t2)}`);
    assert.match(t2.text, /^reply:fresh-\d+:healthy-model$/);
    assert.equal(methods.filter((m) => m.method === "session/load").length, loadCountAfterT1, "Turn 2 must NOT reload evicted session");
    assert.equal(methods.some((m) => m.method === "session/new"), true, "Turn 2 must create a clean session/new");
  });

  test("P0-4b: auto-resumed session stalling during session/load (rpc timeout) is ALSO evicted cleanly", async (t) => {
    const cwd = resolve(tmpdir());
    const persistedSnapshots: AcpSavedSession[][] = [];
    const { runner } = createRunnerFixture(t, {
      sessions: [{ cwd, harness: "omp", sessionKey: "assistant:main", sessionId: "bloated-load-hang" }],
      onSessionsChange: (snap) => persistedSnapshots.push(snap.map((s) => ({ ...s }))),
      limits: { rpcTimeoutMs: 150 },
    });

    const t1 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:main",
      prompt: "你好啊",
      cwd,
    });
    assert.equal(t1.ok, false);
    assert.equal(t1.reason, "timeout");
    assert.equal(runner.snapshotSessions().length, 0, "load-stage timeout must also evict stale persisted session");
    assert.equal(persistedSnapshots.at(-1)?.length, 0);

    const t2 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:main",
      prompt: "你好啊",
      cwd,
      firstTokenTimeoutMs: 500,
      timeoutMs: 1500,
    });
    assert.equal(t2.ok, true);
    assert.match(t2.text, /^reply:fresh-\d+:healthy-model$/);
  });

  test("Track 10B: forceNewSession=true and ACP byte/image budget automatically rotate to clean session/new without touching explicit sessionId", async (t) => {
    const cwd = resolve(tmpdir());
    const persistedSnapshots: AcpSavedSession[][] = [];
    const { runner, methods } = createRunnerFixture(t, {
      sessions: [
        {
          cwd,
          harness: "omp",
          sessionKey: "assistant:main",
          sessionId: "old-heavy-session",
          approxBytes: 1024,
          imageCount: 9,
          turnCount: 4,
        },
      ],
      onSessionsChange: (snap) => persistedSnapshots.push(snap.map((s) => ({ ...s }))),
      limits: {
        maxSessionBytes: 4096,
        maxSessionImages: 8,
        maxSessionTurns: 30,
      },
    });

    // 1. Seeded session has imageCount=9 >= maxSessionImages(8) -> automatic proactive rotation to session/new!
    const r1 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:main",
      prompt: "继续任务",
      cwd,
      firstTokenTimeoutMs: 500,
      timeoutMs: 1500,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.sessionRotated, true);
    assert.equal(r1.sessionRotationReason, "session_budget_exceeded");
    assert.match(r1.text, /^reply:fresh-\d+:healthy-model$/);
    assert.equal(
      methods.some((m) => m.method === "session/load" && m.params?.sessionId === "old-heavy-session"),
      false,
      "over-budget session must never be loaded before rotation",
    );
    const snapAfterR1 = runner.snapshotSessions()[0];
    assert.ok(snapAfterR1 && snapAfterR1.sessionId !== "old-heavy-session");
    assert.equal(snapAfterR1.turnCount, 1);
    assert.ok((snapAfterR1.approxBytes ?? 0) > 0);
    assert.ok(persistedSnapshots.length >= 2);

    // 2. Explicit forceNewSession=true (Relay >=75% handoff) rotates again cleanly with reason=relay_handoff
    const r2 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:main",
      prompt: "[会话上下文交接摘要] 继续执行",
      cwd,
      forceNewSession: true,
      firstTokenTimeoutMs: 500,
      timeoutMs: 1500,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.sessionRotated, true);
    assert.equal(r2.sessionRotationReason, "relay_handoff");
    assert.notEqual(r2.sessionId, r1.sessionId, "forceNewSession must open a distinct fresh session/new");

    // 3. Explicit request.sessionId must NOT be silently rotated even when forceNewSession=true
    const r3 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:explicit",
      sessionId: "pinned-user-session",
      prompt: "显式指定会话",
      cwd,
      forceNewSession: true,
      firstTokenTimeoutMs: 500,
      timeoutMs: 1500,
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.sessionRotated, undefined);
    assert.equal(r3.sessionId, "pinned-user-session");
  });

  test("P0-B2: cold-start / idle-reconnect attach() preserves historical approxBytes/imageCount/turnCount so cumulative budget triggers session_budget_exceeded", async (t) => {
    const cwd = resolve(tmpdir());
    const { runner } = createRunnerFixture(t, {
      sessions: [
        {
          cwd,
          harness: "omp",
          sessionKey: "assistant:reconnect",
          sessionId: "warm-session-400k",
          approxBytes: 400_000,
          imageCount: 7,
          turnCount: 90,
          updatedAt: 123_456,
        },
      ],
      limits: {
        maxSessionBytes: 512 * 1024,
        maxSessionImages: 8,
        maxSessionTurns: 100,
      },
    });

    // Turn 1 (cold attach loading warm-session-400k): MUST preserve 400_000 / 7 / 90 and accumulate +1 image -> 8!
    const t1 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:reconnect",
      prompt: "hello",
      images: [{ mimeType: "image/png", data: "AAAA" }],
      cwd,
      firstTokenTimeoutMs: 500,
      timeoutMs: 1500,
    });
    assert.equal(t1.ok, true);
    assert.equal(t1.sessionId, "warm-session-400k");
    assert.equal(t1.sessionRotated, undefined);

    const afterT1 = runner.snapshotSessions().find((s) => s.sessionKey === "assistant:reconnect");
    assert.ok(afterT1, "expected persisted session after cold reconnect");
    assert.ok((afterT1.approxBytes ?? 0) > 400_000, `approxBytes must accumulate from 400_000, got ${afterT1.approxBytes}`);
    assert.equal(afterT1.imageCount, 8, `imageCount must accumulate 7 + 1 = 8, got ${afterT1.imageCount}`);
    assert.equal(afterT1.turnCount, 91, `turnCount must accumulate 90 + 1 = 91, got ${afterT1.turnCount}`);

    // Turn 2: now imageCount === 8 >= maxSessionImages(8) -> MUST proactively rotate with session_budget_exceeded!
    const t2 = await runner.runPromptWithFallback({
      harness: "omp",
      model: "healthy-model",
      sessionKey: "assistant:reconnect",
      prompt: "next",
      cwd,
      firstTokenTimeoutMs: 500,
      timeoutMs: 1500,
    });
    assert.equal(t2.ok, true);
    assert.equal(t2.sessionRotated, true);
    assert.equal(t2.sessionRotationReason, "session_budget_exceeded");
    assert.notEqual(t2.sessionId, "warm-session-400k");
  });
});
