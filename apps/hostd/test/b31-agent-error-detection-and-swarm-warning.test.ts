/**
 * Permanent deterministic regression suite for v0.3.46-beta.31 `#133` Agent Error Detection &
 * Non-Blocking Parallel Swarm Warning:
 *  1. Protocol `classifyAgentErrorKind` covers all 7 error kinds (`quota`, `rate_limit`, `credits`,
 *     `network`, `auth`, `provider`, `error`) while keeping `classifyAgentErrorCategory` 100% compatible.
 *  2. Channel A (`detectScreenInlineError`): catches real-world `t5zp` (`▲ There was a network issue...
 *     Error ID: ...`), `t5s5` (TLS/ECONNRESET/502/503/529/401/403/Model unavailable), redacts secrets,
 *     and preserves ZERO false positives on `t5s8` (post-error `Thought`/`Used`/`Ran` recovery),
 *     prose/code-fence/quoted mentions, subagent-scoped errors, active spinners, and `ctx · working`.
 *  3. Channel B (`detectScreenSwarmWarning` + `UnifloAdapter` `status_reason`): detects
 *     `● Swarm(...) ▲ N members failed` in `belowBoundary` (both inline and wrapped) WITHOUT
 *     blocking a healthy `working` coordinator, and combines cleanly with Channel A on `t5zp`.
 *  4. Host Priority 0 deadlock breaker + Uniflo live tail `system/error` fallback: breaks
 *     `foregroundTurnActiveByAgent` stuck-`working` deadlocks without triggering account auto-switch
 *     on network/provider errors, and clears immediately when recovery work or user input arrives.
 */
import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { classifyAgentErrorCategory, classifyAgentErrorKind, classifyQuotaRecoveryEligibility, type Agent } from "@herdr-pocket/protocol";
import { detectScreenInlineError, detectScreenSwarmWarning, type HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

const T5ZP_NETWORK_AND_SWARM_SCREEN = [
  "● Read apps/hostd/src/host.ts",
  "▲ There was a network issue connecting to the server, please try again.",
  "  Error ID: 9c1b2f3a-7788",
  "────────────────────────────────────────────────────────────────────────",
  ">",
  "────────────────────────────────────────────────────────────────────────",
  "● Swarm(b31-ship · 2 working) ▲ 3 members failed · alt+s board",
  "Gemini-3-Pro · 42% ctx · idle",
].join("\n");

const T5S5_PROVIDER_503_SCREEN = [
  "● Ran pnpm typecheck",
  "API Error: 503 Service Unavailable — model is currently overloaded (Bearer secret_tok_abcdef12345678)",
  "────────────────────────────────────────────────────────────────────────",
  ">",
  "────────────────────────────────────────────────────────────────────────",
  "Claude-Sonnet · 31% ctx · idle",
].join("\n");

const T5S8_SELF_RECOVERED_SCREEN = [
  "▲ There was a network issue connecting to the server, please try again. Error ID: deadbeef",
  "○ Thought for 4s",
  "● Used read_file apps/hostd/src/host.ts",
  "已定位并修复完成，所有测试已通过。",
  "────────────────────────────────────────────────────────────────────────",
  ">",
  "────────────────────────────────────────────────────────────────────────",
  "Gemini-3-Pro · 48% ctx · idle",
].join("\n");

const WORKING_COORDINATOR_WITH_SWARM_FAIL_SCREEN = [
  "● SwarmWait waiting for verifier",
  "⠋ Synthesizing release checklist (12s · esc to interrupt)",
  "────────────────────────────────────────────────────────────────────────",
  ">",
  "────────────────────────────────────────────────────────────────────────",
  "● Swarm(b31-release · 4 working) ▲ 3 members failed · alt+s board",
  "Gemini-3-Pro · 54% ctx · working",
].join("\n");

const WRAPPED_SWARM_FAIL_SCREEN = [
  "● Working on integration",
  "────────────────────────────────────────────────────────────────────────",
  ">",
  "────────────────────────────────────────────────────────────────────────",
  "● Swarm(b31-release)",
  "⚠ 2 members failed · alt+s board",
  "Gemini-3-Pro · 54% ctx · working",
].join("\n");

describe("B31-AgentErrorDetection: protocol, Channel A/B screen detectors, Host Priority 0 & Uniflo fallback", () => {
  test("protocol classifyAgentErrorKind covers all 7 kinds while keeping classifyAgentErrorCategory backwards-compatible", () => {
    assert.equal(classifyAgentErrorKind("There was a network issue connecting to the server. Error ID: 9c1b2f3a"), "network");
    assert.equal(classifyAgentErrorKind("TLS handshake timeout"), "network");
    assert.equal(classifyAgentErrorKind("fetch failed: ECONNRESET"), "network");
    assert.equal(classifyAgentErrorKind("HTTP 401 Unauthorized: token expired"), "auth");
    assert.equal(classifyAgentErrorKind("登录已过期，请重新登录"), "auth");
    assert.equal(classifyAgentErrorKind("API Error: 503 Service Unavailable"), "provider");
    assert.equal(classifyAgentErrorKind("Model is currently unavailable"), "provider");
    assert.equal(classifyAgentErrorKind("You've reached your quota limit"), "quota");
    assert.equal(classifyAgentErrorKind("HTTP 429 Too Many Requests"), "rate_limit");
    assert.equal(classifyAgentErrorKind("Insufficient credits"), "credits");
    assert.equal(classifyAgentErrorKind("unexpected failure"), "error");
    assert.equal(classifyAgentErrorKind("generic message", "network"), "network");

    // Legacy classifyAgentErrorCategory contract stays 100% intact.
    assert.equal(classifyAgentErrorCategory("You've reached your quota limit"), "quota");
    assert.equal(classifyAgentErrorCategory("HTTP 429 Too Many Requests"), "rate_limit");
    assert.equal(classifyAgentErrorCategory("There was a network issue connecting to the server"), "error");
    assert.equal(classifyAgentErrorCategory("API Error: 503 Service Unavailable"), "error");
  });

  test("Channel A + B detect real-world t5zp network error (with Error ID) AND Swarm 3 members failed simultaneously", () => {
    const err = detectScreenInlineError(T5ZP_NETWORK_AND_SWARM_SCREEN, { harness: "antigravity" });
    assert.ok(err, "t5zp network error must be detected");
    assert.equal(err.kind, "network");
    assert.equal(err.errorId, "9c1b2f3a-7788");
    assert.match(err.statusNote, /网络连接异常/);
    assert.match(err.statusNote, /9c1b2f3a-7788/);

    const warn = detectScreenSwarmWarning(T5ZP_NETWORK_AND_SWARM_SCREEN, { harness: "antigravity" });
    assert.deepEqual(warn, { failedCount: 3, warningNote: "Swarm 有 3 个子成员失败" });

    // Provider 503 redacts Bearer tokens in statusNote.
    const err503 = detectScreenInlineError(T5S5_PROVIDER_503_SCREEN, { harness: "claude-code" });
    assert.ok(err503, "t5s5 provider 503 error must be detected");
    assert.equal(err503.kind, "provider");
    assert.match(err503.statusNote, /模型服务异常/);
    assert.doesNotMatch(err503.statusNote, /secret_tok_abcdef12345678/);

    // Auth 401/403 detection.
    const authScreen = [
      "✕ Authentication failed: 401 Unauthorized — please sign in again",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "Codex · 20% ctx · idle",
    ].join("\n");
    const errAuth = detectScreenInlineError(authScreen, { harness: "codex" });
    assert.ok(errAuth, "auth 401 error must be detected");
    assert.equal(errAuth.kind, "auth");
    assert.match(errAuth.statusNote, /登录\/鉴权失效/);
  });

  test("ZERO false positives: t5s8 self-recovery, prose/code-fence/quoted mentions, subagent errors, and active working turns", () => {
    // 1. t5s8 self-healed after network error (`Thought for 4s` / `Used read_file`) -> MUST be null!
    assert.equal(detectScreenInlineError(T5S8_SELF_RECOVERED_SCREEN, { harness: "antigravity" }), null);

    // 2. Healthy working coordinator with Swarm failure footer -> Channel A null, Channel B captures 3 failed!
    assert.equal(detectScreenInlineError(WORKING_COORDINATOR_WITH_SWARM_FAIL_SCREEN, { harness: "antigravity" }), null);
    assert.deepEqual(
      detectScreenSwarmWarning(WORKING_COORDINATOR_WITH_SWARM_FAIL_SCREEN, { harness: "antigravity" }),
      { failedCount: 3, warningNote: "Swarm 有 3 个子成员失败" },
    );
    assert.deepEqual(
      detectScreenSwarmWarning(WRAPPED_SWARM_FAIL_SCREEN, { harness: "antigravity" }),
      { failedCount: 2, warningNote: "Swarm 有 2 个子成员失败" },
    );

    // 3. Discussion prose / code block / quoted string / test output mentioning network/503/401 -> MUST be null!
    const discussionCases = [
      [
        "当遇到 TLS handshake timeout 或 ECONNRESET 时建议增加指数退避重试策略。",
        "────────────────────────────────────────────────────────────────────────",
        ">",
      ].join("\n"),
      [
        "```ts",
        'throw new Error("API Error: 503 Service Unavailable");',
        "```",
        "────────────────────────────────────────────────────────────────────────",
        ">",
      ].join("\n"),
      [
        '日志里的 "There was a network issue connecting to the server" 是旧版本报错文案。',
        "────────────────────────────────────────────────────────────────────────",
        ">",
      ].join("\n"),
      [
        "✓ test passes when mock returns 503 Service Unavailable",
        "────────────────────────────────────────────────────────────────────────",
        ">",
      ].join("\n"),
      [
        "● Swarm(b31-worker)",
        "  ⎿ Error from Swarm Worker: API Error: 503 Service Unavailable",
        "────────────────────────────────────────────────────────────────────────",
        ">",
      ].join("\n"),
      [
        "▲ There was a network issue connecting to the server, please try again.",
        "❯ 继续执行下一步",
        "好的，正在继续。",
        "────────────────────────────────────────────────────────────────────────",
        ">",
      ].join("\n"),
    ];
    for (const [idx, screen] of discussionCases.entries()) {
      assert.equal(
        detectScreenInlineError(screen, { harness: "antigravity" }),
        null,
        `false-positive guard case #${idx + 1} must return null`,
      );
    }
  });

  test("Host Priority 0 breaks foregroundTurnActiveByAgent stuck-working deadlock on network error & preserves Swarm warning", async (t: TestContext) => {
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev1", name: "mac" }, log: () => {} });
    t.after(() => h.stop());
    h.sources = ["hc"];
    h.deviceId = "dev1";

    const term: HcTerminal = {
      address: "t5zp",
      state: "live",
      cwd: "/workspace/demo",
      argv: ["agy"],
      turn: 7,
      status: { app: "antigravity", state: "working", msg: "" },
      status_ms: 1_700_000_000_000,
      created_ms: 1_699_999_900_000,
      foreground: { name: "agy", pid: 4242, argv: ["agy"] },
    };
    h.hc.terminals = new Map([["t5zp", term]]);
    h.hc.snapshotWithMeta = async () => ({ text: T5ZP_NETWORK_AND_SWARM_SCREEN, lines: T5ZP_NETWORK_AND_SWARM_SCREEN.split("\n") } as any);

    // Seed active foregroundTurnActiveByAgent deadlock (missing turn_end after network crash).
    (h as any).publishNow();
    const initial = h.collect();
    assert.equal(initial.length, 1);
    const agentKey = initial[0]!.key;
    assert.equal(initial[0]!.status, "working");
    (h as any).foregroundTurnActiveByAgent.set(agentKey, { sessionKey: "agy:s-t5zp", openToolCallIds: new Set(["c1"]) });

    // Run screen scan: Channel A breaks working deadlock; Channel B records Swarm 3 failed!
    await (h as any).refreshScreenQueues();
    assert.equal((h as any).foregroundTurnActiveByAgent.has(agentKey), false, "Priority 0 must clear foregroundTurnActiveByAgent");

    const after = h.collect();
    const a = after.find((x) => x.key === agentKey)!;
    assert.equal(a.status, "blocked");
    assert.equal(a.errored, true);
    assert.equal(a.errorKind, "network");
    assert.match(a.statusNote ?? "", /网络连接异常/);
    assert.match(a.statusNote ?? "", /9c1b2f3a-7788/);
    assert.equal(a.subagentsFailed, 3);
    assert.equal(a.warningNote, "Swarm 有 3 个子成员失败");

    // P1 #1 guard: network/auth/provider inline errors MUST NEVER satisfy `hasInlineQuotaError`
    // or trigger `quota_stuck_only` account switch recovery!
    const recoveryDeps = (h as any).getQuotaRecovery().deps;
    assert.equal(recoveryDeps.hasInlineQuotaError(agentKey), false, "network inline error must NOT be treated as quota error");
    assert.equal(
      classifyQuotaRecoveryEligibility({
        agent: a,
        provider: "google",
        scope: "quota_stuck_only",
        hasInlineQuotaError: recoveryDeps.hasInlineQuotaError(agentKey),
        hasActiveSwarmOrSubagents: false,
      }).eligible,
      false,
      "network error must never be eligible for quota_stuck_only account switch",
    );

    // Verify a genuine quota error screen DOES satisfy hasInlineQuotaError.
    h.hc.snapshotWithMeta = async () => ({
      text: [
        "▲ You've reached your Google AI Ultra quota limit. Resets Dec 31 at 6:00 PM.",
        "────────────────────────────────────────────────────────────────────────",
        ">",
        "────────────────────────────────────────────────────────────────────────",
        "Gemini-3-Pro · 42% ctx · idle",
      ].join("\n"),
      lines: [],
    } as any);
    (h as any).publishNow();
    await (h as any).refreshScreenQueues();
    assert.equal(recoveryDeps.hasInlineQuotaError(agentKey), true, "genuine quota error must still report hasInlineQuotaError=true");

    // Now switch screen to a healthy working coordinator with Swarm 3 members failed:
    // Channel A clears (status returns to working), while Channel B stays non-blocking!
    h.hc.snapshotWithMeta = async () => ({
      text: WORKING_COORDINATOR_WITH_SWARM_FAIL_SCREEN,
      lines: WORKING_COORDINATOR_WITH_SWARM_FAIL_SCREEN.split("\n"),
    } as any);
    (h as any).publishNow();
    await (h as any).refreshScreenQueues();
    const working = h.collect().find((x) => x.key === agentKey)!;
    assert.equal(working.status, "working");
    assert.equal(working.errored, undefined);
    assert.equal(working.subagentsFailed, 3);
    assert.equal(working.warningNote, "Swarm 有 3 个子成员失败");
  });

  test("Uniflo status_reason counts failed subagents AND live system/error event breaks working deadlock until recovery", async (t: TestContext) => {
    const adapter = new UnifloAdapter("http://127.0.0.1:1", "tok");
    t.after(() => adapter.stop());
    const rootKey = "antigravity:root-b31";
    adapter.sessions = [
      { key: rootKey, harness: "antigravity", cwd: "/workspace/demo", updated_at: 2_000, status: "work", pid: 7777 },
    ];
    (adapter as any).recordChildSession({
      key: "antigravity:sub-ok",
      parent: rootKey,
      harness: "antigravity",
      updated_at: 2_001,
      status: "idle",
      status_reason: "completed",
    });
    (adapter as any).recordChildSession({
      key: "antigravity:sub-fail-1",
      parent: rootKey,
      harness: "antigravity",
      updated_at: 2_002,
      status: "idle",
      status_reason: "network_error",
    });
    (adapter as any).recordChildSession({
      key: "antigravity:sub-fail-2",
      parent: rootKey,
      harness: "antigravity",
      updated_at: 2_003,
      status: "idle",
      status_reason: "failed: provider 503",
    });
    // childCounts tuple contract `[total, working]` stays untouched!
    assert.deepEqual(adapter.childCounts.get(rootKey), [3, 0]);

    // P2 #4: idle -> idle child update whose status_reason flips to failure must trigger onChange() immediately!
    let liveOnChangeCalls = 0;
    (adapter as any).onChange = () => { liveOnChangeCalls += 1; };
    (adapter as any).applyLiveSession({
      key: "antigravity:sub-ok",
      parent: rootKey,
      harness: "antigravity",
      updated_at: 2_010,
      status: "idle",
      status_reason: "provider_error",
    });
    assert.ok(liveOnChangeCalls >= 1, "idle->idle subagent status_reason failure transition must emit onChange()");
    const [enrichedAfterFail] = adapter.enrich([
      {
        key: "hc:t9", deviceId: "dev1", source: "hc", localId: "t9", harness: "antigravity",
        cwd: "/workspace/demo", programPid: 7777, status: "working", isShell: false, updatedAt: 1_000,
      },
    ], new Map([["hc:t9", 7777]]));
    assert.equal(enrichedAfterFail!.subagentsFailed, 3);
    // Restore sub-ok to completed before verifying baseline 2 failed count below.
    (adapter as any).recordChildSession({
      key: "antigravity:sub-ok", parent: rootKey, harness: "antigravity",
      updated_at: 2_011, status: "idle", status_reason: "completed",
    });

    const baseAgent: Agent = {
      key: "hc:t9",
      deviceId: "dev1",
      source: "hc",
      localId: "t9",
      harness: "antigravity",
      cwd: "/workspace/demo",
      programPid: 7777,
      status: "working",
      isShell: false,
      updatedAt: 1_000,
    };
    const [enriched] = adapter.enrich([baseAgent], new Map([["hc:t9", 7777]]));
    assert.equal(enriched!.subagents, 3);
    assert.equal(enriched!.subagentsWorking, 0);
    assert.equal(enriched!.subagentsFailed, 2);
    assert.equal(enriched!.warningNote, "有 2 个子任务失败");

    // Live Uniflo `kind: "system", subtype: "error"` breaks working deadlock & schedules rescan,
    // then clears immediately on subsequent `turn_start` / `assistant_message`.
    const h = new Host({ config: { server: "http://127.0.0.1:9", token: "t", deviceId: "dev1", name: "mac" }, log: () => {} });
    t.after(() => h.stop());
    h.sources = ["hc"];
    h.deviceId = "dev1";
    const term: HcTerminal = {
      address: "t9",
      state: "live",
      cwd: "/workspace/demo",
      argv: ["agy"],
      turn: 3,
      status: { app: "antigravity", state: "working", msg: "" },
      status_ms: 1_700_000_000_000,
      created_ms: 1_699_999_900_000,
      foreground: { name: "agy", pid: 7777, argv: ["agy"] },
    };
    h.hc.terminals = new Map([["t9", term]]);
    h.uniflo.sessions = [
      { key: rootKey, harness: "antigravity", cwd: "/workspace/demo", updated_at: 2_000, status: "work", pid: 7777 },
    ];
    let rescans = 0;
    (h as any).scheduleInteractionRescan = () => { rescans += 1; };
    (h as any).agents = h.collect();
    const k = (h as any).agents[0]!.key;
    (h as any).foregroundTurnActiveByAgent.set(k, { sessionKey: rootKey, openToolCallIds: new Set() });

    (h as any).observeLiveSessionEvent(rootKey, {
      id: "ev-err-1",
      session: rootKey,
      ts: Date.now(),
      kind: "system",
      subtype: "error",
      text: "There was a network issue connecting to the server (Error ID: aa11bb22)",
    });
    assert.equal((h as any).foregroundTurnActiveByAgent.has(k), false);
    assert.ok(rescans >= 1, "Uniflo system/error must schedule quick interaction rescan");
    const erroredAgent = h.collect().find((x) => x.key === k)!;
    assert.equal(erroredAgent.status, "blocked");
    assert.equal(erroredAgent.errored, true);
    assert.equal(erroredAgent.errorKind, "network");
    assert.match(erroredAgent.statusNote ?? "", /网络连接异常/);

    // Subsequent recovery work clears the Uniflo tail error immediately.
    (h as any).observeLiveSessionEvent(rootKey, {
      id: "ev-work-2",
      session: rootKey,
      ts: Date.now() + 10,
      kind: "turn_start",
    });
    const recoveredAgent = h.collect().find((x) => x.key === k)!;
    assert.equal(recoveredAgent.status, "working");
    assert.equal(recoveredAgent.errored, undefined);
  });
});
