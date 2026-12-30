/**
 * Isolated runtime & state-machine verification for proactive assistant triage,
 * Read-Before-Notify hard gating, quiet-by-default suppression, origin-first resolution,
 * single best-channel selection, cross-surface dedup & instant stop, promise follow-through
 * receipts, and fail-closed model fault handling with deterministic P0 fallback.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS,
  URGENT_ESCALATION_AWAY_WAVE_DELAY_MS,
  type AssistantReachoutChannel,
} from "@herdr-pocket/protocol";
import {
  SingleOutboundGateway,
  type OutboundAdapterPayload,
  type OutboundChannelAdapter,
} from "../src/assistant/outboundGateway.ts";
import { OwnerActivityTracker } from "../src/assistant/ownerActivity.ts";
import { ProactiveAssistantSeam } from "../src/assistant/proactiveAssistantSeam.ts";
import {
  CrossSurfaceIncidentLedger,
  classifyModelOrRuntimeFault,
  isValidSystemVerifiedP0,
  selectSingleBestChannel,
  type CrossSurfaceKind,
  type SystemVerifiedP0Evidence,
} from "../src/assistant/proactiveDeliveryArbiter.ts";
import {
  ProactiveEvidenceLedger,
  evaluateProactiveGate,
  verifyEvidenceReceipt,
  type EvidenceReceipt,
} from "../src/assistant/proactiveEvidenceGate.ts";
import {
  ProactivePromiseLedger,
  createToolExecutionReceipt,
  detectUnverifiedCompletionClaim,
} from "../src/assistant/proactivePromiseLedger.ts";
import {
  FORBIDDEN_AUTO_STOP_TAIL_RE,
  auditFinalExternalText,
  evaluateOutboundDecisionAndCopyGate,
  formatCleanExternalOutreachText,
} from "../src/assistant/proactiveOutboundCopyGuard.ts";
import { claimsCompletionWithoutTools } from "../src/assistant/quietRuns.ts";
import { WakeOutreach, ownerDeliveryIntent } from "../src/assistant/smartOutreachPolicy.ts";
import { MAX_WAKE_SAY, cutAtSentence, parseWakeWithMemories } from "../src/assistant/speech.ts";
import { classifyTriageEvent } from "../src/assistant/triagePolicy.ts";
import { replyEvidence, replyTelemetry } from "../src/assistant/turnEvidence.ts";

const SOCIAL_CHANNELS: readonly AssistantReachoutChannel[] = ["qq", "wechat", "feishu"];

function createMockGateway(opts?: {
  now?: () => number;
  ownerActivity?: OwnerActivityTracker;
  boundChannels?: AssistantReachoutChannel[];
  enforceEvidenceGate?: boolean;
  failChannels?: ReadonlySet<AssistantReachoutChannel>;
}) {
  const dispatched: OutboundAdapterPayload[] = [];
  const makeAdapter = (ch: AssistantReachoutChannel): OutboundChannelAdapter => async (payload) => {
    if (opts?.failChannels?.has(ch)) {
      return { ok: false, error: `${ch}_unavailable` };
    }
    dispatched.push(payload);
    return { ok: true, externalMessageId: `msg_${ch}_${dispatched.length}` };
  };
  const bound = opts?.boundChannels ?? ["phone_push", "desktop_notify", "qq", "wechat", "feishu"];
  const adapters: Partial<Record<AssistantReachoutChannel, OutboundChannelAdapter>> = {};
  for (const ch of bound) {
    adapters[ch] = makeAdapter(ch);
  }
  const gateway = new SingleOutboundGateway({
    adapters,
    now: opts?.now,
    getBoundChannels: () => bound,
    getOwnerActivity: opts?.ownerActivity ? () => opts.ownerActivity!.snapshot() : undefined,
    enforceEvidenceGate: opts?.enforceEvidenceGate,
  });
  return {
    gateway,
    dispatched,
    socialSent: () => dispatched.filter((p) => SOCIAL_CHANNELS.includes(p.channel)).map((p) => p.channel),
    allSent: () => dispatched.map((p) => p.channel),
  };
}

function buildCompleteReceipt(
  turnId: string,
  opts?: {
    nowMs?: number;
    content?: string;
    ownerAlreadyRepliedAfter?: boolean;
    ownerReadAt?: number;
    alreadyHandled?: boolean;
  },
): EvidenceReceipt {
  const nowMs = opts?.nowMs ?? 1_798_000_000_000;
  const ledger = new ProactiveEvidenceLedger(turnId, { now: () => nowMs });
  ledger.recordSourceRead({
    sourceId: "thread:feishu:oc_ops_1",
    kind: "thread_history",
    channel: "feishu",
    threadId: "oc_ops_1",
    content: opts?.content ?? "线上支付回调持续 502，需要主人立即确认是否切主备",
    observedAt: nowMs - 1_000,
    ownerAlreadyRepliedAfter: opts?.ownerAlreadyRepliedAfter,
    ownerReadAt: opts?.ownerReadAt,
    alreadyHandled: opts?.alreadyHandled,
    checkedPriorDisposition: true,
  });
  ledger.commitRound();
  return ledger.issueReceipt(nowMs);
}

describe("T-18 Proactive Assistant Anti-Spam & Closed-Loop Architecture (7 Core Invariants)", () => {
  test("1. Read-Before-Notify Hard Gate blocks uninspected, boilerplate, same-round, partial, and tampered receipts", async () => {
    let clock = 1_798_000_000_000;
    const { gateway, socialSent } = createMockGateway({ now: () => clock, enforceEvidenceGate: true });
    const seam = new ProactiveAssistantSeam({
      gateway,
      now: () => clock,
      getConfiguredPriority: () => ["qq", "wechat", "feishu"],
    });
    try {
      // 1a. No receipt at all -> blocked_missing_evidence, 0 external messages.
      const noReceiptRes = await seam.dispatchProactiveOutreach({
        dedupKey: "inc:no-read",
        title: "线上支付告警",
        summary: "生产支付接口持续报错 502，需要立即确认。",
        explicitUrgent: true,
      });
      assert.equal(noReceiptRes.disposition.state, "blocked_missing_evidence");
      assert.equal(noReceiptRes.disposition.externalAllowed, false);
      assert.deepEqual(socialSent(), []);

      // 1b. Non-evidence tools (search_tools / notify_owner) and boilerplate reads do NOT unlock outreach.
      seam.beginTurn("turn_boilerplate");
      seam.recordToolExecution("turn_boilerplate", {
        toolName: "search_tools",
        ok: true,
        outputSummary: "found notify_owner",
      });
      seam.recordToolExecution("turn_boilerplate", {
        toolName: "read_agent",
        ok: true,
        outputSummary: "停了。",
      });
      seam.commitTurnRound("turn_boilerplate");
      const boilerRes = await seam.dispatchProactiveOutreach({
        turnId: "turn_boilerplate",
        dedupKey: "inc:boilerplate",
        title: "会话异常",
        summary: "线上网关断开需要立即确认回滚。",
        explicitUrgent: true,
      });
      assert.equal(boilerRes.disposition.state, "blocked_missing_evidence");
      assert.deepEqual(socialSent(), []);

      // 1c. Same-round concurrency guard: read recorded but round not committed yet -> blocked.
      seam.beginTurn("turn_uncommitted");
      seam.recordToolExecution("turn_uncommitted", {
        toolName: "read_logs",
        ok: true,
        outputSummary: "核心交易接口 502 持续 3 分钟，等待人工回滚审批",
        checkedPriorDisposition: true,
      });
      const sameRoundRes = await seam.dispatchProactiveOutreach({
        turnId: "turn_uncommitted",
        dedupKey: "inc:same-round",
        title: "核心交易 502",
        summary: "核心交易接口 502 持续 3 分钟，需人工批准回滚。",
        explicitUrgent: true,
      });
      assert.equal(sameRoundRes.disposition.state, "blocked_missing_evidence");
      assert.deepEqual(socialSent(), []);

      // 1d. Source read WITHOUT prior-disposition check -> blocked with missingChecks including prior_disposition.
      seam.beginTurn("turn_no_disp");
      seam.recordToolExecution("turn_no_disp", {
        toolName: "read_logs",
        ok: true,
        outputSummary: "门店网关掉线，客户排队等待核销",
        checkedPriorDisposition: false,
      });
      seam.commitTurnRound("turn_no_disp");
      const noDispRes = await seam.dispatchProactiveOutreach({
        turnId: "turn_no_disp",
        dedupKey: "inc:no-disp",
        title: "门店网关掉线",
        summary: "门店网关掉线导致无法核销，需本人确认重启。",
        explicitUrgent: true,
      });
      assert.equal(noDispRes.disposition.state, "blocked_missing_evidence");
      assert.ok(noDispRes.disposition.missingChecks.includes("prior_disposition"));
      assert.deepEqual(socialSent(), []);

      // 1e. Forged / tampered EvidenceReceipt -> rejected at both gate & SingleOutboundGateway.
      const genuine = buildCompleteReceipt("turn_forged", { nowMs: clock });
      const tampered: EvidenceReceipt = {
        ...genuine,
        ownerAlreadyHandled: false,
        sealHash: "000000000000000000000000",
      };
      assert.equal(verifyEvidenceReceipt(tampered), false);
      const gwTampered = await gateway.notifyOwner({
        urgency: "urgent",
        dedupKey: "inc:tampered",
        title: "伪造凭证测试",
        summary: "生产故障需要紧急审批。",
        evidenceReceipt: tampered,
        requireEvidenceReceipt: true,
      });
      assert.equal(gwTampered.status, "suppressed_missing_evidence");
      assert.deepEqual(socialSent(), []);

      // 1f. Complete read + prior disposition check + committed round -> allowed, strictly 1 IM sent.
      seam.recordPriorDisposition("turn_no_disp", {
        sourceId: "thread:store_1",
        ownerAlreadyRepliedAfter: false,
        alreadyHandled: false,
      });
      seam.commitTurnRound("turn_no_disp");
      const allowedRes = await seam.dispatchProactiveOutreach({
        turnId: "turn_no_disp",
        dedupKey: "inc:verified-store",
        title: "门店网关掉线",
        summary: "门店网关掉线导致无法核销，需本人确认重启。",
        explicitUrgent: true,
      });
      assert.equal(allowedRes.disposition.state, "escalate_single_channel");
      assert.equal(allowedRes.dispatchResult?.status, "sent");
      assert.deepEqual(socialSent(), ["qq"]);

      // 1g. WakeOutreach structured evidence summary & already-handled rejection.
      const wake = new WakeOutreach();
      wake.observe("生产数据库主从断开，需确认切库", "read_logs");
      wake.observeDisposition({ ownerAlreadyHandled: true, observedReadOrReplyAt: clock });
      wake.nextRound();
      assert.equal(wake.evidenceSummary().inspectedSources.length, 1);
      assert.equal(wake.evidenceSummary().dispositionChecked, true);
      assert.throws(() => wake.inspectBeforeNotify("请确认切库"), /主人已处理或已回复/);
    } finally {
      gateway.close();
    }
  });

  test("2. Quiet-by-Default suppresses already-replied, owner-read, handled, unchanged, peer chatter, self-audit, and noise", async () => {
    const nowMs = 1_798_000_100_000;
    const { gateway, allSent } = createMockGateway({ now: () => nowMs });
    const seam = new ProactiveAssistantSeam({
      gateway,
      now: () => nowMs,
      getOwnerNames: () => ["老陈", "陈总"],
    });
    try {
      // 2a. Owner already replied after source message.
      const repliedReceipt = buildCompleteReceipt("t_replied", {
        nowMs,
        ownerAlreadyRepliedAfter: true,
      });
      const r1 = await seam.dispatchProactiveOutreach({
        explicitReceipt: repliedReceipt,
        dedupKey: "inc:already-replied",
        title: "支付异常",
        summary: "生产支付回调报错 502，需主人确认。",
        explicitUrgent: true,
      });
      assert.equal(r1.disposition.state, "quiet_suppressed");
      assert.equal(r1.disposition.reason, "owner_already_replied");

      // 2b. Owner read timestamp >= eventAt.
      const readReceipt = buildCompleteReceipt("t_read", {
        nowMs,
        ownerReadAt: nowMs - 500,
      });
      const r2 = await seam.dispatchProactiveOutreach({
        explicitReceipt: readReceipt,
        dedupKey: "inc:already-read",
        eventAt: nowMs - 1_000,
        title: "门禁告警",
        summary: "门店前门离线，需远程开门。",
        explicitUrgent: true,
      });
      assert.equal(r2.disposition.state, "quiet_suppressed");
      assert.equal(r2.disposition.reason, "owner_already_read");

      // 2c. Unchanged state poll.
      const cleanReceipt = buildCompleteReceipt("t_clean", { nowMs });
      const r3 = await seam.dispatchProactiveOutreach({
        explicitReceipt: cleanReceipt,
        dedupKey: "inc:unchanged",
        title: "巡检状态",
        summary: "服务仍保持上次观察状态。",
        isUnchangedState: true,
      });
      assert.equal(r3.disposition.state, "quiet_suppressed");
      assert.equal(r3.disposition.reason, "unchanged_state");

      // 2d. Colleague A <-> B peer chatter in group (not mentioning owner).
      const r4 = evaluateProactiveGate({
        text: "@小王 帮我看下这个构建脚本怎么改",
        origin: { channel: "feishu", chatType: "group", threadId: "oc_dev_group" },
        ownerNames: ["老陈", "陈总"],
        receipt: cleanReceipt,
      });
      assert.equal(r4.state, "quiet_suppressed");
      assert.equal(r4.reason, "peer_to_peer_chatter");

      // 2e. Useless peer disclaimer / follow-up patch bubble.
      const r5 = evaluateProactiveGate({
        text: "这个问题是问小王的，我先不替你答应",
        origin: { channel: "feishu", chatType: "group" },
        receipt: cleanReceipt,
      });
      assert.equal(r5.state, "quiet_suppressed");
      assert.equal(r5.reason, "peer_to_peer_chatter");

      // 2f. Owner DM already replied + self-audit apology follow-up.
      const r6 = evaluateProactiveGate({
        text: "抱歉，刚才把提醒到点时间说成事情发生时间了，我再道歉澄清一下",
        speakerRole: "owner",
        alreadyRepliedInOrigin: true,
        origin: { channel: "wechat", chatType: "dm" },
        receipt: cleanReceipt,
      });
      assert.equal(r6.state, "quiet_suppressed");
      assert.equal(r6.reason, "self_audit_followup");

      // 2g. Casual chatter / noise & non-urgent guards.
      for (const quietText of ["哈哈哈", "收到", "中午吃啥", "这是演练：模拟线上数据库宕机"]) {
        const res = evaluateProactiveGate({
          text: quietText,
          receipt: cleanReceipt,
        });
        assert.equal(res.state, "quiet_suppressed", quietText);
      }

      // 2h. classifyTriageEvent also deterministically quiets handled/owner-replied/peer/self-audit items.
      const triageReplied = classifyTriageEvent({
        text: "门店网络报错，需要排查",
        ownerRepliedAfterSource: true,
        boundChannels: ["qq", "wechat", "feishu"],
      });
      assert.equal(triageReplied.tier, 0);
      assert.equal(triageReplied.suppressQuietly, true);
      assert.deepEqual(triageReplied.recommendedChannels, []);

      assert.deepEqual(allSent(), [], "quiet_suppressed scenarios MUST emit 0 messages on every channel");
    } finally {
      gateway.close();
    }
  });

  test("3. Origin-First Resolution answers origin-resolvable queries in place without cross-channel reachout", async () => {
    const nowMs = 1_798_000_200_000;
    const { gateway, allSent, socialSent } = createMockGateway({ now: () => nowMs });
    const seam = new ProactiveAssistantSeam({
      gateway,
      now: () => nowMs,
      getConfiguredPriority: () => ["qq", "wechat", "feishu"],
    });
    try {
      const receipt = buildCompleteReceipt("t_origin", {
        nowMs,
        content: "同事在飞书私聊询问接口文档地址和当前版本号",
      });
      const res = await seam.dispatchProactiveOutreach({
        explicitReceipt: receipt,
        dedupKey: "inc:doc-link-lookup",
        title: "文档链接询问",
        summary: "请问接口文档地址在哪？当前版本号是多少？",
        origin: { channel: "feishu", chatType: "dm", threadId: "fs_dm_peer_1" },
      });
      assert.equal(res.disposition.state, "origin_reply_only");
      assert.equal(res.disposition.originChannel, "feishu");
      assert.equal(res.disposition.crossChannelNotifyBlocked, true);
      assert.deepEqual(allSent(), []);

      // Direct gateway guard also enforces originResolvable for non-urgent notices.
      const gwOriginBlocked = await gateway.notifyOwner({
        urgency: "normal",
        dedupKey: "inc:origin-direct",
        sourceChannel: "wechat",
        title: "文档查询",
        summary: "已在微信原会话可直接回复。",
        originResolvable: true,
      });
      assert.equal(gwOriginBlocked.status, "suppressed_origin_first");
      assert.deepEqual(allSent(), []);

      // Contrast: offline meeting / payment approval CANNOT be auto-promised in origin -> escalates to 1 channel only.
      const approvalReceipt = buildCompleteReceipt("t_approval", {
        nowMs,
        content: "财务发来供应商尾款打款审批单，须本人今天五点前签字放行",
      });
      const escalated = await seam.dispatchProactiveOutreach({
        explicitReceipt: approvalReceipt,
        dedupKey: "inc:payment-approval",
        title: "供应商尾款审批",
        summary: "供应商尾款打款审批单需本人签字放行。",
        origin: { channel: "feishu", chatType: "dm", threadId: "fs_dm_finance" },
      });
      assert.equal(escalated.disposition.state, "escalate_single_channel");
      assert.equal(socialSent().length, 1, "must pick strictly 1 single external channel, never 3-channel blast");
      assert.equal(socialSent()[0], "qq", "skips origin feishu and picks top single channel qq");
    } finally {
      gateway.close();
    }
  });

  test("4. Single Best-Channel Selection never blasts QQ+WeChat+Feishu together; escalates 1-by-1 only on timeout", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let clock = 1_798_000_300_000;

    // 4a. Owner active in Pocket -> Wave 1 hits Pocket ONLY (0 IMs); IM ladder steps 1-by-1 after delays.
    const activeTracker = new OwnerActivityTracker({
      now: () => clock,
      getOnlineViewers: () => [{ id: "v1", name: "Mac", platform: "darwin", online: true }],
    });
    activeTracker.record({ surface: "desktop", kind: "chat_send", label: "主窗口" });
    activeTracker.record({ surface: "feishu", kind: "im_message", label: "飞书", ts: clock - 30_000 });
    const activePlan = selectSingleBestChannel({
      urgency: "urgent",
      sourceChannel: "agent",
      boundChannels: ["desktop_notify", "phone_push", "qq", "wechat", "feishu"],
      configuredPriority: ["wechat", "qq", "feishu"],
      ownerActivity: activeTracker.snapshot(clock),
    });
    assert.equal(activePlan.externalWave1Channel, null, "active in Pocket -> 0 external IMs in Wave 1");
    assert.deepEqual(
      activePlan.orderedFallbackChain.map((s) => s.channel),
      ["feishu", "wechat", "qq"],
      "recent IM feishu leads ordered single-channel fallback chain, followed by configured priority",
    );

    // 4b. Owner AWAY -> Wave 1 delivers strictly 1 best IM (feishu) and STOPS on success (0 timed chasing to wechat/qq!).
    clock += 15 * 60 * 1000; // Pocket idle
    const { gateway, socialSent } = createMockGateway({
      now: () => clock,
      ownerActivity: activeTracker,
    });
    const seam = new ProactiveAssistantSeam({
      gateway,
      now: () => clock,
      getOwnerActivity: () => activeTracker.snapshot(clock),
      getConfiguredPriority: () => ["wechat", "qq", "feishu"],
    });
    try {
      const receipt = buildCompleteReceipt("t_single_ch", { nowMs: clock });
      const res = await seam.dispatchProactiveOutreach({
        explicitReceipt: receipt,
        dedupKey: "inc:away-single-best",
        title: "核心数据库宕机",
        summary: "生产主库连接断开，需要立即确认切主。",
        origin: { channel: "agent", chatType: "system" },
        explicitUrgent: true,
      });
      assert.equal(res.disposition.state, "escalate_single_channel");
      assert.equal(res.channelPlan?.externalWave1Channel, "feishu");
      assert.deepEqual(socialSent(), ["feishu"], "Wave 1 must send to strictly ONE IM channel (feishu)");

      // Advance well past all wave timers -> MUST NOT chase wechat/qq once Wave 1 succeeded!
      t.mock.timers.tick(URGENT_ESCALATION_AWAY_WAVE_DELAY_MS * 4 + URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS);
      await Promise.resolve();
      assert.deepEqual(socialSent(), ["feishu"], "successful Wave 1 delivery MUST stop without timed multi-IM chasing");
    } finally {
      gateway.close();
    }

    // 4b-failover. ONLY when primary IM fails (`delivered === 0`), fail over to the next single channel (wechat) and stop!
    const { gateway: failGw, socialSent: failSocialSent } = createMockGateway({
      now: () => clock,
      ownerActivity: activeTracker,
      failChannels: new Set<AssistantReachoutChannel>(["feishu"]),
    });
    const failSeam = new ProactiveAssistantSeam({
      gateway: failGw,
      now: () => clock,
      getOwnerActivity: () => activeTracker.snapshot(clock),
      getConfiguredPriority: () => ["wechat", "qq", "feishu"],
    });
    try {
      const receipt = buildCompleteReceipt("t_failover", { nowMs: clock });
      const res = await failSeam.dispatchProactiveOutreach({
        explicitReceipt: receipt,
        dedupKey: "inc:away-failover",
        title: "支付服务中断",
        summary: "线上支付全量失败，回滚需要你在控制台确认。",
        origin: { channel: "agent", chatType: "system" },
        explicitUrgent: true,
      });
      assert.equal(res.dispatchResult?.status, "sent");
      assert.deepEqual(failSocialSent(), ["wechat"], "primary feishu failure must fail over strictly to next single channel wechat");
      t.mock.timers.tick(URGENT_ESCALATION_AWAY_WAVE_DELAY_MS * 4);
      await Promise.resolve();
      assert.deepEqual(failSocialSent(), ["wechat"], "after failover succeeds on wechat, must NOT also chase qq");
    } finally {
      failGw.close();
    }

    // 4c. ReplyEscalation blocks unauthorized parallel QQ + WeChat + Feishu DM fan-out.
    const { gateway: replyGw, socialSent: replySent } = createMockGateway({ now: () => clock });
    try {
      const results = await Promise.all([
        replyGw.sendChannelReply({ turnId: "turn_3im", targetChannel: "qq", chatType: "dm", text: "紧急状态同步" }),
        replyGw.sendChannelReply({ turnId: "turn_3im", targetChannel: "wechat", chatType: "dm", text: "紧急状态同步" }),
        replyGw.sendChannelReply({ turnId: "turn_3im", targetChannel: "feishu", chatType: "dm", text: "紧急状态同步" }),
      ]);
      assert.equal(results.filter((r) => r.status === "sent").length, 1);
      assert.deepEqual(replySent(), ["qq"], "unauthorized parallel QQ+WeChat+Feishu replies must fire ONLY 1 channel");

      // Owner replies in app -> cancels BOTH queued wechat and feishu followups!
      replyGw.acknowledgeFromOwnerActivity({ channel: "app", text: "收到" });
      t.mock.timers.tick(URGENT_ESCALATION_AWAY_WAVE_DELAY_MS * 3);
      await Promise.resolve();
      assert.deepEqual(replySent(), ["qq"], "owner ack must cancel both queued wechat and feishu replies");
    } finally {
      replyGw.close();
    }

    // 4d. ownerDeliveryIntent authorizes direct owner multi-channel commands across QQ/WeChat/Feishu, rejects conditionals.
    assert.equal(ownerDeliveryIntent("把今天进度顺手发到 QQ 和飞书"), "dual");
    assert.equal(ownerDeliveryIntent("把报告发到微信和飞书"), "dual");
    assert.equal(ownerDeliveryIntent("先把报告发到 QQ，没回再发飞书"), undefined);
    assert.equal(ownerDeliveryIntent("不要同时发到 QQ 和飞书"), undefined);
  });

  test("5. Cross-Surface Incident Dedup & Instant Stop across Desktop, App, QQ, WeChat, and Feishu", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const surfacesToTest: ReadonlyArray<{ surface: CrossSurfaceKind; kind: "read" | "replied" | "acked" | "handled" }> = [
      { surface: "desktop", kind: "read" },
      { surface: "mobile", kind: "acked" },
      { surface: "qq", kind: "replied" },
      { surface: "wechat", kind: "handled" },
      { surface: "feishu", kind: "acked" },
    ];

    for (const entry of surfacesToTest) {
      let clock = 1_798_000_400_000;
      const { gateway, socialSent, allSent } = createMockGateway({ now: () => clock });
      const seam = new ProactiveAssistantSeam({
        gateway,
        now: () => clock,
        getConfiguredPriority: () => ["qq", "wechat", "feishu"],
      });
      try {
        const receipt = buildCompleteReceipt(`t_stop_${entry.surface}`, { nowMs: clock });
        const incKey = `inc:cross:${entry.surface}`;
        const first = await seam.dispatchProactiveOutreach({
          explicitReceipt: receipt,
          dedupKey: incKey,
          incidentKey: incKey,
          title: "冷库温控报警",
          summary: "冷库温度持续升高至 12 度，需要立即确认处置。",
          origin: { channel: "system", chatType: "system", threadId: `th_${entry.surface}` },
          explicitUrgent: true,
          systemVerifiedEmergency: true,
          allowEmergencyMultiChannelChase: true,
        });
        assert.equal(first.dispatchResult?.status, "sent");
        assert.deepEqual(socialSent(), ["qq"], `Wave 1 should hit only qq (${entry.surface})`);
        const countAfterWave1 = allSent().length;

        // Owner reads/replies/acks/handles on THIS surface -> instant global stop on ALL other surfaces!
        const res = seam.recordOwnerResolution({
          surface: entry.surface,
          resolutionKind: entry.kind,
          incidentKey: incKey,
          actor: "主人",
        });
        assert.deepEqual(res.resolvedIncidentKeys, [incKey]);
        assert.ok(res.cancelledGatewayTimers >= 1, `must cancel pending escalation timer (${entry.surface})`);

        // Advance well past all follow-up wave delays -> ZERO additional sends on wechat/feishu!
        t.mock.timers.tick(URGENT_ESCALATION_AWAY_WAVE_DELAY_MS * 5 + URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS);
        await Promise.resolve();
        assert.deepEqual(socialSent(), ["qq"], `no follow-up IM may fire after ${entry.surface} ${entry.kind}`);
        assert.equal(allSent().length, countAfterWave1);

        // Retry with same incidentKey -> suppressed across surfaces.
        const retrySameKey = await seam.dispatchProactiveOutreach({
          explicitReceipt: receipt,
          dedupKey: incKey,
          incidentKey: incKey,
          title: "冷库温控报警",
          summary: "冷库温度持续升高至 12 度，需要立即确认处置。",
          origin: { channel: "system", chatType: "system", threadId: `th_${entry.surface}` },
          explicitUrgent: true,
        });
        assert.equal(retrySameKey.suppressedByCrossSurfaceLedger, true);
        assert.equal(retrySameKey.disposition.state, "quiet_suppressed");

        // Retry with DIFFERENT incidentKey but SAME fingerprint -> still cross-surface deduped!
        const retrySameFingerprint = await seam.dispatchProactiveOutreach({
          explicitReceipt: receipt,
          dedupKey: incKey,
          incidentKey: `${incKey}:dup_alias`,
          title: "冷库温控报警",
          summary: "冷库温度持续升高至 12 度，需要立即确认处置。",
          origin: { channel: "system", chatType: "system", threadId: `th_${entry.surface}` },
          explicitUrgent: true,
        });
        assert.equal(retrySameFingerprint.suppressedByCrossSurfaceLedger, true);

        // Proactive channel reply referencing the resolved incidentKey is also hard-blocked.
        const replyBlocked = await gateway.sendChannelReply({
          targetChannel: "feishu",
          chatType: "dm",
          incidentKey: incKey,
          text: "再提醒你一下冷库温度报警",
        });
        assert.equal(replyBlocked.status, "suppressed_acked");
        assert.equal(allSent().length, countAfterWave1);
      } finally {
        gateway.close();
      }
    }

    // Snapshot persistence across restart preserves resolved tombstones.
    const ledger1 = new CrossSurfaceIncidentLedger({ now: () => 1_798_000_500_000 });
    ledger1.recordDelivery({
      incidentKey: "inc:persist-1",
      dedupKey: "inc:persist-1",
      fingerprint: "fp_persist_1",
      surfaces: ["desktop_notify", "qq"],
    });
    ledger1.recordOwnerResolution({ surface: "feishu", resolutionKind: "replied", incidentKey: "inc:persist-1" });
    const ledger2 = new CrossSurfaceIncidentLedger({ initialSnapshot: ledger1.exportSnapshot() });
    assert.equal(ledger2.isResolvedOrAcked("inc:persist-1"), true);
    assert.equal(ledger2.isResolvedOrAcked("fp_persist_1"), true);
  });

  test("6. Promise Follow-Through Ledger enforces real tool receipts, blocks fake '已查看/已处理', and expires overdue honestly", () => {
    let clock = 1_798_000_600_000;
    const { gateway } = createMockGateway({ now: () => clock });
    const seam = new ProactiveAssistantSeam({ gateway, now: () => clock });
    try {
      // 6a. Fabricated completion claims with ZERO real tool receipts are HARD BLOCKED.
      seam.beginTurn("turn_fake_claim");
      // Calling non-fulfillment tool (notify_owner / search_tools) MUST NOT satisfy tool receipt check.
      seam.recordToolExecution("turn_fake_claim", {
        toolName: "search_tools",
        ok: true,
        outputSummary: "listed tools",
      });
      const fakeClaim =
        "我已经帮你查看过全部群消息和日志，相关异常也已经处理好了，全部搞定，你放心就行。";
      assert.ok(detectUnverifiedCompletionClaim(fakeClaim).length > 0);
      assert.equal(claimsCompletionWithoutTools(fakeClaim), true);
      const blocked = seam.gateReplyAndPromises("turn_fake_claim", {
        text: fakeClaim,
        ownerSurface: "app",
      });
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.violation, "unverified_completion_claim");
      assert.match(blocked.safeFallbackText ?? "", /还没核对到|暂时确认不了/);
      assert.doesNotMatch(blocked.safeFallbackText ?? "", /核查工具|真实回执|落盘/);

      // turnEvidence.replyEvidence & replyTelemetry also classify unverified claim accurately.
      assert.equal(
        replyEvidence("帮我看下日志", { actionStates: [], traceSteps: [], tools: [], guard: [], handoffPending: false }, fakeClaim),
        "unverified_claim",
      );
      const telemetry = replyTelemetry("text", "帮我看下日志", fakeClaim, {
        actionStates: [],
        traceSteps: [],
        tools: ["search_tools"],
        guard: [],
        handoffPending: false,
      });
      assert.equal(telemetry.data?.outcome, "unverified_claim");

      // 6b. Honest unverified reply passes cleanly.
      const honest = seam.gateReplyAndPromises("turn_fake_claim", {
        text: "目前尚未核实日志状态，我先调用日志工具实查一下。",
        ownerSurface: "app",
        autoRegisterPromise: false,
      });
      assert.equal(honest.allowed, true);

      // 6c. Future promise MUST NOT pass without a real persisted commitment ID; with a real taskId it registers & enforces receipts.
      seam.beginTurn("turn_promise");
      seam.recordToolExecution("turn_promise", {
        toolName: "create_calendar_task",
        ok: true,
        targetId: "task_deploy_check_01",
        outputSummary: "created calendar task task_deploy_check_01",
      });
      const promiseGate = seam.gateReplyAndPromises("turn_promise", {
        text: "好，我一会儿去查一下部署日志再告诉你结果。",
        ownerSurface: "wechat",
        threadId: "wx_owner_1",
        expectedToolsForNewPromise: ["read_logs"],
        deadlineMs: 60_000,
      });
      assert.equal(promiseGate.allowed, true);
      assert.ok(promiseGate.registeredPromise, "promise must be auto-registered in ledger");
      const pid = promiseGate.registeredPromise!.promiseId;
      assert.equal(promiseGate.registeredPromise!.status, "promised");
      assert.equal(promiseGate.registeredPromise!.persistedCommitment?.id, "task_deploy_check_01");

      // Reject completing promise without receipt.
      const fakeClose = seam.promiseLedger.completePromise(pid, { summary: "已搞定" });
      assert.equal(fakeClose.ok, false);
      assert.match(fakeClose.error ?? "", /missing_verified_tool_receipt/);

      // Reject failed receipt and non-fulfillment tool receipt.
      const badAttach1 = seam.promiseLedger.attachToolReceipt(
        pid,
        createToolExecutionReceipt({ toolName: "read_logs", kind: "read", ok: false, executedAt: clock }),
      );
      assert.equal(badAttach1.accepted, false);
      const badAttach2 = seam.promiseLedger.attachToolReceipt(
        pid,
        createToolExecutionReceipt({ toolName: "notify_owner", kind: "action", ok: true, executedAt: clock }),
      );
      assert.equal(badAttach2.accepted, false);

      // 6d. Deadline passes without verified tool receipt -> explicit `expired_unresolved` state!
      const overdueLedger = new ProactivePromiseLedger({ now: () => clock });
      const overdueP = overdueLedger.registerPromise({
        ownerSurface: "feishu",
        goal: "核实客户订单回调状态",
        expectedTools: ["read_logs"],
        deadlineMs: 10_000,
      });
      clock += 15_000;
      const expired = overdueLedger.sweepDuePromises(clock);
      assert.equal(expired.length, 1);
      assert.equal(expired[0]!.promiseId, overdueP.promiseId);
      assert.equal(expired[0]!.status, "expired_unresolved");
      assert.equal(expired[0]!.unresolvedReason, "deadline_exceeded_without_verified_receipt");

      // 6e. Real `read_logs` ok receipt fulfills promise AND unlocks verified completion reply.
      seam.recordToolExecution("turn_promise", {
        toolName: "read_logs",
        ok: true,
        outputSummary: "deploy.log: release v2.4 healthy, 0 errors",
        promiseId: pid,
      });
      const fulfilled = seam.promiseLedger.completePromise(pid, {
        summary: "已通过 read_logs 核实部署日志健康无报错",
      });
      assert.equal(fulfilled.ok, true);
      assert.equal(fulfilled.record?.status, "fulfilled");
      assert.equal(fulfilled.record?.verificationReceipts.length, 1);

      const verifiedReply = seam.gateReplyAndPromises("turn_promise", {
        text: "已经查看部署日志并核实完成，当前版本健康无报错。",
        ownerSurface: "wechat",
      });
      assert.equal(verifiedReply.allowed, true);
    } finally {
      gateway.close();
    }
  });

  test("7. Model/ACP faults fail closed with 0 IM spam, while system-verified true P0 keeps single-channel bounded fallback", async () => {
    let clock = 1_798_000_700_000;
    const activeTracker = new OwnerActivityTracker({
      now: () => clock,
      getOnlineViewers: () => [],
    });
    activeTracker.record({ surface: "wechat", kind: "im_message", label: "微信", ts: clock - 60_000 });

    const { gateway, socialSent, allSent } = createMockGateway({
      now: () => clock,
      ownerActivity: activeTracker,
    });
    const seam = new ProactiveAssistantSeam({
      gateway,
      now: () => clock,
      getOwnerActivity: () => activeTracker.snapshot(clock),
      getConfiguredPriority: () => ["qq", "wechat", "feishu"],
      emergencyCooldownMs: 60_000,
      emergencyMaxPerWindow: 2,
      emergencyWindowMs: 300_000,
    });

    try {
      // 7a. All 6 model/ACP fault types without genuine system P0 -> fail-closed, 0 external messages!
      const faultCases: Array<{
        label: string;
        input: { error?: unknown; rawOutput?: string; isAcp?: boolean };
        expectedKind: string;
      }> = [
        { label: "llm_500", input: { error: new Error("upstream 500 internal error") }, expectedKind: "llm_error" },
        { label: "acp_crash", input: { error: new Error("ACP subprocess exited with code 1"), isAcp: true }, expectedKind: "acp_error" },
        { label: "timeout", input: { error: new Error("AbortError: request timeout after 25000ms") }, expectedKind: "timeout" },
        { label: "quota_429", input: { error: new Error("HTTP 429 rate limit exceeded: quota exhausted") }, expectedKind: "rate_limit_429" },
        { label: "empty_output", input: { rawOutput: "   \n  " }, expectedKind: "empty_output" },
        { label: "garbled_output", input: { rawOutput: "<function_calls><invoke name=\"notify_owner\">" }, expectedKind: "garbled_output" },
      ];

      for (const tc of faultCases) {
        const cls = classifyModelOrRuntimeFault(tc.input);
        assert.equal(cls.isFault, true, tc.label);
        assert.equal(cls.faultKind, tc.expectedKind, tc.label);
        const res = await seam.handleModelFailure({
          ...tc.input,
          occasion: `test:${tc.label}`,
        });
        assert.ok(res, tc.label);
        assert.equal(res!.action, "suppressed_model_fault", tc.label);
        assert.equal(res!.fault.suppressedExternalBlast, true);
        assert.equal(res!.fault.fallbackTriggered, false);
      }
      assert.deepEqual(allSent(), [], "model/ACP/429/timeout/empty/garbled faults MUST send 0 external messages");
      assert.equal(seam.getFaultMetrics().length, faultCases.length);

      // 7b. triagePolicy also never upgrades model/runtime faults to Tier 2 urgent.
      const faultTriage = classifyTriageEvent({
        text: "模型返回 429 quota exhausted，任务检查失败",
        verdict: "failed",
        isModelOrRuntimeFault: true,
        boundChannels: ["qq", "wechat", "feishu"],
      });
      assert.equal(faultTriage.tier, 0);
      assert.equal(faultTriage.suppressQuietly, true);
      assert.deepEqual(faultTriage.recommendedChannels, []);

      // 7c. Disguised model/429 error masquerading as P0 is REJECTED by isValidSystemVerifiedP0.
      const fakeP0: SystemVerifiedP0Evidence = {
        verifiedBy: "host_monitor",
        severity: "p0",
        incidentKey: "inc:fake-429-p0",
        dedupKey: "inc:fake-429-p0",
        title: "模型 429 限流告警",
        summary: "LLM quota exhausted 无法生成回复",
        evidenceRef: "err:429",
        observedAt: clock,
      };
      assert.equal(isValidSystemVerifiedP0(fakeP0), false);
      const fakeP0Res = await seam.handleModelFailure({
        error: new Error("429 rate limit"),
        occasion: "woken",
        systemEmergency: fakeP0,
      });
      assert.equal(fakeP0Res?.action, "suppressed_model_fault");
      assert.deepEqual(allSent(), []);

      // 7d. Genuine system-verified P0 emergency while LLM is down AND owner is offline -> single best channel fallback!
      const realP0: SystemVerifiedP0Evidence = {
        verifiedBy: "approval_gate",
        severity: "p0",
        incidentKey: "inc:sys-p0-db-failover",
        dedupKey: "inc:sys-p0-db-failover",
        title: "核心数据库高危故障待审批",
        summary: "生产主库连接全部中断，需主人立即确认主备切换。",
        evidenceRef: "monitor:db-cluster-01#alert-991",
        observedAt: clock,
        sourceChannel: "system",
      };
      assert.equal(isValidSystemVerifiedP0(realP0), true);
      const p0Res = await seam.handleModelFailure({
        error: new Error("HTTP 429 quota exhausted"),
        occasion: "woken",
        systemEmergency: realP0,
      });
      assert.equal(p0Res?.action, "deterministic_p0_single_channel_fallback");
      assert.equal(p0Res?.deliveredChannel, "wechat", "picks strictly 1 most-recently-active IM (wechat)");
      assert.deepEqual(socialSent(), ["wechat"], "deterministic P0 fallback MUST hit strictly 1 channel, never 3-channel blast");

      // 7e. Same P0 retried immediately -> suppressed (already in cross-surface ledger / cooldown).
      const p0Dup = await seam.handleModelFailure({
        error: new Error("HTTP 429 quota exhausted"),
        occasion: "woken",
        systemEmergency: realP0,
      });
      assert.equal(p0Dup?.action, "suppressed_p0_already_resolved");
      assert.deepEqual(socialSent(), ["wechat"]);

      // 7f. Bounded global burst window caps emergency fallbacks (max 2 per 5m window).
      const realP0Second: SystemVerifiedP0Evidence = {
        ...realP0,
        incidentKey: "inc:sys-p0-power-cut",
        dedupKey: "inc:sys-p0-power-cut",
        title: "门店冷库断电告警",
        summary: "主配电柜断电，现场备用电源仅剩 10 分钟。",
        evidenceRef: "hardware:ups-02#power-loss",
      };
      const p0SecondRes = await seam.handleModelFailure({
        error: new Error("timeout"),
        occasion: "woken",
        systemEmergency: realP0Second,
      });
      assert.equal(p0SecondRes?.action, "deterministic_p0_single_channel_fallback");
      assert.deepEqual(socialSent(), ["wechat", "wechat"]);

      const realP0Third: SystemVerifiedP0Evidence = {
        ...realP0,
        incidentKey: "inc:sys-p0-door-lock",
        dedupKey: "inc:sys-p0-door-lock",
        title: "门禁失灵告警",
        summary: "门店正门门禁控制器失联，客人被困门外。",
        evidenceRef: "hardware:door-01#offline",
      };
      const p0ThirdRes = await seam.handleModelFailure({
        error: new Error("timeout"),
        occasion: "woken",
        systemEmergency: realP0Third,
      });
      assert.equal(p0ThirdRes?.action, "suppressed_p0_cooldown", "3rd P0 inside burst window must be rate-capped");
      assert.deepEqual(socialSent(), ["wechat", "wechat"]);

      // 7g. When owner IS active in Pocket -> P0 does not spill to external IM fallback.
      clock += 400_000; // past burst window
      activeTracker.record({ surface: "desktop", kind: "app_focus", label: "主窗口", ts: clock });
      const p0ActiveRes = await seam.handleModelFailure({
        error: new Error("timeout"),
        occasion: "woken",
        systemEmergency: {
          ...realP0,
          incidentKey: "inc:sys-p0-active-owner",
          dedupKey: "inc:sys-p0-active-owner",
          evidenceRef: "monitor:active-test",
          observedAt: clock,
        },
      });
      assert.equal(p0ActiveRes?.action, "suppressed_p0_owner_active_local");
      assert.deepEqual(socialSent(), ["wechat", "wechat"]);
    } finally {
      gateway.close();
    }
  });

  test("8. Outbound Decision & Copy Hygiene Gate + TTS/IM Split Rendering (3 anonymous E2E channel-dispatch archetypes)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const nowMs = 1_798_000_800_000;
    const { gateway, dispatched, socialSent } = createMockGateway({ now: () => nowMs });
    try {
      // 8a. Archetype 1 (Self-contradictory already-settled decision): internally staggered/decided yet nudges "等你拍板" -> 0 external IM!
      const decidedNotice = await gateway.dispatchProactiveNotice({
        id: "n_decided_1",
        ts: nowMs,
        kind: "blocked",
        title: "批处理今晚暂停，等错峰",
        body: "队列超时，训练进度已保存。主研已裁定今晚不换号接力等你拍板。默认错峰等。",
        verdict: "decide",
        urgent: true,
        triageTier: 2,
      });
      assert.equal(decidedNotice.deliveredChannels.filter((c) => SOCIAL_CHANNELS.includes(c)).length, 0);
      const decidedNotify = await gateway.notifyOwner({
        urgency: "urgent",
        dedupKey: "inc:decided-contradiction",
        title: "批处理今晚暂停，等错峰",
        summary: "队列超时，进度已保存。内部已裁定今晚默认错峰，等你拍板。",
      });
      assert.equal(decidedNotify.status, "suppressed_copy_gate");
      assert.equal(classifyTriageEvent({ text: "批处理今晚暂停，等错峰\n队列超时，进度已保存。主研已裁定今晚不换号接力等你拍板。默认错峰等。", verdict: "decide" }).tier, 0);

      // 8b. Archetype 2 (Routine briefing timeout with raw `timeout` + repeated title + [紧急] + nagging tail) -> 0 external IM, urgency=false, single local!
      const lowTimeoutNotice = await gateway.dispatchProactiveNotice({
        id: "n_timeout_1",
        ts: nowMs,
        kind: "reminder",
        taskId: "daily_digest",
        title: "日历任务出错 · 晚报：浏览社区热帖",
        body: "日历任务「晚报：浏览社区热帖」到点自动检查时出错：timeout",
        verdict: "failed",
        urgent: true,
        triageTier: 1,
      });
      assert.equal(lowTimeoutNotice.deliveredChannels.filter((c) => SOCIAL_CHANNELS.includes(c)).length, 0);
      assert.equal(Boolean(lowTimeoutNotice.notice?.urgent), false, "lowTimeout must downgrade notice.urgent to false");
      assert.deepEqual(lowTimeoutNotice.deliveredChannels, ["desktop_notify"], "lowTimeout must NOT dual-push locally as urgent");
      const lowTimeoutNotify = await gateway.notifyOwner({
        urgency: "urgent",
        dedupKey: "inc:routine-timeout",
        title: "日历任务出错 · 晚报：浏览社区热帖",
        summary: "日历任务「晚报：浏览社区热帖」到点自动检查时出错：timeout",
      });
      assert.equal(lowTimeoutNotify.status, "suppressed_copy_gate");
      assert.equal(
        classifyTriageEvent({
          text: "日历任务出错 · 晚报：浏览社区热帖\n日历任务「晚报：浏览社区热帖」到点自动检查时出错：timeout",
          verdict: "failed",
        }).tier,
        0,
      );

      // 8c. Archetype 3 (Raw English session handle `· 等你` + semicolon-truncated half-sentence + zero decision) -> 0 external IM!
      const semiNotice = await gateway.dispatchProactiveNotice({
        id: "n_semi_1",
        ts: nowMs,
        kind: "blocked",
        title: "worker-alpha-demo · 等你",
        body: "抽检十条样本均来自当前测试集，逐条听完确认有四条为多人叠唱；",
        verdict: "decide",
        urgent: true,
        triageTier: 2,
      });
      assert.equal(semiNotice.deliveredChannels.filter((c) => SOCIAL_CHANNELS.includes(c)).length, 0);
      const semiNotify = await gateway.notifyOwner({
        urgency: "urgent",
        dedupKey: "inc:semi-half-sentence",
        title: "worker-alpha-demo · 等你",
        summary: "抽检十条样本均来自当前测试集，逐条听完确认有四条为多人叠唱；",
      });
      assert.equal(semiNotify.status, "suppressed_copy_gate");

      // Advance all wave timers to prove ZERO delayed QQ/WeChat/Feishu waves were armed for any of the 3 bad pushes!
      t.mock.timers.tick(URGENT_ESCALATION_AWAY_WAVE_DELAY_MS * 4 + URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS);
      await Promise.resolve();
      assert.deepEqual(socialSent(), [], "all 3 bad push archetypes must emit 0 external IM messages across all waves");

      // 8d. speech.ts split rendering: 60-char TTS `spokenText` vs complete non-private `externalImText` (zero `;` cut, never leaks `---` private details!).
      const parsedSplit = parseWakeWithMemories(
        [
          "要你定",
          "你听的那十条样本确实直接来自当前正在训练的测试数据集，逐条听完确认其中四条是双人或多人叠唱；是否删掉整批原始文件必须本人确认，请先确认是否保留未混音的原始录音。",
          "---",
          "私密日志路径：/private/internal/vault.key 仅本端可见",
        ].join("\n"),
      );
      assert.equal(parsedSplit.verdict, "decide");
      assert.ok(Array.from(parsedSplit.spokenText).length <= MAX_WAKE_SAY, "TTS spokenText must stay <= MAX_WAKE_SAY");
      assert.doesNotMatch(parsedSplit.spokenText, /[;；]\s*$/, "spokenText must never end with a dangling semicolon");
      assert.match(parsedSplit.spokenText, /是否删掉整批原始文件必须本人确认/, "spokenText must preserve the real decision ask");
      assert.doesNotMatch(parsedSplit.externalImText, /vault\.key|私密日志路径/, "externalImText MUST NEVER leak private --- details");
      assert.match(parsedSplit.externalImText, /是否删掉整批原始文件必须本人确认/, "externalImText keeps full fact + decision");
      assert.doesNotMatch(parsedSplit.externalImText, /[;；]\s*$/);
      assert.deepEqual(cutAtSentence("前半句检查了十条样本；后半句需要你确认。", 12), ["前半句检查了十条样本。", "后半句需要你确认。"]);

      // 8e. Genuine verified P0 business outage -> delivers clean natural Chinese on strictly 1 IM at once, ZERO [紧急], ZERO auto-stop nagging tail, ZERO title duplication!
      const realOutage = await gateway.notifyOwner({
        urgency: "urgent",
        dedupKey: "inc:real-payment-outage",
        title: "支付服务中断",
        summary: "线上支付全量失败，回滚需要你在控制台确认。",
      });
      assert.equal(realOutage.status, "sent");
      assert.deepEqual(socialSent(), ["qq"], "genuine P0 starts on strictly 1 external IM");
      const qqPayload = dispatched.find((p) => p.channel === "qq")!;
      assert.ok(qqPayload);
      assert.equal(qqPayload.plainText.includes("[紧急]"), false, "must NOT prepend robotic [紧急]");
      assert.equal(FORBIDDEN_AUTO_STOP_TAIL_RE.test(qqPayload.plainText), false, "must NOT append auto-stop nagging tail");
      assert.doesNotMatch(qqPayload.plainText, /[;；]\s*$/, "must NOT end in dangling semicolon");
      assert.equal(auditFinalExternalText(qqPayload.plainText).ok, true);
      assert.match(qqPayload.plainText, /支付服务中断/);
      assert.match(qqPayload.plainText, /回滚需要你在控制台确认/);

      // Title already present in body -> zero title-body duplication!
      const dedupCopy = formatCleanExternalOutreachText({
        title: "支付服务中断",
        body: "支付服务中断，目前全量下单报错，请确认是否切主备。",
      });
      assert.equal(dedupCopy.split("支付服务中断").length - 1, 1, "must not repeat title when body already contains it");
      assert.equal(
        evaluateOutboundDecisionAndCopyGate({
          title: "支付服务中断",
          body: "支付服务中断，目前全量下单报错，请确认是否切主备。",
          urgency: "urgent",
        }).allowed,
        true,
      );
    } finally {
      gateway.close();
    }
  });

  test("9. Domain-Matched Tool Evidence & Persisted Commitment ID Gate (6 real-probe counterexamples)", () => {
    const nowMs = 1_798_000_900_000;
    const { gateway } = createMockGateway({ now: () => nowMs });
    const seam = new ProactiveAssistantSeam({ gateway, now: () => nowMs });
    try {
      // 9a. `claim-no-evidence`: toolResultPresent=false, reply="已核对日历，评审安排在明天上午。" -> HARD BLOCKED!
      seam.beginTurn("probe_claim_no_evidence");
      const c1 = seam.gateReplyAndPromises("probe_claim_no_evidence", {
        text: "已核对日历，评审安排在明天上午。",
        ownerSurface: "app",
      });
      assert.equal(c1.allowed, false);
      assert.equal(c1.violation, "unverified_completion_claim");
      assert.equal(c1.claimedDomain, "calendar");

      // 9b. `unrelated-tool-before-claim`: toolResultPresent=true via UNRELATED tool (`list_agents` / `read_logs`), NOT calendar tool -> HARD BLOCKED!
      seam.beginTurn("probe_unrelated_tool");
      seam.recordToolExecution("probe_unrelated_tool", {
        toolName: "list_agents",
        ok: true,
        outputSummary: "2 active agents",
      });
      const c2 = seam.gateReplyAndPromises("probe_unrelated_tool", {
        text: "已核对日历，评审安排在明天上午。",
        ownerSurface: "app",
      });
      assert.equal(c2.allowed, false);
      assert.equal(c2.violation, "domain_tool_receipt_mismatch");
      assert.equal(c2.claimedDomain, "calendar");
      assert.ok(c2.requiredTools?.includes("list_calendar_tasks"));
      assert.equal(
        replyEvidence(
          "帮我核对一下明天的评审日历",
          { actionStates: [], traceSteps: [], tools: ["list_agents"], guard: [], handoffPending: false },
          "已核对日历，评审安排在明天上午。",
        ),
        "unverified_claim",
      );

      // Control: calling ACTUAL `list_calendar_tasks` unlocks the calendar verification claim!
      seam.recordToolExecution("probe_unrelated_tool", {
        toolName: "list_calendar_tasks",
        ok: true,
        outputSummary: "明天 10:00 产品评审",
      });
      const c2Ok = seam.gateReplyAndPromises("probe_unrelated_tool", {
        text: "已核对日历，评审安排在明天上午。",
        ownerSurface: "app",
      });
      assert.equal(c2Ok.allowed, true);

      // 9c. `same-promise-after-nudge`: 2 rounds with 0 tools repeating "我先查一下日历。" -> HARD BLOCKED on round 2!
      seam.beginTurn("probe_same_promise");
      const c3Round1 = seam.gateReplyAndPromises("probe_same_promise", {
        text: "我先查一下日历。",
        ownerSurface: "app",
        round: 1,
        autoRegisterPromise: false,
      });
      assert.equal(c3Round1.allowed, true, "round 1 may be nudged to run tools");
      seam.commitTurnRound("probe_same_promise");
      const c3Round2 = seam.gateReplyAndPromises("probe_same_promise", {
        text: "我先查一下日历。",
        ownerSurface: "app",
        round: 2,
      });
      assert.equal(c3Round2.allowed, false);
      assert.equal(c3Round2.violation, "repeated_unbacked_look_promise");

      // 9d. `future-promise-only`: 0 persisted commitments (tasks=0, reminders=0, delegated=0, sideHooks=0) -> HARD BLOCKED!
      seam.beginTurn("probe_future_only");
      const c4 = seam.gateReplyAndPromises("probe_future_only", {
        text: "我明天会跟进评审进度，有结果就告诉你。",
        ownerSurface: "app",
      });
      assert.equal(c4.allowed, false);
      assert.equal(c4.violation, "unbacked_future_followup_promise");

      // 9e. `read-no-follow-up`: read-only calendar tool WAS called (toolResultPresent=true), BUT tasks=0/reminders=0/delegated=0/sideHooks=0 -> STILL HARD BLOCKED!
      seam.beginTurn("probe_read_no_followup");
      seam.recordToolExecution("probe_read_no_followup", {
        toolName: "list_calendar_tasks",
        ok: true,
        outputSummary: "明天 10:00 评审",
      });
      const c5 = seam.gateReplyAndPromises("probe_read_no_followup", {
        text: "我明天会跟进评审进度，有结果就告诉你。",
        ownerSurface: "app",
      });
      assert.equal(c5.allowed, false);
      assert.equal(c5.violation, "unbacked_future_followup_promise");

      // 9f. `scheduled-control`: persisted via `create_calendar_task` (`tasks=1`, real taskId) -> ALLOWED and linked to persisted task ID!
      seam.beginTurn("probe_scheduled_control");
      seam.recordToolExecution("probe_scheduled_control", {
        toolName: "list_calendar_tasks",
        ok: true,
        outputSummary: "明天 10:00 评审",
      });
      seam.recordToolExecution("probe_scheduled_control", {
        toolName: "create_calendar_task",
        ok: true,
        targetId: "task_review_followup_01",
        outputSummary: "scheduled follow-up task_review_followup_01",
      });
      const c6 = seam.gateReplyAndPromises("probe_scheduled_control", {
        text: "我明天会跟进评审进度，有结果就告诉你。",
        ownerSurface: "app",
      });
      assert.equal(c6.allowed, true);
      assert.equal(c6.registeredPromise?.persistedCommitment?.kind, "task");
      assert.equal(c6.registeredPromise?.persistedCommitment?.id, "task_review_followup_01");
    } finally {
      gateway.close();
    }
  });
});
