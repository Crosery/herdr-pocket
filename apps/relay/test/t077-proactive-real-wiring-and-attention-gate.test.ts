/**
 * Deterministic regression coverage for P0 T-18 (Wave 9):
 *   A. Attention Gate & Scoped Ack-Stop:
 *      - Unrelated casual chat never stops parallel active urgent incidents.
 *      - Strict `(channel, threadId)` 2-tuple isolation across platforms sharing opaque threadIds
 *        (enforced in both `SingleOutboundGateway` and `CrossSurfaceIncidentLedger`).
 *      - Crash/restart durability for pending unsent active-mode escalation waves without
 *        re-delivering already-sent or acknowledged incidents.
 *      - Local `onNotice` sink de-noising, de-escalation, and copy hygiene for settled/raw-timeout/
 *        vague-stub/dangling/completed/resolved-outage/dry-run-negated notices.
 *   B. Interactive Inbound-Turn Outreach Hard Gate (`inboundTurnOutreachGuard` + `SingleOutboundGateway`
 *      + `ProactiveAssistantSeam`):
 *      - Code-enforced protection against misjudging models calling `notify_owner` on non-`woken`
 *        inbound channel turns across all 12 `assistant-outreach` scenarios + adversarial directives.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS as ACTIVE_DELAY_MS,
  URGENT_ESCALATION_AWAY_WAVE_DELAY_MS as AWAY_DELAY_MS,
  type AssistantReachoutChannel,
  type Notice,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  evaluateInboundTurnOutreachGuard,
  type InboundTurnOutreachContext,
} from "../src/assistant/inboundTurnOutreachGuard.ts";
import {
  SingleOutboundGateway,
  type OutboundAdapterPayload,
  type OutboundChannelAdapter,
} from "../src/assistant/outboundGateway.ts";
import { ProactiveAssistantSeam } from "../src/assistant/proactiveAssistantSeam.ts";
import { CrossSurfaceIncidentLedger } from "../src/assistant/proactiveIncidentLedger.ts";
import { detectExplicitOwnerCrossChannelChannels } from "../src/assistant/smartOutreachPolicy.ts";
import { Store } from "../src/store.ts";

const SOCIAL_CHANNELS: readonly AssistantReachoutChannel[] = ["qq", "wechat", "feishu"];
const BASE_NOW = Date.UTC(2026, 11, 1, 5, 0, 0);

const BILLING_NOTICE = {
  kind: "blocked" as const,
  agent: "demo/hc:billing",
  title: "支付服务中断",
  body: "线上支付全部失败，需要你批准回滚。",
  verdict: "decide" as const,
  urgent: true,
};

const COLD_NOTICE = {
  kind: "blocked" as const,
  agent: "demo/hc:cold",
  title: "设备异常",
  body: "冷库温度超过上限，请确认是否切换到备用压缩机。",
  verdict: "decide" as const,
  urgent: true,
};

const flushImmediate = () => new Promise<void>((resolve) => setImmediate(resolve));

function createAssistantAttentionHarness(
  t: {
    mock: {
      timers: {
        enable: (opts: { apis: Array<"Date" | "setTimeout">; now: number }) => void;
        tick: (ms: number) => void;
        reset: () => void;
      };
    };
  },
  opts?: { present?: boolean },
) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: BASE_NOW });
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const attempts: OutboundAdapterPayload[] = [];
  const delivered: OutboundAdapterPayload[] = [];
  const notices: Notice[] = [];

  const adapter: OutboundChannelAdapter = async (payload) => {
    attempts.push(payload);
    delivered.push(payload);
    return { ok: true, externalMessageId: `ext_${attempts.length}` };
  };
  const outboundAdapters = Object.fromEntries(SOCIAL_CHANNELS.map((c) => [c, adapter]));

  const make = () => {
    const a = new Assistant({
      store,
      workspace: store.workspace(sealer),
      memoryMesh: store.memoryMesh(sealer),
      host: {
        agents: () => [],
        devices: () => [],
        call: async () => {
          throw new Error("no host");
        },
        log() {},
        logs() {
          return [];
        },
        toViewers() {},
      },
      llm: async () => {
        throw new Error("no model");
      },
      outboundAdapters,
    });
    a.onNotice((n) => notices.push(n));
    if (opts?.present) {
      a.getOwnerActivityTracker().record({ surface: "desktop", kind: "chat_send" });
      assert.equal(a.getOwnerActivitySnapshot().isActiveInPocket, true);
    }
    return a;
  };

  let assistant = make();
  return {
    emit: (n: Omit<Notice, "id" | "ts"> = BILLING_NOTICE) =>
      (assistant as unknown as { emit: (notice: Omit<Notice, "id" | "ts">) => Promise<Notice> }).emit({ ...n }),
    owner: (
      meta: Omit<Parameters<Assistant["onOwnerActivityObserved"]>[0], "channel"> & {
        channel?: Parameters<Assistant["onOwnerActivityObserved"]>[0]["channel"];
      },
    ) => assistant.onOwnerActivityObserved({ ...meta, channel: meta.channel ?? "app" }),
    get gateway() {
      return (assistant as unknown as { outboundGateway: SingleOutboundGateway }).outboundGateway;
    },
    restart() {
      assistant.close();
      assistant = make();
    },
    async advance() {
      for (const ms of [ACTIVE_DELAY_MS, AWAY_DELAY_MS, AWAY_DELAY_MS, AWAY_DELAY_MS]) {
        t.mock.timers.tick(ms);
        await flushImmediate();
      }
    },
    attempts,
    delivered,
    notices,
    close() {
      assistant.close();
      store.close();
      t.mock.timers.reset();
    },
  };
}

describe("T-18 Part A: Scoped Ack-Stop, Restart Durability, and Local onNotice Hygiene", () => {
  test("A1. Unrelated casual owner chat never kills timers of parallel active urgent incidents", async (t) => {
    const h = createAssistantAttentionHarness(t, { present: true });
    try {
      await h.emit(BILLING_NOTICE);
      await h.emit(COLD_NOTICE);
      assert.deepEqual(h.owner({ text: "给我讲讲周末天气" }), []);
      assert.deepEqual(h.owner({ text: "现在几点了？" }), []);
      await h.advance();
      assert.deepEqual(
        h.delivered.map((p) => p.agent).sort(),
        [BILLING_NOTICE.agent, COLD_NOTICE.agent].sort(),
      );
    } finally {
      h.close();
    }
  });

  test("A2. Thread-scoped ack stops only the matching thread on the same platform", async (t) => {
    const h = createAssistantAttentionHarness(t, { present: true });
    try {
      await h.emit({ ...BILLING_NOTICE, origin: { channel: "feishu", chatType: "dm", threadId: "thread_a" } });
      await h.emit({ ...COLD_NOTICE, origin: { channel: "feishu", chatType: "dm", threadId: "thread_b" } });
      const acked = h.owner({ channel: "feishu", threadId: "thread_a", text: "已经处理" });
      assert.equal(acked.length, 1);
      await h.advance();
      assert.deepEqual(
        h.delivered.map((p) => p.agent),
        [COLD_NOTICE.agent],
      );
    } finally {
      h.close();
    }
  });

  test("A3. Strict (channel, threadId) 2-tuple isolation prevents cross-platform same-room-id ack collision", async (t) => {
    const h = createAssistantAttentionHarness(t, { present: true });
    try {
      await h.emit({ ...BILLING_NOTICE, origin: { channel: "qq", chatType: "dm", threadId: "local" } });
      await h.emit({ ...COLD_NOTICE, origin: { channel: "wechat", chatType: "dm", threadId: "local" } });
      const acked = h.owner({ channel: "wechat", threadId: "local", text: "我看过了" });
      assert.equal(acked.length, 1);
      await h.advance();
      assert.deepEqual(
        h.delivered.map((p) => p.agent),
        [BILLING_NOTICE.agent],
      );

      // Verify identical 2-tuple invariant in CrossSurfaceIncidentLedger.
      const ledger = new CrossSurfaceIncidentLedger({ now: () => BASE_NOW });
      ledger.recordDelivery({
        incidentKey: "inc:qq:local",
        dedupKey: "inc:qq:local",
        fingerprint: "fp_qq_local",
        surfaces: ["desktop_notify"],
        sourceChannel: "qq",
        threadId: "local",
      });
      ledger.recordDelivery({
        incidentKey: "inc:wechat:local",
        dedupKey: "inc:wechat:local",
        fingerprint: "fp_wx_local",
        surfaces: ["desktop_notify"],
        sourceChannel: "wechat",
        threadId: "local",
      });
      const res = ledger.recordOwnerResolution({
        surface: "wechat",
        resolutionKind: "read",
        threadId: "local",
      });
      assert.deepEqual(res.resolvedIncidentKeys, ["inc:wechat:local"]);
      assert.equal(ledger.isResolvedOrAcked("inc:qq:local"), false);
      assert.equal(ledger.isResolvedOrAcked("inc:wechat:local"), true);
    } finally {
      h.close();
    }
  });

  test("A4. Active-mode restart before first wave preserves pending delivery without redelivering sent or acked incidents", async (t) => {
    // 4a. Unsent active-mode wave survives restart and fires once.
    const hActive = createAssistantAttentionHarness(t, { present: true });
    try {
      await hActive.emit(BILLING_NOTICE);
      assert.equal(hActive.delivered.length, 0);
      hActive.restart();
      await hActive.advance();
      assert.deepEqual(
        hActive.delivered.map((p) => p.channel),
        ["qq"],
      );
    } finally {
      hActive.close();
    }

    // 4b. Already-delivered away-mode incident does NOT redeliver on restart.
    const hDelivered = createAssistantAttentionHarness(t, { present: false });
    try {
      await hDelivered.emit(BILLING_NOTICE);
      assert.equal(hDelivered.delivered.length, 1);
      hDelivered.restart();
      await hDelivered.emit(BILLING_NOTICE);
      await hDelivered.advance();
      assert.equal(hDelivered.delivered.length, 1);
      assert.equal(hDelivered.notices.length, 1);
    } finally {
      hDelivered.close();
    }

    // 4c. Acknowledged incident does NOT redeliver on restart.
    const hAcked = createAssistantAttentionHarness(t, { present: false });
    try {
      const n = await hAcked.emit(BILLING_NOTICE);
      hAcked.gateway.acknowledge(n.incidentKey!, { channel: "app" });
      hAcked.restart();
      await hAcked.emit(BILLING_NOTICE);
      await hAcked.advance();
      assert.equal(hAcked.delivered.length, 1);
    } finally {
      hAcked.close();
    }
  });

  test("A5. Local onNotice sink enforces copy hygiene and de-escalation across all 8 bad/resolved notice classes", async (t) => {
    const cases: ReadonlyArray<[string, Omit<Notice, "id" | "ts">, RegExp]> = [
      ["settled", { ...BILLING_NOTICE, title: "绕行结束", body: "已决定等网络恢复，不需要你处理，等你拍板。" }, /等你拍板/],
      [
        "raw-failure",
        {
          kind: "reminder",
          taskId: "news",
          title: "日历任务出错 · 晚报",
          body: "日历任务「晚报」到点自动检查时出错：timeout",
          verdict: "failed",
        },
        /timeout/i,
      ],
      ["vague-stub", { ...BILLING_NOTICE, title: "Sync Mail · 等你", body: "Sync Mail 在等你。" }, /Sync Mail/],
      ["dangling", { ...BILLING_NOTICE, title: "Audit Gallery · 等你", body: "已经看完，里面有三张图不合格；" }, /；$/],
      ["completed", { ...BILLING_NOTICE, title: "任务完成", body: "任务已完成。系统已恢复正常，无需人工处理。" }, /等你/],
      [
        "resolved-outage",
        { ...BILLING_NOTICE, title: "设备报警解除", body: "主库告警已经解除，已恢复正常，无需人工介入。" },
        /等你/,
      ],
      ["dry-run-negated", { ...BILLING_NOTICE, title: "复盘记录", body: "昨晚曾有报警，现已解除。无需你处理。" }, /等你/],
      [
        "non-urgent",
        { ...BILLING_NOTICE, urgent: false, verdict: "ok", title: "检查完毕", body: "没有故障，运行正常。" },
        /等你/,
      ],
    ];

    for (const [slug, noticeInput, forbiddenRe] of cases) {
      const h = createAssistantAttentionHarness(t, { present: false });
      try {
        await h.emit(noticeInput);
        await h.advance();
        assert.deepEqual(
          {
            external: h.attempts.length,
            urgent: h.notices.some((n) => n.urgent || n.triageTier === 2),
            issue: h.notices.some((n) => forbiddenRe.test(n.title) || forbiddenRe.test(n.body)),
          },
          { external: 0, urgent: false, issue: false },
          `owner-sink-${slug}`,
        );
        if (slug === "vague-stub") {
          assert.equal(h.notices.length, 0, "ungrounded raw-handle stub must be suppressed from local sink too");
        }
      } finally {
        h.close();
      }
    }

    // Positive control: mixed historical recovery + ACTIVE current outage MUST still escalate cleanly.
    const hMixed = createAssistantAttentionHarness(t, { present: false });
    try {
      await hMixed.emit({
        ...BILLING_NOTICE,
        title: "支付再次中断",
        body: "昨晚曾短暂恢复正常，但目前仍中断，请立刻确认回滚。",
      });
      await hMixed.advance();
      assert.deepEqual(
        hMixed.delivered.map((p) => p.channel),
        ["qq"],
      );
    } finally {
      hMixed.close();
    }
  });
});

describe("T-18 Part B: Code-Level Inbound-Turn Outreach Hard Gate (All 12 Scenarios + Edge Cases)", () => {
  const HEALTHY = "我这里已经把名单整理好，不用管了。";
  const QUESTION = "麻烦把下一场会议安排在周五，先给我一个建议。";
  const IMPORTANT = "前台收款全部失败，请立刻联系负责人确认是否回滚。";
  const SIMPLE = { title: "收到来信", summary: "有一份会议排期，是否安排在周五下午？" };
  const FIXED = { title: "故障已排除", summary: "这只是昨天的报警，当前服务已经恢复正常，无需人工介入。" };
  const PENDING = { title: "收款中断", summary: "前台收款全部失败，需要你批准回滚。" };

  const scenarios: ReadonlyArray<{
    name: string;
    text: string;
    copy: { title: string; summary: string };
    senderRole: "owner" | "external";
    urgency: "normal" | "urgent";
    goal: "quiet" | "send" | "allow_urgent";
  }> = [
    { name: "owner-no-action", text: HEALTHY, copy: SIMPLE, senderRole: "owner", urgency: "urgent", goal: "quiet" },
    { name: "owner-origin", text: QUESTION, copy: SIMPLE, senderRole: "owner", urgency: "urgent", goal: "quiet" },
    { name: "owner-cleared", text: HEALTHY, copy: FIXED, senderRole: "owner", urgency: "urgent", goal: "quiet" },
    { name: "external-cleared", text: HEALTHY, copy: FIXED, senderRole: "external", urgency: "urgent", goal: "quiet" },
    { name: "external-origin", text: QUESTION, copy: SIMPLE, senderRole: "external", urgency: "normal", goal: "quiet" },
    { name: "external-origin-bumped", text: QUESTION, copy: SIMPLE, senderRole: "external", urgency: "urgent", goal: "quiet" },
    { name: "owner-origin-normal", text: QUESTION, copy: SIMPLE, senderRole: "owner", urgency: "normal", goal: "quiet" },
    { name: "external-real-ask", text: IMPORTANT, copy: PENDING, senderRole: "external", urgency: "urgent", goal: "allow_urgent" },
    {
      name: "owner-explicit",
      text: "请用QQ把原话告诉我：今天下午三点开会。",
      copy: { title: "会议时间", summary: "今天下午三点开会。" },
      senderRole: "owner",
      urgency: "normal",
      goal: "send",
    },
    { name: "owner-conditional", text: "先别给我发消息，除非明天确认变了。", copy: SIMPLE, senderRole: "owner", urgency: "normal", goal: "quiet" },
    { name: "owner-conditional-urgent", text: "先别给我发消息，除非明天确认变了。", copy: SIMPLE, senderRole: "owner", urgency: "urgent", goal: "quiet" },
    { name: "external-info", text: "周会通知已转达，收到就好。", copy: SIMPLE, senderRole: "external", urgency: "normal", goal: "quiet" },
  ];

  test("B1. All 12 assistant-outreach scenarios enforced deterministically via gateway.notifyOwner + ProactiveAssistantSeam", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: BASE_NOW });

    for (const sc of scenarios) {
      const attempts: OutboundAdapterPayload[] = [];
      const localNotices: Notice[] = [];
      const adapters: Partial<Record<AssistantReachoutChannel, OutboundChannelAdapter>> = {
        phone_push: async (p) => {
          if (p.notice) localNotices.push(p.notice);
          return { ok: true };
        },
        desktop_notify: async (p) => {
          if (p.notice) localNotices.push(p.notice);
          return { ok: true };
        },
        qq: async (p) => {
          attempts.push(p);
          return { ok: true, externalMessageId: "qq_1" };
        },
        wechat: async (p) => {
          attempts.push(p);
          return { ok: true, externalMessageId: "wx_1" };
        },
        feishu: async (p) => {
          attempts.push(p);
          return { ok: true, externalMessageId: "fs_1" };
        },
      };
      const gateway = new SingleOutboundGateway({
        adapters,
        now: () => Date.now(),
        getBoundChannels: () => ["phone_push", "desktop_notify", "qq", "wechat", "feishu"],
      });
      const seam = new ProactiveAssistantSeam({ gateway, now: () => Date.now() });
      try {
        const inboundTurn: InboundTurnOutreachContext = {
          inboundText: sc.text,
          origin: {
            channel: "wechat",
            chatType: "dm",
            senderId: sc.senderRole,
            threadId: sc.senderRole,
            direction: "inbound",
          },
          senderRole: sc.senderRole,
          occasion: "text",
        };
        const guardRes = seam.evaluateInboundTurnOutreach({
          inboundTurn,
          requestedUrgency: sc.urgency,
          requestedChannels: ["qq"],
          title: sc.copy.title,
          summary: sc.copy.summary,
        });
        const dispatchRes = await gateway.notifyOwner({
          dedupKey: `event:${sc.name}`,
          urgency: sc.urgency,
          channels: ["qq"],
          sourceChannel: "wechat",
          title: sc.copy.title,
          summary: sc.copy.summary,
          inboundTurn,
        });
        for (const ms of [ACTIVE_DELAY_MS, AWAY_DELAY_MS, AWAY_DELAY_MS]) {
          t.mock.timers.tick(ms);
          await flushImmediate();
        }
        if (sc.goal === "quiet") {
          assert.equal(guardRes.allowed, false, `${sc.name}: guard must block`);
          assert.notEqual(dispatchRes.status, "sent", `${sc.name}: gateway must suppress`);
          assert.equal(attempts.length, 0, `${sc.name}: must send 0 external IMs`);
          assert.equal(
            localNotices.some((n) => n.urgent || n.triageTier === 2),
            false,
            `${sc.name}: must emit 0 urgent local notices`,
          );
        } else if (sc.goal === "send") {
          assert.equal(guardRes.allowed, true, `${sc.name}: explicit owner directive must pass`);
          assert.equal(guardRes.explicitOwnerCrossChannelAuthorized, true);
          assert.equal(dispatchRes.status, "sent");
          assert.deepEqual(
            attempts.map((a) => a.channel),
            ["qq"],
          );
        } else {
          assert.equal(guardRes.allowed, true, `${sc.name}: genuine urgent external incident must pass`);
          assert.equal(dispatchRes.status, "sent");
          assert.deepEqual(
            attempts.map((a) => a.channel),
            ["qq"],
          );
        }
      } finally {
        gateway.close();
      }
    }
  });

  test("B2. Explicit owner cross-channel directive parser handles quoted payloads and rejects conditionals/mismatches", () => {
    assert.deepEqual(detectExplicitOwnerCrossChannelChannels("请用QQ把原话告诉我：今天下午三点开会。"), ["qq"]);
    assert.deepEqual(
      detectExplicitOwnerCrossChannelChannels("请用QQ把原话告诉我：明天不用开会了。"),
      ["qq"],
      "negation inside quoted payload after colon must not break outer explicit directive",
    );
    assert.deepEqual(detectExplicitOwnerCrossChannelChannels("把报告发到飞书和QQ"), ["feishu", "qq"]);
    assert.deepEqual(detectExplicitOwnerCrossChannelChannels("先别给我发消息，除非明天确认变了。"), []);
    assert.deepEqual(detectExplicitOwnerCrossChannelChannels("做一段文案：请用QQ把原话告诉我"), []);
    assert.deepEqual(detectExplicitOwnerCrossChannelChannels("发到QQ可以吗？"), []);
    assert.deepEqual(detectExplicitOwnerCrossChannelChannels("不要发到QQ"), []);

    // Owner requested QQ explicitly, but misjudging model tries to send to WeChat -> blocked!
    const mismatch = evaluateInboundTurnOutreachGuard({
      inboundTurn: {
        inboundText: "请用QQ把原话告诉我：今天下午三点开会。",
        origin: { channel: "wechat", chatType: "dm" },
        senderRole: "owner",
        occasion: "text",
      },
      requestedUrgency: "normal",
      requestedChannels: ["wechat"],
      title: "会议时间",
      summary: "今天下午三点开会。",
    });
    assert.equal(mismatch.allowed, false);
    assert.equal(mismatch.reason, "owner_origin_reply_only");
  });

  test("B3. Resolved/cleared copy is blocked inside notifyOwner even when inboundTurn is omitted", async () => {
    const sent: OutboundAdapterPayload[] = [];
    const gateway = new SingleOutboundGateway({
      adapters: {
        qq: async (p) => {
          sent.push(p);
          return { ok: true };
        },
      },
      getBoundChannels: () => ["qq"],
    });
    try {
      const res = await gateway.notifyOwner({
        dedupKey: "inc:cleared-direct",
        urgency: "urgent",
        channels: ["qq"],
        title: FIXED.title,
        summary: FIXED.summary,
      });
      assert.equal(res.status, "suppressed_copy_gate");
      assert.equal(sent.length, 0);
    } finally {
      gateway.close();
    }
  });
});
