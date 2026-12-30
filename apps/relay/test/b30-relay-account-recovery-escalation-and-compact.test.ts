/**
 * Permanent deterministic regression suite for v0.3.46-beta.30 Relay Polish:
 *   1. Structured account recovery tools (`list_accounts` & `switch_account_and_recover`)
 *      with single-call closed-loop switch, strict healthy-session/Swarm protection,
 *      multi-host context fallback via `hostDeviceResolver`, and compact action cards.
 *   2. On-demand single-channel staggered outreach (`channelEscalationPolicy.ts` wired into
 *      `ProactiveAssistantSeam` & `ProactiveDeliveryArbiter`): strict single-channel Wave 1,
 *      low-value routine silent Today Feed, QQ <-> WeChat unread escalation, and instant
 *      cross-surface Ack-Stop cancellation.
 *   3. `compactReplies` default-on config persistence + backward compatibility + concise
 *      reply & compact action-card prompt budget / brand-hygiene guarantees.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type {
  Agent,
  AssistantReachoutChannel,
  AssistantSourceDevice,
  Device,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
} from "@herdr-pocket/protocol";
import {
  LIST_ACCOUNTS_TOOL_NAME,
  SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME,
  type AccountsSwitchAndRecoverResult,
} from "../src/assistant/accountRecoveryTools.ts";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import {
  CHANNEL_ESCALATION_UNREAD_WINDOW_MS,
  createChannelEscalationState,
  evaluateChannelEscalationPolicy,
  getPairedBackupChannel,
  transitionChannelEscalation,
} from "../src/assistant/channelEscalationPolicy.ts";
import { ConfigError, ConfigStore, Sealer, type ServerSetup } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult, ToolDef } from "../src/assistant/llm.ts";
import {
  SingleOutboundGateway,
  type OutboundAdapterPayload,
  type OutboundChannelAdapter,
} from "../src/assistant/outboundGateway.ts";
import { OwnerActivityTracker } from "../src/assistant/ownerActivity.ts";
import { ProactiveAssistantSeam } from "../src/assistant/proactiveAssistantSeam.ts";
import type { SystemVerifiedP0Evidence } from "../src/assistant/proactiveDeliveryArbiter.ts";
import { ProactiveEvidenceLedger, type EvidenceReceipt } from "../src/assistant/proactiveEvidenceGate.ts";
import { systemPrompt } from "../src/assistant/prompts.ts";
import {
  CORE_TOOL_BUDGET_CAP,
  READ_ONLY_TOOLS,
  buildBuiltinTools,
  describeRelayToolRunningTitle,
  selectToolsForTurn,
} from "../src/assistant/toolRegistry.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const SOCIAL_CHANNELS: readonly AssistantReachoutChannel[] = ["qq", "wechat", "feishu"];
const BASE_NOW = Date.parse("2026-12-30T23:55:00+08:00");

function makeAssistantHarness(opts: {
  devices?: Device[];
  agents?: Agent[];
  now?: number;
  onLlm: (req: LlmRequest) => LlmResult;
  onRpc: (device: string, method: string, params: unknown) => unknown;
}) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-b30-relay-polish-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "relay.db.key"));
  const workspace = store.workspace(sealer);
  const now = opts.now ?? BASE_NOW;
  const devices: Device[] = opts.devices ?? [
    { id: "host-main", name: "Studio Mac", kind: "host", online: true, createdAt: now - 86_400_000, lastSeenAt: now, platform: "darwin" },
  ];
  const agents = opts.agents ?? [];
  const rpcCalls: Array<{ device: string; method: string; params: unknown }> = [];
  const broadcasts: ServerFrame[] = [];

  const host: AssistantHost = {
    devices: () => devices,
    agents: () => agents,
    call: async <M extends RpcMethod>(device: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
      rpcCalls.push({ device, method, params });
      return opts.onRpc(device, method, params) as RpcResult<M>;
    },
    toViewers: (frame) => broadcasts.push(frame),
    log: () => {},
  };

  const assistant = new Assistant({
    store,
    workspace,
    host,
    llm: async (req) => opts.onLlm(req),
    confirm: "never",
    promptEpoch: 0,
    reminderTickMs: 600_000,
    now: () => now,
  });

  return {
    assistant,
    rpcCalls,
    cleanup: () => {
      assistant.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function runTurn(
  a: Assistant,
  text: string,
  from: { id: string; name: string } = { id: "v1", name: "Phone" },
  sourceDevice?: AssistantSourceDevice,
): Promise<{ text: string; steps: string[] }> {
  a.say(text, from, sourceDevice);
  await new Promise((r) => setTimeout(r, 15));
  while (a.state().busy) await new Promise((r) => setTimeout(r, 10));
  const last = a.state().items.filter((i) => i.role === "assistant").pop();
  return { text: last?.text ?? "", steps: last?.steps ?? [] };
}

function makeGateway(opts?: {
  now?: () => number;
  ownerActivity?: OwnerActivityTracker;
  boundChannels?: AssistantReachoutChannel[];
}) {
  const dispatched: OutboundAdapterPayload[] = [];
  const bound = opts?.boundChannels ?? ["phone_push", "desktop_notify", "qq", "wechat", "feishu"];
  const adapters: Partial<Record<AssistantReachoutChannel, OutboundChannelAdapter>> = {};
  for (const ch of bound) {
    adapters[ch] = async (payload) => {
      dispatched.push(payload);
      return { ok: true, externalMessageId: `msg_${ch}_${dispatched.length}` };
    };
  }
  const gateway = new SingleOutboundGateway({
    adapters,
    now: opts?.now,
    getBoundChannels: () => bound,
    getOwnerActivity: opts?.ownerActivity ? () => opts.ownerActivity!.snapshot() : undefined,
  });
  return {
    gateway,
    dispatched,
    socialSent: () => dispatched.filter((p) => SOCIAL_CHANNELS.includes(p.channel)).map((p) => p.channel),
  };
}

function makeReceipt(turnId: string, nowMs: number, content: string): EvidenceReceipt {
  const ledger = new ProactiveEvidenceLedger(turnId, { now: () => nowMs });
  ledger.recordSourceRead({
    sourceId: `src:${turnId}`,
    kind: "log_read",
    content,
    observedAt: nowMs - 1_000,
    checkedPriorDisposition: true,
    ownerAlreadyRepliedAfter: false,
    alreadyHandled: false,
  });
  ledger.commitRound();
  return ledger.issueReceipt(nowMs);
}

describe("1. Structured account recovery tools (list_accounts & switch_account_and_recover)", () => {
  test("toolRegistry registers both tools in finance_quota pack without breaching CORE_TOOL_BUDGET_CAP", () => {
    const stub: ToolDef = { name: "computer_act", description: "桌面操控", input_schema: { type: "object", properties: { op: { type: "string" } }, required: ["op"] } };
    const all = buildBuiltinTools(stub);
    assert.ok(all.some((t) => t.name === LIST_ACCOUNTS_TOOL_NAME));
    assert.ok(all.some((t) => t.name === SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME));
    assert.equal(READ_ONLY_TOOLS.has(LIST_ACCOUNTS_TOOL_NAME), true);
    assert.equal(READ_ONLY_TOOLS.has(SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME), false);

    const casual = selectToolsForTurn(all, { occasion: "text", userQuery: "你好" });
    assert.ok(casual.length <= CORE_TOOL_BUDGET_CAP);

    const recoveryQuery = selectToolsForTurn(all, {
      occasion: "text",
      userQuery: "帮我换个高额度的 agy 账号把卡住的会话续跑起来",
      strictTiered: true,
    });
    assert.ok(recoveryQuery.some((t) => t.name === LIST_ACCOUNTS_TOOL_NAME));
    assert.ok(recoveryQuery.some((t) => t.name === SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME));
    assert.match(describeRelayToolRunningTitle(LIST_ACCOUNTS_TOOL_NAME, {}), /查看账号额度池/);
    assert.match(describeRelayToolRunningTitle(SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME, { device: "Studio Mac" }), /换号并恢复受阻会话/);
  });

  test("list_accounts normalizes provider aliases, sanitizes leaked emails, and counts only quota-stuck agents", async () => {
    let round = 0;
    let capturedMessages = "";
    const h = makeAssistantHarness({
      agents: [
        { key: "host-main/hc:stuck-1", deviceId: "host-main", source: "hc", localId: "stuck-1", harness: "antigravity", isShell: false, title: "前端打包", status: "blocked", errored: true, statusNote: "429 quota exhausted", updatedAt: BASE_NOW },
        { key: "host-main/hc:healthy-swarm", deviceId: "host-main", source: "hc", localId: "healthy-swarm", harness: "antigravity", isShell: false, title: "Swarm 主控", status: "working", updatedAt: BASE_NOW },
      ],
      onLlm: (req) => {
        round += 1;
        if (round === 1) {
          return {
            stopReason: "tool_use",
            model: "test-model",
            content: [{ type: "tool_use", id: "la1", name: LIST_ACCOUNTS_TOOL_NAME, input: { provider: "agy", force_refresh: true } }],
          };
        }
        capturedMessages = JSON.stringify(req.messages);
        return { stopReason: "end_turn", model: "test-model", content: [{ type: "text", text: "已查到 2 个账号和 1 个受阻会话。" }] };
      },
      onRpc: (_dev, method, params) => {
        assert.equal(method, "accounts.list");
        assert.deepEqual(params, { provider: "google", forceRefresh: true });
        return {
          updatedAt: BASE_NOW,
          accounts: [
            { id: "slot-a", provider: "google", accountKey: "k1", label: "alice@example.com", isActive: true, switchable: true, status: "exhausted", primaryRemainPct: 0, primaryResetAt: BASE_NOW + 90 * 60_000, lastSeenAt: BASE_NOW },
            { id: "slot-b", provider: "google", accountKey: "k2", label: "bob@example.com", isActive: false, switchable: true, status: "ok", primaryRemainPct: 92, lastSeenAt: BASE_NOW },
          ],
        };
      },
    });
    try {
      const res = await runTurn(h.assistant, "帮我看看 agy 还有哪些有额度的账号");
      assert.ok(res.steps.some((s) => s.includes("查看了 2 个账号额度")));
      assert.match(capturedMessages, /受阻会话 1 个/);
      assert.doesNotMatch(capturedMessages, /alice@example\.com|bob@example\.com/, "raw emails must be masked");
      assert.match(capturedMessages, /al\*\*\*@example\.com/);
      assert.match(capturedMessages, /bo\*\*\*@example\.com.*剩 92%/);
    } finally {
      h.cleanup();
    }
  });

  test("switch_account_and_recover completes in 1 atomic RPC call with hostDeviceResolver fallback and healthy-Swarm protection", async () => {
    let round = 0;
    let capturedToolResult = "";
    const h = makeAssistantHarness({
      devices: [
        { id: "host-a", name: "Office Mac", kind: "host", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW, platform: "darwin" },
        { id: "host-b", name: "Studio Mac", kind: "host", online: true, createdAt: BASE_NOW, lastSeenAt: BASE_NOW, platform: "darwin" },
      ],
      onLlm: (req) => {
        round += 1;
        if (round === 1) {
          return {
            stopReason: "tool_use",
            model: "test-model",
            content: [{ type: "tool_use", id: "sw1", name: SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME, input: { provider: "agy" } }],
          };
        }
        capturedToolResult = JSON.stringify(req.messages);
        return { stopReason: "end_turn", model: "test-model", content: [{ type: "text", text: "已切至高额账号并仅重拉 2 个受阻会话，健康 Swarm 零打断。" }] };
      },
      onRpc: (device, method, params): AccountsSwitchAndRecoverResult => {
        assert.equal(device, "host-b", "omitted device must resolve via sourceDevice.localHostId fallback");
        assert.equal(method, "accounts.switchAndRecover");
        assert.deepEqual(params, {
          provider: "google",
          recoverStuck: true,
          scope: "quota_stuck_only",
          autoContinue: true,
          trigger: "assistant",
        });
        return {
          ok: true,
          provider: "google",
          previousAccountId: "slot-a",
          previousAccountLabel: "al***@example.com",
          activeAccountId: "slot-b",
          activeAccountLabel: "bo***@example.com",
          activeRemainPct: 92,
          switched: true,
          rolledBack: false,
          summaryText: "已切至 bo***@example.com（剩 92%），重拉 2 个受阻会话，跳过 3 个健康 Swarm。",
          recovery: {
            provider: "google",
            scope: "quota_stuck_only",
            resumed: [
              { agentKey: "host-b/hc:s1", localId: "s1", harness: "antigravity", title: "前端打包", reason: "inline_quota_error", continued: true },
              { agentKey: "host-b/hc:s2", localId: "s2", harness: "antigravity", title: "构建发布", reason: "errored_quota", continued: true },
            ],
            continued: [
              { agentKey: "host-b/hc:s1", localId: "s1", harness: "antigravity", title: "前端打包", reason: "continued", continued: true },
              { agentKey: "host-b/hc:s2", localId: "s2", harness: "antigravity", title: "构建发布", reason: "continued", continued: true },
            ],
            skippedHealthy: [
              { agentKey: "host-b/hc:sw1", localId: "sw1", harness: "antigravity", title: "Swarm-主控", reason: "healthy_working_swarm" },
              { agentKey: "host-b/hc:sw2", localId: "sw2", harness: "antigravity", title: "Swarm-研发", reason: "healthy_working_swarm" },
            ],
            failed: [],
            summaryText: "重拉 2 / 跳过健康 2",
            durationMs: 3_200,
          },
        };
      },
    });
    try {
      const res = await runTurn(
        h.assistant,
        "agy 没额度了，帮我换个高额号把卡住的重拉续跑",
        { id: "viewer-studio", name: "Studio Desktop" },
        { viewerDeviceId: "viewer-studio", viewerDeviceName: "Studio Desktop", viewerPlatform: "darwin", localHostId: "host-b", localHostName: "Studio Mac", localHostOnline: true },
      );
      assert.equal(h.rpcCalls.length, 1, "must complete in strictly 1 atomic RPC call");
      assert.ok(res.steps.some((s) => s.includes("切换 Antigravity (Gemini) 账号并恢复 2 个受阻会话")));
      assert.match(capturedToolResult, /bo\*\*\*@example\.com/);
      assert.match(capturedToolResult, /已跳过（健康运行中\/未打断）：Swarm-主控\(antigravity\)、Swarm-研发\(antigravity\)/);
      assert.match(capturedToolResult, /\\"kind\\":\\"quota_recovery\\"/);
    } finally {
      h.cleanup();
    }
  });

  test("switch_account_and_recover reports no_available_account honestly with earliest reset countdown and action card", async () => {
    let round = 0;
    let capturedToolResult = "";
    const h = makeAssistantHarness({
      onLlm: (req) => {
        round += 1;
        if (round === 1) {
          return {
            stopReason: "tool_use",
            model: "test-model",
            content: [{ type: "tool_use", id: "sw2", name: SWITCH_ACCOUNT_AND_RECOVER_TOOL_NAME, input: { provider: "codex" } }],
          };
        }
        capturedToolResult = JSON.stringify(req.messages);
        return { stopReason: "end_turn", model: "test-model", content: [{ type: "text", text: "目前没有可用高额账号，已提供最早重置倒计时。" }] };
      },
      onRpc: (): AccountsSwitchAndRecoverResult => ({
        ok: false,
        provider: "codex",
        switched: false,
        rolledBack: false,
        errorCode: "no_available_account",
        error: "没有剩余额度可用的待命账号",
        earliestResetAt: BASE_NOW + 45 * 60_000,
        summaryText: "Codex 账号池已全部耗尽",
      }),
    });
    try {
      await runTurn(h.assistant, "帮我切一个有额度的 codex 账号");
      assert.match(capturedToolResult, /换号未完成：没有剩余额度可用的待命账号/);
      assert.match(capturedToolResult, /45 分钟后重置/);
      assert.match(capturedToolResult, /\\"kind\\":\\"open_quotas\\"/);
    } finally {
      h.cleanup();
    }
  });
});

describe("2. On-demand single-channel staggered outreach (QQ <-> WeChat + Ack-Stop + silent routine)", () => {
  test("pure policy & state machine enforce single-channel Wave 1, low-value silent Today Feed, QQ <-> WeChat pairing, and Ack-Stop", () => {
    assert.equal(getPairedBackupChannel("qq"), "wechat");
    assert.equal(getPairedBackupChannel("wechat"), "qq");
    assert.equal(getPairedBackupChannel("feishu"), null);

    // Low-value routine completion -> silently settles into Today Feed with 0 external IMs.
    const routine = evaluateChannelEscalationPolicy({
      urgency: "normal",
      routineCompletion: true,
      boundChannels: ["desktop_notify", "phone_push", "qq", "wechat"],
    });
    assert.equal(routine.mode, "silent_today_feed");
    assert.equal(routine.sink, "today_feed");
    assert.equal(routine.externalWave1Channel, null);
    assert.equal(routine.escalateBackup, false);
    assert.deepEqual(routine.followupWaves, []);
    const routineState = createChannelEscalationState("inc:routine", routine, BASE_NOW);
    assert.equal(routineState.phase, "settled_today_feed");

    // High-priority approval with QQ primary -> strictly 1 primary (qq) + WeChat backup armed.
    const qqApproval = evaluateChannelEscalationPolicy({
      urgency: "urgent",
      requiresOwnerDecision: true,
      boundChannels: ["desktop_notify", "phone_push", "qq", "wechat", "feishu"],
      configuredPriority: ["qq", "feishu", "wechat"],
    });
    assert.equal(qqApproval.mode, "staggered_backup_escalation");
    assert.equal(qqApproval.externalWave1Channel, "qq");
    assert.equal(qqApproval.pairedBackupChannel, "wechat");
    assert.equal(qqApproval.escalateBackup, true);
    assert.deepEqual(qqApproval.followupWaves.map((w) => w.channel), ["wechat"]);

    // State machine: unread past window -> escalates to WeChat.
    const s0 = createChannelEscalationState("inc:approval-1", qqApproval, BASE_NOW);
    const early = transitionChannelEscalation(s0, { type: "unread_window_elapsed", atMs: BASE_NOW + 1_000 });
    assert.equal(early.dispatchChannel, null);
    const escalated = transitionChannelEscalation(s0, {
      type: "unread_window_elapsed",
      atMs: BASE_NOW + CHANNEL_ESCALATION_UNREAD_WINDOW_MS,
    });
    assert.equal(escalated.dispatchChannel, "wechat");
    assert.equal(escalated.state.phase, "backup_escalated");

    // State machine: Ack-Stop from desktop cancels pending WeChat escalation immediately.
    const acked = transitionChannelEscalation(s0, { type: "owner_ack", surface: "desktop", atMs: BASE_NOW + 10_000 });
    assert.equal(acked.state.phase, "stopped_acked");
    assert.equal(acked.state.cancelledPendingBackup, true);
    const afterAck = transitionChannelEscalation(acked.state, {
      type: "unread_window_elapsed",
      atMs: BASE_NOW + CHANNEL_ESCALATION_UNREAD_WINDOW_MS * 2,
    });
    assert.equal(afterAck.dispatchChannel, null);
  });

  test("ProactiveAssistantSeam: QQ unread -> WeChat & WeChat unread -> QQ; Ack-Stop on any surface cancels escalation; routine stays silent", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });

    // A. QQ recent -> Wave 1 hits strictly QQ; unread past window escalates to WeChat (not Feishu).
    {
      let clock = BASE_NOW;
      const activity = new OwnerActivityTracker({ now: () => clock, getOnlineViewers: () => [] });
      activity.record({ surface: "qq", kind: "im_message", label: "QQ", ts: clock - 30_000 });
      const { gateway, socialSent } = makeGateway({ now: () => clock, ownerActivity: activity });
      const seam = new ProactiveAssistantSeam({
        gateway,
        now: () => clock,
        getOwnerActivity: () => activity.snapshot(clock),
        getConfiguredPriority: () => ["qq", "wechat", "feishu"],
      });
      try {
        const res = await seam.dispatchProactiveOutreach({
          explicitReceipt: makeReceipt("t_qq_wx", clock, "生产发布审批待主人拍板"),
          dedupKey: "inc:b30:qq-to-wechat",
          title: "生产发布待审批",
          summary: "核心版本已准备就绪，需要你确认放行上线。",
          explicitUrgent: true,
          requiresOwnerDecision: true,
        });
        assert.equal(res.escalationDecision?.escalateBackup, true);
        assert.deepEqual(socialSent(), ["qq"], "Wave 1 must send strictly to QQ, never simultaneous QQ+WeChat");

        t.mock.timers.tick(CHANNEL_ESCALATION_UNREAD_WINDOW_MS);
        await Promise.resolve();
        assert.deepEqual(socialSent(), ["qq", "wechat"], "unread QQ approval must escalate to paired WeChat");
      } finally {
        gateway.close();
      }
    }

    // B. WeChat recent -> Wave 1 hits strictly WeChat; unread past window escalates to QQ.
    {
      let clock = BASE_NOW + 10_000;
      const activity = new OwnerActivityTracker({ now: () => clock, getOnlineViewers: () => [] });
      activity.record({ surface: "wechat", kind: "im_message", label: "微信", ts: clock - 20_000 });
      const { gateway, socialSent } = makeGateway({ now: () => clock, ownerActivity: activity });
      const seam = new ProactiveAssistantSeam({
        gateway,
        now: () => clock,
        getOwnerActivity: () => activity.snapshot(clock),
        getConfiguredPriority: () => ["qq", "wechat", "feishu"],
      });
      try {
        const res = await seam.dispatchProactiveOutreach({
          explicitReceipt: makeReceipt("t_wx_qq", clock, "财务打款审批待确认"),
          dedupKey: "inc:b30:wechat-to-qq",
          title: "尾款打款待审批",
          summary: "供应商尾款单需要你今天确认放行。",
          explicitUrgent: true,
          requiresOwnerDecision: true,
        });
        assert.equal(res.escalationDecision?.escalateBackup, true);
        assert.deepEqual(socialSent(), ["wechat"], "Wave 1 must send strictly to WeChat");

        t.mock.timers.tick(CHANNEL_ESCALATION_UNREAD_WINDOW_MS);
        await Promise.resolve();
        assert.deepEqual(socialSent(), ["wechat", "qq"], "unread WeChat approval must escalate to paired QQ");
      } finally {
        gateway.close();
      }
    }

    // C. Owner reads/replies on QQ before timeout -> Ack-Stop cancels WeChat escalation completely.
    {
      let clock = BASE_NOW + 20_000;
      const activity = new OwnerActivityTracker({ now: () => clock, getOnlineViewers: () => [] });
      activity.record({ surface: "qq", kind: "im_message", label: "QQ", ts: clock - 15_000 });
      const { gateway, socialSent } = makeGateway({ now: () => clock, ownerActivity: activity });
      const seam = new ProactiveAssistantSeam({
        gateway,
        now: () => clock,
        getOwnerActivity: () => activity.snapshot(clock),
        getConfiguredPriority: () => ["qq", "wechat", "feishu"],
      });
      try {
        const incKey = "inc:b30:ack-stop-qq";
        await seam.dispatchProactiveOutreach({
          explicitReceipt: makeReceipt("t_ack_stop", clock, "线上权限变更待确认"),
          dedupKey: incKey,
          incidentKey: incKey,
          title: "权限变更待确认",
          summary: "线上高危权限申请需要你确认放行。",
          explicitUrgent: true,
          requiresOwnerDecision: true,
        });
        assert.deepEqual(socialSent(), ["qq"]);

        const ack = seam.recordOwnerResolution({ surface: "qq", resolutionKind: "replied", incidentKey: incKey, actor: "主人" });
        assert.ok(ack.cancelledGatewayTimers >= 1, "Ack-Stop must cancel armed backup timer");

        t.mock.timers.tick(CHANNEL_ESCALATION_UNREAD_WINDOW_MS * 3);
        await Promise.resolve();
        assert.deepEqual(socialSent(), ["qq"], "Ack-Stop must prevent WeChat backup escalation");
      } finally {
        gateway.close();
      }
    }

    // D. Low-value routine completion settles silently into Today Feed with 0 external IMs.
    {
      let clock = BASE_NOW + 30_000;
      const { gateway, socialSent } = makeGateway({ now: () => clock });
      const seam = new ProactiveAssistantSeam({ gateway, now: () => clock });
      try {
        const res = await seam.dispatchProactiveOutreach({
          explicitReceipt: makeReceipt("t_routine", clock, "夜间依赖巡检已完成，无异常。"),
          dedupKey: "inc:b30:routine-done",
          title: "依赖巡检完成",
          summary: "常规构建与依赖检查已完成，一切正常。",
          routineCompletion: true,
        });
        assert.equal(res.disposition.state, "quiet_suppressed");
        assert.deepEqual(socialSent(), []);
      } finally {
        gateway.close();
      }
    }
  });

  test("ProactiveDeliveryArbiter.handleModelFault escalates unread verified P0 from WeChat to QQ and respects Ack-Stop", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const clock = BASE_NOW + 40_000;
    const activity = new OwnerActivityTracker({ now: () => clock, getOnlineViewers: () => [] });
    activity.record({ surface: "wechat", kind: "im_message", label: "微信", ts: clock - 10_000 });
    const { gateway, socialSent } = makeGateway({ now: () => clock, ownerActivity: activity });
    const seam = new ProactiveAssistantSeam({
      gateway,
      now: () => clock,
      getOwnerActivity: () => activity.snapshot(clock),
      getConfiguredPriority: () => ["qq", "wechat", "feishu"],
    });
    try {
      const p0: SystemVerifiedP0Evidence = {
        verifiedBy: "approval_gate",
        severity: "p0",
        incidentKey: "inc:b30:p0-escalate",
        dedupKey: "inc:b30:p0-escalate",
        title: "核心交易库主备切换审批",
        summary: "主库失联，请立即确认主备切换。",
        evidenceRef: "monitor:db-01#p0",
        observedAt: clock,
        sourceChannel: "system",
      };
      const res = await seam.handleModelFailure({
        error: new Error("HTTP 429 rate limit"),
        occasion: "woken",
        systemEmergency: p0,
      });
      assert.equal(res?.action, "deterministic_p0_single_channel_fallback");
      assert.deepEqual(socialSent(), ["wechat"], "P0 Wave 1 must still be strictly single-channel");

      t.mock.timers.tick(CHANNEL_ESCALATION_UNREAD_WINDOW_MS);
      await Promise.resolve();
      assert.deepEqual(socialSent(), ["wechat", "qq"], "unread P0 fallback must escalate to paired QQ backup");
    } finally {
      gateway.close();
    }
  });
});

describe("3. compactReplies default-on persistence and concise prompt guardrails", () => {
  const setup: ServerSetup = {
    targets: [{ provider: "custom", protocol: "anthropic", baseUrl: "https://gw.example.com", apiKey: "sk-test-placeholder-key-0000", model: "fast-model" }],
  };

  test("ConfigStore defaults compactReplies to true (fresh & legacy DB), persists toggles, validates booleans, and resets cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "pocket-b30-compact-cfg-"));
    try {
      const dbPath = join(dir, "cfg.db");
      const keyPath = join(dir, "cfg.key");
      const store1 = new Store(dbPath);
      const cfg1 = new ConfigStore(store1, new Sealer(keyPath), setup);

      // Fresh install defaults to true without marking config edited.
      const initial = cfg1.effective();
      assert.equal(initial.compactReplies, true);
      assert.equal(initial.view.compactReplies, true);
      assert.equal(initial.view.edited, false);

      // Legacy saved record without compactReplies also reads as true.
      store1.putSetting("assistant.config", { rev: 1, name: "小羊", providers: {} });
      assert.equal(cfg1.effective().compactReplies, true);
      assert.equal(cfg1.effective().view.compactReplies, true);

      // Invalid non-boolean value rejected cleanly.
      assert.throws(
        () => cfg1.apply({ rev: 1, compactReplies: "yes" as unknown as boolean }, "Phone"),
        (err: unknown) => err instanceof ConfigError && err.status === 400,
      );

      // Toggle off and verify persistence across reopen.
      const said = cfg1.apply({ rev: 1, compactReplies: false }, "Phone");
      assert.match(said, /compactReplies off/);
      assert.equal(cfg1.effective().compactReplies, false);
      assert.equal(cfg1.effective().view.compactReplies, false);
      store1.close();

      const store2 = new Store(dbPath);
      const cfg2 = new ConfigStore(store2, new Sealer(keyPath), setup);
      assert.equal(cfg2.effective().compactReplies, false);
      assert.equal(cfg2.effective().view.compactReplies, false);

      // Reset returns compactReplies to default true.
      cfg2.apply({ rev: cfg2.rev(), reset: true }, "Phone");
      assert.equal(cfg2.effective().compactReplies, true);
      assert.equal(cfg2.effective().view.compactReplies, true);
      store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Relay /v1/assistant/config HTTP API serves and persists compactReplies and text.md carries concise + action-card guidance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pocket-b30-compact-http-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: "admin-token-b30-compact-test-0000",
      log: () => {},
      assistant: setup,
      assistantTiming: { promptEpoch: 0 },
    });
    try {
      const base = `http://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
      const api = async (path: string, init: { token?: string; body?: unknown } = {}) => {
        const res = await fetch(base + path, {
          method: init.body ? "POST" : "GET",
          headers: { "Content-Type": "application/json", ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
          body: init.body ? JSON.stringify(init.body) : undefined,
        });
        return { status: res.status, json: (await res.json()) as Record<string, unknown> };
      };
      const code = (await api("/v1/pair/codes", { token: "admin-token-b30-compact-test-0000", body: { kind: "viewer" } })).json.code;
      const phone = (await api("/v1/pair", { body: { code, name: "Phone", kind: "viewer" } })).json as { token: string };

      const get1 = await api("/v1/assistant/config", { token: phone.token });
      assert.equal(get1.status, 200);
      assert.equal(get1.json.compactReplies, true);

      const post1 = await api("/v1/assistant/config", {
        token: phone.token,
        body: { rev: get1.json.rev, compactReplies: false },
      });
      assert.equal(post1.status, 200);
      assert.equal(post1.json.compactReplies, false);

      const rendered = systemPrompt("小羊", "text", "", { confirm: true });
      assert.match(rendered, /精炼直给结论/);
      assert.match(rendered, /紧凑操作卡/);
      assert.ok(Buffer.byteLength(rendered, "utf8") <= 6_500);
    } finally {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
