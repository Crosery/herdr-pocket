/**
 * Permanent P0 Relay Regression Suite (v0.3.46-beta.3 Track A):
 * - Verifies natural assistant proactive notices NEVER auto-append cluttered action button bars
 *   ("知道了" / "去处理" / "直达会话" / "看任务") while preserving explicit caller actions
 *   (`confirm_action` / `reply_channel`) and quiet urgent Ack-Stop metadata.
 * - Verifies `handlesFor`, `formatInlineAnchorLabel`, `Assistant.emit()` derived anchors, and
 *   `SingleOutboundGateway` reachout anchors deduplicate repeated segments (e.g. "VOD开发 VOD开发"),
 *   strip redundant "终端 " prefixes and trailing "(设备名)" / "（设备名）" tails, while preserving
 *   non-prefix Chinese terms and external IM channel labels.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Agent, Notice } from "@herdr-pocket/protocol";
import { Assistant, handlesFor } from "../src/assistant/assistant.ts";
import {
  SingleOutboundGateway,
  dedupeConsecutiveAnchorSegments,
  formatInlineAnchorLabel,
  type OutboundAdapterPayload,
} from "../src/assistant/outboundGateway.ts";
import { Store } from "../src/store.ts";

function makeAgent(overrides: Partial<Agent> & { localId: string }): Agent {
  const deviceId = overrides.deviceId ?? "mac-main";
  return {
    source: "hc",
    harness: "claude-code",
    title: "任务会话",
    status: "waiting",
    isShell: false,
    updatedAt: 1,
    cwd: "/workspace/demo",
    ...overrides,
    deviceId,
    key: overrides.key ?? `${deviceId}/hc:${overrides.localId}`,
  } as Agent;
}

describe("P0 Track A Relay: Natural Assistant Notices (No Redundant Action Bar) & Anchor Label Deduplication", () => {
  test("formatInlineAnchorLabel & dedupeConsecutiveAnchorSegments clean duplicate tokens, redundant '终端' prefix, and device tails", () => {
    assert.equal(
      formatInlineAnchorLabel("终端 VOD开发 VOD开发 (Crosery 的 MacBook)", "terminal", "agent"),
      "VOD开发",
    );
    assert.equal(
      formatInlineAnchorLabel("VOD开发 VOD开发（Crosery 的 MacBook）", "terminal", "agent"),
      "VOD开发",
    );
    assert.equal(
      formatInlineAnchorLabel("终端 封母盘原因分析", "terminal", "agent"),
      "封母盘原因分析",
    );
    assert.equal(
      formatInlineAnchorLabel("终端 · 酒馆出酒网关", "terminal", "agent"),
      "酒馆出酒网关",
    );
    assert.equal(
      formatInlineAnchorLabel("终端 VOD 开发 VOD 开发 (Studio-Mac)", "terminal", "agent"),
      "VOD 开发",
    );
    assert.equal(
      formatInlineAnchorLabel("VOD开发 · VOD开发 (Mac mini)", "terminal", "agent"),
      "VOD开发",
    );
    assert.equal(
      formatInlineAnchorLabel("终端安全检查", "terminal", "agent"),
      "终端安全检查",
      "must not strip '终端' when it is part of a Chinese compound noun without separator",
    );
    assert.equal(
      formatInlineAnchorLabel("终端", "terminal", "agent"),
      "终端",
      "bare '终端' must never collapse to empty string",
    );
    assert.equal(
      formatInlineAnchorLabel("(Studio-Mac)", "terminal", "agent"),
      "(Studio-Mac)",
      "parenthesized-only label must never collapse to empty string",
    );
    assert.equal(
      formatInlineAnchorLabel("微信 · 酒馆店长", "wechat", "channel_thread"),
      "微信 · 酒馆店长",
    );
    assert.equal(
      formatInlineAnchorLabel("微信 · 微信 · 酒馆店长", "wechat", "channel_thread"),
      "微信 · 酒馆店长",
    );
    assert.equal(dedupeConsecutiveAnchorSegments("Alpha Beta Alpha Beta"), "Alpha Beta");
  });

  test("handlesFor eliminates duplicate space+tab segments like 'VOD开发 / VOD开发' while preserving disambiguation", () => {
    const names = handlesFor(
      [
        makeAgent({ localId: "a1", where: "VOD开发 / VOD开发", title: "重构点播拉流" }),
        makeAgent({ localId: "a2", where: "VOD开发 / 日志排查", title: "排查转码延迟" }),
        makeAgent({ localId: "a3", name: "封母盘原因分析 封母盘原因分析", where: "交付 / 1" }),
      ],
      () => "StudioMac",
    );
    assert.equal(names.get("mac-main/hc:a1"), "VOD开发");
    assert.equal(names.get("mac-main/hc:a2"), "VOD开发 日志排查");
    assert.equal(names.get("mac-main/hc:a3"), "封母盘原因分析");
    for (const val of names.values()) {
      assert.equal(val.includes("VOD开发 VOD开发"), false, `unexpected duplicate segment in handle: ${val}`);
    }
  });

  test("Assistant.emit() stops auto-attaching redundant '知道了 / 去处理 / 看任务' actions and cleans derived agent anchor labels", async () => {
    const store = new Store(":memory:");
    const agents: Agent[] = [
      // Two colliding agents in same space on two devices force handleByKey to append `（设备名）`
      makeAgent({
        key: "mac-a/hc:v1",
        deviceId: "mac-a",
        localId: "v1",
        where: "VOD开发 / VOD开发",
        title: "VOD开发",
      }),
      makeAgent({
        key: "mac-b/hc:v2",
        deviceId: "mac-b",
        localId: "v2",
        where: "VOD开发 / VOD开发",
        title: "VOD开发",
      }),
    ];
    const emittedNotices: Notice[] = [];
    const asst = new Assistant({
      store,
      host: {
        devices: () => [
          { id: "mac-a", name: "Work MacBook", kind: "host", createdAt: 1, online: true, lastSeenAt: 1 },
          { id: "mac-b", name: "Home MacBook", kind: "host", createdAt: 1, online: true, lastSeenAt: 1 },
        ],
        agents: () => agents,
        toViewers: () => {},
        log: () => {},
        logs: () => [],
        call: (async () => ({})) as never,
      },
      llm: async () => ({ model: "test", content: [{ type: "text" as const, text: "好的。" }], stopReason: "end_turn" }),
    });
    asst.onNotice((n) => emittedNotices.push(n));

    const emitFn = (asst as unknown as {
      emit: (n: Omit<Notice, "id" | "ts">) => Promise<Notice>;
    }).emit.bind(asst);

    try {
      // 1. decide + agent notice -> 0 auto-attached actions, clean deduplicated anchor label without device tail
      const decideNotice = await emitFn({
        kind: "blocked",
        verdict: "decide",
        title: "VOD开发 · 等你拍板",
        body: "点播转码失败重试策略已写完，等你确认是否切换主线路。",
        agent: "mac-a/hc:v1",
        dedupKey: "tracka:decide-vod",
      });
      assert.equal(decideNotice.actions?.length ?? 0, 0, "decide notice must NOT auto-attach 知道了/去处理 button bar");
      const agentAnchor = decideNotice.anchors?.find((a) => a.targetKind === "agent");
      assert.ok(agentAnchor, "decide notice must still carry clickable inline agent anchor");
      assert.equal(agentAnchor.label, "VOD开发", `derived anchor must strip device tail & dedupe (got ${agentAnchor.label})`);

      // 2. failed + taskId notice -> 0 auto-attached actions
      const failedTaskNotice = await emitFn({
        kind: "blocked",
        verdict: "failed",
        title: "夜间归档任务 · 执行失败",
        body: "夜间归档脚本因磁盘配额不足退出，需要清理旧构建产物。",
        taskId: "task-night-archive",
        dedupKey: "tracka:failed-task",
      });
      assert.equal(failedTaskNotice.actions?.length ?? 0, 0, "failed task notice must NOT auto-attach 知道了/看任务 button bar");
      assert.equal(failedTaskNotice.anchors?.some((a) => a.targetKind === "task" && a.targetId === "task-night-archive"), true);

      // 3. Explicit caller actions (confirm_action / reply_channel) ARE preserved cleanly
      const explicitNotice = await emitFn({
        kind: "blocked",
        verdict: "decide",
        title: "飞书群确认",
        body: "是否把这份变更同步发到发布群？",
        dedupKey: "tracka:explicit-actions",
        actions: [
          { id: "act-reply", label: "回复飞书", kind: "reply_channel", channel: "feishu" },
        ],
      });
      assert.deepEqual(
        explicitNotice.actions?.map((a) => ({ kind: a.kind, label: a.label })),
        [{ kind: "reply_channel", label: "回复飞书" }],
      );
      assert.ok(emittedNotices.length >= 3);
    } finally {
      asst.close();
      store.close();
    }
  });

  test("SingleOutboundGateway.notifyOwner() omits normal-tier actions & redundant open_agent/open_task buttons on urgent reachout", async () => {
    const dispatched: OutboundAdapterPayload[] = [];
    const daytimeMs = Date.parse("2026-12-21T14:00:00+08:00");
    const gw = new SingleOutboundGateway({
      now: () => daytimeMs,
      adapters: {
        phone_push: async (p) => {
          dispatched.push(p);
          return { ok: true };
        },
        desktop_notify: async (p) => {
          dispatched.push(p);
          return { ok: true };
        },
        feishu: async () => ({ ok: true }),
      },
    });

    try {
      // 1. Normal urgency WITH actionHint & agent -> ZERO auto-attached actions
      const normalRes = await gw.notifyOwner({
        urgency: "normal",
        dedupKey: "tracka:normal-with-hint",
        title: "封母盘原因分析已完成",
        summary: "已完成日志比对，找到根因并整理好结论。",
        actionHint: "有空看一眼摘要即可。",
        agent: "mac-main/hc:seal01",
      });
      assert.equal(normalRes.status, "sent");
      const normalNotice = dispatched.find((d) => d.dedupKey === "tracka:normal-with-hint")?.notice;
      assert.ok(normalNotice);
      assert.equal(normalNotice.actions?.length ?? 0, 0, "normal reachout must NEVER auto-attach action buttons even with actionHint");

      // 2. Urgent reachout WITH agent -> ONLY quiet non-primary ack ("不再提醒"), ZERO open_agent ("直达会话") / primary slab
      const urgentRes = await gw.notifyOwner({
        urgency: "urgent",
        sourceChannel: "wechat",
        sender: "酒馆店长",
        dedupKey: "tracka:urgent-clean",
        title: "酒馆出酒机离线",
        summary: "店长急找你，1 号吧台出酒机离线。",
        actionHint: "确认是否远程重启网关。",
        agent: "mac-main/hc:终端 VOD开发 VOD开发 (StudioMac)",
      });
      assert.equal(urgentRes.status, "sent");
      const urgentNotice = dispatched.find((d) => d.dedupKey === "tracka:urgent-clean")?.notice;
      assert.ok(urgentNotice);
      assert.equal(
        urgentNotice.actions?.some((a) => a.kind === "open_agent" || a.kind === "open_task"),
        false,
        "urgent reachout must NEVER auto-append redundant open_agent/open_task buttons",
      );
      assert.equal(
        urgentNotice.actions?.some((a) => a.primary === true),
        false,
        "urgent reachout quiet ack link must NOT be marked primary",
      );
      assert.deepEqual(
        urgentNotice.actions?.map((a) => ({ kind: a.kind, label: a.label })),
        [{ kind: "ack", label: "不再提醒" }],
      );
      const agentAnchor = urgentNotice.anchors?.find((a) => a.targetKind === "agent");
      assert.equal(agentAnchor?.label, "VOD开发", "reachout agent anchor must also clean duplicate words & device tails");

      // 3. Explicit caller actions on notifyOwner (e.g. confirm_action) are still preserved intact
      const explicitRes = await gw.notifyOwner({
        urgency: "normal",
        dedupKey: "tracka:normal-explicit-confirm",
        title: "确认是否切换备用线路",
        summary: "主线路抖动，是否切到备用节点？",
        actions: [{ id: "act-confirm", label: "切到备用节点", kind: "confirm_action" }],
      });
      assert.equal(explicitRes.status, "sent");
      const explicitNotice = dispatched.find((d) => d.dedupKey === "tracka:normal-explicit-confirm")?.notice;
      assert.deepEqual(
        explicitNotice?.actions?.map((a) => ({ kind: a.kind, label: a.label })),
        [{ kind: "confirm_action", label: "切到备用节点" }],
      );
    } finally {
      gw.close();
    }
  });
});
