import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import WebSocket from "ws";
import {
  OWNER_ACTIVITY_RING_MAX_ENTRIES,
  OWNER_POCKET_ACTIVE_WINDOW_MS,
  WORKSPACE_PATH,
  type Agent,
  type AssistantConnectorConfig,
  type Device,
  type RpcMethod,
  type RpcResult,
} from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import {
  LIST_SOCIAL_CHANNELS_TOOL_NAME,
  resolveLazyChannelToolDefs,
} from "../src/assistant/channelTools.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { splitWireStableSystemAndVolatileContext, type LlmRequest } from "../src/assistant/llm.ts";
import {
  SingleOutboundGateway,
  type OutboundAdapterPayload,
} from "../src/assistant/outboundGateway.ts";
import { OwnerActivityTracker } from "../src/assistant/ownerActivity.ts";
import { SideAssistant } from "../src/assistant/sideAssistant.ts";
import { buildTriagePromptDirective, planEscalationWaves } from "../src/assistant/triagePolicy.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const TEST_ADMIN_TOKEN = "track2-source-autonomy-admin-token-0123456789";

function makeBaseHost(devicesRef: () => Device[], agentsRef: () => Agent[] = () => []): AssistantHost {
  return {
    devices: devicesRef,
    agents: agentsRef,
    call: async <M extends RpcMethod>(): Promise<RpcResult<M>> => ({ ok: true } as unknown as RpcResult<M>),
    toViewers: () => {},
    log: () => {},
    logs: () => [],
  };
}

describe("Track 2: Unified Source Atlas, Live Owner Activity, Permanent Social Tools, Multi-Wave Escalation & 3-Layer Main/Side Balance", () => {
  test("1. Permanent bound social tools + list_social_channels + anti-blind-search prompt + direct WeChat -> QQ/Feishu send without search_tools", async () => {
    // Unit verification of resolveLazyChannelToolDefs: WeChat turn keeps QQ/Feishu/WeCom/DingTalk DM tools mounted, hides feishu_group
    const wechatTurnTools = resolveLazyChannelToolDefs({
      origin: { channel: "wechat", chatType: "dm" },
      boundChannels: ["phone_push", "desktop_notify", "wechat", "qq", "feishu", "wecom", "dingtalk"],
    }).map((t) => t.name);
    assert.ok(wechatTurnTools.includes("reply_wechat"));
    assert.ok(wechatTurnTools.includes("reply_qq"));
    assert.ok(wechatTurnTools.includes("reply_feishu_dm"));
    assert.ok(wechatTurnTools.includes("reply_wecom"));
    assert.ok(wechatTurnTools.includes("reply_dingtalk"));
    assert.ok(wechatTurnTools.includes(LIST_SOCIAL_CHANNELS_TOOL_NAME));
    assert.equal(
      wechatTurnTools.includes("reply_feishu_group"),
      false,
      "cross-channel Feishu group broadcast tool must remain dormant in Stage 1",
    );

    // Anti-blind-search & auto-reply contract present in buildTriagePromptDirective
    const directive = buildTriagePromptDirective({
      origin: { channel: "wechat", chatType: "dm" },
      boundSocialChannels: ["wechat", "qq", "feishu"],
    });
    assert.match(directive, /自动将你的回复原路发回原渠道/);
    assert.match(directive, /严禁.*rg.*grep/);
    assert.match(directive, /list_social_channels/);

    // Real Assistant execution: inside a WeChat DM turn, call list_social_channels + reply_qq + reply_feishu_dm directly on Round 1 (0 search_tools!)
    const store = new Store(":memory:");
    const qqPayloads: OutboundAdapterPayload[] = [];
    const feishuPayloads: OutboundAdapterPayload[] = [];
    const wechatPayloads: OutboundAdapterPayload[] = [];
    const observedToolLists: string[][] = [];
    const observedSystems: string[] = [];
    let round = 0;

    const liveConnectors: AssistantConnectorConfig[] = [
      { id: "c_wx", kind: "wechat", role: "im", label: "微信", enabled: true, liveState: "connected", ownerPaired: true },
      { id: "c_qq", kind: "qq", role: "im", label: "QQ", enabled: true, liveState: "connected", ownerPaired: true },
      { id: "c_fs", kind: "feishu", role: "im", label: "飞书", enabled: true, liveState: "connected", ownerPaired: true },
    ];
    const tracker = new OwnerActivityTracker({
      getOnlineViewers: () => [{ id: "v_mac", name: "StudioMac", platform: "darwin", online: true }],
    });
    tracker.record({ surface: "desktop", kind: "view_switch", label: "work/agent:term" });

    const asst = new Assistant({
      store,
      host: makeBaseHost(() => [
        { id: "v_mac", name: "StudioMac", kind: "viewer", platform: "darwin", online: true, createdAt: 1, lastSeenAt: Date.now() },
      ]),
      ownerActivity: tracker,
      getSocialChannelSnapshots: () => liveConnectors,
      getTeaSourceSummary: () => ({
        active: true,
        totalPeers: 3,
        onlinePeers: 2,
        specialties: ["Linux运维", "前端设计"],
      }),
      outboundAdapters: {
        wechat: async (p) => {
          wechatPayloads.push(p);
          return { ok: true, externalMessageId: "wx_1" };
        },
        qq: async (p) => {
          qqPayloads.push(p);
          return { ok: true, externalMessageId: "qq_1" };
        },
        feishu: async (p) => {
          feishuPayloads.push(p);
          return { ok: true, externalMessageId: "fs_1" };
        },
      },
      llm: async (req) => {
        round += 1;
        observedSystems.push(req.system);
        observedToolLists.push((req.tools ?? []).map((t) => t.name));
        if (round === 1) {
          return {
            model: "test-t2",
            stopReason: "tool_use",
            content: [
              { type: "tool_use", id: "t_list", name: LIST_SOCIAL_CHANNELS_TOOL_NAME, input: {} },
              { type: "tool_use", id: "t_qq", name: "reply_qq", input: { text: "今天进度已同步到 QQ" } },
              { type: "tool_use", id: "t_fs", name: "reply_feishu_dm", input: { text: "今天进度已同步到飞书" } },
            ],
          };
        }
        const toolResultsJson = JSON.stringify(req.messages.at(-1));
        assert.ok(toolResultsJson.includes("微信：已连接·已认主"), "list_social_channels must report live WeChat state");
        assert.ok(toolResultsJson.includes("茶话会"), "list_social_channels must include Tea House source");
        return {
          model: "test-t2",
          stopReason: "end_turn",
          content: [{ type: "text", text: "已经把今天的进度分别发到 QQ 和飞书了。" }],
        };
      },
    });

    try {
      const res = await asst.ingestChannelMessage({
        text: "把今天进度顺手发到 QQ 和飞书",
        origin: { channel: "wechat", chatType: "dm", threadId: "wx_owner_dm_1" },
        senderRole: "owner",
        flushImmediately: true,
      });

      assert.equal(res.handled, true);
      assert.match(res.reply, /QQ 和飞书/);
      assert.ok(observedToolLists[0]!.includes("reply_qq"), "WeChat turn must mount reply_qq upfront on Round 1");
      assert.ok(observedToolLists[0]!.includes("reply_feishu_dm"), "WeChat turn must mount reply_feishu_dm upfront on Round 1");
      assert.ok(observedToolLists[0]!.includes(LIST_SOCIAL_CHANNELS_TOOL_NAME));
      assert.equal(qqPayloads.length, 1, "QQ adapter must receive direct cross-channel send");
      assert.equal(feishuPayloads.length, 1, "Feishu adapter must receive direct cross-channel send");
      assert.equal(wechatPayloads.length, 0, "auto-reply returns via ingestChannelMessage without duplicate reply_wechat");
      assert.ok(observedSystems[0]!.includes("统一信息来源图谱"), "system prompt must inject live Unified Source Atlas");
      assert.ok(observedSystems[0]!.includes("Linux运维"), "Unified Source Atlas must include Tea House peer specialties");
      assert.ok(observedSystems[0]!.includes("主人实时活动"), "system prompt must inject live Owner Activity");
    } finally {
      asst.close();
      store.close();
    }
  });

  test("2. KV-Cache Prefix Invariance: dynamic Owner Activity, Tea House peer churn, and App/WeChat/QQ/Feishu interleaving keep wire stableSystem 100% SHA-256 byte-identical", async () => {
    const store = new Store(":memory:");
    const sealer = new Sealer(null);
    let clock = Date.parse("2026-12-21T10:00:00+08:00");
    let teaOnlinePeers = 1;
    let viewerOnline = true;
    const capturedWireStableHashes: string[] = [];
    const capturedVolatiles: string[] = [];

    const tracker = new OwnerActivityTracker({
      now: () => clock,
      getOnlineViewers: () => (viewerOnline ? [{ id: "v1", name: "Mac", platform: "darwin", online: true }] : []),
    });
    const connectors: AssistantConnectorConfig[] = [
      { id: "c_wx", kind: "wechat", role: "im", label: "微信", enabled: true, liveState: "connected", ownerPaired: true },
      { id: "c_qq", kind: "qq", role: "im", label: "QQ", enabled: true, liveState: "connected", ownerPaired: true },
      { id: "c_fs", kind: "feishu", role: "im", label: "飞书", enabled: true, liveState: "connected", ownerPaired: true },
    ];

    const asst = new Assistant({
      store,
      workspace: store.workspace(sealer),
      memoryMesh: store.memoryMesh(sealer, { now: () => clock }),
      ownerActivity: tracker,
      getSocialChannelSnapshots: () => connectors,
      getTeaSourceSummary: () => ({
        active: true,
        totalPeers: 4,
        onlinePeers: teaOnlinePeers,
        specialties: teaOnlinePeers > 1 ? ["Linux", "Rust", "前端"] : ["Linux"],
      }),
      host: makeBaseHost(() =>
        viewerOnline
          ? [{ id: "v1", name: "Mac", kind: "viewer", platform: "darwin", online: true, createdAt: 1, lastSeenAt: clock }]
          : [],
      ),
      outboundAdapters: {
        wechat: async () => ({ ok: true }),
        qq: async () => ({ ok: true }),
        feishu: async () => ({ ok: true }),
      },
      llm: async (req) => {
        const split = splitWireStableSystemAndVolatileContext(req.system);
        capturedWireStableHashes.push(sha256(split.stableSystem));
        capturedVolatiles.push(split.volatileContext);
        assert.equal(split.stableSystem.includes("主人实时活动"), false, "owner activity MUST NOT leak into stableSystem");
        assert.equal(split.stableSystem.includes("统一信息来源图谱"), false, "source atlas MUST NOT leak into stableSystem");
        return { model: "kv-test", stopReason: "end_turn", content: [{ type: "text", text: "收到。" }] };
      },
      promptEpoch: 0,
      reminderTickMs: 600_000,
      now: () => clock,
    });

    try {
      // Turn 1: Desktop active + App chat
      tracker.record({ surface: "desktop", kind: "terminal_input", label: "VOD开发" });
      asst.say("你好");
      await (asst as unknown as { chain: Promise<unknown> }).chain;

      // Turn 2: Advance 3 minutes -> Pocket idle, Tea House peers jump to 3, inbound WeChat turn
      clock += 180_000;
      teaOnlinePeers = 3;
      viewerOnline = false;
      tracker.markViewerDisconnected(clock);
      await asst.ingestChannelMessage({
        text: "在微信问一下进度",
        origin: { channel: "wechat", chatType: "dm", threadId: "wx_kv_1" },
        senderRole: "owner",
        flushImmediately: true,
      });

      // Turn 3: Mobile comes back active, inbound QQ turn
      clock += 65_000;
      viewerOnline = true;
      tracker.record({ surface: "mobile", kind: "view_switch", label: "tabs/assistant" });
      await asst.ingestChannelMessage({
        text: "在 QQ 再确认一下",
        origin: { channel: "qq", chatType: "dm", threadId: "qq_kv_1" },
        senderRole: "owner",
        flushImmediately: true,
      });

      // Turn 4: Feishu Tier 2 urgent turn
      clock += 65_000;
      await asst.ingestChannelMessage({
        text: "线上支付网关报错 500 急找老板！",
        origin: { channel: "feishu", chatType: "dm", sender: "值班", threadId: "fs_kv_1" },
        senderRole: "external",
        flushImmediately: true,
      });

      assert.equal(capturedWireStableHashes.length, 4);
      for (let i = 1; i < capturedWireStableHashes.length; i += 1) {
        assert.equal(
          capturedWireStableHashes[i],
          capturedWireStableHashes[0],
          `turn ${i + 1}: stableSystem SHA-256 drifted across owner activity / channel / Tea House changes!`,
        );
      }
      assert.ok(capturedVolatiles[0]!.includes("VOD开发"));
      assert.ok(capturedVolatiles[1]!.includes("在线 3/4 位好友"));
      assert.ok(capturedVolatiles[2]!.includes("手机端"));
      assert.ok(capturedVolatiles[3]!.includes("本轮已检测到 Tier 2"));
    } finally {
      asst.close();
      store.close();
    }
  });

  test("3. Live Relay WS viewer_activity + HTTP /v1/assistant/activity auth/redaction + bounded ring + auto hooks + disconnect drop", async (t) => {
    // 3a. Ring buffer capacity bound & window expiry
    let clock = 1_797_760_000_000;
    let online = true;
    const tracker = new OwnerActivityTracker({
      now: () => clock,
      getOnlineViewers: () => (online ? [{ id: "v1", name: "Mac", platform: "darwin", online: true }] : []),
    });
    for (let i = 0; i < OWNER_ACTIVITY_RING_MAX_ENTRIES + 40; i += 1) {
      clock += 100;
      tracker.record({ surface: "desktop", kind: "view_switch", label: `view-${i}` });
    }
    assert.equal(tracker.getRecentSignals(999).length, OWNER_ACTIVITY_RING_MAX_ENTRIES);
    assert.equal(tracker.snapshot(clock).isActiveInPocket, true);

    // Past OWNER_POCKET_ACTIVE_WINDOW_MS -> inactive in Pocket
    clock += OWNER_POCKET_ACTIVE_WINDOW_MS + 1;
    assert.equal(tracker.snapshot(clock).isActiveInPocket, false);

    // Disconnect immediately drops isActiveInPocket even within 120s window
    tracker.record({ surface: "desktop", kind: "app_focus", label: "窗口聚焦" });
    assert.equal(tracker.snapshot(clock).isActiveInPocket, true);
    online = false;
    tracker.markViewerDisconnected(clock + 10);
    assert.equal(tracker.snapshot(clock + 10).isActiveInPocket, false);

    // 3b. Real Relay HTTP + WebSocket viewer_activity E2E
    const dir = mkdtempSync(join(tmpdir(), "hp-t2-activity-relay-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: TEST_ADMIN_TOKEN,
      llm: async () => ({ model: "t2", stopReason: "end_turn", content: [{ type: "text", text: "好的。" }] }),
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Unauthenticated POST /v1/assistant/activity must fail closed with 401
    const unauth = await fetch(`${base}/v1/assistant/activity`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ surface: "desktop", kind: "app_focus" }),
    });
    assert.equal(unauth.status, 401);

    // Invalid kind rejected with 400
    const invalid = await fetch(`${base}/v1/assistant/activity`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ surface: "desktop", kind: "im_message" }),
    });
    assert.equal(invalid.status, 400);

    // Valid HTTP POST records sanitized signal (redacting secret)
    const fakeSecret = ["sk", "proj", "HTTPACTIVITYREDACT012345"].join("-");
    const okPost = await fetch(`${base}/v1/assistant/activity`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        surface: "web",
        kind: "task_action",
        label: `编辑日程 ${fakeSecret}`,
      }),
    });
    assert.equal(okPost.status, 200);
    const okJson = (await okPost.json()) as { ok: boolean; signal: { label?: string }; snapshot: { isActiveInPocket: boolean } };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.snapshot.isActiveInPocket, true);
    assert.equal(okJson.signal.label?.includes("HTTPACTIVITYREDACT"), false);

    // Pair a real viewer device and send WS `viewer_activity` frame
    const codeRes = await fetch(`${base}/v1/pair/codes`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ kind: "viewer", ttlSec: 120 }),
    });
    const { code } = (await codeRes.json()) as { code: string };
    const pairRes = await fetch(`${base}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: "OwnerMac", kind: "viewer", platform: "darwin" }),
    });
    const { token: viewerToken } = (await pairRes.json()) as { token: string };

    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(viewerToken)}`);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(
      JSON.stringify({
        type: "viewer_activity",
        surface: "desktop",
        kind: "terminal_input",
        label: "VOD开发",
        agentKey: "host-a/hc:t7",
      }),
    );
    await sleep(40);

    const getRes = await fetch(`${base}/v1/assistant/activity`, {
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    assert.equal(getRes.status, 200);
    const snapJson = (await getRes.json()) as {
      snapshot: { isActiveInPocket: boolean; mostRecentSurface: string; lastActivitySummary: string };
    };
    assert.equal(snapJson.snapshot.isActiveInPocket, true);
    assert.equal(snapJson.snapshot.mostRecentSurface, "desktop");
    assert.ok(snapJson.snapshot.lastActivitySummary.includes("VOD开发"));

    // Closing the only viewer WS immediately drops isActiveInPocket
    ws.close();
    await sleep(40);
    assert.equal(relay.ownerActivity.snapshot().isActiveInPocket, false);
  });

  test("4. Multi-wave escalation (Active Pocket vs Away from Pocket) + Normal Pocket-Only + Instant Ack-Stop + close() timer cleanup", async () => {
    // 4a. Unit verification of planEscalationWaves
    const activeSnap = {
      nowMs: 1000,
      isActiveInPocket: true,
      onlineViewerCount: 1,
      mostRecentSurface: "desktop" as const,
      lastPocketActivityAt: 950,
      lastPocketSurface: "desktop" as const,
      lastActivityAt: 950,
      lastActivitySummary: "在线活跃于桌面端",
      recentImChannelsByRecency: ["qq" as const, "wechat" as const],
      recentSignals: [],
    };
    const activePlan = planEscalationWaves({
      urgency: "urgent",
      sourceChannel: "agent",
      boundChannels: ["phone_push", "desktop_notify", "wechat", "qq", "feishu"],
      ownerActivity: activeSnap,
      activePocketDelayMs: 40,
      awayWaveDelayMs: 40,
    });
    assert.deepEqual(activePlan.wave1Channels, ["phone_push", "desktop_notify"]);
    assert.equal(activePlan.followupWaves.length, 3);
    assert.deepEqual(activePlan.followupWaves[0]!.channels, ["qq"], "most recently active IM comes first in Wave 2");
    assert.deepEqual(activePlan.followupWaves[1]!.channels, ["wechat"]);
    assert.deepEqual(activePlan.followupWaves[2]!.channels, ["feishu"]);

    const awayPlan = planEscalationWaves({
      urgency: "urgent",
      sourceChannel: "wechat",
      boundChannels: ["phone_push", "desktop_notify", "wechat", "qq", "feishu"],
      ownerActivity: { ...activeSnap, isActiveInPocket: false, recentImChannelsByRecency: [] },
      awayWaveDelayMs: 35,
    });
    assert.deepEqual(awayPlan.wave1Channels, ["phone_push", "desktop_notify", "qq"], "away Wave 1 skips unresponsive external wechat source and picks top backup IM");
    assert.equal(awayPlan.followupWaves.length, 1);
    assert.deepEqual(awayPlan.followupWaves[0]!.channels, ["feishu"]);

    const normalPlan = planEscalationWaves({
      urgency: "normal",
      boundChannels: ["phone_push", "desktop_notify", "wechat", "qq", "feishu"],
      ownerActivity: { ...activeSnap, isActiveInPocket: false },
    });
    assert.deepEqual(normalPlan.wave1Channels, ["phone_push", "desktop_notify"]);
    assert.equal(normalPlan.followupWaves.length, 0);

    // 4b. Real Assistant + SingleOutboundGateway: Owner ACTIVE in Pocket -> Wave 1 Pocket ONLY -> Ack-Stop cancels Wave 2/3!
    const store1 = new Store(":memory:");
    const hits1: Array<{ ch: string; ts: number }> = [];
    const tracker1 = new OwnerActivityTracker({
      getOnlineViewers: () => [{ id: "v1", name: "Mac", platform: "darwin", online: true }],
    });
    tracker1.record({ surface: "desktop", kind: "app_focus", label: "桌面活跃" });
    let llmCall1 = 0;
    const asst1 = new Assistant({
      store: store1,
      host: makeBaseHost(() => [{ id: "v1", name: "Mac", kind: "viewer", platform: "darwin", online: true, createdAt: 1, lastSeenAt: Date.now() }]),
      ownerActivity: tracker1,
      escalationWaveDelaysMs: { activePocketMs: 45, awayWaveMs: 45 },
      outboundAdapters: {
        phone_push: async () => {
          hits1.push({ ch: "phone_push", ts: Date.now() });
          return { ok: true };
        },
        desktop_notify: async () => {
          hits1.push({ ch: "desktop_notify", ts: Date.now() });
          return { ok: true };
        },
        wechat: async () => {
          hits1.push({ ch: "wechat", ts: Date.now() });
          return { ok: true };
        },
        qq: async () => {
          hits1.push({ ch: "qq", ts: Date.now() });
          return { ok: true };
        },
        feishu: async () => {
          hits1.push({ ch: "feishu", ts: Date.now() });
          return { ok: true };
        },
      },
      llm: async () => {
        llmCall1 += 1;
        if (llmCall1 === 1) {
          return {
            model: "wave-test",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "u_act_1",
                name: "notify_owner",
                input: {
                  urgency: "urgent",
                  sourceChannel: "agent",
                  dedupKey: "inc:active-pocket-ack",
                  title: "服务异常待拍板",
                  summary: "主站接口 500 报错，请拍板是否回滚。",
                },
              },
            ],
          };
        }
        return { model: "wave-test", stopReason: "end_turn", content: [{ type: "text", text: "已提醒。" }] };
      },
    });
    try {
      await asst1.ingestChannelMessage({
        text: "线上主站接口持续 500 崩溃，急需拍板！",
        origin: { channel: "agent", chatType: "system", threadId: "ag_1" },
        senderRole: "system",
        flushImmediately: true,
      });
      // Immediately after Wave 1: ONLY Pocket channels fired (0 IM blast!)
      assert.ok(hits1.some((h) => h.ch === "phone_push"));
      assert.ok(hits1.some((h) => h.ch === "desktop_notify"));
      assert.equal(hits1.some((h) => h.ch === "wechat" || h.ch === "qq" || h.ch === "feishu"), false);

      // Owner replies in Pocket before 45ms delay -> Ack-Stop cancels all IM waves!
      asst1.say("知道了，我马上回滚");
      await sleep(130);
      assert.equal(hits1.some((h) => h.ch === "wechat" || h.ch === "qq" || h.ch === "feishu"), false, "Ack-Stop in Pocket must cancel Wave 2/3 completely");
    } finally {
      asst1.close();
      store1.close();
    }

    // 4c. Real Assistant + SingleOutboundGateway: Owner AWAY -> Wave 1 Pocket+QQ -> Wave 2 Feishu -> QQ reply Ack-Stops Wave 3 (WeCom 0 msgs!)
    const store2 = new Store(":memory:");
    const hits2: string[] = [];
    const tracker2 = new OwnerActivityTracker({ getOnlineViewers: () => [] });
    let llmCall2 = 0;
    const asst2 = new Assistant({
      store: store2,
      host: makeBaseHost(() => []),
      ownerActivity: tracker2,
      escalationWaveDelaysMs: { activePocketMs: 35, awayWaveMs: 35 },
      outboundAdapters: {
        phone_push: async () => {
          hits2.push("phone_push");
          return { ok: true };
        },
        desktop_notify: async () => {
          hits2.push("desktop_notify");
          return { ok: true };
        },
        wechat: async () => {
          hits2.push("wechat");
          return { ok: true };
        },
        qq: async () => {
          hits2.push("qq");
          return { ok: true };
        },
        feishu: async () => {
          hits2.push("feishu");
          return { ok: true };
        },
        wecom: async () => {
          hits2.push("wecom");
          return { ok: true };
        },
      },
      llm: async () => {
        llmCall2 += 1;
        if (llmCall2 === 1) {
          return {
            model: "wave-away",
            stopReason: "tool_use",
            content: [
              {
                type: "tool_use",
                id: "u_away_1",
                name: "notify_owner",
                input: {
                  urgency: "urgent",
                  sourceChannel: "wechat",
                  dedupKey: "inc:away-stagger-stop",
                  title: "门店冷库断电",
                  summary: "夜班店员在微信急找你，冷库跳闸断电。",
                },
              },
            ],
          };
        }
        return { model: "wave-away", stopReason: "end_turn", content: [{ type: "text", text: "已阶梯触达。" }] };
      },
    });
    try {
      await asst2.ingestChannelMessage({
        text: "老板急找！门店冷库跳闸断电报警！",
        origin: { channel: "wechat", chatType: "dm", sender: "夜班店员", threadId: "wx_cooler" },
        senderRole: "external",
        flushImmediately: true,
      });
      // Wave 1: Pocket + QQ (skips unresponsive external wechat, holds back feishu & wecom!)
      assert.ok(hits2.includes("phone_push"));
      assert.ok(hits2.includes("qq"));
      assert.equal(hits2.includes("feishu"), false, "Wave 2 feishu must be staggered, not fired in Wave 1");
      assert.equal(hits2.includes("wecom"), false, "Wave 3 wecom must be staggered");

      // Wait for Wave 2 (feishu) to fire, then owner replies on feishu -> Ack-Stop cancels Wave 3 (wecom)!
      await sleep(50);
      assert.ok(hits2.includes("feishu"), "Wave 2 must escalate to Feishu when unacknowledged");
      assert.equal(hits2.includes("wecom"), false, "Wave 3 wecom has not fired yet");

      await asst2.ingestChannelMessage({
        text: "收到，冷库我来联系店长合闸",
        origin: { channel: "feishu", chatType: "dm", threadId: "fs_owner" },
        senderRole: "owner",
        flushImmediately: true,
      });
      await sleep(70);
      assert.equal(hits2.includes("wecom"), false, "Ack-Stop on Feishu reply must cancel Wave 3 WeCom completely");
    } finally {
      asst2.close();
      store2.close();
    }

    // 4d. SingleOutboundGateway.close() clears multi-wave timers with zero post-close firing
    const postCloseDispatches: string[] = [];
    const gwClose = new SingleOutboundGateway({
      adapters: {
        phone_push: async () => ({ ok: true }),
        qq: async () => {
          postCloseDispatches.push("qq");
          return { ok: true };
        },
        feishu: async () => {
          postCloseDispatches.push("feishu");
          return { ok: true };
        },
      },
    });
    await gwClose.notifyOwner({
      urgency: "urgent",
      channels: ["phone_push"],
      dedupKey: "inc:close-cleanup",
      title: "关停测试",
      summary: "测试 close 清理所有波次定时器。",
      followupWaves: [
        { delayMs: 30, channels: ["qq"] },
        { delayMs: 30, channels: ["feishu"] },
      ],
    });
    gwClose.close();
    await sleep(90);
    assert.deepEqual(postCloseDispatches, [], "close() must cancel all pending multi-wave escalation timers");
  });

  test("5. Three-layer Main/Side autonomous balance: Layer 0 owner fast-path, Layer 1 4 actions (ignore/absorb/fast_reply/wake_main), safety overrides, timeout fallback & Tea House privacy wall", async () => {
    const db = new Store(":memory:");
    const sealer = new Sealer(null);
    const mesh = db.memoryMesh(sealer);
    let subCalls = 0;
    let nextSubBehavior:
      | { kind: "json"; payload: Record<string, unknown> }
      | { kind: "hang"; ms: number }
      | { kind: "error" } = { kind: "json", payload: { action: "ignore", urgency: "normal", reason: "noise" } };

    const side = new SideAssistant({
      memoryMesh: mesh,
      workspace: db.workspace(sealer),
      subModel: async (req: LlmRequest) => {
        subCalls += 1;
        const behavior = nextSubBehavior;
        if (behavior.kind === "hang") {
          const hangMs = behavior.ms;
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, hangMs);
            req.signal?.addEventListener("abort", () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            });
          });
          return { model: "fast-sub-judge", stopReason: "end_turn", content: [{ type: "text", text: "{}" }] };
        }
        if (behavior.kind === "error") {
          throw new Error("HTTP 500 upstream failure");
        }
        return {
          model: "fast-sub-judge",
          stopReason: "end_turn",
          content: [{ type: "text", text: JSON.stringify(behavior.payload) }],
        };
      },
    });

    let mainCalls = 0;
    const asst = new Assistant({
      store: db,
      memoryMesh: mesh,
      host: makeBaseHost(() => []),
      llm: async () => {
        mainCalls += 1;
        return { model: "main-llm", stopReason: "end_turn", content: [{ type: "text", text: "主助理已核实处理。" }] };
      },
    });
    asst.setSideSourceJudge((input) => side.evaluateInboundSourceEvent(input));

    try {
      // Layer 0 (<5ms): Owner direct DM bypasses SideAssistant judge completely (0 subCalls!)
      const ownerRes = await asst.ingestChannelMessage({
        text: "你好呀",
        origin: { channel: "wechat", chatType: "dm", threadId: "wx_owner" },
        senderRole: "owner",
        flushImmediately: true,
      });
      assert.equal(subCalls, 0, "Layer 0 owner direct DM must bypass SideAssistant judge");
      assert.equal(mainCalls, 1, "Layer 0 owner direct DM must go straight to Main Assistant");
      assert.equal(ownerRes.reply, "主助理已核实处理。");

      // Layer 1 action = ignore -> 0 Main wake
      nextSubBehavior = { kind: "json", payload: { action: "ignore", urgency: "normal", reason: "promo_noise" } };
      const igRes = await asst.ingestChannelMessage({
        text: "周末团建大家记得报名呀",
        origin: { channel: "feishu", chatType: "group", sender: "行政", threadId: "oc_social" },
        senderRole: "external",
        isMentioned: true,
        flushImmediately: true,
      });
      assert.equal(igRes.sideDecision?.action, "ignore");
      assert.equal(igRes.reply, "");
      assert.equal(mainCalls, 1, "ignore must not wake Main Assistant");

      // Layer 1 action = absorb -> stored silently in memoryMesh, 0 Main wake
      nextSubBehavior = {
        kind: "json",
        payload: {
          action: "absorb",
          urgency: "normal",
          reason: "useful_fyi",
          absorbFact: "下周三机房例行巡检窗口改为凌晨两点",
        },
      };
      const abRes = await asst.ingestChannelMessage({
        text: "同步一下：下周三机房例行巡检窗口改为凌晨两点，不用回复。",
        origin: { channel: "feishu", chatType: "dm", sender: "运维同步", threadId: "fs_fyi_1" },
        senderRole: "external",
        flushImmediately: true,
      });
      assert.equal(abRes.sideDecision?.action, "absorb");
      assert.equal(mainCalls, 1, "absorb must not wake Main Assistant");
      assert.ok(
        mesh.list().nodes.some((n) => n.fact.includes("下周三机房例行巡检窗口改为凌晨两点")),
        "absorb must silently capture episodic fact into memoryMesh",
      );

      // Layer 1 action = fast_reply on Tea House -> fast reply with privacy secret scrubbing, 0 Main wake!
      const leakedKey = ["sk", "proj", "TEASECRETLEAK0123456789"].join("-");
      const leakedPath = ["", "Users", "alice", "secrets", "prod.env"].join("/");
      nextSubBehavior = {
        kind: "json",
        payload: {
          action: "fast_reply",
          urgency: "normal",
          reason: "tea_peer_greeting",
          replyText: `你好呀，Linux 排查建议先看 systemd 日志（勿传 ${leakedKey} 与 ${leakedPath}）。`,
        },
      };
      const teaRes = await asst.handleInboundTeaPeerMessage({
        text: "嗨，Linux 服务起不来一般先查什么？",
        peerName: "架构师小羊",
        peerIdentityId: "tea_peer_9",
        roomId: "tea_room_9",
      });
      assert.equal(teaRes.sideDecision?.action, "fast_reply");
      assert.equal(mainCalls, 1, "Tea House fast_reply must not wake Main Assistant");
      assert.ok(teaRes.reply.includes("systemd"));
      assert.equal(teaRes.reply.includes("TEASECRETLEAK"), false, "Tea House privacy wall must strip API key");
      assert.equal(teaRes.reply.includes("/Users/alice/secrets"), false, "Tea House privacy wall must strip local path");

      // Adversarial Safety Gate 1: subModel mistakenly outputs `ignore` on a REAL Tier 2 urgent event -> code FORCES wake_main + urgent!
      nextSubBehavior = { kind: "json", payload: { action: "ignore", urgency: "normal", reason: "wrong_model_ignore" } };
      const urgentOverride = await asst.ingestChannelMessage({
        text: "老板急找！酒馆冷库断电报警，啤酒升温了！",
        origin: { channel: "wechat", chatType: "dm", sender: "店长", threadId: "wx_emerg_1" },
        senderRole: "external",
        flushImmediately: true,
      });
      assert.equal(urgentOverride.sideDecision?.action, "wake_main", "code gate must override model ignore on Tier 2 urgent");
      assert.equal(urgentOverride.sideDecision?.urgency, "urgent");
      assert.equal(mainCalls, 2, "urgent override must wake Main Assistant");

      // Adversarial Safety Gate 2: subModel tries `fast_reply` on cross-channel group broadcast -> code FORCES upgrade to wake_main!
      nextSubBehavior = {
        kind: "json",
        payload: {
          action: "fast_reply",
          urgency: "normal",
          reason: "unsafe_group_send",
          replyText: "好的我马上群发到飞书群。",
        },
      };
      const groupUpgrade = await side.evaluateInboundSourceEvent({
        text: "把这条通告转发到飞书群里通知大家",
        origin: { channel: "wechat", chatType: "dm", sender: "同事", threadId: "wx_grp_req" },
        senderRole: "external",
      });
      assert.equal(groupUpgrade.action, "wake_main", "cross-channel group send request must never execute as fast_reply");

      // Adversarial Safety Gate 3: subModel timeout -> deterministic fallback NEVER drops urgent event!
      nextSubBehavior = { kind: "hang", ms: 200 };
      const timeoutDecision = await side.evaluateInboundSourceEvent({
        text: "生产主库磁盘写满进入只读模式，下单全挂！",
        origin: { channel: "feishu", chatType: "dm", sender: "值班", threadId: "fs_disk_full" },
        senderRole: "external",
        timeoutMs: 30,
        boundChannels: ["phone_push", "desktop_notify", "wechat", "qq"],
      });
      assert.equal(timeoutDecision.fallbackUsed, true);
      assert.equal(timeoutDecision.action, "wake_main");
      assert.equal(timeoutDecision.urgency, "urgent");

      // Adversarial Safety Gate 4: subModel HTTP 500 -> deterministic fallback suppresses quiet noise cleanly
      nextSubBehavior = { kind: "error" };
      const errDecision = await side.evaluateInboundSourceEvent({
        text: "测试环境模拟 500 演练，不用通知老板",
        origin: { channel: "feishu", chatType: "group", sender: "测试", threadId: "oc_qa" },
        senderRole: "external",
        isMentioned: true,
      });
      assert.equal(errDecision.fallbackUsed, true);
      assert.equal(errDecision.action, "ignore");
    } finally {
      await side.close();
      asst.close();
      db.close();
    }
  });

  test("6. Live Relay auto-records owner activity on assistant message send, workspace calendar write, and terminal.input RPC (with zero plaintext input leak)", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t2-auto-activity-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: TEST_ADMIN_TOKEN,
      llm: async () => ({ model: "t2-auto", stopReason: "end_turn", content: [{ type: "text", text: "好的。" }] }),
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // 1. POST /v1/assistant/messages -> auto-records chat_send WITHOUT leaking message text into activity label
    const msgRes = await fetch(`${base}/v1/assistant/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "私密口令内容不应进入活动标签" }),
    });
    assert.equal(msgRes.status, 200);
    let snap = relay.ownerActivity.snapshot();
    assert.equal(snap.isActiveInPocket, true);
    assert.ok(snap.recentSignals.some((s) => s.kind === "chat_send" && s.label === "助理对话"));
    assert.equal(snap.lastActivitySummary.includes("私密口令内容"), false);

    // 2. Calendar/workspace mutation -> auto-records task_action
    const wsRes = await fetch(`${base}${WORKSPACE_PATH}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "task",
        id: "task-t2-act-1",
        base: 0,
        mutation: "mut-t2-act-1",
        value: {
          id: "task-t2-act-1",
          title: "下午复盘会",
          dateKey: "2026-12-21",
          status: "todo",
          priority: "p1",
          source: "manual",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      }),
    });
    assert.equal(wsRes.status, 200);
    snap = relay.ownerActivity.snapshot();
    assert.ok(snap.recentSignals.some((s) => s.kind === "task_action"));

    // 3. Real viewer -> host terminal.input RPC -> auto-records terminal_input with agent title & zero raw keystroke leak
    const pairDevice = async (kind: "host" | "viewer", name: string, platform: string) => {
      const c = await fetch(`${base}/v1/pair/codes`, {
        method: "POST",
        headers: { authorization: `Bearer ${TEST_ADMIN_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ kind, ttlSec: 120 }),
      });
      const { code } = (await c.json()) as { code: string };
      const p = await fetch(`${base}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, name, kind, platform }),
      });
      return (await p.json()) as { token: string; device: { id: string } };
    };
    const hostAuth = await pairDevice("host", "BuildMac", "darwin");
    const viewerAuth = await pairDevice("viewer", "OwnerPhone", "ios");

    const hostWs = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(hostAuth.token)}`);
    const viewerWs = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(viewerAuth.token)}`);
    await Promise.all([
      new Promise<void>((r, j) => { hostWs.once("open", () => r()); hostWs.once("error", j); }),
      new Promise<void>((r, j) => { viewerWs.once("open", () => r()); viewerWs.once("error", j); }),
    ]);

    hostWs.send(
      JSON.stringify({
        type: "agents",
        agents: [
          {
            key: `${hostAuth.device.id}/hc:t9`,
            deviceId: hostAuth.device.id,
            source: "hc",
            localId: "t9",
            harness: "claude-code",
            title: "VOD开发",
            status: "working",
            isShell: false,
            updatedAt: Date.now(),
          },
        ],
      }),
    );
    await sleep(30);

    viewerWs.send(
      JSON.stringify({
        type: "rpc",
        id: "rpc_term_1",
        to: hostAuth.device.id,
        method: "terminal.input",
        params: { agent: `${hostAuth.device.id}/hc:t9`, data: "export SECRET_KEY=never_leak_me\n" },
      }),
    );
    await sleep(40);

    snap = relay.ownerActivity.snapshot();
    assert.equal(snap.isActiveInPocket, true);
    assert.equal(snap.mostRecentSurface, "mobile");
    const termSig = snap.recentSignals.find((s) => s.kind === "terminal_input");
    assert.ok(termSig, "terminal.input RPC must auto-record owner terminal_input activity");
    assert.equal(termSig.label, "VOD开发");
    assert.equal(termSig.agentKey, `${hostAuth.device.id}/hc:t9`);
    assert.equal(JSON.stringify(snap).includes("never_leak_me"), false, "terminal input bytes must NEVER enter ownerActivity");

    hostWs.close();
    viewerWs.close();
    await sleep(30);
  });
});
