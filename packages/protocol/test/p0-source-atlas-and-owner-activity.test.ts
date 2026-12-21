import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ASSISTANT_ORIGIN_CHANNELS,
  OWNER_ACTIVITY_LABEL_MAX_CHARS,
  OWNER_ACTIVITY_REPORT_THROTTLE_MS,
  OWNER_ACTIVITY_RING_MAX_ENTRIES,
  OWNER_POCKET_ACTIVE_WINDOW_MS,
  SIDE_JUDGE_TIMEOUT_MS,
  URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS,
  URGENT_ESCALATION_AWAY_WAVE_DELAY_MS,
  channelDisplayLabel,
  createViewerActivityThrottler,
  formatUnifiedSourceAtlasPrompt,
  normalizeOriginChannel,
  normalizeOwnerActivitySurface,
  ownerActivitySurfaceLabel,
  sanitizeAssistantOrigin,
  sanitizeOwnerActivityAgentKey,
  sanitizeOwnerActivityLabel,
  sanitizeViewerActivityFrame,
  type AssistantSourceDescriptor,
  type OwnerActivitySnapshot,
} from "../src/index.ts";

function makeMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Track 2 Protocol: Tea House Origin, Owner Activity Frames, and Unified Source Atlas SSOT", () => {
  test("exports documented semantic timing and capacity constants with zero magic drift", () => {
    assert.equal(OWNER_POCKET_ACTIVE_WINDOW_MS, 120_000);
    assert.equal(OWNER_ACTIVITY_REPORT_THROTTLE_MS, 5_000);
    assert.equal(OWNER_ACTIVITY_RING_MAX_ENTRIES, 64);
    assert.equal(URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS, 90_000);
    assert.equal(URGENT_ESCALATION_AWAY_WAVE_DELAY_MS, 60_000);
    assert.equal(SIDE_JUDGE_TIMEOUT_MS, 2_500);
  });

  test("extends AssistantOriginChannel cleanly with tea and calendar channels", () => {
    assert.ok(ASSISTANT_ORIGIN_CHANNELS.includes("tea"));
    assert.ok(ASSISTANT_ORIGIN_CHANNELS.includes("calendar"));
    assert.equal(normalizeOriginChannel("tea"), "tea");
    assert.equal(normalizeOriginChannel("茶话会"), "tea");
    assert.equal(normalizeOriginChannel("TeaHouse"), "tea");
    assert.equal(normalizeOriginChannel("日历"), "calendar");
    assert.equal(channelDisplayLabel("tea"), "茶话会");
    assert.equal(channelDisplayLabel("calendar"), "日历");

    const cleanTeaOrigin = sanitizeAssistantOrigin({
      channel: "茶话会",
      chatType: "dm",
      sender: "小羊好友",
      threadId: "room_tea_1",
      direction: "inbound",
    });
    assert.deepEqual(cleanTeaOrigin, {
      channel: "tea",
      chatType: "dm",
      sender: "小羊好友",
      threadId: "room_tea_1",
      direction: "inbound",
    });
  });

  test("sanitizeViewerActivityFrame validates surfaces/kinds and strictly redacts credentials and local paths", () => {
    const fakeKey = ["sk", "proj", "PROTOACTIVITYSECRET012345"].join("-");
    const fakePath = ["", "Users", "alice", "private", "keys.env"].join("/");
    const valid = sanitizeViewerActivityFrame({
      type: "viewer_activity",
      surface: "desktop",
      kind: "terminal_input",
      label: `VOD开发 password=supersecret ${fakeKey} ${fakePath}`,
      agentKey: "host-1/hc:t42",
      ts: 1_797_760_000_000,
    });
    assert.ok(valid);
    assert.equal(valid.type, "viewer_activity");
    assert.equal(valid.surface, "desktop");
    assert.equal(valid.kind, "terminal_input");
    assert.equal(valid.agentKey, "host-1/hc:t42");
    assert.ok(valid.label && valid.label.includes("VOD开发"));
    assert.equal(valid.label.includes("supersecret"), false, "password must be redacted");
    assert.equal(valid.label.includes("PROTOACTIVITYSECRET"), false, "API key must be redacted");
    assert.equal(valid.label.includes("/Users/alice/private"), false, "local path must be redacted");
    assert.ok(valid.label.length <= OWNER_ACTIVITY_LABEL_MAX_CHARS);

    // Rejects invalid surfaces, non-viewer kinds, and malformed inputs
    assert.equal(sanitizeViewerActivityFrame({ surface: "wechat", kind: "app_focus" }), null);
    assert.equal(sanitizeViewerActivityFrame({ surface: "desktop", kind: "im_message" }), null);
    assert.equal(sanitizeViewerActivityFrame({ surface: "desktop", kind: "exec_shell" }), null);
    assert.equal(sanitizeViewerActivityFrame(null), null);
    assert.equal(sanitizeViewerActivityFrame(["desktop"]), null);

    // Surface normalization & labels
    assert.equal(normalizeOwnerActivitySurface("harmonyos"), "harmony");
    assert.equal(normalizeOwnerActivitySurface("h5-ios"), "web");
    assert.equal(normalizeOwnerActivitySurface("ios"), "mobile");
    assert.equal(normalizeOwnerActivitySurface("茶话会"), "tea");
    assert.equal(ownerActivitySurfaceLabel("desktop"), "桌面端");
    assert.equal(ownerActivitySurfaceLabel("tea"), "茶话会");
  });

  test("formatUnifiedSourceAtlasPrompt produces truthful, heading-free KV-cache-safe atlas text", () => {
    const sources: AssistantSourceDescriptor[] = [
      {
        id: "source:pocket",
        kind: "pocket",
        channel: "app",
        label: "Herdr Pocket 主窗口",
        liveState: "online",
        description: "桌面/手机/鸿蒙默认主阵地（当前在线端 1 台）",
        replyPolicy: "常规对话与进展默认优先在此呈现",
      },
      {
        id: "source:im:wechat",
        kind: "social_im",
        channel: "wechat",
        label: "微信",
        liveState: "connected",
        ownerPaired: true,
        description: "微信个人私聊与绑定群消息",
        replyPolicy: "入站私聊直接自然回复即自动回原渠道",
        toolName: "reply_wechat",
      },
      {
        id: "source:im:qq",
        kind: "social_im",
        channel: "qq",
        label: "QQ",
        liveState: "connected",
        ownerPaired: false,
        description: "QQ 机器人私聊与群消息",
        replyPolicy: "当前未就绪",
      },
      {
        id: "source:im:feishu",
        kind: "social_im",
        channel: "feishu",
        label: "飞书",
        liveState: "unconfigured",
        ownerPaired: false,
        description: "飞书私聊与工作群",
        replyPolicy: "当前未就绪",
      },
      {
        id: "source:tea",
        kind: "tea_house",
        channel: "tea",
        label: "茶话会",
        liveState: "online",
        description: "好友与同行小羊互助圈（在线 2/3 位好友，擅长方向：Linux、前端）",
        replyPolicy: "严禁透露主人密码或密钥",
        toolName: "tea_list_peers / tea_ask_peer",
      },
    ];
    const ownerActivity: OwnerActivitySnapshot = {
      nowMs: 1_797_760_012_000,
      isActiveInPocket: true,
      onlineViewerCount: 1,
      mostRecentSurface: "desktop",
      lastPocketActivityAt: 1_797_760_000_000,
      lastPocketSurface: "desktop",
      lastActivityAt: 1_797_760_000_000,
      lastActivitySummary: "在线活跃于桌面端（12 秒前：终端输入（VOD开发））",
      recentImChannelsByRecency: ["wechat"],
      recentSignals: [],
    };

    const prompt = formatUnifiedSourceAtlasPrompt({ sources, ownerActivity });
    assert.ok(prompt.includes("主人实时活动："));
    assert.ok(prompt.includes("统一信息来源图谱"));
    assert.ok(prompt.includes("微信（已连接·已认主）"));
    assert.ok(prompt.includes("工具=reply_wechat"));
    assert.ok(prompt.includes("茶话会（在线）"));
    assert.ok(prompt.includes("tea_list_peers / tea_ask_peer"));

    // Truthfulness invariants: unpaired QQ must show 待认主 (never 已连接), unconfigured never 已启用
    assert.ok(prompt.includes("QQ（待认主）"));
    assert.equal(prompt.includes("QQ（已连接"), false);
    assert.ok(prompt.includes("飞书（未接入）"));
    assert.equal(prompt.includes("已启用"), false);

    // KV-cache invariant: ZERO markdown heading lines (`^#{1,6}\s+`) so `# 现况` strips the entire block cleanly
    for (const line of prompt.split("\n")) {
      assert.equal(/^#{1,6}\s+/.test(line), false, `atlas line must never use markdown heading: ${line}`);
    }
  });

  test("seeded PBT (120 cases): sanitizeOwnerActivityLabel bounds length and strips control chars & secrets", () => {
    const rng = makeMulberry32(0x2026b402);
    const tokens = [
      "普通操作",
      "终端输入",
      "Bearer secret_token_abcdef123456",
      `password=${"pass987654"}`,
      ["sk", "ant", "PBTSECRET0123456789"].join("-"),
      ["", "Users", "bob", "work", "file.ts"].join("/"),
      "\u0000\u0007control\nnewline\ttab",
      "长标题".repeat(40),
    ];

    for (let i = 0; i < 120; i += 1) {
      const a = tokens[Math.floor(rng() * tokens.length)]!;
      const b = tokens[Math.floor(rng() * tokens.length)]!;
      const out = sanitizeOwnerActivityLabel(`${a} ${b}`);
      assert.ok(out !== undefined);
      assert.ok(out.length <= OWNER_ACTIVITY_LABEL_MAX_CHARS);
      assert.equal(/[\u0000-\u001f\u007f]/.test(out), false);
      assert.equal(out.includes("pass987654"), false);
      assert.equal(out.includes("PBTSECRET"), false);
      assert.equal(out.includes("secret_token_abcdef"), false);
      assert.equal(out.includes("/Users/bob/work"), false);
    }
  });

  test("createViewerActivityThrottler enforces 5000ms throttle constant, redacts secrets, and allows priority task/chat actions", () => {
    let clock = 100_000;
    const sent: Array<{ surface: string; kind: string; label?: string; ts?: number }> = [];
    const ctrl = createViewerActivityThrottler({
      surface: "desktop",
      now: () => clock,
      send: (f) => {
        sent.push(f);
        return true;
      },
    });

    const fakeTok = ["sk", "proj", "THROTTLESECRET0123456789"].join("-");
    assert.equal(ctrl.report("app_focus", `窗口聚焦 ${fakeTok}`), true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.label?.includes("THROTTLESECRET"), false);

    clock += 1_000;
    assert.equal(ctrl.report("typing", "输入中"), false, "typing inside 5000ms window must be throttled");
    assert.equal(ctrl.report("app_focus", "窗口聚焦"), false, "duplicate focus inside 5000ms window must be throttled");
    assert.equal(sent.length, 1);

    assert.equal(ctrl.report("task_action", "日程操作"), true, "explicit task_action must pass immediately");
    assert.equal(sent.length, 2);

    clock += OWNER_ACTIVITY_REPORT_THROTTLE_MS;
    assert.equal(ctrl.report("view_switch", "assistant/chat"), true);
    assert.equal(sent.length, 3);
    assert.equal(sent[2]!.label, "assistant/chat");
  });

  test("P1-2 Regression: compound underscore secret keys, PEM headers, and agentKey secrets are strictly redacted", () => {
    const pemHeader = `${"-".repeat(5)}BEGIN PRIVATE KEY${"-".repeat(5)} MIIEvgIBADANBg`;
    const compoundInput =
      "debug access_token=tok_live_998877 client_secret=cs_live_665544 private_key=pk_raw_332211";
    const cleanLabel = sanitizeOwnerActivityLabel(compoundInput);
    assert.ok(cleanLabel);
    assert.equal(cleanLabel.includes("tok_live_998877"), false, "access_token must be redacted");
    assert.equal(cleanLabel.includes("cs_live_665544"), false, "client_secret must be redacted");
    assert.equal(cleanLabel.includes("pk_raw_332211"), false, "private_key must be redacted");

    const cleanPem = sanitizeOwnerActivityLabel(`check ${pemHeader}`);
    assert.ok(cleanPem);
    assert.equal(cleanPem.includes("MIIEvgIBADANBg"), false, "PEM private key body must be redacted");
    assert.ok(cleanPem.includes("[REDACTED_PRIVATE_KEY]"));

    const cleanAgentKey = sanitizeOwnerActivityAgentKey("host/hc:t1?access_token=agent_tok_4455");
    assert.ok(cleanAgentKey);
    assert.equal(cleanAgentKey.includes("agent_tok_4455"), false, "agentKey secrets must be redacted");

    const frame = sanitizeViewerActivityFrame({
      type: "viewer_activity",
      surface: "desktop",
      kind: "terminal_input",
      label: `task client_secret=frame_cs_1122`,
      agentKey: `h1/hc:t1 private_key=frame_pk_3344`,
    });
    assert.ok(frame);
    assert.equal(frame.label?.includes("frame_cs_1122"), false);
    assert.equal(frame.agentKey?.includes("frame_pk_3344"), false);

    // R2-P2-2: JSON-quoted keys (`{"access_token":"json_tok_777"}`) must also be redacted
    const cleanJsonSecret = sanitizeOwnerActivityLabel('payload {"access_token":"json_tok_777","client_secret": "json_cs_888"}');
    assert.ok(cleanJsonSecret);
    assert.equal(cleanJsonSecret.includes("json_tok_777"), false, "JSON-quoted access_token must be redacted");
    assert.equal(cleanJsonSecret.includes("json_cs_888"), false, "JSON-quoted client_secret must be redacted");
  });
});
