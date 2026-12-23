import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Agent, AssistantItem, Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import {
  ActionConflictError,
  computeActionPayloadHash,
  runAssistantActionExecution,
  sanitizeActionDraft,
  stripHiddenUnicode,
} from "../src/assistant/actionGuard.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  DELTA_SQLITE_BUSY_MAX_RETRIES,
  DELTA_STREAM_MAX_BYTES,
  createDeltaBuffer,
  runSqliteWriteWithBusyRetry,
} from "../src/assistant/deltaBuffer.ts";
import {
  classifyAssistantError,
  formatAssistantErrorByCode,
  formatUserFacingAssistantError,
} from "../src/assistant/errorCopy.ts";
import {
  buildQuietGoalProgressEvent,
  isQuietNoUpdateReply,
  resolveQuietTurnDisposition,
} from "../src/assistant/quietRuns.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const CONCURRENT_DECIDE_CALLERS = 50;
const STREAM_BURST_CHUNKS = 40;
const TEST_THROTTLE_MS = 40;
const TEST_PERSIST_MS = 120;

describe("Track 2 P0: DeltaBuffer, Quiet Runs, ErrorCopy & ActionGuard Stress Suite", () => {
  test("DeltaBuffer: 24-char holdback blocks NO_REPLY/quiet_no_update/tool JSON flash, throttles deltas, flushes at 8KiB & boundaries, retries SQLITE_BUSY", async () => {
    // 1. Suppressed prefixes must emit ZERO delta or snapshot frames before terminal disambiguation
    for (const suppressedChunks of [
      ["N", "O", "_", "REPLY"],
      ["qui", "et_no", "_update"],
      ["{", '"tool_', 'calls":', '[{"name":"read_agent"}]}'],
    ]) {
      let deltas = 0;
      let snaps = 0;
      const buf = createDeltaBuffer({
        itemId: "draft_suppressed",
        streamThrottleMs: TEST_THROTTLE_MS,
        persistIntervalMs: TEST_PERSIST_MS,
        onDelta: () => {
          deltas += 1;
        },
        onSnapshot: () => {
          snaps += 1;
        },
      });
      for (const ch of suppressedChunks) {
        buf.pushText(ch);
      }
      assert.equal(deltas, 0, `suppressed chunks ${suppressedChunks.join("")} must emit 0 delta frames`);
      assert.equal(snaps, 0, `suppressed chunks ${suppressedChunks.join("")} must emit 0 snapshot frames`);
      buf.dispose();
    }

    // 2. Real text: immediate first visible frame + 40-chunk burst coalescing + 8KiB immediate flush + boundary sync flush + batched persist
    const emittedDeltas: Array<{ seq: number; textDelta?: string }> = [];
    const emittedSnapshots: Array<{ reason: string; text: string; streaming: boolean }> = [];
    const persistCalls: Array<{ reason: string; textLen: number }> = [];
    let busyFailuresLeft = 2;

    const buf = createDeltaBuffer({
      itemId: "draft_stream_1",
      streamThrottleMs: TEST_THROTTLE_MS,
      streamMaxBytes: DELTA_STREAM_MAX_BYTES,
      persistIntervalMs: TEST_PERSIST_MS,
      onDelta: (d) => emittedDeltas.push({ seq: d.seq, textDelta: d.textDelta }),
      onSnapshot: (snap, reason) => emittedSnapshots.push({ reason, text: snap.text, streaming: snap.streaming }),
      onPersist: (snap, reason) => {
        if (busyFailuresLeft > 0) {
          busyFailuresLeft -= 1;
          throw new Error("SQLITE_BUSY: database is locked");
        }
        persistCalls.push({ reason, textLen: snap.text.length });
      },
    });

    buf.pushText("好");
    assert.equal(emittedSnapshots.length, 1, "first visible token must synchronously flush snapshot");
    assert.equal(emittedSnapshots[0]!.reason, "first_visible");
    assert.equal(emittedDeltas.length, 1);

    for (let i = 0; i < STREAM_BURST_CHUNKS; i += 1) {
      buf.pushText(`段${i}`);
    }
    // Coalesced inside the throttle window (strictly fewer frames than chunks pushed)
    assert.ok(emittedDeltas.length < STREAM_BURST_CHUNKS / 2, "burst chunks must coalesce inside throttle window");

    // Pushing >= 8 KiB forces immediate size flush without waiting for timer
    const bigBlock = "字".repeat(Math.ceil(DELTA_STREAM_MAX_BYTES / 3) + 16);
    const deltasBeforeBig = emittedDeltas.length;
    buf.pushText(bigBlock);
    assert.ok(emittedDeltas.length > deltasBeforeBig, "8 KiB threshold must trigger immediate size flush");

    // Tool boundary flushes snapshot + SQLite persist synchronously (recovering through 2 transient SQLITE_BUSY throws)
    buf.flush("tool_boundary");
    assert.equal(busyFailuresLeft, 0, "transient SQLITE_BUSY errors must retry cleanly");
    assert.ok(persistCalls.some((p) => p.reason === "tool_boundary"));
    assert.ok(emittedSnapshots.some((s) => s.reason === "tool_boundary"));

    // Wait for batched persist timer after another chunk, then terminal flush
    buf.pushText("结尾。");
    await sleep(TEST_PERSIST_MS + 30);
    assert.ok(persistCalls.length >= 2, "batched SQLite persist timer must fire during long stream");

    buf.flush("terminal");
    const lastSnap = emittedSnapshots[emittedSnapshots.length - 1]!;
    assert.equal(lastSnap.reason, "terminal");
    assert.equal(lastSnap.streaming, false);
    assert.ok(lastSnap.text.endsWith("结尾。"));

    // Direct runSqliteWriteWithBusyRetry bounded retry check
    let attemptsSeen = 0;
    assert.throws(
      () =>
        runSqliteWriteWithBusyRetry(() => {
          attemptsSeen += 1;
          throw new Error("SQLITE_LOCKED: database table is locked");
        }),
      /SQLITE_LOCKED/,
    );
    assert.equal(attemptsSeen, DELTA_SQLITE_BUSY_MAX_RETRIES + 1);
  });

  test("quietRuns & /goal non-spam: NO_REPLY/quiet_no_update exits silently and 4-round background /goal emits structured events instead of chat bubbles", async () => {
    assert.equal(isQuietNoUpdateReply("NO_REPLY"), true);
    assert.equal(isQuietNoUpdateReply("  quiet_no_update  "), true);
    assert.equal(isQuietNoUpdateReply("构建已经完成"), false);
    assert.equal(resolveQuietTurnDisposition("NO_REPLY", { occasion: "text" }).quiet, true);
    assert.equal(resolveQuietTurnDisposition("quiet_no_update", { occasion: "scheduled_task" }).quiet, true);

    const progressEv = buildQuietGoalProgressEvent({
      goalId: "goal_demo",
      traceId: "tr_demo",
      round: 4,
      maxRounds: 24,
      phase: "active",
      lastStep: "检查构建产物",
      handoffPending: false,
    });
    assert.equal(progressEv.kind, "goal.progress");
    assert.equal(progressEv.data.round, 4);

    const dir = mkdtempSync(join(tmpdir(), "hp-quiet-goal-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    const events: Array<{ kind: string; msg: string; data?: Record<string, unknown> }> = [];
    let asst: Assistant | undefined;

    try {
      let callCount = 0;
      asst = new Assistant({
        store,
        workspace,
        promptEpoch: 0,
        reminderTickMs: 600_000,
        host: {
          devices: () => [],
          agents: () => [],
          call: async <M extends RpcMethod>(): Promise<RpcResult<M>> => ({ ok: true } as unknown as RpcResult<M>),
          toViewers: () => {},
          log: () => {},
          event: (ev) => events.push({ kind: ev.kind, msg: ev.msg, data: ev.data }),
        },
        llm: async () => {
          callCount += 1;
          if (callCount === 1) {
            return { content: [{ type: "text", text: "quiet_no_update" }], stopReason: "end_turn", model: "mock" };
          }
          // Background /goal runs 5 distinct tool rounds (no oscillation) so round 4 triggers structured goal.progress
          const goalSteps: Array<{ name: string; input: Record<string, unknown> }> = [
            { name: "list_devices", input: {} },
            { name: "list_agents", input: { status: "all" } },
            { name: "list_reminders", input: {} },
            { name: "alerts", input: {} },
            { name: "list_calendar_tasks", input: {} },
          ];
          const step = goalSteps[callCount - 2];
          if (step) {
            return {
              content: [{ type: "tool_use", id: `tc_${callCount}`, name: step.name, input: step.input }],
              stopReason: "tool_use",
              model: "mock",
            };
          }
          return {
            content: [{ type: "text", text: "后台巡检已全部完成，无异常。" }],
            stopReason: "end_turn",
            model: "mock",
          };
        },
      });

      // 1. Quiet turn produces zero visible assistant bubble with "quiet_no_update"
      asst.say("有变化再叫我", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      const assistantAfterQuiet = asst.state().items.filter((i) => i.role === "assistant");
      assert.equal(assistantAfterQuiet.length, 0, "quiet_no_update must not emit a chat bubble");

      // 2. Background /goal runs 5 rounds -> emits structured goal.progress events and ZERO intermediate heartbeat bubbles in main chat
      asst.say("后台帮我巡检在线设备直到确认正常", { id: "v1", name: "Phone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      const deadline = Date.now() + 5_000;
      while (
        Date.now() < deadline &&
        !events.some((e) => e.kind === "goal.lifecycle" && /background goal (?:completed|resting|blocked|failed)/.test(e.msg))
      ) {
        await sleep(25);
      }

      const progressEvents = events.filter((e) => e.kind === "goal.progress");
      assert.ok(progressEvents.length >= 1, "background /goal must emit structured goal.progress telemetry events");

      const chatTexts = asst.state().items.filter((i) => i.role === "assistant").map((i) => i.text);
      const heartbeatSpam = chatTexts.filter((t) => /后台长程任务进展（第 \d+ 轮）/.test(t));
      assert.equal(heartbeatSpam.length, 0, "background /goal must NEVER spam main chat with 4-turn heartbeat bubbles");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("errorCopy: classifies common failures into human Chinese copy and redacts secrets/tokens", () => {
    assert.equal(classifyAssistantError(new Error("HTTP 401 unauthorized invalid_api_key")), "api_auth_error");
    assert.equal(classifyAssistantError(new Error("ACP session auth_required")), "auth_required");
    assert.equal(classifyAssistantError(new Error("HTTP 429 rate_limit exceeded")), "quota_or_rate_limit");
    assert.equal(classifyAssistantError(new Error("maximum context length exceeded")), "context_overflow");
    assert.equal(classifyAssistantError(new Error("ETIMEDOUT waiting for upstream")), "timeout");
    assert.equal(classifyAssistantError(new Error("ECONNREFUSED 127.0.0.1")), "network_unreachable");
    assert.equal(classifyAssistantError(new Error("ACP session permission_required")), "permission_required");

    const noModel = formatAssistantErrorByCode("no_model_configured", { surface: "app" });
    assert.ok(noModel.includes("设置"));

    const secretToken = "sk-live-secret-placeholder-1234567890abcdef";
    const formatted = formatUserFacingAssistantError(new Error(`Authorization: Bearer ${secretToken} failed with HTTP 401`));
    assert.ok(!formatted.includes(secretToken), "error copy must never leak raw bearer/API token");
    assert.ok(!formatted.includes("Bearer"), "error copy must not echo raw Authorization header");
    assert.ok(formatted.includes("API Key") || formatted.includes("鉴权") || formatted.includes("设置"));
  });

  test("ActionGuard: stripHiddenUnicode preserves ZWJ, 50-concurrent decide executes strictly once, 409 mismatch, crash recovery & editAction", async () => {
    // 1. Hidden Unicode stripping (strips ZWSP/ZWNJ/bidi/BOM/Unicode tags, preserves ZWJ)
    const zwjSequence = "a\u200Db";
    const poisoned = `\uFEFF\u202Eecho\u200B \u200C${zwjSequence}\u{E0041}\u{E0042}`;
    const cleaned = stripHiddenUnicode(poisoned);
    assert.equal(cleaned, `echo ${zwjSequence}`);
    assert.ok(cleaned.includes("\u200D"), "legitimate ZWJ (U+200D) must be preserved");

    const sanitized = sanitizeActionDraft({
      kind: "send",
      agent: "dev-1:a1",
      text: "run\u200B \u202Etest\u200Dnow",
      summary: "发给后端\uFEFF",
    });
    assert.equal(sanitized.text, "run test\u200Dnow");
    assert.equal(sanitized.summary, "发给后端");

    // Canonical SHA-256 payloadHash invariance across key insertion order
    const h1 = computeActionPayloadHash({ kind: "send", agent: "dev-1:a1", text: "deploy", summary: "s" });
    const h2 = computeActionPayloadHash({ summary: "s", text: "deploy", agent: "dev-1:a1", kind: "send" });
    const h3 = computeActionPayloadHash({ kind: "send", agent: "dev-1:a1", text: "deploy-v2", summary: "s" });
    assert.equal(h1, h2);
    assert.notEqual(h1, h3);

    // 2. 50-concurrent confirm stress test -> strictly 1 remote RPC execution
    const dir = mkdtempSync(join(tmpdir(), "hp-action-guard-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    let clock = 1_800_000_000_000;
    const device: Device = { id: "dev-1", name: "DemoMac", kind: "host", online: true, createdAt: 1, lastSeenAt: clock };
    const agent: Agent = {
      key: "dev-1:a1",
      deviceId: "dev-1",
      source: "herdr",
      localId: "a1",
      title: "后端",
      harness: "claude",
      status: "idle",
      isShell: false,
      cwd: "/workspace/demo",
      updatedAt: clock,
    };

    let sendRpcCount = 0;
    let asst: Assistant | undefined;

    try {
      asst = new Assistant({
        store,
        workspace,
        now: () => clock,
        promptEpoch: 0,
        reminderTickMs: 600_000,
        host: {
          devices: () => [device],
          agents: () => [agent],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(_dev: string, method: M, _params: RpcParams<M>): Promise<RpcResult<M>> => {
            if (method === "terminal.send") {
              sendRpcCount += 1;
              await sleep(25);
              return { ok: true } as unknown as RpcResult<M>;
            }
            throw new Error(`unexpected rpc ${method}`);
          },
        },
        llm: async () => ({
          content: [{ type: "tool_use", id: "tc_send", name: "send_to_agent", input: { agent: "dev-1:a1", text: "跑一下单测" } }],
          stopReason: "tool_use",
          model: "mock",
        }),
      });
      asst.updateSettings({ confirm: "always" }, "owner");
      // Mark agent touched so send_to_agent proposes directly instead of read-before-send gate
      (asst as unknown as { touched: Map<string, number> }).touched.set("dev-1:a1", clock);

      const pendingItem = (asst as unknown as {
        propose: (draft: Omit<NonNullable<AssistantItem["action"]>, "id" | "state" | "createdAt">, state: "pending") => AssistantItem;
      }).propose(
        {
          kind: "send",
          agent: "dev-1:a1",
          agentTitle: "后端",
          text: "跑一下\u200B单测",
          summary: "发给后端：跑一下单测",
        },
        "pending",
      );
      const act = pendingItem.action!;
      assert.ok(act.payloadHash && act.payloadHash.length === 64, "pending action must carry SHA-256 payloadHash");
      assert.equal(act.text, "跑一下单测", "proposed action text must be Unicode-sanitized");

      // Mismatched payloadHash rejects with ActionConflictError (409) without executing RPC
      await assert.rejects(
        () => asst!.decide(act.id, "confirm", { payloadHash: "0".repeat(64) }),
        (err: unknown) => err instanceof ActionConflictError && err.status === 409,
      );
      assert.equal(sendRpcCount, 0);

      // Fire 50 concurrent confirm calls simultaneously -> strictly 1 RPC!
      const results = await Promise.all(
        Array.from({ length: CONCURRENT_DECIDE_CALLERS }, () =>
          asst!.decide(act.id, "confirm", { payloadHash: act.payloadHash }),
        ),
      );
      assert.equal(sendRpcCount, 1, `expected strictly 1 remote RPC under ${CONCURRENT_DECIDE_CALLERS} concurrent confirms, got ${sendRpcCount}`);
      assert.ok(results.some((r) => r.action?.state === "done"));

      // Subsequent idempotent confirm without payloadHash (legacy client) returns done without re-executing
      const legacyReplay = await asst.decide(act.id, "confirm");
      assert.equal(legacyReplay.action?.state, "done");
      assert.equal(sendRpcCount, 1);

      // 3. editAction atomically invalidates old pending action by payloadHash and issues new distinct hash
      const editableItem = (asst as unknown as {
        propose: (draft: Omit<NonNullable<AssistantItem["action"]>, "id" | "state" | "createdAt">, state: "pending") => AssistantItem;
      }).propose(
        { kind: "send", agent: "dev-1:a1", agentTitle: "后端", text: "旧内容", summary: "旧摘要" },
        "pending",
      );
      const oldAct = editableItem.action!;
      assert.throws(
        () => asst!.editAction(oldAct.id, "f".repeat(64), { kind: "send", agent: "dev-1:a1", text: "新内容", summary: "新摘要" }),
        (err: unknown) => err instanceof ActionConflictError && err.status === 409,
      );
      const reissued = asst.editAction(oldAct.id, oldAct.payloadHash!, {
        kind: "send",
        agent: "dev-1:a1",
        agentTitle: "后端",
        text: "新内容\u202E",
        summary: "新摘要",
      });
      const oldAfterEdit = asst.state().items.find((i) => i.action?.id === oldAct.id);
      assert.equal(oldAfterEdit?.action?.state, "cancelled");
      assert.equal(reissued.action?.state, "pending");
      assert.equal(reissued.action?.text, "新内容");
      assert.notEqual(reissued.action?.payloadHash, oldAct.payloadHash);

      // 4. Post-send ambiguous timeout transitions directly to outcome_unknown (never auto-retries)
      const timeoutOutcome = await runAssistantActionExecution(
        {
          id: "act_timeout_1",
          kind: "send",
          state: "running",
          createdAt: clock,
          agent: "dev-1:a1",
          text: "deploy",
          summary: "deploy",
        },
        {
          now: () => clock,
          agentByKey: () => agent,
          callHostDirect: async () => {
            throw new Error("ETIMEDOUT waiting for host ack");
          },
          askHost: async () => {
            throw new Error("ETIMEDOUT waiting for host ack");
          },
          markTouched: () => {},
          addReminder: () => {},
          hasSeenAgent: () => true,
          watchFirstResult: () => {},
          newReminderId: () => "rem_1",
        },
      );
      assert.equal(timeoutOutcome.state, "outcome_unknown");

      // 5. Startup crash recovery: running -> outcome_unknown, stale pending -> expired
      asst.close();
      asst = undefined;
      store.putAssistantItem("item_crash_running", clock + 1, {
        id: "item_crash_running",
        ts: clock + 1,
        role: "action",
        text: "中断中的写操作",
        action: {
          id: "act_crash_running",
          kind: "send",
          state: "running",
          createdAt: clock + 1,
          agent: "dev-1:a1",
          text: "halfway",
          summary: "中断中的写操作",
        },
      });
      const recoveredAsst = new Assistant({
        store,
        workspace,
        now: () => clock + 100,
        promptEpoch: 0,
        reminderTickMs: 600_000,
        host: {
          devices: () => [device],
          agents: () => [agent],
          toViewers: () => {},
          log: () => {},
          call: async () => ({ ok: true } as unknown as RpcResult<RpcMethod>),
        },
      });
      asst = recoveredAsst;
      const recoveredRunning = recoveredAsst.state().items.find((i) => i.action?.id === "act_crash_running");
      const recoveredPending = recoveredAsst.state().items.find((i) => i.action?.id === reissued.action!.id);
      assert.equal(recoveredRunning?.action?.state, "outcome_unknown", "crash-interrupted running action must recover to outcome_unknown");
      assert.equal(recoveredPending?.action?.state, "expired", "unconfirmed pending action across restart must recover to expired");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("HTTP /v1/assistant/actions/:id returns 409 Conflict on mismatched payloadHash and 200 on valid/legacy decision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-action-http-"));
    const adminToken = "test-admin-token-action-guard-0123456789";
    const relay = new Relay({ dbPath: join(dir, "relay.db"), adminToken, log: () => {} });
    try {
      const port = await relay.listen(0, "127.0.0.1");
      const baseUrl = `http://127.0.0.1:${port}`;

      const internalAsst = (relay as unknown as {
        assistant: {
          propose: (draft: Omit<NonNullable<AssistantItem["action"]>, "id" | "state" | "createdAt">, state: "pending") => AssistantItem;
        };
      }).assistant;
      const pending = internalAsst.propose(
        { kind: "send", agent: "dev-1:a1", text: "echo ok", summary: "发测试消息" },
        "pending",
      );
      const act = pending.action!;

      // Stale payloadHash -> HTTP 409 Conflict
      const conflictRes = await fetch(`${baseUrl}/v1/assistant/actions/${act.id}`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ decision: "cancel", payloadHash: "a".repeat(64) }),
      });
      assert.equal(conflictRes.status, 409);

      // Legacy cancel without payloadHash -> HTTP 200
      const okRes = await fetch(`${baseUrl}/v1/assistant/actions/${act.id}`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ decision: "cancel" }),
      });
      assert.equal(okRes.status, 200);
      const body = (await okRes.json()) as { item: AssistantItem };
      assert.equal(body.item.action?.state, "cancelled");
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
