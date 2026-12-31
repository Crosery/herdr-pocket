import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_RESUME_BASE_DELAY_MS,
  AUTO_RESUME_MAX_DELAY_MS,
  AUTO_RESUME_MAX_RETRIES,
  AUTO_RESUME_PROMPT,
  computeAutoResumeDelayMs,
  detectAutoResumeCandidate,
  hostCapabilities,
  isNonErrorSystemEvent,
  isPermanentAgentErrorKind,
  isRecoverableTransientErrorText,
  isSwarmWaitToolName,
  isTurnEndedInPermanentError,
  isTurnParkedInSwarmWait,
  type ConvEvent,
  type EventBody,
} from "../src/index.ts";

const ev = (partial: EventBody & { id: string; session?: string; ts?: number }): ConvEvent => ({
  session: "sess-1",
  ts: 1_700_000_000_000,
  ...partial,
});

describe("b32 shared auto-resume classifier (zero bare-number or swarm_wait false positives)", () => {
  test("rejects bare status numbers (#500/#502/#503/#504, 500ms, 504 tokens, swarm board notices)", () => {
    const nonTransient = [
      "[swarm] new board message #500",
      "[swarm] new board message #502",
      "[swarm] new board message #503",
      "[swarm] new board message #504",
      "Waiting for any message posted after #504",
      "Waiting for a message that calls on you",
      "Completed in 500ms",
      "Processed 504 tokens in 502ms",
      "Updated PR #503 and issue #500",
      "429",
      "500",
      "502",
      "503",
      "504",
      "529",
      "error #504 fixed",
      "status 500ms latency",
      "code 504 tokens",
    ];
    for (const sample of nonTransient) {
      assert.equal(isRecoverableTransientErrorText(sample), false, `must NOT match transient: ${sample}`);
    }
  });

  test("matches contextual HTTP status codes and genuine transient network/stream/overload errors", () => {
    const transient = [
      "HTTP 503",
      "HTTP 503 Service Unavailable",
      "HTTP/1.1 502 Bad Gateway",
      "status 502",
      "statusCode: 504",
      '{"status": 503, "message": "upstream overloaded"}',
      "503 Service Unavailable",
      "429 Too Many Requests",
      "HTTP 429 Too Many Requests: rate_limit_exceeded",
      "error 500",
      "API error (529): overloaded",
      "502 Bad Gateway from upstream",
      "504 Gateway Timeout",
      "stream disconnected",
      "stream disconnected unexpectedly",
      "ECONNRESET",
      "fetch failed: ECONNRESET socket hang up",
      "connection reset by peer",
      "请求超时，网络波动导致连接中断",
      "服务繁忙，请稍后重试",
    ];
    for (const sample of transient) {
      assert.equal(isRecoverableTransientErrorText(sample), true, `must match transient: ${sample}`);
    }
  });

  test("permanent auth/billing/quota/cancel errors always beat transient patterns", () => {
    const permanent = [
      "401 Unauthorized: invalid_api_key",
      "403 Forbidden: permission_denied",
      "HTTP 401 unauthorized even with HTTP 503 / ECONNRESET",
      "quota_exhausted",
      "insufficient_quota: billing limit reached",
      "额度耗尽，请切换账号",
      "余额不足，请充值",
      "无效 key，请检查配置",
      "context_length_exceeded for model",
      "Request cancelled by user",
      "用户已取消当前请求",
    ];
    for (const sample of permanent) {
      assert.equal(isRecoverableTransientErrorText(sample), false, `permanent must return false: ${sample}`);
    }
    assert.equal(isPermanentAgentErrorKind("quota"), true);
    assert.equal(isPermanentAgentErrorKind("credits"), true);
    assert.equal(isPermanentAgentErrorKind("auth"), true);
    assert.equal(isPermanentAgentErrorKind("rate_limit"), false);
    assert.equal(isPermanentAgentErrorKind("network"), false);
    assert.equal(isPermanentAgentErrorKind("provider"), false);
  });

  test("skips non-error system subtypes and swarm/board wake notifications", () => {
    const ignoredSubtypes = ["peer", "compact", "model_switch", "command_output", "swarm", "board"];
    for (const subtype of ignoredSubtypes) {
      const event = ev({ id: `sys-${subtype}`, kind: "system", subtype, text: "HTTP 503 mentioned in log" });
      assert.equal(isNonErrorSystemEvent(event), true, `subtype=${subtype} must be ignored`);
      const events: ConvEvent[] = [
        ev({ id: "u1", kind: "user_message", text: "check status" }),
        event,
      ];
      assert.equal(detectAutoResumeCandidate(events, null), null, `subtype=${subtype} must return null`);
    }

    const boardNotices: ConvEvent[] = [
      ev({ id: "u1", kind: "user_message", text: "wait for swarm" }),
      ev({ id: "s1", kind: "system", text: "[swarm] new board message #504" }),
      ev({ id: "s2", kind: "system", text: "[board] summary #502 with HTTP 503 discussion" }),
      ev({ id: "s3", kind: "system", text: "Waiting for any message posted after #503" }),
      ev({ id: "s4", kind: "system", text: "Waiting for a message that calls on you" }),
    ];
    assert.equal(detectAutoResumeCandidate(boardNotices, null), null);
  });

  test("suppresses auto-resume when turn is intentionally parked in swarm_wait", () => {
    assert.equal(isSwarmWaitToolName("swarm_wait"), true);
    assert.equal(isSwarmWaitToolName("default_api:swarm_wait"), true);
    assert.equal(isSwarmWaitToolName("SwarmWait"), true);
    assert.equal(isSwarmWaitToolName("swarm"), false);

    // Case 1: parked directly on swarm_wait tool_call followed by board notification #504
    const parkedCall: ConvEvent[] = [
      ev({ id: "u1", kind: "user_message", text: "wait on board" }),
      ev({ id: "e-old", kind: "system", subtype: "error", text: "HTTP 503 Service Unavailable" }),
      ev({ id: "tc1", kind: "tool_call", call_id: "c1", name: "default_api:swarm_wait", input: {} }),
      ev({ id: "s1", kind: "system", text: "[swarm] new board message #504" }),
    ];
    assert.equal(isTurnParkedInSwarmWait(parkedCall), true);
    assert.equal(detectAutoResumeCandidate(parkedCall, null), null);

    // Case 2: swarm_wait tool_result without explicit name field
    const parkedResult: ConvEvent[] = [
      ev({ id: "u1", kind: "user_message", text: "wait on board" }),
      ev({ id: "tc1", kind: "tool_call", call_id: "c2", name: "swarm_wait", input: {} }),
      ev({ id: "tr1", kind: "tool_result", call_id: "c2", output: "Waiting for any message posted after #502", is_error: false }),
      ev({ id: "te1", kind: "turn_end", reason: "end_turn" }),
    ];
    assert.equal(isTurnParkedInSwarmWait(parkedResult), true);
    assert.equal(detectAutoResumeCandidate(parkedResult, null), null);

    // Case 3: agent woke from swarm_wait and subsequently hit a real HTTP 503 -> MUST recover!
    const failedAfterWake: ConvEvent[] = [
      ...parkedResult,
      ev({ id: "e2", kind: "system", subtype: "error", text: "HTTP 503 Service Unavailable" }),
    ];
    assert.equal(isTurnParkedInSwarmWait(failedAfterWake), false);
    const cand = detectAutoResumeCandidate(failedAfterWake, null);
    assert.equal(cand?.errorId, "e2");
  });

  test("permanent tail error blocks fallback to an earlier transient error in the same turn", () => {
    const events: ConvEvent[] = [
      ev({ id: "u1", kind: "user_message", text: "run task" }),
      ev({ id: "e1", kind: "system", subtype: "error", text: "HTTP 503 Service Unavailable" }),
      ev({ id: "e2", kind: "system", subtype: "error", text: "quota_exhausted: 额度耗尽" }),
    ];
    assert.equal(isTurnEndedInPermanentError(events), true);
    assert.equal(detectAutoResumeCandidate(events, null), null);
  });

  test("exponential backoff schedule and capabilities advertisement remain backwards-compatible", () => {
    assert.equal(AUTO_RESUME_PROMPT, "刚才遇到了临时错误中断，请接着之前的进度继续执行。");
    assert.equal(AUTO_RESUME_MAX_RETRIES, 3);
    assert.equal(computeAutoResumeDelayMs(0), AUTO_RESUME_BASE_DELAY_MS);
    assert.equal(computeAutoResumeDelayMs(1), 8_000);
    assert.equal(computeAutoResumeDelayMs(2), 16_000);
    assert.equal(computeAutoResumeDelayMs(5), AUTO_RESUME_MAX_DELAY_MS);

    assert.deepEqual(
      hostCapabilities({ guardedIdleClose: true, workspaceImport: true }),
      { guardedIdleClose: true, workspaceImport: true },
    );
    assert.deepEqual(
      hostCapabilities({ guardedIdleClose: true, workspaceImport: true, transientAutoResume: true }),
      { guardedIdleClose: true, workspaceImport: true, transientAutoResume: true },
    );
  });
});
