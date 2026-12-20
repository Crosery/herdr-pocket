import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Agent, ConvEvent, Device, Notice } from "@herdr-pocket/protocol";
import {
  Assistant,
  normalizeTerminalForWakeFingerprint,
  type AssistantHost,
} from "../src/assistant/assistant.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { systemPrompt } from "../src/assistant/prompts.ts";
import { Store } from "../src/store.ts";

function textResult(t: string): LlmResult {
  return { content: [{ type: "text", text: t }], stopReason: "end_turn", model: "test" };
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeDevice(id = "mac-1", name = "MacBook"): Device {
  return { id, name, kind: "host", platform: "darwin", online: true, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { localId: string }): Agent {
  const deviceId = overrides.deviceId ?? "mac-1";
  const source = overrides.source ?? "hc";
  return {
    key: overrides.key ?? `${deviceId}/${source}:${overrides.localId}`,
    deviceId,
    source,
    localId: overrides.localId,
    harness: overrides.harness ?? "claude-code",
    title: overrides.title ?? "支付回调重构",
    status: overrides.status ?? "idle",
    isShell: false,
    updatedAt: overrides.updatedAt ?? 1,
    sessionKey: overrides.sessionKey,
    statusSince: overrides.statusSince,
    cwd: overrides.cwd ?? "/workspace/demo",
  };
}

describe("proactive notice deterministic delta-gating (zero duplicate poll spam)", () => {
  test("normalizeTerminalForWakeFingerprint strips volatile clocks, spinners, ANSI, and timers while preserving semantic diffs", () => {
    const t1 = "\x1b[32m⠋ [11:05:12] Model quota exhausted · 用时 12s\x1b[0m\n还有 25 分钟恢复 · retry in 25m";
    const t2 = "\x1b[33m⠙ [11:08:47] Model quota exhausted · 用时 3m 47s\x1b[0m\n还有 22 分钟恢复 · retry in 22m";
    const t3 = "⠹ [2026-12-20T14:22:01Z] Model quota exhausted · elapsed 3h 16m\n2分钟后重试 · (18s)";
    assert.equal(
      normalizeTerminalForWakeFingerprint(t1),
      normalizeTerminalForWakeFingerprint(t2),
      "clock ticks, spinners, ANSI colors, and countdown timers must normalize identically",
    );
    assert.notEqual(
      normalizeTerminalForWakeFingerprint("Run pnpm test? [y/N]\n2 failed, 10 passed"),
      normalizeTerminalForWakeFingerprint("Run pnpm test? [y/N]\n0 failed, 12 passed"),
      "real test failure count changes must never be collapsed",
    );
    assert.notEqual(
      normalizeTerminalForWakeFingerprint("Allow Bash: pnpm test [y/N]"),
      normalizeTerminalForWakeFingerprint("Allow Bash: rm -rf dist [y/N]"),
      "different tool commands must produce distinct fingerprints",
    );
    assert.ok(normalizeTerminalForWakeFingerprint(t3).includes("Model quota exhausted"));
  });

  test("woken.md explicitly instructs outputting 不用说 for unchanged quota-wait / blocked periodic poll repeats", () => {
    const prompt = systemPrompt("小羊", "woken", "");
    assert.match(prompt, /不用说/);
    assert.match(prompt, /等恢复/);
    assert.match(prompt, /轮询|没有任何新进展|完全相同/);
  });

  test("onStopped: identical quota-exhausted session polled 5 times across +3m, +30m, +24h, and reconnect invokes llm once and emits 1 notice", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-20T11:05:00+08:00");
    let currentAgents: Agent[] = [];
    let terminalText = "⠋ [11:05:00] 模型额度用完，预计稍后恢复 · 用时 12s";
    const events: ConvEvent[] = [
      { id: "e1", session: "claude:q1", ts: nowMs - 60_000, kind: "user_message", text: "把发布脚本跑完" },
      { id: "e2", session: "claude:q1", ts: nowMs - 5_000, kind: "assistant_message", text: "模型额度已用完，等待恢复后继续。" },
    ];
    let llmCalls = 0;
    const notices: Notice[] = [];

    const host: AssistantHost = {
      devices: () => [makeDevice()],
      agents: () => currentAgents,
      toViewers: () => {},
      log: () => {},
      call: (async (_dev: string, method: string) => {
        if (method === "session.events") return { events };
        if (method === "terminal.read") return { text: terminalText };
        return {};
      }) as AssistantHost["call"],
    };

    const llm: Llm = async () => {
      llmCalls += 1;
      return textResult("等恢复\n发布脚本额度刚用完，等恢复再接着跑。");
    };

    const asst = new Assistant({
      store,
      host,
      llm,
      now: () => nowMs,
      doneDelayMs: 10,
      blockedDelayMs: 10,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    // Register initial snapshot
    currentAgents = [makeAgent({ localId: "q1", status: "working", sessionKey: "claude:q1", statusSince: nowMs - 120_000 })];
    asst.onAgents("mac-1", currentAgents);

    const pollGapsMs = [
      0, // Poll 1: 11:05 initial stop -> must emit
      3 * 60_000, // Poll 2: 11:08 (+3 min)
      30 * 60_000, // Poll 3: +30 min
      24 * 60 * 60_000, // Poll 4: +24h
      365 * 24 * 60 * 60_000, // Poll 5: +1y (proves zero hidden magic cooldown window)
    ];

    for (let i = 0; i < pollGapsMs.length; i += 1) {
      nowMs += pollGapsMs[i]!;
      terminalText = `⠙ [${String(11 + i).padStart(2, "0")}:0${i}:10] 模型额度用完，预计稍后恢复 · 用时 ${i + 1}m 10s`;
      if (i === 4) {
        // Simulate host disconnect + reconnect publishing empty then working -> done
        currentAgents = [];
        asst.onAgents("mac-1", currentAgents);
      }
      if (i > 0) {
        currentAgents = [makeAgent({ localId: "q1", status: "working", sessionKey: "claude:q1", statusSince: nowMs - 120_000 })];
        asst.onAgents("mac-1", currentAgents);
      }
      currentAgents = [makeAgent({ localId: "q1", status: "done", sessionKey: "claude:q1", statusSince: nowMs })];
      asst.onAgents("mac-1", currentAgents);
      await sleep(35);
    }

    assert.equal(llmCalls, 1, "unchanged quota-exhausted session polled 5 times must invoke llm exactly once");
    assert.equal(notices.length, 1, "must emit exactly 1 proactive notice across all 5 polls and reconnect");
    assert.equal(notices[0]!.verdict, "paused");
  });

  test("onStopped: prior skip verdict on watermark never falls back to stale events or emits fallback 停了 on repeat polls", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-20T11:00:00+08:00");
    let currentAgents: Agent[] = [];
    const events: ConvEvent[] = [
      { id: "e1", session: "claude:s1", ts: nowMs - 60_000, kind: "user_message", text: "顺手回一句" },
      { id: "e2", session: "claude:s1", ts: nowMs - 5_000, kind: "assistant_message", text: "收到，没问题。" },
    ];
    let llmCalls = 0;
    const notices: Notice[] = [];

    const asst = new Assistant({
      store,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events };
          if (method === "terminal.read") return { text: "" };
          return {};
        }) as AssistantHost["call"],
      },
      llm: async () => {
        llmCalls += 1;
        return textResult("不用说");
      },
      now: () => nowMs,
      doneDelayMs: 10,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    currentAgents = [makeAgent({ localId: "s1", status: "working", sessionKey: "claude:s1", statusSince: nowMs - 90_000 })];
    asst.onAgents("mac-1", currentAgents);

    for (let i = 0; i < 4; i += 1) {
      nowMs += 5 * 60_000;
      if (i > 0) {
        currentAgents = [makeAgent({ localId: "s1", status: "working", sessionKey: "claude:s1", statusSince: nowMs - 90_000 })];
        asst.onAgents("mac-1", currentAgents);
      }
      currentAgents = [makeAgent({ localId: "s1", status: "done", sessionKey: "claude:s1", statusSince: nowMs })];
      asst.onAgents("mac-1", currentAgents);
      await sleep(35);
    }

    assert.equal(llmCalls, 1, "skip on watermark must not re-feed stale events to llm on subsequent polls");
    assert.equal(notices.length, 0, "must never emit fallback 停了 notice when hasNewEvents is false");
  });

  test("onBlocked: identical quota-wait & blocked approval state polled 5 times across +3m, +30m, +24h, and reconnect invokes llm once and emits 1 notice", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-20T11:05:00+08:00");
    let currentAgents: Agent[] = [];
    let terminalText = "⠋ [11:05:10] Rate limit reached · 用时 12s\nWaiting for quota reset";
    const events: ConvEvent[] = [
      { id: "b1", session: "claude:blk", ts: nowMs - 20_000, kind: "tool_call", call_id: "c1", name: "Bash", input: { command: "pnpm deploy" } },
    ];
    let llmCalls = 0;
    const notices: Notice[] = [];

    const asst = new Assistant({
      store,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events };
          if (method === "terminal.read") return { text: terminalText };
          return {};
        }) as AssistantHost["call"],
      },
      llm: async () => {
        llmCalls += 1;
        return textResult("要你定\n它想跑部署命令，正等你确认。");
      },
      now: () => nowMs,
      blockedDelayMs: 10,
      doneDelayMs: 10,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    currentAgents = [makeAgent({ localId: "blk", status: "working", sessionKey: "claude:blk", statusSince: nowMs - 30_000 })];
    asst.onAgents("mac-1", currentAgents);

    const offsets = [0, 3 * 60_000, 30 * 60_000, 24 * 60 * 60_000, 7 * 24 * 60 * 60_000];
    const spinners = ["⠋", "⠙", "⠹", "⠸", "⠼"];
    for (let i = 0; i < offsets.length; i += 1) {
      nowMs += offsets[i]!;
      terminalText = `${spinners[i]} [${String(11 + i).padStart(2, "0")}:0${i}:55] Rate limit reached · 用时 ${i + 1}m 44s\nWaiting for quota reset`;
      if (i === 4) {
        currentAgents = [];
        asst.onAgents("mac-1", currentAgents);
      }
      if (i > 0) {
        currentAgents = [makeAgent({ localId: "blk", status: "working", sessionKey: "claude:blk", statusSince: nowMs - 30_000 })];
        asst.onAgents("mac-1", currentAgents);
      }
      currentAgents = [makeAgent({ localId: "blk", status: "blocked", sessionKey: "claude:blk", statusSince: nowMs })];
      asst.onAgents("mac-1", currentAgents);
      await sleep(35);
    }

    assert.equal(llmCalls, 1, "identical blocked state with ticking clocks/spinners must call llm once");
    assert.equal(notices.length, 1, "identical blocked state must emit exactly 1 notice across 5 polls and reconnect");
    assert.equal(notices[0]!.verdict, "decide");
  });

  test("post-LLM repeat guard suppresses identical non-progress verdicts even on unnormalized terminal byte drift", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-20T11:05:00+08:00");
    let currentAgents: Agent[] = [];
    let terminalText = "Waiting for confirmation\nrender-nonce=alpha";
    const events: ConvEvent[] = [
      { id: "d1", session: "claude:drift", ts: nowMs - 10_000, kind: "tool_call", call_id: "c1", name: "Bash", input: { command: "rm -rf build" } },
    ];
    let llmCalls = 0;
    const notices: Notice[] = [];

    const asst = new Assistant({
      store,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events };
          if (method === "terminal.read") return { text: terminalText };
          return {};
        }) as AssistantHost["call"],
      },
      llm: async () => {
        llmCalls += 1;
        return textResult("要你定\n还是在等你确认删 build 目录。");
      },
      now: () => nowMs,
      blockedDelayMs: 10,
      doneDelayMs: 10,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    // Poll 1: emits decide notice
    currentAgents = [makeAgent({ localId: "drift", status: "working", sessionKey: "claude:drift" })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "drift", status: "blocked", sessionKey: "claude:drift" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 1);
    assert.equal(llmCalls, 1);

    // Poll 2: unnormalized terminal bytes drift, but lastEventId & wants unchanged and verdict stays "decide"
    nowMs += 3 * 60_000;
    terminalText = "Waiting for confirmation\nrender-nonce=beta";
    currentAgents = [makeAgent({ localId: "drift", status: "working", sessionKey: "claude:drift" })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "drift", status: "blocked", sessionKey: "claude:drift" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 1, "post-LLM guard must suppress repeat decide notice when lastEventId & wants are unchanged");

    // Poll 3: same drifted terminal "beta" must now be short-circuited BEFORE LLM
    const callsAfterPoll2 = llmCalls;
    nowMs += 3 * 60_000;
    currentAgents = [makeAgent({ localId: "drift", status: "working", sessionKey: "claude:drift" })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "drift", status: "blocked", sessionKey: "claude:drift" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(llmCalls, callsAfterPoll2, "poll 3 with same drifted terminal must skip llm");
    assert.equal(notices.length, 1);
  });

  test("cross-path onStopped -> onBlocked on unchanged quota-wait suppresses duplicate paused emit and subsequent polls skip LLM", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-20T11:05:00+08:00");
    let currentAgents: Agent[] = [];
    const events: ConvEvent[] = [
      { id: "cp1", session: "claude:cross", ts: nowMs - 60_000, kind: "user_message", text: "执行构建" },
      { id: "cp2", session: "claude:cross", ts: nowMs - 5_000, kind: "assistant_message", text: "模型额度已用完，等 11:30 恢复。" },
    ];
    let terminalText = "⠋ [11:05:00] Quota exhausted · 用时 12s";
    let llmCalls = 0;
    const notices: Notice[] = [];

    const asst = new Assistant({
      store,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events };
          if (method === "terminal.read") return { text: terminalText };
          return {};
        }) as AssistantHost["call"],
      },
      llm: async () => {
        llmCalls += 1;
        return textResult("等恢复\n构建任务额度用完了，等 11 点半恢复。");
      },
      now: () => nowMs,
      blockedDelayMs: 10,
      doneDelayMs: 10,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    // Poll 1 via onStopped: emits 1 paused notice
    currentAgents = [makeAgent({ localId: "cross", status: "working", sessionKey: "claude:cross", statusSince: nowMs - 90_000 })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "cross", status: "done", sessionKey: "claude:cross", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.verdict, "paused");

    // Poll 2 via onBlocked 3 minutes later with same event cp2: Post-LLM guard suppresses duplicate paused notice
    nowMs += 3 * 60_000;
    terminalText = "⠙ [11:08:00] Quota exhausted · 用时 3m 12s";
    currentAgents = [makeAgent({ localId: "cross", status: "blocked", sessionKey: "claude:cross", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 1, "cross-path onBlocked with same event & paused verdict must suppress duplicate emit");

    // Poll 3 via onBlocked 30 minutes later with ticking clock: Pre-LLM gate suppresses with 0 extra LLM calls
    const callsAfterPoll2 = llmCalls;
    nowMs += 30 * 60_000;
    terminalText = "⠹ [11:38:00] Quota exhausted · 用时 33m 12s";
    currentAgents = [makeAgent({ localId: "cross", status: "working", sessionKey: "claude:cross", statusSince: nowMs - 1000 })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "cross", status: "blocked", sessionKey: "claude:cross", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(llmCalls, callsAfterPoll2, "poll 3 after cross-path refresh must short-circuit before LLM");
    assert.equal(notices.length, 1);
  });

  test("real transitions (new eventId, changed wants, paused->ok, decide->failed, terminal-only new blocker, user interaction) immediately emit with 0 drops", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-20T11:05:00+08:00");
    let currentAgents: Agent[] = [];
    let events: ConvEvent[] = [
      { id: "e1", session: "claude:tr", ts: nowMs - 30_000, kind: "user_message", text: "跑完整发布" },
      { id: "e2", session: "claude:tr", ts: nowMs - 10_000, kind: "assistant_message", text: "额度耗尽，暂停等待。" },
    ];
    let terminalText = "Quota exhausted [11:05]";
    let nextLlmReply = "等恢复\n额度用完了，先等恢复。";
    let terminalSendCalls = 0;
    const notices: Notice[] = [];

    const asst = new Assistant({
      store,
      confirm: "never",
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events };
          if (method === "terminal.read") return { text: terminalText };
          if (method === "terminal.send") {
            terminalSendCalls += 1;
            return { ok: true, position: 0 };
          }
          return { ok: true };
        }) as AssistantHost["call"],
      },
      llm: async (req: LlmRequest) => {
        // User explicit send_to_agent flow (respects readFirst safety check on first direct send)
        if (!String(req.system).includes("# 现在：你被叫醒了")) {
          const last = req.messages[req.messages.length - 1]!;
          const results = Array.isArray(last.content)
            ? last.content
                .filter((b): b is { type: "tool_result"; tool_use_id: string; content: string } => b.type === "tool_result")
                .map((b) => b.content)
            : [];
          if (!results.length || results[0]!.includes("还没发")) {
            return {
              model: "test",
              stopReason: "tool_use",
              content: [{ type: "tool_use", id: `act-${results.length}`, name: "send_to_agent", input: { agent: "发布任务", text: "继续跑" } }],
            };
          }
          return textResult("已发给它继续跑。");
        }
        return textResult(nextLlmReply);
      },
      now: () => nowMs,
      // Keep default noticeGapMs (120_000) to prove real transitions pass through immediately within < 10s!
      blockedDelayMs: 10,
      doneDelayMs: 10,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    // 1. Initial paused notice on e2
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "working", sessionKey: "claude:tr", statusSince: nowMs - 60_000 })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "done", sessionKey: "claude:tr", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.verdict, "paused");

    // 2. paused -> ok with new eventId e3 ONLY 5 seconds later (well inside default 120s gap!)
    nowMs += 5_000;
    events = [...events, { id: "e3", session: "claude:tr", ts: nowMs, kind: "assistant_message", text: "发布全部完成并验收通过。" }];
    nextLlmReply = "成了\n发布任务全部跑完并且验收通过了。";
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "working", sessionKey: "claude:tr", statusSince: nowMs - 10_000 })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "done", sessionKey: "claude:tr", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 2, "paused -> ok with new eventId must pass immediately");
    assert.equal(notices[1]!.verdict, "ok");

    // 3. New blocker wants #1 ("Bash：pnpm test")
    nowMs += 5_000;
    events = [...events, { id: "e4", session: "claude:tr", ts: nowMs, kind: "tool_call", call_id: "tc1", name: "Bash", input: { command: "pnpm test" } }];
    terminalText = "Allow Bash: pnpm test? [y/N]";
    nextLlmReply = "要你定\n它想跑一遍测试，等你点同意。";
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "blocked", sessionKey: "claude:tr", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 3);
    assert.equal(notices[2]!.verdict, "decide");

    // 4. Changed wants #2 ("Bash：pnpm publish") 5 seconds later
    nowMs += 5_000;
    events = [
      ...events,
      { id: "e5", session: "claude:tr", ts: nowMs - 1000, kind: "tool_result", call_id: "tc1", output: "ok", is_error: false },
      { id: "e6", session: "claude:tr", ts: nowMs, kind: "tool_call", call_id: "tc2", name: "Bash", input: { command: "pnpm publish" } },
    ];
    terminalText = "Allow Bash: pnpm publish? [y/N]";
    nextLlmReply = "要你定\n现在卡在正式发包确认上，等你批一下。";
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "working", sessionKey: "claude:tr", statusSince: nowMs - 2000 })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "blocked", sessionKey: "claude:tr", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 4, "changed wants must emit immediately");
    assert.equal(notices[3]!.verdict, "decide");

    // 5. decide -> failed transition
    nowMs += 5_000;
    events = [
      ...events,
      { id: "e7", session: "claude:tr", ts: nowMs - 500, kind: "tool_result", call_id: "tc2", output: "ERR 403", is_error: true },
      { id: "e8", session: "claude:tr", ts: nowMs, kind: "assistant_message", text: "发包权限不足，构建中止。" },
    ];
    terminalText = "npm ERR! 403 Forbidden";
    nextLlmReply = "没成\n发包被 403 拦住了，得你看一眼权限。";
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "working", sessionKey: "claude:tr", statusSince: nowMs - 2000 })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "done", sessionKey: "claude:tr", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 5, "decide -> failed must emit immediately");
    assert.equal(notices[4]!.verdict, "failed");

    // 6. User explicit interaction resets fingerprint -> even an identical recurring blocker emits fresh notice (even at frozen clock!)
    events = [...events, { id: "e9", session: "claude:tr", ts: nowMs, kind: "tool_call", call_id: "tc3", name: "Bash", input: { command: "pnpm publish" } }];
    terminalText = "Allow Bash: pnpm publish? [y/N]";
    nextLlmReply = "要你定\n再次停在发包确认上了。";
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "blocked", sessionKey: "claude:tr", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 6);

    // User explicitly sends instruction via Assistant without advancing clock or events!
    asst.say("让发布任务继续跑");
    await (asst as unknown as { chain: Promise<void> }).chain;
    assert.equal(terminalSendCalls, 1, "send_to_agent must have actually executed terminal.send");

    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "working", sessionKey: "claude:tr", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "tr", title: "发布任务", status: "blocked", sessionKey: "claude:tr", statusSince: nowMs })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 7, "explicit user interaction must reset fingerprint so subsequent blocker emits fresh notice");

    // 7. Terminal-only agent (no sessionKey -> lastEventId === "", wants === ""): distinct terminal blockers both emit
    events = [];
    terminalText = "Approve deletion of /tmp/old-cache? [y/N]";
    nextLlmReply = "要你定\n终端在问要不要删旧缓存目录。";
    currentAgents = [makeAgent({ localId: "term-only", title: "纯终端任务", status: "working" })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "term-only", title: "纯终端任务", status: "blocked" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 8);

    terminalText = "Approve force push to release branch? [y/N]";
    nextLlmReply = "要你定\n现在问要不要强推发布分支。";
    currentAgents = [makeAgent({ localId: "term-only", title: "纯终端任务", status: "working" })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "term-only", title: "纯终端任务", status: "blocked" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 9, "terminal-only agent with genuinely new prompt must never be dropped by post-LLM guard");
  });

  test("explicit reminder watchers (watching.length > 0) still fire accurately even after prior unwatched fingerprint", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-20T11:05:00+08:00");
    let currentAgents: Agent[] = [];
    const events: ConvEvent[] = [
      { id: "w1", session: "claude:watch", ts: nowMs - 20_000, kind: "user_message", text: "跑迁移" },
      { id: "w2", session: "claude:watch", ts: nowMs - 5_000, kind: "assistant_message", text: "迁移脚本等恢复中。" },
    ];
    const notices: Notice[] = [];

    const asst = new Assistant({
      store,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string) => {
          if (method === "session.events") return { events };
          if (method === "terminal.read") return { text: "waiting for reset" };
          return {};
        }) as AssistantHost["call"],
      },
      llm: async (req: LlmRequest) => {
        if (!String(req.system).includes("# 现在：你被叫醒了")) {
          const last = req.messages[req.messages.length - 1]!;
          const hasToolResult = Array.isArray(last.content) && last.content.some((b) => b.type === "tool_result");
          if (!hasToolResult) {
            return {
              model: "test",
              stopReason: "tool_use",
              content: [{ type: "tool_use", id: "rem1", name: "set_reminder", input: { text: "迁移停了叫我", agent: "迁移任务", until: "finished" } }],
            };
          }
          return textResult("盯住了。");
        }
        return textResult("等恢复\n迁移任务还在等额度恢复。");
      },
      now: () => nowMs,
      doneDelayMs: 10,
      blockedDelayMs: 10,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    // Initial unwatched stop -> records fingerprint for w2
    currentAgents = [makeAgent({ localId: "watch", title: "迁移任务", status: "working", sessionKey: "claude:watch" })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "watch", title: "迁移任务", status: "done", sessionKey: "claude:watch" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.kind, "done");

    // User sets explicit reminder on the same agent
    asst.say("迁移任务停了叫我");
    await (asst as unknown as { chain: Promise<void> }).chain;
    assert.equal(asst.state().reminders.length, 1);

    // Same events [w1, w2], but explicit reminder watcher MUST still fire and consume reminder!
    nowMs += 60_000;
    currentAgents = [makeAgent({ localId: "watch", title: "迁移任务", status: "working", sessionKey: "claude:watch" })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "watch", title: "迁移任务", status: "done", sessionKey: "claude:watch" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 2, "explicit reminder watcher must fire even on unchanged watermark");
    assert.equal(notices[1]!.kind, "reminder");
    assert.equal(asst.state().reminders.length, 0);

    // Subsequent unwatched poll with exact same state must stay silent again!
    nowMs += 5 * 60_000;
    currentAgents = [makeAgent({ localId: "watch", title: "迁移任务", status: "working", sessionKey: "claude:watch" })];
    asst.onAgents("mac-1", currentAgents);
    currentAgents = [makeAgent({ localId: "watch", title: "迁移任务", status: "done", sessionKey: "claude:watch" })];
    asst.onAgents("mac-1", currentAgents);
    await sleep(35);
    assert.equal(notices.length, 2, "unwatched poll after reminder must remain gated");
  });

  test("concurrent duplicate wake storm & bounded fingerprint map stress + seeded 120-step PBT", async (t) => {
    const store = new Store(":memory:");
    let nowMs = Date.parse("2026-12-20T12:00:00+08:00");
    let currentAgents: Agent[] = [];
    const terminalByKey = new Map<string, string>();
    const eventsByKey = new Map<string, ConvEvent[]>();
    let llmCalls = 0;
    let llmReply = "等恢复\n额度耗尽，等待恢复。";
    const notices: Notice[] = [];

    const asst = new Assistant({
      store,
      host: {
        devices: () => [makeDevice()],
        agents: () => currentAgents,
        toViewers: () => {},
        log: () => {},
        call: (async (_dev: string, method: string, params: Record<string, unknown>) => {
          const agentKey = String(params?.agent ?? "");
          if (method === "session.events") return { events: eventsByKey.get(agentKey) ?? [] };
          if (method === "terminal.read") return { text: terminalByKey.get(agentKey) ?? "" };
          return {};
        }) as AssistantHost["call"],
      },
      llm: async () => {
        llmCalls += 1;
        await sleep(25);
        return textResult(llmReply);
      },
      now: () => nowMs,
      blockedDelayMs: 5,
      doneDelayMs: 5,
      minTurnMs: 0,
      reminderTickMs: 600_000,
      promptEpoch: 0,
    });
    t.after(() => {
      asst.close();
      store.close();
    });
    asst.onNotice((n) => notices.push(n));

    // 1. Concurrent storm: 12 simultaneous onBlocked calls on identical state while LLM is in-flight
    const stormKey = "mac-1/hc:storm";
    terminalByKey.set(stormKey, "⠋ [12:00:01] Quota exhausted · 用时 10s");
    eventsByKey.set(stormKey, [{ id: "st1", session: "claude:storm", ts: nowMs, kind: "assistant_message", text: "额度耗尽" }]);
    currentAgents = [makeAgent({ localId: "storm", status: "blocked", sessionKey: "claude:storm" })];
    asst.onAgents("mac-1", currentAgents);

    const onBlockedFn = (asst as unknown as { onBlocked: (k: string) => Promise<void> }).onBlocked.bind(asst);
    await Promise.all(Array.from({ length: 12 }, () => onBlockedFn(stormKey)));
    assert.equal(llmCalls, 1, "concurrent duplicate storm on identical state must invoke llm exactly once");
    assert.equal(notices.length, 1, "concurrent duplicate storm must emit exactly 1 notice");

    // 2. Bounded map cap check (> 512 distinct agents never grows unboundedly)
    const recordFp = (asst as unknown as {
      recordWakeFingerprint: (k: string, fp: { lastEventId: string; wants: string; terminalHash: string; verdict: Notice["verdict"]; interactionToken: string }) => void;
      lastEmittedWakeFingerprint: Map<string, unknown>;
    });
    for (let i = 0; i < 620; i += 1) {
      recordFp.recordWakeFingerprint(`mac-1/hc:cap-${i}`, {
        lastEventId: `ev-${i}`,
        wants: "",
        terminalHash: `h-${i}`,
        verdict: "paused",
        interactionToken: "0:",
      });
    }
    assert.ok(
      recordFp.lastEmittedWakeFingerprint.size <= 512,
      `fingerprint cache must stay bounded (got ${recordFp.lastEmittedWakeFingerprint.size})`,
    );

    // 3. Seeded 120-step PBT over arbitrary clock jumps (-24h .. +365d), volatile noise, and genuine transitions
    const rng = createMulberry32(0x0345_b204);
    const pbtKey = "mac-1/hc:pbt";
    let evSeq = 1;
    let pbtEvents: ConvEvent[] = [
      { id: "pbt-1", session: "claude:pbt", ts: nowMs, kind: "user_message", text: "执行压测" },
      { id: "pbt-2", session: "claude:pbt", ts: nowMs + 1, kind: "assistant_message", text: "额度用完，等恢复。" },
    ];
    let currentCoreTerminal = "Quota exhausted";
    eventsByKey.set(pbtKey, pbtEvents);
    terminalByKey.set(pbtKey, `[12:00] ${currentCoreTerminal} · 用时 1s`);
    currentAgents = [makeAgent({ localId: "pbt", status: "blocked", sessionKey: "claude:pbt" })];
    asst.onAgents("mac-1", currentAgents);

    // Fast-path LLM for PBT loop
    (asst as unknown as { llm: Llm }).llm = async () => {
      llmCalls += 1;
      return textResult(llmReply);
    };

    llmReply = "等恢复\n额度用完，先等恢复。";
    const noticesBeforePbt = notices.length;
    await onBlockedFn(pbtKey);
    assert.equal(notices.length, noticesBeforePbt + 1);
    let expectedNotices = notices.length;
    let lastEmittedEvId = "pbt-2";

    const timeJumpsMs = [-24 * 60 * 60_000, 0, 1_000, 180_000, 1_800_000, 86_400_000, 365 * 86_400_000];
    for (let step = 0; step < 120; step += 1) {
      nowMs += timeJumpsMs[Math.floor(rng() * timeJumpsMs.length)]!;
      const roll = rng();
      if (roll < 0.65) {
        // Identical state with volatile clock/spinner/elapsed noise -> MUST invoke 0 LLM calls and emit 0 notices
        const hh = String(Math.floor(rng() * 24)).padStart(2, "0");
        const mm = String(Math.floor(rng() * 60)).padStart(2, "0");
        const sec = Math.floor(rng() * 59) + 1;
        terminalByKey.set(pbtKey, `⠸ [${hh}:${mm}] ${currentCoreTerminal} · 用时 ${sec}s`);
        const callsBefore: number = llmCalls;
        await onBlockedFn(pbtKey);
        assert.equal(llmCalls, callsBefore, `PBT step=${step}: unchanged volatile poll must not invoke llm`);
        assert.equal(notices.length, expectedNotices, `PBT step=${step}: unchanged volatile poll must not emit notice`);
      } else if (roll < 0.85) {
        // Real new event + wants -> MUST emit immediately
        evSeq += 1;
        const newId = `pbt-ev-${evSeq}`;
        pbtEvents = [
          ...pbtEvents,
          { id: newId, session: "claude:pbt", ts: nowMs, kind: "tool_call", call_id: `call-${evSeq}`, name: "Bash", input: { command: `cmd-${evSeq}` } },
        ];
        eventsByKey.set(pbtKey, pbtEvents);
        currentCoreTerminal = `Approve cmd-${evSeq}? [y/N]`;
        terminalByKey.set(pbtKey, `[12:00] ${currentCoreTerminal} · 用时 1s`);
        llmReply = `要你定\n请确认命令 cmd-${evSeq}。`;
        await onBlockedFn(pbtKey);
        expectedNotices += 1;
        lastEmittedEvId = newId;
        assert.equal(notices.length, expectedNotices, `PBT step=${step}: real new wants (${newId}) must emit immediately`);
      } else {
        // Non-normalized terminal byte drift with SAME lastEventId & wants & same verdict -> Post-LLM guard suppresses!
        currentCoreTerminal = `Quota exhausted drift-token-${step} (${lastEmittedEvId})`;
        terminalByKey.set(pbtKey, `[12:00] ${currentCoreTerminal} · 用时 1s`);
        const currentLast = pbtEvents[pbtEvents.length - 1]!;
        llmReply = currentLast.kind === "tool_call" ? "要你定\n还在等确认。" : "等恢复\n还在等恢复。";
        await onBlockedFn(pbtKey);
        assert.equal(notices.length, expectedNotices, `PBT step=${step}: unnormalized drift with same non-progress verdict must suppress`);
      }
    }
  });
});
