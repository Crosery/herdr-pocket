/**
 * Permanent deterministic regression suite for Relay Assistant fixes (beta.30):
 * - B-07: Wake storm coalescing, bounded priority wake queue, and zero wakeBudget burn on suppressed bare stopped notices
 * - B-10: ACP 0-heartbeat cold-start deadline diagnostics/fallback, mimocode round-0 empty-reply single retry, & ACP adaptiveEffort
 * - B-15: Multi-host context-aware device resolution for browser_act, read_file, list_files, computer_devices
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, ConvEvent, Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Store } from "../src/store.ts";
import { EventLog } from "../src/eventlog.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { WakeQueueManager, WakeStormCoalescer, deriveWakeCauseKey } from "../src/assistant/wakeCoalescer.ts";
import {
  AcpStreamDeadlineError,
  createStreamingHeartbeatDeadline,
  resolveAcpFirstTokenTimeoutMs,
  runAcpPromptWithHeartbeat,
} from "../src/assistant/acpStreamDeadline.ts";
import { createAcpBackedLlm } from "../src/assistant/acpLlmBridge.ts";
import { classifyAcpTurnEffort } from "../src/assistant/adaptiveEffort.ts";
import { isAllHostsSelector, resolveHostDeviceWithContext } from "../src/assistant/hostDeviceResolver.ts";
import type { WakeBudgetGate } from "../src/assistant/followThrough.ts";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeHost(id: string, name: string, online = true): Device {
  return { id, name, kind: "host", platform: "macos", online, createdAt: 1_700_000_000_000, lastSeenAt: 1_700_000_000_000 };
}

function makeAgent(overrides: Partial<Agent> & { localId: string; deviceId?: string }): Agent {
  const { localId, deviceId = "h1", ...rest } = overrides;
  return {
    key: `${deviceId}/hc:${localId}`,
    deviceId,
    localId,
    source: "hc",
    harness: "codex",
    title: localId,
    status: "idle",
    statusSince: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    isShell: false,
    ...rest,
  };
}

describe("B-07: Wake storm coalescer, bounded priority queue & wakeBudget preservation", () => {
  test("WakeStormCoalescer debounces noisy ambient agents, coalesces same-cause storms, and never throttles user_delegated", () => {
    let nowMs = 1_700_000_000_000;
    const coalescer = new WakeStormCoalescer({
      now: () => nowMs,
      stormWindowMs: 15_000,
      stormThreshold: 3,
      agentDebounceBaseMs: 10_000,
      agentDebounceMaxMs: 60_000,
    });

    const quotaCause = deriveWakeCauseKey({ deviceId: "h1", errored: true, statusNote: "429 quota exhausted", kind: "stop" });
    assert.equal(quotaCause, "h1:quota");

    // 1. Per-agent backoff after suppressed/failed ambient wake
    assert.equal(
      coalescer.check({ agentKey: "h1/hc:a1", causeKey: "h1:ambient_stop", interactionToken: "t1", lastEventId: "e1", isUserDelegated: false }).allow,
      true,
    );
    coalescer.recordSuppressedOrFailed({ agentKey: "h1/hc:a1", causeKey: "h1:ambient_stop", interactionToken: "t1", lastEventId: "e1" });
    const debounced = coalescer.check({ agentKey: "h1/hc:a1", causeKey: "h1:ambient_stop", interactionToken: "t1", lastEventId: "e1", isUserDelegated: false });
    assert.equal(debounced.allow, false);
    assert.equal(debounced.reason, "agent_debounce");

    // User-delegated wakes bypass backoff immediately
    assert.equal(
      coalescer.check({ agentKey: "h1/hc:a1", causeKey: "h1:ambient_stop", interactionToken: "t1", lastEventId: "e1", isUserDelegated: true }).allow,
      true,
    );

    // Advancing lastEventId or interactionToken resets per-agent backoff immediately
    assert.equal(
      coalescer.check({ agentKey: "h1/hc:a1", causeKey: "h1:ambient_stop", interactionToken: "t1", lastEventId: "e2", isUserDelegated: false }).allow,
      true,
    );

    // 2. Cross-agent same-cause storm engages coalescing on the 3rd distinct agent within stormWindowMs
    assert.equal(coalescer.check({ agentKey: "h1/hc:q1", causeKey: quotaCause, interactionToken: "i1", isUserDelegated: false }).allow, true);
    assert.equal(coalescer.check({ agentKey: "h1/hc:q2", causeKey: quotaCause, interactionToken: "i2", isUserDelegated: false }).allow, true);
    const third = coalescer.check({ agentKey: "h1/hc:q3", causeKey: quotaCause, interactionToken: "i3", isUserDelegated: false });
    assert.equal(third.allow, false);
    assert.equal(third.reason, "same_cause_storm");
    assert.equal(third.stormCount, 3);

    // After storm window expires, new causes are allowed again
    nowMs += 16_000;
    assert.equal(coalescer.check({ agentKey: "h1/hc:q4", causeKey: quotaCause, interactionToken: "i4", isUserDelegated: false }).allow, true);
  });

  test("WakeQueueManager bounds ambient queue, deduplicates keys, prioritizes user_delegated, and cancels cleanly", async () => {
    const q = new WakeQueueManager({ concurrency: 1, maxBackgroundQueue: 2, backgroundQueueWaitMs: 5_000 });
    const lease1 = await q.acquire({ key: "agent:run", priority: "background" });
    assert.equal(lease1.status, "acquired");

    const pBg1 = q.acquire({ key: "agent:bg1", priority: "background" });
    const pBg2 = q.acquire({ key: "agent:bg2", priority: "background" });
    // Duplicate key supersedes previous waiter
    const pBg2Dup = q.acquire({ key: "agent:bg2", priority: "background" });
    assert.equal((await pBg2).status, "superseded");

    // 3rd distinct ambient waiter evicts oldest ambient waiter (bg1)
    const pBg3 = q.acquire({ key: "agent:bg3", priority: "background" });
    assert.equal((await pBg1).status, "dropped_overflow");

    // User-delegated wake jumps ahead of bg2Dup & bg3
    const pUser = q.acquire({ key: "agent:user", priority: "user_delegated" });
    const order: string[] = [];

    lease1.release();
    const userLease = await pUser;
    assert.equal(userLease.status, "acquired");
    order.push("user");

    // Cancel remaining queued ambient key directly
    assert.equal(q.cancelKey("agent:bg2"), 1);
    assert.equal((await pBg2Dup).status, "cancelled");

    userLease.release();
    const bg3Lease = await pBg3;
    assert.equal(bg3Lease.status, "acquired");
    order.push("bg3");
    bg3Lease.release();
    assert.deepEqual(order, ["user", "bg3"]);
  });

  test("suppressed bare stopped and timed-out wakes NEVER consume user-visible wakeBudget", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b30-b07-budget-"));
    const store = new Store(join(dir, "relay.db"));
    const eventLog = new EventLog(store, { journal: () => {} });
    let nowMs = 1_700_000_000_000;
    const hostDev = makeHost("h1", "MacBook");
    let currentAgents: Agent[] = [];
    const eventsByKey = new Map<string, ConvEvent[]>();
    let llmCalls = 0;

    const host: AssistantHost = {
      devices: () => [hostDev],
      agents: () => currentAgents,
      toViewers: () => {},
      log: () => {},
      event: (ev) => eventLog.record(ev),
      call: async <M extends RpcMethod>(_id: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
        if (method === "session.events") {
          const p = params as { agent?: string };
          return { events: eventsByKey.get(p.agent ?? "") ?? [] } as unknown as RpcResult<M>;
        }
        return {} as RpcResult<M>;
      },
    };

    const asst = new Assistant({
      store,
      host,
      now: () => nowMs,
      doneDelayMs: 5,
      minTurnMs: 0,
      batchSize: 99,
      wakesPerHour: 2,
      wakeTimeoutMs: 60,
      reminderTickMs: 600_000,
      llm: async (req) => {
        llmCalls += 1;
        const prompt = String(req.messages[0]?.content ?? "");
        // First two agents time out -> suppressed bare stopped notice -> must refund budget!
        if (prompt.includes("慢任务")) {
          await delay(140);
          return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "成了\n太晚了" }] };
        }
        // Third agent returns skip -> suppressed -> must refund budget!
        if (prompt.includes("跳过任务")) {
          return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "不用说" }] };
        }
        return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "成了\n核心构建已全部通过。" }] };
      },
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const runAgentStop = async (localId: string, title: string, text: string) => {
      const key = `h1/hc:${localId}`;
      eventsByKey.set(key, [
        { id: `${localId}-u`, session: `s:${localId}`, ts: nowMs, kind: "user_message", text: `跑 ${title}` },
        { id: `${localId}-a`, session: `s:${localId}`, ts: nowMs + 100, kind: "assistant_message", text },
      ]);
      currentAgents = [makeAgent({ localId, title, status: "working", sessionKey: `s:${localId}`, statusSince: nowMs })];
      asst.onAgents("h1", currentAgents);
      nowMs += 5_000;
      currentAgents = [makeAgent({ localId, title, status: "done", sessionKey: `s:${localId}`, statusSince: nowMs })];
      asst.onAgents("h1", currentAgents);
    };

    await runAgentStop("slow-1", "慢任务1", "慢任务1 输出");
    await delay(110);
    await runAgentStop("slow-2", "慢任务2", "慢任务2 输出");
    await delay(110);
    await runAgentStop("skip-3", "跳过任务3", "跳过任务3 输出");
    await delay(60);

    const budget = (asst as unknown as { wakeBudget: WakeBudgetGate }).wakeBudget;
    assert.equal(budget.snapshot().backgroundHour, 0, "suppressed bare stopped / timed-out / skip wakes must NOT consume wakeBudget");

    // Now two real substantive stops arrive -> BOTH must succeed within wakesPerHour=2!
    await runAgentStop("real-1", "构建任务A", "构建任务A 成功");
    await delay(60);
    await runAgentStop("real-2", "构建任务B", "构建任务B 成功");
    await delay(60);

    assert.equal(budget.snapshot().backgroundHour, 2, "only real user-visible wakes should consume wakeBudget");
    assert.equal(llmCalls, 5);
    const wakeLogs = eventLog.query({ kind: "wake", limit: 30 });
    assert.ok(wakeLogs.some((e) => e.msg.includes("suppressed bare stopped notice from chat timeline")));
    assert.equal(
      wakeLogs.some((e) => e.msg.includes("wake-up limit reached")),
      false,
      "real wakes must not hit wake-up limit after suppressed/timed-out noise",
    );
  });
});

describe("B-10: ACP 0-heartbeat deadline hardening, mimocode empty-reply recovery & ACP adaptiveEffort", () => {
  test("resolveAcpFirstTokenTimeoutMs grants cold-start headroom and deadline separates first-token vs mid-stream budgets", async () => {
    // Production cold-start headroom
    assert.equal(
      resolveAcpFirstTokenTimeoutMs({ idleTimeoutMs: 45_000, hardCeilingMs: 300_000, coldStart: true, lightweight: false }),
      67_500,
    );
    // Lightweight turns do not inflate first-token budget
    assert.equal(
      resolveAcpFirstTokenTimeoutMs({ idleTimeoutMs: 45_000, hardCeilingMs: 300_000, coldStart: true, lightweight: true }),
      45_000,
    );

    // Separate firstTokenTimeoutMs (120ms) vs mid-stream idleTimeoutMs (40ms)
    const reasons: string[] = [];
    const dl = createStreamingHeartbeatDeadline({
      firstTokenTimeoutMs: 120,
      idleTimeoutMs: 40,
      hardCeilingMs: 500,
      onTimeout: (r) => reasons.push(r),
    });
    await delay(70);
    assert.equal(reasons.length, 0, "0-heartbeat phase must survive past shorter mid-stream idleTimeoutMs");
    dl.beat(); // first heartbeat switches budget to 40ms idle
    await delay(70);
    assert.deepEqual(reasons, ["idle_timeout"]);
    assert.equal(dl.beatCount(), 1);
    assert.ok(dl.elapsedMs() >= 100);

    // Typed AcpStreamDeadlineError preserves phase & elapsed diagnostics on 0-heartbeat timeout
    let capturedDiag: { phase: string; elapsedMs: number; firstTokenTimeoutMs: number } | undefined;
    await assert.rejects(
      () =>
        runAcpPromptWithHeartbeat({
          hostDeviceId: "h1",
          sessionKey: "assistant:main",
          streamId: "st-1",
          params: { sessionKey: "assistant:main", prompt: "hi", harness: "mimocode" },
          idleTimeoutMs: 40,
          firstTokenTimeoutMs: 60,
          hardCeilingMs: 300,
          callAcpPrompt: () => new Promise(() => {}),
          registerStream: () => () => {},
          onStreamEvent: () => {},
          onDeadlineExpired: (_reason, _beats, diag) => {
            capturedDiag = diag;
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof AcpStreamDeadlineError);
        assert.equal(err.beats, 0);
        assert.equal(err.phase, "first_token");
        assert.equal(err.firstTokenTimeoutMs, 60);
        assert.ok(err.elapsedMs >= 45);
        return true;
      },
    );
    assert.equal(capturedDiag?.phase, "first_token");
  });

  test("mimocode round-0 empty reply (literal or stripped markup) executes single fresh-session retry and recovers cleanly", async () => {
    const hostDev = makeHost("h1", "MacBook");
    const calls: Array<{ harness: string; forceNewSession?: boolean; clearCooldown?: boolean }> = [];

    // Case A: mimocode returns empty on attempt 0 -> retries once with forceNewSession=true -> recovers!
    const llmRetryOk = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "mimocode", model: "mimo-v2.6", fallbackToModel: false }),
      resolveHostDevice: () => hostDev,
      callAcpPrompt: async (_devId, params) => {
        calls.push({ harness: params.harness, forceNewSession: params.forceNewSession, clearCooldown: params.clearCooldown });
        if (calls.length === 1) {
          return { ok: true, text: "", usedHarness: "mimocode", usedModel: "mimo-v2.6" };
        }
        return { ok: true, text: "重试后正常回复了。", usedHarness: "mimocode", usedModel: "mimo-v2.6" };
      },
    });
    const outA = await llmRetryOk({ system: "sys", messages: [{ role: "user", content: "你好" }], tools: [] });
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.forceNewSession, true);
    assert.equal(calls[1]!.clearCooldown, true);
    assert.equal(outA.content[0]?.type === "text" ? outA.content[0].text : "", "重试后正常回复了。");

    // Case B: mimocode emits only malformed stripped tool markup on attempt 0 -> retries and falls back cleanly
    let attemptB = 0;
    let fallbackB = 0;
    const llmStrippedFallback = createAcpBackedLlm({
      sessionKey: "assistant:main",
      timeoutMs: 5_000,
      getAcpConfig: () => ({ harness: "mimocode", fallbackToModel: true }),
      resolveHostDevice: () => hostDev,
      callAcpPrompt: async () => {
        attemptB += 1;
        return { ok: true, text: "<tool_call>{\"name\":\"unknown_tool\"}</tool_call>", usedHarness: "mimocode" };
      },
      fallbackLlm: async () => {
        fallbackB += 1;
        return { model: "cloud-safe", stopReason: "end_turn", content: [{ type: "text", text: "已由备用模型无缝接管。" }] };
      },
    });
    const outB = await llmStrippedFallback({ system: "sys", messages: [{ role: "user", content: "你好" }], tools: [] });
    assert.equal(attemptB, 2, "must attempt initial + 1 fresh retry before HTTP fallback");
    assert.equal(fallbackB, 1);
    assert.equal(outB.content[0]?.type === "text" ? outB.content[0].text : "", "已由备用模型无缝接管。");
  });

  test("classifyAcpTurnEffort downgrades greetings, confirmations, woken turns -> low and simple Q&A -> medium, failing closed on dev/pending", () => {
    for (const q of ["你好", "在吗", "好的", "收到", "可以", "ok", "thanks"]) {
      const dXhigh = classifyAcpTurnEffort({ occasion: "text", userQuery: q, round: 0, configuredEffort: "xhigh" });
      assert.equal(dXhigh.converged, true, `ACP xhigh should downgrade "${q}"`);
      assert.equal(dXhigh.reasoningEffortOverride, "low");

      const dHigh = classifyAcpTurnEffort({ occasion: "text", userQuery: q, round: 0, configuredEffort: "high" });
      assert.equal(dHigh.converged, true, `ACP high should downgrade "${q}"`);
      assert.equal(dHigh.reasoningEffortOverride, "low");

      // Foreground "auto"/unset preserves configured auto (10D-3b contract)
      const dAuto = classifyAcpTurnEffort({ occasion: "text", userQuery: q, round: 0, configuredEffort: "auto" });
      assert.equal(dAuto.isLightweight, true);
      assert.equal(dAuto.converged, false);
    }

    for (const qa of ["什么是光合作用？", "量子纠缠是什么意思", "what is osmosis?"]) {
      const dQa = classifyAcpTurnEffort({ occasion: "text", userQuery: qa, round: 0, configuredEffort: "xhigh" });
      assert.equal(dQa.converged, true, `ACP xhigh simple Q&A should step down to medium for "${qa}"`);
      assert.equal(dQa.reasoningEffortOverride, "medium");
    }

    // Background woken turns always converge to low in ACP mode
    const dWoken = classifyAcpTurnEffort({ occasion: "woken", userQuery: "任务跑完了总结一下", round: 0, configuredEffort: "xhigh" });
    assert.equal(dWoken.converged, true);
    assert.equal(dWoken.reasoningEffortOverride, "low");

    // Fail-closed: pending action + "好的", dev/code/workspace/math MUST preserve xhigh!
    const pendingConfirm = classifyAcpTurnEffort({ occasion: "text", userQuery: "好的", round: 0, hasPendingAction: true, configuredEffort: "xhigh" });
    assert.equal(pendingConfirm.converged, false);
    assert.equal(pendingConfirm.effectiveEffort, "xhigh");

    for (const deep of ["帮我修一下 server.ts 的 bug", "什么是 TypeScript 的协变和逆变？", "看看电脑上的日志", "把酒馆的先划掉", "继续"]) {
      const d = classifyAcpTurnEffort({ occasion: "text", userQuery: deep, round: 0, configuredEffort: "xhigh" });
      assert.equal(d.converged, false, `ACP must fail-closed on "${deep}"`);
      assert.equal(d.effectiveEffort, "xhigh");
    }
  });
});

describe("B-15: Multi-host context-aware device resolution", () => {
  test("auto-resolves single online host, bound ACP/browser/cwd host, local aliases, and returns online-only hints when ambiguous", () => {
    const h1 = makeHost("h-office", "Office Mac", true);
    const h2 = makeHost("h-home", "Home Mac", true);
    const h3 = makeHost("h-sleep", "Sleeping Mac", false);

    // 1. Single online host + offline host -> auto-resolves online host
    assert.equal(resolveHostDeviceWithContext([h1, h3], undefined), "h-office");

    // 2. Multi-host with boundHostId (e.g. ACP host / earlier tool) or pinned browser host -> auto-resolves
    assert.equal(resolveHostDeviceWithContext([h1, h2], undefined, { boundHostId: "h-home" }), "h-home");
    assert.equal(resolveHostDeviceWithContext([h1, h2], "本机", { fallbackHostId: "h-office" }), "h-office");
    assert.equal(resolveHostDeviceWithContext([h1, h2], undefined, { pinnedBrowserHostIds: ["h-home"] }), "h-home");

    // 3. Unique active-agent cwd match -> auto-resolves
    const agents: Agent[] = [makeAgent({ localId: "a1", deviceId: "h-home", cwd: "/workspace/demo-repo", status: "working" })];
    assert.equal(
      resolveHostDeviceWithContext([h1, h2], undefined, { cwdHint: "/workspace/demo-repo/src", agents }),
      "h-home",
    );

    // 4. Truly ambiguous (2 online, no binding) -> clear message listing ONLY online hosts (excludes offline h-sleep!)
    assert.throws(
      () => resolveHostDeviceWithContext([h1, h2, h3], undefined),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /要指定电脑：/);
        assert.match(msg, /h-office=Office Mac/);
        assert.match(msg, /h-home=Home Mac/);
        assert.doesNotMatch(msg, /h-sleep/, "must not suggest offline hosts as online targets");
        return true;
      },
    );

    // 5. All-hosts selector for computer_devices
    assert.equal(isAllHostsSelector(undefined), true);
    assert.equal(isAllHostsSelector("all"), true);
    assert.equal(isAllHostsSelector("全部"), true);
    assert.equal(isAllHostsSelector("Office Mac"), false);

    // 6. Zero online hosts -> clear offline diagnostic
    assert.throws(() => resolveHostDeviceWithContext([h3], undefined), /现在没有在线的电脑/);
  });

  test("Assistant reuses bound host across multi-tool turns in multi-host mode without failing with 要指定电脑", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-b30-b15-turn-bind-"));
    const store = new Store(join(dir, "relay.db"));
    const h1 = makeHost("h-office", "Office Mac", true);
    const h2 = makeHost("h-home", "Home Mac", true);
    const rpcCalls: Array<{ deviceId: string; method: string }> = [];
    let round = 0;

    const asst = new Assistant({
      store,
      workspace: store.workspace(new Sealer(null)),
      llm: async () => {
        round += 1;
        if (round === 1) {
          // Round 1 specifies device for list_files -> binds h-home for this turn
          return {
            model: "test",
            stopReason: "tool_use",
            content: [{ type: "tool_use", id: "t1", name: "list_files", input: { device: "Home Mac", path: "." } }],
          };
        }
        if (round === 2) {
          // Round 2 omits device on read_file & browser_act, and passes "全部" to computer_devices
          return {
            model: "test",
            stopReason: "tool_use",
            content: [
              { type: "tool_use", id: "t2", name: "read_file", input: { path: "README.md" } },
              { type: "tool_use", id: "t3", name: "browser_act", input: { op: "tabs" } },
              { type: "tool_use", id: "t4", name: "computer_devices", input: { device: "全部" } },
            ],
          };
        }
        return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "全部查好了。" }] };
      },
      host: {
        devices: () => [h1, h2],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        call: async <M extends RpcMethod>(deviceId: string, method: M): Promise<RpcResult<M>> => {
          rpcCalls.push({ deviceId, method });
          if (method === "files.list") return { root: "/workspace/demo", path: ".", entries: [], truncated: false } as unknown as RpcResult<M>;
          if (method === "files.read") return { path: "README.md", size: 5, bytes: 5, offset: 0, text: "hello", truncated: false } as unknown as RpcResult<M>;
          if (method === "browser.act") return { ok: true, tabs: [] } as unknown as RpcResult<M>;
          if (method === "cu.status") return { enabled: true, devices: [{ kind: "host", id: deviceId, name: deviceId }] } as unknown as RpcResult<M>;
          return {} as RpcResult<M>;
        },
      },
    });
    t.after(() => {
      asst.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    asst.updateSettings({ plugins: { browser: true } }, "test");
    // Mobile sender has NO localHostId -> boundHostId from round 1 must seamlessly carry into round 2!
    asst.say("先看 Home Mac 目录，再读 README 和浏览器标签", { id: "v-phone", name: "iPhone" });
    await (asst as unknown as { chain: Promise<unknown> }).chain;

    assert.ok(rpcCalls.some((c) => c.deviceId === "h-home" && c.method === "files.list"));
    assert.ok(rpcCalls.some((c) => c.deviceId === "h-home" && c.method === "files.read"));
    assert.ok(rpcCalls.some((c) => c.deviceId === "h-home" && c.method === "browser.act"));
    // computer_devices("全部") queried BOTH online hosts via cu.status
    assert.ok(rpcCalls.some((c) => c.deviceId === "h-office" && c.method === "cu.status"));
    assert.ok(rpcCalls.some((c) => c.deviceId === "h-home" && c.method === "cu.status"));
  });
});
