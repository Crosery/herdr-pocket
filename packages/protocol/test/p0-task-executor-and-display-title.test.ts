/**
 * Permanent P0 Protocol Regression Suite (Track 13):
 * Verifies single-source-of-truth `resolveTaskExecutor`, `parseLegacySideScheduleMarker`,
 * `isGroupChatFollowUpTask`, and `formatTaskDisplayTitle` across all production & legacy shapes.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  formatTaskDisplayTitle,
  hasLegacyRecurringSideSchedule,
  isGroupChatFollowUpTask,
  parseLegacySideScheduleMarker,
  resolveTaskExecutor,
  type WorkspaceTask,
} from "../src/index.ts";

function makeTask(overrides: Partial<WorkspaceTask> = {}): WorkspaceTask {
  return {
    id: overrides.id ?? "task-1",
    title: overrides.title ?? "测试任务",
    dateKey: overrides.dateKey ?? "2026-12-21",
    status: overrides.status ?? "todo",
    priority: overrides.priority ?? "p1",
    source: overrides.source ?? "manual",
    createdAt: overrides.createdAt ?? 1_797_830_000_000,
    updatedAt: overrides.updatedAt ?? 1_797_830_000_000,
    ...overrides,
  };
}

describe("P0 Track 13 Protocol: resolveTaskExecutor, legacy side-schedule & display title", () => {
  test("explicit executor always wins over inferred fields", () => {
    const forcedHuman = makeTask({
      title: "每日记忆整理",
      source: "assistant",
      sourceRef: "preset:daily_memory_digest",
      recurrence: { kind: "daily", times: ["22:30"] },
      triggerAssistant: true,
      executor: "human",
    });
    assert.equal(resolveTaskExecutor(forcedHuman), "human");

    const forcedAssistant = makeTask({
      title: "T24 Tier1进度与防盗链",
      source: "manual",
      scheduledTime: "14:00-16:00",
      triggerAssistant: false,
      executor: "assistant",
    });
    assert.equal(resolveTaskExecutor(forcedAssistant), "assistant");
  });

  test("classifies presets, structured recurrence, scheduledAction, and legacy side-schedule-v1 recurring tasks as assistant", () => {
    const presetTask = makeTask({
      title: "每日记忆整理",
      source: "assistant",
      sourceRef: "preset:daily_memory_digest",
      scheduledTime: "22:30",
    });
    assert.equal(resolveTaskExecutor(presetTask), "assistant");

    const recurringDaily = makeTask({
      title: "晨报：刷推特 + linux.do 热帖",
      source: "manual",
      scheduledTime: "08:30",
      recurrence: { kind: "daily", times: ["08:30"] },
      triggerAssistant: true,
    });
    assert.equal(resolveTaskExecutor(recurringDaily), "assistant");

    const legacySideMorning = makeTask({
      id: "side-legacy-morning",
      title: "晨报：刷推特 + linux.do 热帖",
      source: "assistant",
      sourceRef: "从助理",
      scheduledTime: "08:30",
      triggerAssistant: true,
      trace: {
        messages: [
          {
            id: "side-schedule-v1:nonce123:480:1797834600000:30 8 * * *:deadbeef",
            role: "assistant",
            text: "已建立定时 每天早上8点半",
            ts: 1_797_830_000_000,
          },
        ],
      },
    });
    assert.equal(hasLegacyRecurringSideSchedule(legacySideMorning), true);
    assert.deepEqual(parseLegacySideScheduleMarker(legacySideMorning), {
      rule: "30 8 * * *",
      isRecurring: true,
      cronExpr: "30 8 * * *",
    });
    assert.equal(resolveTaskExecutor(legacySideMorning), "assistant");

    const actionTask = makeTask({
      title: "定时派发构建巡检",
      source: "manual",
      scheduledAction: { kind: "send_to_agent", agentKey: "mac/hc:t1", text: "run check" },
    });
    assert.equal(resolveTaskExecutor(actionTask), "assistant");
  });

  test("preserves legacy production human work-block ranges (T24 14:00-16:00, T19 09:30-11:30) as human while classifying manual single-point triggerAssistant=true as assistant", () => {
    // Real production legacy T24/T19 shape: executor undefined, triggerAssistant: true, work-block range HH:MM-HH:MM
    const legacyT24 = makeTask({
      title: "T24 Tier1进度与防盗链",
      source: "manual",
      scheduledTime: "14:00-16:00",
      triggerAssistant: true,
    });
    assert.equal(resolveTaskExecutor(legacyT24), "human");

    const legacyT19 = makeTask({
      title: "T19 网关回源限流方案评审",
      source: "hrp",
      scheduledTime: "09:30-11:30",
      triggerAssistant: true,
    });
    assert.equal(resolveTaskExecutor(legacyT19), "human");

    // P1-2: relaxed range variants (spaces, tilde, en-dash, em-dash, single-digit hour) also resolve as human
    for (const rangeVariant of ["14:00 - 16:00", "14:00~16:00", "14:00～16:00", "14:00–16:00", "14:00—16:00", "9:30-11:30"]) {
      const legacyVariant = makeTask({
        title: `范围变体 ${rangeVariant}`,
        source: "manual",
        scheduledTime: rangeVariant,
        triggerAssistant: true,
      });
      assert.equal(resolveTaskExecutor(legacyVariant), "human", `range "${rangeVariant}" must stay human`);
    }

    // P1-1: hyphenated IM group sourceRefs (e.g. feishu-group:oc_demo) classify as group follow-ups (human)
    for (const ref of ["feishu-group:oc_demo", "wechat-group:wx_123", "qq-group:888", "wecom-group:wc_1", "dingtalk-group:dt_2"]) {
      const grpTask = makeTask({
        title: "核对渠道发布节奏",
        source: "assistant",
        sourceRef: ref,
        scheduledTime: "10:00",
        triggerAssistant: true,
      });
      assert.equal(isGroupChatFollowUpTask(grpTask), true, `${ref} must be recognized as group follow-up`);
      assert.equal(resolveTaskExecutor(grpTask), "human", `${ref} must stay human unless executor="assistant" explicitly`);
    }

    // Manual single-point scheduled task with triggerAssistant: true -> assistant!
    const manualAutoPoint = makeTask({
      title: "到点自动检查 CI 状态",
      source: "manual",
      scheduledTime: "08:30",
      triggerAssistant: true,
    });
    assert.equal(resolveTaskExecutor(manualAutoPoint), "assistant");

    // Group-chat human follow-ups stay human even if triggerAssistant was set, unless executor="assistant" explicitly
    const groupFollowUp = makeTask({
      title: "[群提取·P1] 跟进飞书研发群接口联调",
      source: "assistant",
      sourceRef: "feishu:研发群",
      scheduledTime: "10:00",
      triggerAssistant: true,
    });
    assert.equal(isGroupChatFollowUpTask(groupFollowUp), true);
    assert.equal(resolveTaskExecutor(groupFollowUp), "human");

    const plainHumanWithReminder = makeTask({
      title: "T01 对接上线清单",
      source: "manual",
      scheduledTime: "15:00",
      triggerAssistant: false,
    });
    assert.equal(resolveTaskExecutor(plainHumanWithReminder), "human");
  });

  test("formatTaskDisplayTitle strips redundant [群提取] / [群提取·P0/P1/P2] prefixes without mutating input", () => {
    const task = makeTask({ title: "[群提取·P1] 核对飞书版本发布窗口" });
    assert.equal(formatTaskDisplayTitle(task), "核对飞书版本发布窗口");
    assert.equal(task.title, "[群提取·P1] 核对飞书版本发布窗口");

    assert.equal(formatTaskDisplayTitle({ title: "[群提取·P0] 处理线上告警" }), "处理线上告警");
    assert.equal(formatTaskDisplayTitle({ title: "[群提取·P2] 整理会议纪要" }), "整理会议纪要");
    assert.equal(formatTaskDisplayTitle({ title: "[群提取] 确认发版名单" }), "确认发版名单");
    assert.equal(formatTaskDisplayTitle({ title: "【群提取·P1】跟进体验版反馈" }), "跟进体验版反馈");
    assert.equal(formatTaskDisplayTitle({ title: "T24 Tier1进度与防盗链" }), "T24 Tier1进度与防盗链");
    // Edge case: only prefix text falls back to original title instead of empty string
    assert.equal(formatTaskDisplayTitle({ title: "[群提取·P1]" }), "[群提取·P1]");
  });
});
